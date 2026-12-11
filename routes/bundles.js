import express from "express";
import { body, validationResult } from "express-validator";
import multer from "multer";
import Stripe from "stripe";
import pool from "../config/db.js";
import { uploadImage } from "../utils/storage.js";
import { SITE_RETURN_PATHS } from "../config/siteOrigins.js";
import { STRIPE_SOURCE } from "../utils/stripeWebhookCore.js";
import { BUNDLES, COMPLETE_PRESS_REF, PARTNER_ID, isHttpUrl, refMatchesKind } from "../utils/bundle.js";

// ── @route POST /api/bundles/double-feature/checkout ───────────────────────────
// ── @route POST /api/bundles/complete-press/checkout ───────────────────────────
// Complete Press = the same steps plus the PluggPress (ServerPress) parent order
// id, an optional SEPARATE Genius artwork (else the article artwork is reused),
// and Stripe Tax on the $15 (pre-tax) price.
// Step 2 of the Double Feature Bundle (see utils/bundle.js). The browser has
// already created the pending ArtistHeat submission (ServerHeat) and passes its
// id + bundle_ref. Here: upload the artwork ONCE (Cloud808, public URL that the
// ArtistHeat submission also uses), save the pending Cry808 submission, and
// create the ONE $10 Checkout Session. Nothing is marked paid here -- only the
// Stripe webhook does that, on both backends.

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
  fileFilter: (req, file, cb) =>
    (file.fieldname === 'image' || file.fieldname === 'genius_image') && file.mimetype.startsWith('image/') && file.mimetype !== 'image/svg+xml'
      ? cb(null, true)
      : cb(new Error('Only image files are allowed'), false),
});

const optionalUrl = (field) => body(field).optional({ values: 'falsy' }).trim().isURL({ protocols: ['http', 'https'], require_protocol: true }).withMessage('Must be a full http(s) link').isLength({ max: 500 });

