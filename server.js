// server.js - Updated for multi-site analytics support
import express from "express";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import authRoutes from "./routes/auth.js";
import articlesRoutes from "./routes/articles.js";
import newsletterRoutes from "./routes/newsletter.js";
import featuredRoutes from "./routes/featured.js";
import submissionsRoutes from "./routes/submissions.js";
import bundlesRoutes from "./routes/bundles.js";
import packagesRoutes from "./routes/packages.js";
import spotifyEmbedsRoutes from "./routes/spotifyEmbeds.js";
import settingsRoutes from "./routes/settings.js";
import analyticsRoutes from "./routes/analytics.js";
import searchConsoleRoutes from "./routes/searchConsole.js";
import amazonProductsRoutes from "./routes/amazonProducts.js";
import sitemapRoutes from "./routes/sitemap.js";
import lowkeygridSitemapRoutes from "./routes/lowkeygridSitemap.js";
import rssRoutes from "./routes/rss.js";
import overallsRoutes from "./routes/overalls.js";
import lowkeygridArticlesRoutes from "./routes/lowkeygridArticles.js";
import koverallsArticlesRoutes from "./routes/koveralls-articles.js";
import geniusRoutes from "./routes/genius.js";
import indexerRoutes from "./routes/indexer.js";
import financeRoutes from "./routes/finance.js";
import financeFeedRoutes from "./routes/financeFeed.js";
import engineItemsRoutes from "./routes/engineItems.js";
import cortexRoutes from "./routes/cortex.js";
import neonRoutes from "./routes/neon.js";
import referralAdsRoutes from "./routes/referralAds.js";
import artistsRoutes from "./routes/artists.js";
import searchRoutes from "./routes/search.js";
import authMiddleware from "./middleware/auth.js";
import handleStripeWebhook from "./routes/stripeWebhook.js";
import { ALLOWED_ORIGINS } from "./config/siteOrigins.js";
import { trustProxySetting } from "./config/trustProxy.js";
import { createHealthHandler } from "./routes/health.js";
import pool from "./config/db.js";
import Stripe from "stripe";
import { reconcileBundles } from "./scripts/reconcile-bundles.js";
import { reconcileIntervalMinutes, startBundleReconciler } from "./utils/bundleReconciler.js";
import { stripeWebhookMode } from "./utils/stripeWebhookMode.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Behind Cloudflare Tunnel on the Dell, TRUST_PROXY=1 makes req.ip the real
// visitor (per-IP rate limits). Unset on Vercel = unchanged. config/trustProxy.js
const trustProxy = trustProxySetting();
if (trustProxy !== null) app.set('trust proxy', trustProxy);

// ── CORS ─────────────────────────────────────────────────────────────────────
// Only our own frontends are allowed to call this API from a browser.
// Direct server-to-server calls (808-engine, curl) are unaffected by CORS.
// ALLOWED_ORIGINS lives in config/siteOrigins.js, shared with the Stripe
// Checkout return-URL logic in routes/submissions.js.

// ── Manual CORS middleware ────────────────────────────────────────────────────
// The cors npm package has subtle incompatibilities with Express 5's response
// chain, so we handle CORS entirely by hand. This gives us full control over
// both preflight (OPTIONS) and normal requests.
app.use((req, res, next) => {
  const origin = req.headers.origin;

  // Reflect the origin back only if it is explicitly allowed.
  // Never echo an origin that isn't on the list.
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');                // required for correct CDN caching
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With,X-808-API-KEY');
    res.setHeader('Access-Control-Max-Age', '86400'); // 24 h preflight cache
    // Belt-and-suspenders: some edge/CDN layers cache a GET response keyed only
    // by URL and don't honor Vary: Origin, which can serve a response (and its
    // Access-Control-Allow-Origin header) generated for one site's origin back
    // to a request from another allowed origin. Never let that get cached.
    res.setHeader('Cache-Control', 'no-store');
  }

  // Respond immediately to OPTIONS preflight — no further middleware needed.
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  next();
});

// ── Rate limiters ─────────────────────────────────────────────────────────────
// General limiter — covers all routes not overridden below
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests, please try again later.' },
});

// Strict limiter for auth (brute-force protection)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many login attempts, please try again later.' },
});

// Newsletter: 3 signups per hour per IP (tight — no legit user signs up more than once)
const newsletterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many signup attempts, please try again later.' },
});

// Music submissions: 5 per hour per IP
const formLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Submission limit reached, please try again later.' },
});

// Genius lyrics — external scraper proxy, tighten to avoid abuse
const geniusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests.' },
});

// Stripe webhook needs the exact raw request body for signature
// verification, so it must be registered before the global JSON parser
// below and is deliberately exempt from the general rate limiter.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

// Read-only health check (container healthcheck / cutover probes). Registered
// before the general limiter so frequent probes never use up a visitor budget;
// it has its own per-IP limit so it can't be used to flood the database.
const healthLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests.' },
});
app.get('/api/health', healthLimiter, createHealthHandler({ db: pool }));

app.use(generalLimiter);

app.use(express.json());

// Basic route (for testing)
app.get("/", (req, res) => {
  res.send("Server is running 🚀");
});

// Auth routes (public routes like login, register)
app.use("/api/auth", authLimiter, (req, res, next) => {
  // Apply auth middleware only to specific routes
  if (req.path === '/delete-account') {
    return authMiddleware(req, res, next);
  }
  next();
}, authRoutes);

