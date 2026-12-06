import express from "express";
import { body, validationResult } from "express-validator";
import multer from "multer";
import Stripe from "stripe";
import pool from "../config/db.js";
import { uploadImage } from "../utils/storage.js";
import { SITE_RETURN_PATHS } from "../config/siteOrigins.js";
import { STRIPE_SOURCE } from "../utils/stripeWebhookCore.js";
import { isHttpUrl } from "../utils/bundle.js";
import {
  MAX_ADDITIONAL_IMAGES, MAX_SNIPPET_LINKS, ORDER_REF, PACKAGE_SUBMISSION_TYPE,
  checkPackagePrice, packageBySlug,
} from "../utils/packages.js";

// ── @route POST /api/packages/:slug/checkout ───────────────────────────────────
// Custom submission packages (utils/packages.js), e.g. Cry808 Custom 1 on
// pluggpress.com/submit-cry808-custom-1. Uploads the images, saves ONE pending
// Cry808 submission (type 'custom') and creates ONE Checkout Session on the
// package's EXISTING Stripe price. Nothing is marked paid here -- only the
// Stripe webhook does that, after checking amount, currency and package.

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 + MAX_ADDITIONAL_IMAGES, fields: 40 },
  fileFilter: (req, file, cb) =>
    (file.fieldname === 'image' || file.fieldname === 'additional_images') && file.mimetype.startsWith('image/') && file.mimetype !== 'image/svg+xml'
      ? cb(null, true)
      : cb(new Error('Only image files are allowed'), false),
});
const uploadFields = upload.fields([
  { name: 'image', maxCount: 1 },
  { name: 'additional_images', maxCount: MAX_ADDITIONAL_IMAGES },
]);

const optionalUrl = (field) => body(field).optional({ values: 'falsy' }).trim().isURL({ protocols: ['http', 'https'], require_protocol: true }).withMessage('Must be a full http(s) link').isLength({ max: 500 });

// Repeated form fields arrive as an array, a single one as a string.
export const listOf = (v) => (Array.isArray(v) ? v : v == null ? [] : [v])
  .map((s) => (typeof s === 'string' ? s.trim() : ''))
  .filter(Boolean);

export const packageValidators = [
  body("artist_name").trim().notEmpty().withMessage("Artist name is required").isLength({ max: 255 }),
  body("email").trim().isEmail().withMessage("Valid email is required").isLength({ max: 255 }),
  body("instagram_url").trim().notEmpty().withMessage("Instagram handle is required").isLength({ max: 200 }),
  optionalUrl("youtube_url"), optionalUrl("spotify_url"), optionalUrl("soundcloud_url"), optionalUrl("apple_music_url"),
  body("spotify_url").custom((_, { req }) => {
    const b = req.body;
    if (!b.youtube_url && !b.spotify_url && !b.soundcloud_url && !b.apple_music_url) throw new Error("At least one music link is required");
    return true;
  }),
  body("snippet_urls").custom((v) => {
    const links = listOf(v);
    if (links.length > MAX_SNIPPET_LINKS) throw new Error(`Up to ${MAX_SNIPPET_LINKS} snippet links`);
    if (links.some((l) => !isHttpUrl(l))) throw new Error("Snippet links must be full http(s) links");
    return true;
  }),
  body("content").optional({ values: 'falsy' }).trim().isLength({ max: 10000 }).withMessage("Additional information is too long (max 10,000 characters)"),
  body("order_ref").trim().matches(ORDER_REF).withMessage("Invalid order reference. Please reload the page and try again."),
];

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Looks up the package's configured price once and checks it still is the
 * package price (amount, currency, active, one-time). Cached after the first
 * success, so a normal checkout costs no extra Stripe call.
 */
export function createPriceGuard({ stripe, env = process.env, log = console.error }) {
  const ok = new Map(); // priceId -> true
  return async function verifiedPrice(pkg) {
    const priceId = env[pkg.priceEnv];
    if (!priceId) return null;
    if (ok.get(priceId)) return priceId;
    const price = await stripe.prices.retrieve(priceId);
    const reason = checkPackagePrice(price, pkg);
    if (reason) {
      log(`[packages] ${pkg.key}: configured price rejected (${reason})`); // no IDs or amounts from the client
      return null;
    }
    ok.set(priceId, true);
    return priceId;
  };
}