export const bundleValidators = [
  body("artist_name").trim().notEmpty().withMessage("Artist name is required").isLength({ max: 255 }),
  body("email").trim().isEmail().withMessage("Valid email is required").isLength({ max: 255 }),
  body("title").trim().notEmpty().withMessage("Title is required").isLength({ max: 500 }),
  body("content").trim().isLength({ min: 50, max: 10000 }).withMessage("Tell us a bit more (min 50 characters)"),
  body("genre").optional({ values: 'falsy' }).trim().isLength({ max: 100 }),
  body("instagram_url").optional({ values: 'falsy' }).trim().isLength({ max: 200 }),
  optionalUrl("youtube_url"), optionalUrl("spotify_url"), optionalUrl("soundcloud_url"), optionalUrl("apple_music_url"),
  body("spotify_url").custom((_, { req }) => {
    const b = req.body;
    if (!b.youtube_url && !b.spotify_url && !b.soundcloud_url && !b.apple_music_url) throw new Error("At least one streaming link is required");
    return true;
  }),
  body("bundle_ref").trim().matches(/^(df|cp)_[0-9a-f]{32}$/).withMessage("Invalid bundle reference"),
  body("artistheat_submission_id").trim().matches(PARTNER_ID).withMessage("Invalid ArtistHeat submission"),
];
export const completePressValidators = [
  ...bundleValidators,
  body("bundle_ref").trim().matches(COMPLETE_PRESS_REF).withMessage("Invalid bundle reference"),
  body("pluggpress_order_id").trim().matches(PARTNER_ID).withMessage("Invalid PluggPress order"),
];

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function createBundleCheckoutHandler({ stripe, db, uploadArtwork = uploadImage, bundle = BUNDLES.double_feature, priceId = () => process.env[bundle.priceEnv] }) {
  const RETURN_PATH = bundle.returnPath;
  const isCompletePress = bundle.kind === 'complete_press';
  return async function bundleCheckout(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    // Return URL from the validated Origin only (never from client data).
    const origin = req.headers.origin;
    if (!(SITE_RETURN_PATHS[origin] || []).includes(RETURN_PATH)) {
      return res.status(403).json({ message: "Checkout is not available from this site" });
    }
    const price = priceId();
    if (!price) return res.status(503).json({ message: "Checkout is not configured for this bundle" });

    const b = req.body;
    const bundleRef = b.bundle_ref.trim();
    const partnerId = b.artistheat_submission_id.trim();
    if (!refMatchesKind(bundleRef, bundle)) return res.status(400).json({ message: "Invalid bundle reference" });
    const orderId = isCompletePress ? String(b.pluggpress_order_id).trim() : null;

    let submissionId;
    try {
      let imageUrl = null;
      const file = req.files?.image?.[0] || req.file;
      if (file) {
        imageUrl = await uploadArtwork(file.buffer, 'submissions', { site: 'cry808', filename: file.originalname, contentType: file.mimetype });
        if (!isHttpUrl(imageUrl)) imageUrl = null; // never put a non-URL into Stripe metadata
      }
      // Complete Press: a separate Genius artwork only when the customer gave one
      // (a different song); otherwise the article artwork above is reused.
      let geniusImageUrl = null;
      const gFile = isCompletePress ? req.files?.genius_image?.[0] : null;
      if (gFile) {
        geniusImageUrl = await uploadArtwork(gFile.buffer, 'submissions', { site: 'cry808', filename: gFile.originalname, contentType: gFile.mimetype });
        if (!isHttpUrl(geniusImageUrl)) geniusImageUrl = null;
      }

      let inserted;
      try {
        inserted = await db.query(
          `INSERT INTO music_submissions
             (artist_name, email, title, content, youtube_url, spotify_url, soundcloud_url,
              apple_music_url, instagram_url, genre, image_url,
              submission_type, payment_amount, payment_status, submission_status, bundle_ref, bundle_partner_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'bundle',$12,'pending','pending',$13,$14)
           RETURNING id`,
          [
            b.artist_name.trim(), b.email.trim(), b.title.trim(), b.content.trim(),
            clean(b.youtube_url), clean(b.spotify_url), clean(b.soundcloud_url),
            clean(b.apple_music_url), clean(b.instagram_url), clean(b.genre), imageUrl,
            bundle.shareCents, bundleRef, partnerId,
          ]
        );
      } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: "This bundle was already started. Please submit the form again." });
        throw err;
      }
      submissionId = String(inserted.rows[0].id);

      const metadata = {
        source: STRIPE_SOURCE,
        bundle: bundle.kind,
        bundle_ref: bundleRef,
        submission_id: submissionId,          // Cry808 (this backend)
        artistheat_submission_id: partnerId,  // ServerHeat
        ...(orderId ? { pluggpress_order_id: orderId } : {}), // ServerPress parent order (Complete Press)
        ...(imageUrl ? { image_url: imageUrl } : {}),
        ...(geniusImageUrl ? { genius_image_url: geniusImageUrl } : {}),
      };
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price, quantity: 1 }],
        customer_email: b.email.trim(),
        success_url: `${origin}${RETURN_PATH}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}${RETURN_PATH}?checkout=canceled`,
        metadata,
        // Complete Press: applicable sales tax is added by Stripe Tax on top of
        // the $15 price, in this same checkout (Checkout asks for the address).
        ...(bundle.automaticTax ? { automatic_tax: { enabled: true } } : {}),
        // Same tags on the PaymentIntent so the payment is easy to trace in the
        // Stripe dashboard. No submission_type/email: it can never be replayed
        // through the old /api/submissions/submit flow.
        payment_intent_data: { metadata: { source: STRIPE_SOURCE, bundle: bundle.kind, bundle_ref: bundleRef, ...(orderId ? { pluggpress_order_id: orderId } : {}) } },
      });

      await db.query('UPDATE music_submissions SET stripe_session_id = $1 WHERE id = $2', [session.id, submissionId]);
      res.json({ url: session.url });
    } catch (error) {
      console.error('Error creating bundle checkout:', error.message);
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

const uploads = (fields) => (req, res, next) => upload.fields(fields)(req, res, (err) => {
  if (err) return res.status(400).json({ message: err.message === 'File too large' ? 'Image must be under 5MB' : err.message });
  next();
});

export function createBundlesRouter(deps) {
  const { priceId, completePressPriceId, ...base } = deps;
  const router = express.Router();
  router.post(
    "/double-feature/checkout",
    uploads([{ name: 'image', maxCount: 1 }]),
    bundleValidators,
    createBundleCheckoutHandler({ ...base, bundle: BUNDLES.double_feature, ...(priceId ? { priceId } : {}) })
  );
  router.post(
    "/complete-press/checkout",
    uploads([{ name: 'image', maxCount: 1 }, { name: 'genius_image', maxCount: 1 }]),
    completePressValidators,
    createBundleCheckoutHandler({ ...base, bundle: BUNDLES.complete_press, ...(completePressPriceId ? { priceId: completePressPriceId } : {}) })
  );
  return router;
}

export default createBundlesRouter({ stripe: new Stripe(process.env.STRIPE_SECRET_KEY), db: pool });