// Articles routes (protected routes for POST, PUT, DELETE)
app.use("/api/articles", (req, res, next) => {
  // Apply auth middleware only to POST, PUT, DELETE requests
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
    return authMiddleware(req, res, next);
  }
  next();
}, articlesRoutes);

// Newsletter routes
// - /subscribe is rate-limited (3/hr per IP — anti-abuse)
// - Admin routes (upload-cover, send, sends, subscribers) are NOT rate-limited
app.use("/api/newsletter", (req, res, next) => {
  const adminPaths = ['/upload-params', '/send', '/sends', '/subscribers', '/unsubscribe'];
  const isAdminPath = adminPaths.some(p => req.path.startsWith(p));
  if (isAdminPath) return next(); // skip rate limiter for admin routes
  return newsletterLimiter(req, res, next);
}, newsletterRoutes);

// Featured article routes (protected)
app.use("/api/featured", authMiddleware, featuredRoutes);

// Submissions routes (public for submitting, protected for admin actions)
app.use("/api/submissions", formLimiter, (req, res, next) => {
  // Apply auth middleware to admin-only routes
  const adminPaths = ['/publish', '/status'];
  const isAdminRoute = adminPaths.some(path => req.path.includes(path));

  if (isAdminRoute || (req.method === 'GET' && req.path === '/')) {
    return authMiddleware(req, res, next);
  }
  next();
}, submissionsRoutes);

// Double Feature Bundle (PluggPress): public checkout start, same per-IP form limit.
app.use("/api/bundles", formLimiter, bundlesRoutes);

// Custom submission packages (PluggPress, e.g. Cry808 Custom 1): public checkout start, same per-IP form limit.
app.use("/api/packages", formLimiter, packagesRoutes);

// Spotify Embeds routes (public GET, protected POST/PUT/DELETE)
app.use("/api/spotify-embeds", (req, res, next) => {
  // Apply auth middleware to POST, PUT, DELETE, and /all route
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE' || req.path === '/all') {
    return authMiddleware(req, res, next);
  }
  next();
}, spotifyEmbedsRoutes);

// Settings routes (public GET /public, protected admin routes)
app.use("/api/admin/settings", authMiddleware, settingsRoutes);
app.use("/api/settings", settingsRoutes);

// Analytics routes (protected - admin only)
app.use("/api/analytics", authMiddleware, analyticsRoutes);

// Search Console routes (protected - admin only)
app.use("/api/search-console", authMiddleware, searchConsoleRoutes);

// Amazon Products routes (public GET, protected admin routes)
app.use("/api/amazon-products", (req, res, next) => {
  // Public route for getting active products
  if (req.method === 'GET' && req.path === '/') {
    return next();
  }
  // All admin routes require auth
  if (req.path.startsWith('/admin')) {
    return authMiddleware(req, res, next);
  }
  next();
}, amazonProductsRoutes);

// Indexer routes (protected - admin only)
app.use("/api/indexer", authMiddleware, indexerRoutes);

// Read-only finance feed for the PluggPress hub (shared-token, private network only;
// see routes/financeFeed.js). Must come before the admin-JWT /api/finance router.
app.use("/api/finance/feed", financeFeedRoutes);

// Finance / Revenue Ops routes (protected - admin only)
app.use("/api/finance", authMiddleware, financeRoutes);

// Engine Items — CRUD + ideas + agent-events (accepts admin JWT or X-808-API-KEY)
app.use("/api", engineItemsRoutes);

// Cortex — status, summary, run trigger (mixed auth inside route)
app.use("/api/cortex", cortexRoutes);

// Neon DB usage stats (admin only)
app.use("/api/neon", neonRoutes);

// Referral Ads (public GET, admin POST/PUT/DELETE)
app.use("/api/referral-ads", referralAdsRoutes);

// Artists — public GET, admin POST/PUT/DELETE
app.use("/api/artists", (req, res, next) => {
  if (req.method === 'GET') return next();
  return authMiddleware(req, res, next);
}, artistsRoutes);

// Sitemap + RSS routes (public - for SEO)
app.use("/", sitemapRoutes);
app.use("/", lowkeygridSitemapRoutes);
app.use("/", rssRoutes);

// Overalls routes (public GET, protected POST/PUT/DELETE)
app.use("/api/overalls", overallsRoutes);

// LowkeyGrid Articles routes (public GET, protected POST/PUT/DELETE)
app.use("/api/lowkeygrid/articles", lowkeygridArticlesRoutes);

// Native 2koveralls write-up articles (public GET, protected POST/PUT/DELETE)
app.use("/api/koveralls-articles", koverallsArticlesRoutes);

// Unified search across overalls, articles, and playlists (public)
app.use("/api/search", searchRoutes);

// Genius lyrics scraper — admin only, not a public endpoint
app.use("/api/genius-lyrics", authMiddleware, geniusRoutes);

// Protected route example
app.get("/api/admin/dashboard", authMiddleware, (req, res) => {
  res.json({
    message: "Welcome to the admin dashboard",
    admin: req.admin,
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`✅ Server listening on port ${PORT}`);
});

// Double Feature Bundle: optional automatic reconciliation (utils/bundleReconciler.js).
const bundleReconcileMinutes = reconcileIntervalMinutes();
if (bundleReconcileMinutes) {
  startBundleReconciler({
    minutes: bundleReconcileMinutes,
    isHeld: () => stripeWebhookMode() === 'hold',
    run: () => reconcileBundles({ stripe: new Stripe(process.env.STRIPE_SECRET_KEY), db: pool, apply: true, days: 3, log: () => {} }),
  });
}
