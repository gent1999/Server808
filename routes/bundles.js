import express from "express";
import { body, validationResult } from "express-validator";
import multer from "multer";
import Stripe from "stripe";
import pool from "../config/db.js";
import { uploadImage } from "../utils/storage.js";
import { SITE_RETURN_PATHS } from "../config/siteOrigins.js";
import { STRIPE_SOURCE } from "../utils/stripeWebhookCore.js";
import { BUNDLE_KIND, BUNDLE_REF, BUNDLE_RETURN_PATH, BUNDLE_SHARE_CENTS, PARTNER_ID, isHttpUrl } from "../utils/bundle.js";

// ── @route POST /api/bundles/double-feature/checkout ───────────────────────────
// Step 2 of the Double Feature Bundle (see utils/bundle.js). The browser has
// already created the pending ArtistHeat submission (ServerHeat) and passes its
// id + bundle_ref. Here: upload the artwork ONCE (Cloud808, public URL that the
// ArtistHeat submission also uses), save the pending Cry808 submission, and
// create the ONE $10 Checkout Session. Nothing is marked paid here -- only the
// Stripe webhook does that, on both backends.

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    file.fieldname === 'image' && file.mimetype.startsWith('image/') && file.mimetype !== 'image/svg+xml'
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
  body("bundle_ref").trim().matches(BUNDLE_REF).withMessage("Invalid bundle reference"),
  body("artistheat_submission_id").trim().matches(PARTNER_ID).withMessage("Invalid ArtistHeat submission"),
];

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function createBundleCheckoutHandler({ stripe, db, uploadArtwork = uploadImage, priceId = () => process.env.STRIPE_PRICE_ID_DOUBLE_FEATURE }) {
  return async function bundleCheckout(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    // Return URL from the validated Origin only (never from client data).
    const origin = req.headers.origin;
    if (!(SITE_RETURN_PATHS[origin] || []).includes(BUNDLE_RETURN_PATH)) {
      return res.status(403).json({ message: "Checkout is not available from this site" });
    }
    const price = priceId();
    if (!price) return res.status(503).json({ message: "Checkout is not configured for this bundle" });

    const b = req.body;
    const bundleRef = b.bundle_ref.trim();
    const partnerId = b.artistheat_submission_id.trim();

    let submissionId;
    try {
      let imageUrl = null;
      const file = req.files?.image?.[0] || req.file;
      if (file) {
        imageUrl = await uploadArtwork(file.buffer, 'submissions', { site: 'cry808', filename: file.originalname, contentType: file.mimetype });
        if (!isHttpUrl(imageUrl)) imageUrl = null; // never put a non-URL into Stripe metadata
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
            BUNDLE_SHARE_CENTS, bundleRef, partnerId,
          ]
        );
      } catch (err) {
        if (err.code === '23505') return res.status(409).json({ message: "This bundle was already started. Please submit the form again." });
        throw err;
      }
      submissionId = String(inserted.rows[0].id);

      const metadata = {
        source: STRIPE_SOURCE,
        bundle: BUNDLE_KIND,
        bundle_ref: bundleRef,
        submission_id: submissionId,          // Cry808 (this backend)
        artistheat_submission_id: partnerId,  // ServerHeat
        ...(imageUrl ? { image_url: imageUrl } : {}),
      };
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price, quantity: 1 }],
        customer_email: b.email.trim(),
        success_url: `${origin}${BUNDLE_RETURN_PATH}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}${BUNDLE_RETURN_PATH}?checkout=canceled`,
        metadata,
        // Same tags on the PaymentIntent so the payment is easy to trace in the
        // Stripe dashboard. No submission_type/email: it can never be replayed
        // through the old /api/submissions/submit flow.
        payment_intent_data: { metadata: { source: STRIPE_SOURCE, bundle: BUNDLE_KIND, bundle_ref: bundleRef } },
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

export function createBundlesRouter(deps) {
  const router = express.Router();
  router.post(
    "/double-feature/checkout",
    (req, res, next) => upload.fields([{ name: 'image', maxCount: 1 }])(req, res, (err) => {
      if (err) return res.status(400).json({ message: err.message === 'File too large' ? 'Image must be under 5MB' : err.message });
      next();
    }),
    bundleValidators,
    createBundleCheckoutHandler(deps)
  );
  return router;
}

export default createBundlesRouter({ stripe: new Stripe(process.env.STRIPE_SECRET_KEY), db: pool });