export function createPackageCheckoutHandler({ stripe, db, uploadArtwork = uploadImage, verifiedPrice }) {
  return async function packageCheckout(req, res) {
    const pkg = packageBySlug(req.params.slug);
    if (!pkg) return res.status(404).json({ message: "Unknown package" });

    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const cover = req.files?.image?.[0];
    if (!cover) return res.status(400).json({ errors: [{ path: 'image', msg: 'Cover artwork is required' }] });
    const extras = req.files?.additional_images || [];

    // Return URL from the validated Origin only (never from client data).
    const origin = req.headers.origin;
    if (!(SITE_RETURN_PATHS[origin] || []).includes(pkg.returnPath)) {
      return res.status(403).json({ message: "Checkout is not available from this site" });
    }

    let price;
    try {
      price = await verifiedPrice(pkg);
    } catch (err) {
      console.error(`[packages] ${pkg.key}: price lookup failed:`, err.message);
      return res.status(503).json({ message: "Checkout is temporarily unavailable. Please try again shortly." });
    }
    if (!price) return res.status(503).json({ message: "Checkout is not configured for this package" });

    const b = req.body;
    const orderRef = b.order_ref.trim();

    // Cheap duplicate check before uploading anything (the UNIQUE index is the real guard).
    const seen = await db.query('SELECT 1 FROM music_submissions WHERE bundle_ref = $1', [orderRef]);
    if (seen.rows.length) return res.status(409).json({ message: "This order was already started. Please reload the page and submit again." });

    let submissionId;
    try {
      const put = (file) => uploadArtwork(file.buffer, 'submissions', { site: 'cry808', filename: file.originalname, contentType: file.mimetype });
      const [imageUrl, ...extraUrls] = await Promise.all([cover, ...extras].map(put));
      if (!isHttpUrl(imageUrl) || extraUrls.some((u) => !isHttpUrl(u))) throw new Error('Image upload returned no URL');

      const details = { additional_images: extraUrls, snippet_links: listOf(b.snippet_urls) };

      let inserted;
      try {
        inserted = await db.query(
          `INSERT INTO music_submissions
             (artist_name, email, title, content, youtube_url, spotify_url, soundcloud_url,
              apple_music_url, instagram_url, image_url,
              submission_type, payment_amount, payment_status, submission_status,
              bundle_ref, package, package_details)
           VALUES ($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending','pending',$12,$13,$14)
           RETURNING id`,
          [
            b.artist_name.trim(), b.email.trim(), clean(b.content) || '',
            clean(b.youtube_url), clean(b.spotify_url), clean(b.soundcloud_url),
            clean(b.apple_music_url), clean(b.instagram_url), imageUrl,
            PACKAGE_SUBMISSION_TYPE, pkg.amountCents, orderRef, pkg.key, JSON.stringify(details),
          ]
        );
      } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: "This order was already started. Please reload the page and submit again." });
        throw err;
      }
      submissionId = String(inserted.rows[0].id);

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price, quantity: 1 }],
        customer_email: b.email.trim(),
        success_url: `${origin}${pkg.returnPath}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}${pkg.returnPath}?checkout=canceled`,
        metadata: { source: STRIPE_SOURCE, package: pkg.key, order_ref: orderRef, submission_id: submissionId },
        // Same tags on the PaymentIntent for tracing in the Stripe dashboard. No
        // submission_type/email: it can never be replayed through /api/submissions/submit.
        payment_intent_data: { metadata: { source: STRIPE_SOURCE, package: pkg.key, order_ref: orderRef } },
      });

      await db.query('UPDATE music_submissions SET stripe_session_id = $1 WHERE id = $2', [session.id, submissionId]);
      res.json({ url: session.url });
    } catch (error) {
      console.error(`Error creating ${pkg.key} checkout:`, error.message);
      if (submissionId) {
        // No session -> this row can never be paid. Mark it so admins don't wait on it.
        await db.query(
          "UPDATE music_submissions SET payment_status = 'abandoned', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND payment_status = 'pending' AND stripe_session_id IS NULL",
          [submissionId]
        ).catch(() => {});
      }
      res.status(500).json({ message: "Failed to start checkout" });
    }
  };
}

export function createPackagesRouter({ stripe, db, uploadArtwork, verifiedPrice = createPriceGuard({ stripe }) }) {
  const router = express.Router();
  router.post(
    "/:slug/checkout",
    (req, res, next) => (packageBySlug(req.params.slug) ? next() : res.status(404).json({ message: "Unknown package" })),
    (req, res, next) => uploadFields(req, res, (err) => {
      if (!err) return next();
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Each image must be under 5MB'
        : err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT' ? `One cover image and up to ${MAX_ADDITIONAL_IMAGES} additional pictures`
        : err.message;
      res.status(400).json({ message: msg });
    }),
    packageValidators,
    createPackageCheckoutHandler({ stripe, db, uploadArtwork, verifiedPrice })
  );
  return router;
}

export default createPackagesRouter({ stripe: new Stripe(process.env.STRIPE_SECRET_KEY), db: pool });
