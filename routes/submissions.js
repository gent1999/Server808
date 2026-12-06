import express from "express";
import { body, validationResult } from "express-validator";
import pool from "../config/db.js";
import Stripe from "stripe";
import multer from "multer";
import { sendOwnerNotification, sendCustomerConfirmation } from "../utils/email.js";
import { uploadImage } from "../utils/storage.js";
import { SITE_RETURN_PATHS } from "../config/siteOrigins.js";
import { STRIPE_SOURCE } from "../utils/stripeWebhookCore.js";
import { PAYMENT_INTENT_ID, checkDirectPayment, paymentAlreadyUsed, insertOncePerPayment } from "../utils/directPayment.js";

const router = express.Router();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// ── Multer ─────────────────────────────────────────────────────────────────────
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'image' && file.mimetype.startsWith('image/')) return cb(null, true);
    if (file.fieldname === 'document') {
      const allowed = [
        'text/plain','application/pdf','application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ];
      return allowed.includes(file.mimetype) ? cb(null, true) : cb(new Error('Only txt, doc, docx, pdf allowed'), false);
    }
    cb(new Error('Invalid file type'), false);
  },
});

const UPLOAD_FIELDS = upload.fields([
  { name: 'image',    maxCount: 1 },
  { name: 'document', maxCount: 1 },
]);

// ── Pricing ────────────────────────────────────────────────────────────────────
const PAID_TYPES = ['regular', 'priority', 'featured', 'genius'];

function getAmount(type) {
  if (type === 'featured') return 700;  // legacy $7
  return 500;                           // regular / priority / genius → $5
}

function getPriceId(type) {
  if (type === 'genius') return process.env.STRIPE_PRICE_ID_GENIUS;
  return process.env.STRIPE_PRICE_ID_PRIORITY;
}

// ── Safe INSERT: tries new schema, falls back to old schema on any constraint error ──
// This lets the endpoint work before the migration is run, and fully after.
// `db` is the shared pool, or a client inside a transaction (the direct
// paid-submission route) -- then attempt 1 runs under a SAVEPOINT so a schema
// fallback doesn't abort the surrounding transaction.
async function safeInsert(fields, db = pool) {
  const inTransaction = db !== pool;
  const {
    artist_name, email, title, content,
    youtube_url, spotify_url, soundcloud_url,
    apple_music_url, instagram_url, genre,
    image_url, document_url,
    genius_song_url, genius_lyrics,
    submission_type, payment_amount, payment_id, payment_status,
  } = fields;

  // ── Attempt 1: full new-schema INSERT ────────────────────────────────────────
  try {
    if (inTransaction) await db.query('SAVEPOINT safe_insert_new_schema');
    const result = await db.query(
      `INSERT INTO music_submissions
         (artist_name, email, title, content,
          youtube_url, spotify_url, soundcloud_url,
          apple_music_url, instagram_url, genre,
          image_url, document_url, genius_song_url, genius_lyrics,
          submission_type, payment_amount, payment_id, payment_status, submission_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'pending')
       RETURNING id, artist_name, email, title, submission_type, created_at`,
      [
        artist_name, email, title||null, content||null,
        youtube_url||null, spotify_url||null, soundcloud_url||null,
        apple_music_url||null, instagram_url||null, genre||null,
        image_url||null, document_url||null, genius_song_url||null, genius_lyrics||null,
        submission_type, payment_amount, payment_id||null, payment_status,
      ]
    );
    if (inTransaction) await db.query('RELEASE SAVEPOINT safe_insert_new_schema');
    return result;
  } catch (err) {
    // 42703 = undefined column  |  23514 = check constraint  |  23502 = not_null_violation
    if (!['42703','23514','23502'].includes(err.code)) throw err;
    if (inTransaction) await db.query('ROLLBACK TO SAVEPOINT safe_insert_new_schema');

    console.warn(`[submissions] Pre-migration fallback (${err.code}). Run: node run-migration.js add-submission-fields.sql`);
  }

  // ── Attempt 2: original schema only (pre-migration) ──────────────────────────
  // Normalize submission_type to what the old CHECK constraint accepts
  const legacyType = ['regular','featured'].includes(submission_type) ? submission_type : 'regular';
  // payment_id is NOT NULL in the old schema — use a sentinel for free subs
  const legacyPaymentId = payment_id || `FREE-${Date.now()}`;

  return await db.query(
    `INSERT INTO music_submissions
       (artist_name, email, title, content,
        youtube_url, spotify_url, soundcloud_url,
        image_url, document_url,
        submission_type, payment_amount, payment_id, payment_status, submission_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending')
     RETURNING id, artist_name, email, title, submission_type, created_at`,
    [
      artist_name, email, title||null, content||null,
      youtube_url||null, spotify_url||null, soundcloud_url||null,
      image_url||null, document_url||null,
      legacyType, payment_amount, legacyPaymentId, payment_status,
    ]
  );
}

// ── @route POST /api/submissions/create-payment-intent ─────────────────────────
router.post(
  "/create-payment-intent",
  [
    body("artist_name").trim().notEmpty().withMessage("Artist name is required"),
    body("email").isEmail().withMessage("Valid email is required"),
    body("content").trim().notEmpty().withMessage("Content/description is required"),
    body("submission_type").isIn(PAID_TYPES).withMessage("Invalid submission type"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    try {
      const { submission_type, email, artist_name } = req.body;
      const paymentIntent = await stripe.paymentIntents.create({
        amount: getAmount(submission_type),
        currency: "usd",
        automatic_payment_methods: { enabled: true },
        receipt_email: email,
        // source lets /submit (and the webhook) tell our PaymentIntents apart
        // from ServerHeat's on the shared Stripe account.
        metadata: { artist_name, email, submission_type, source: STRIPE_SOURCE },
      });
      res.json({ clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id });
    } catch (error) {
      console.error('Error creating payment intent:', error.message);
      res.status(500).json({ message: "Failed to create payment intent" });
    }
  }
);

// ── @route POST /api/submissions/create-checkout-session ───────────────────────
// Stripe Checkout (hosted page) flow. The submission is saved as "pending"
// immediately -- before the browser ever leaves the site -- so the artist's
// info and cover art are never lost even if they abandon checkout. Only the
// Stripe webhook (routes/stripeWebhook.js) is allowed to flip it to
// "completed"; this endpoint never trusts the client's return redirect.
router.post(
  "/create-checkout-session",
  UPLOAD_FIELDS,
  [
    body("artist_name").trim().notEmpty().withMessage("Artist name is required"),
    body("email").isEmail().withMessage("Valid email is required"),
    body("title").trim().notEmpty().withMessage("Title is required"),
    body("content").trim().notEmpty().withMessage("Description is required"),
    body("submission_type").isIn(PAID_TYPES).withMessage("Invalid submission type"),
    body("genius_song_url").if(body("submission_type").equals("genius")).trim().notEmpty().withMessage("Song/artist URL is required"),
    body("genius_lyrics").if(body("submission_type").equals("genius")).trim().isLength({ min: 100 }).withMessage("Lyrics must be at least 100 characters"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const {
      artist_name, email, title, content,
      youtube_url, spotify_url, soundcloud_url,
      apple_music_url, instagram_url, genre,
      submission_type, genius_song_url, genius_lyrics,
      return_path,
    } = req.body;

    // The Checkout return URL is built from the caller's own Origin header,
    // validated against a known allowlist -- never from client-submitted
    // data, which would otherwise be an open-redirect vector. A caller with
    // more than one paid flow on the same origin can request a specific
    // allowed path via `return_path`; anything else falls back to the
    // origin's default (first) path.
    const allowedPaths = SITE_RETURN_PATHS[req.headers.origin];
    if (!allowedPaths) {
      return res.status(403).json({ message: "Checkout is not available from this site" });
    }
    const returnPath = allowedPaths.includes(return_path) ? return_path : allowedPaths[0];

    const priceId = getPriceId(submission_type);
    if (!priceId) {
      return res.status(503).json({ message: "Checkout is not configured for this submission type" });
    }

    try {
      let imageUrl = null;
      if (req.files?.image?.[0]) {
        imageUrl = await uploadImage(req.files.image[0].buffer, 'submissions', {
          site: 'cry808',
          filename: req.files.image[0].originalname,
          contentType: req.files.image[0].mimetype,
        });
      }

      const inserted = await safeInsert({
        artist_name, email, title, content,
        youtube_url, spotify_url, soundcloud_url,
        apple_music_url, instagram_url, genre,
        image_url: imageUrl, document_url: null,
        genius_song_url: genius_song_url || null, genius_lyrics: genius_lyrics || null,
        submission_type, payment_amount: getAmount(submission_type),
        payment_id: null, payment_status: 'pending',
      });

      const submissionId = inserted.rows[0].id;
      const origin = req.headers.origin;

      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price: priceId, quantity: 1 }],
        customer_email: email,
        success_url: `${origin}${returnPath}?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${origin}${returnPath}?checkout=canceled`,
        // `source` lets the shared Stripe account's other backend (ServerHeat)
        // recognise -- and ignore -- this session's webhook events.
        metadata: { submission_id: String(submissionId), submission_type, source: STRIPE_SOURCE },
      });

      await pool.query('UPDATE music_submissions SET stripe_session_id = $1 WHERE id = $2', [session.id, submissionId]);

      res.json({ url: session.url });
    } catch (error) {
      console.error('Error creating checkout session:', error.message);
      res.status(500).json({ message: "Failed to start checkout" });
    }
  }
);

// ── @route POST /api/submissions/free-submit ──────────────────────────────────
router.post(
  "/free-submit",
  UPLOAD_FIELDS,
  [
    body("artist_name").trim().notEmpty().withMessage("Artist name is required"),
    body("email").isEmail().withMessage("Valid email is required"),
    body("title").trim().notEmpty().withMessage("Title is required"),
    body("content").trim().notEmpty().withMessage("Description is required"),
  ],
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const {
      artist_name, email, title, content,
      youtube_url, spotify_url, soundcloud_url,
      apple_music_url, instagram_url, genre,
    } = req.body;

    try {
      let imageUrl = null;
      if (req.files?.image?.[0]) {
        imageUrl = await uploadImage(req.files.image[0].buffer, 'submissions', {
          site: 'cry808',
          filename: req.files.image[0].originalname,
          contentType: req.files.image[0].mimetype,
        });
      }

      const result = await safeInsert({
        artist_name, email, title, content,
        youtube_url, spotify_url, soundcloud_url,
        apple_music_url, instagram_url, genre,
        image_url: imageUrl, document_url: null,
        genius_song_url: null, genius_lyrics: null,
        submission_type: 'free', payment_amount: 0,
        payment_id: null, payment_status: 'free',
      });

      sendOwnerNotification({
        artist_name, email, title,
        submission_type: 'free', payment_amount: 0, content,
        youtube_url, spotify_url, soundcloud_url,
        apple_music_url, instagram_url, genre,
        image_url: imageUrl,
      }).catch(err => console.error('Owner email error:', err));

      sendCustomerConfirmation({
        artist_name, email,
        submission_type: 'free', payment_amount: 0,
      }).catch(err => console.error('Customer email error:', err));

      res.status(201).json({
        message: "Free submission received! We'll review your music and get back to you.",
        submission: result.rows[0],
      });
    } catch (error) {
      console.error('Error saving free submission:', error.message, error.code);
      res.status(500).json({ message: "Failed to save submission: " + error.message });
    }
  }
);

// ── @route POST /api/submissions/submit (paid) ────────────────────────────────
// The on-page PaymentElement flow (Cry808 Genius submissions). The
// PaymentIntent must be one /create-payment-intent made for this submission
// type, amount and e-mail, and each PaymentIntent creates at most one
// submission -- see utils/directPayment.js.
export function createDirectSubmitHandler({
  retrievePaymentIntent,
  db,
  upload = uploadImage,
  insert = safeInsert,
  notifyOwner = sendOwnerNotification,
  notifyCustomer = sendCustomerConfirmation,
  amountFor = getAmount,
}) {
  return async function directSubmit(req, res) {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ errors: errors.array() });

    const {
      artist_name, email, title, content,
      youtube_url, spotify_url, soundcloud_url,
      apple_music_url, instagram_url, genre,
      payment_id, submission_type,
      genius_song_url, genius_lyrics,
    } = req.body;

    const unverified = () => res.status(400).json({ message: "Payment could not be verified for this submission." });
    if (!PAYMENT_INTENT_ID.test(String(payment_id))) return unverified();

    try {
      let paymentIntent;
      try {
        paymentIntent = await retrievePaymentIntent(payment_id);
      } catch (err) {
        if (err?.type === 'StripeInvalidRequestError') {
          console.warn(`[submissions] direct payment ${payment_id} rejected: not_found`);
          return unverified();
        }
        throw err;
      }
      // Unchanged response for the common "not paid yet" case.
      if (paymentIntent?.object === 'payment_intent' && paymentIntent.status !== 'succeeded') {
        return res.status(400).json({ message: "Payment not completed" });
      }
      const reason = checkDirectPayment(paymentIntent, {
        submissionType: submission_type,
        email,
        expectedAmount: amountFor(submission_type),
      });
      if (reason) {
        console.warn(`[submissions] direct payment ${payment_id} rejected: ${reason}`); // IDs only
        return unverified();
      }

      const alreadyUsed = () => res.status(409).json({ message: "This payment has already been used for a submission." });
      // Cheap check first, so a replay doesn't upload files for nothing.
      if (await paymentAlreadyUsed(db, payment_id)) return alreadyUsed();

      let imageUrl = null;
      if (req.files?.image?.[0]) {
        imageUrl = await upload(req.files.image[0].buffer, 'submissions', {
          site: 'cry808',
          filename: req.files.image[0].originalname,
          contentType: req.files.image[0].mimetype,
        });
      }

      let documentUrl = null;
      if (req.files?.document?.[0]) {
        documentUrl = await upload(req.files.document[0].buffer, 'submissions', {
          site: 'cry808',
          filename: req.files.document[0].originalname,
          contentType: req.files.document[0].mimetype,
        });
      }

      // Authoritative once-only insert (advisory lock + re-check in one transaction).
      const claimed = await insertOncePerPayment(db, payment_id, (client) => insert({
        artist_name, email, title, content: content||null,
        youtube_url, spotify_url, soundcloud_url,
        apple_music_url, instagram_url, genre,
        image_url: imageUrl, document_url: documentUrl,
        genius_song_url: genius_song_url||null, genius_lyrics: genius_lyrics||null,
        submission_type, payment_amount: paymentIntent.amount,
        payment_id, payment_status: 'completed',
      }, client));
      if (!claimed.inserted) return alreadyUsed();
      const result = claimed.result;

      notifyOwner({
        artist_name, email, title, submission_type,
        payment_amount: paymentIntent.amount, content,
        youtube_url, spotify_url, soundcloud_url,
        apple_music_url, instagram_url, genre,
        image_url: imageUrl, document_url: documentUrl,
        genius_song_url, genius_lyrics,
      }).catch(err => console.error('Owner email error:', err));

      notifyCustomer({
        artist_name, email, submission_type,
        payment_amount: paymentIntent.amount,
      }).catch(err => console.error('Customer email error:', err));

      res.status(201).json({
        message: "Submission received! We'll review it and get back to you soon.",
        submission: result.rows[0],
      });
    } catch (error) {
      console.error('Error saving paid submission:', error.message, error.code);
      res.status(500).json({ message: "Failed to save submission: " + error.message });
    }
  };
}

router.post(
  "/submit",
  UPLOAD_FIELDS,
  [
    body("artist_name").trim().notEmpty().withMessage("Artist name is required"),
    body("email").isEmail().withMessage("Valid email is required"),
    body("title").trim().notEmpty().withMessage("Title is required"),
    body("payment_id").trim().notEmpty().withMessage("Payment ID is required"),
    body("submission_type").isIn(PAID_TYPES).withMessage("Invalid submission type"),
  ],
  createDirectSubmitHandler({
    retrievePaymentIntent: (id) => stripe.paymentIntents.retrieve(id),
    db: pool,
  })
);

// ── @route GET /api/submissions ───────────────────────────────────────────────
router.get("/", async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM music_submissions ORDER BY created_at DESC');
    res.json({ submissions: result.rows, count: result.rows.length });
  } catch (error) {
    console.error('Error fetching submissions:', error.message);
    res.status(500).json({ message: "Server error" });
  }
});

// ── @route POST /api/submissions/:id/publish ──────────────────────────────────
router.post("/:id/publish", async (req, res) => {
  const { id } = req.params;
  try {
    const { rows } = await pool.query('SELECT * FROM music_submissions WHERE id = $1', [id]);
    if (!rows.length) return res.status(404).json({ message: "Submission not found" });
    const sub = rows[0];
    if (sub.submission_status === 'approved') return res.status(400).json({ message: "Already published" });
    // Custom packages (e.g. Cry808 Custom 1) are written, featured and promoted
    // manually; their form text is notes for the team, not an article body.
    if (sub.submission_type === 'custom') return res.status(400).json({ message: "Custom package orders are published manually. Use \"Mark completed\" when done." });

    const article = await pool.query(
      `INSERT INTO articles (title, author, content, image_url, youtube_url, spotify_url, soundcloud_url, category, is_featured, site)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'article',$8,'cry808')
       RETURNING id, title, author, created_at`,
      [
        sub.title, sub.artist_name,
        sub.content || 'Content provided via submission.',
        sub.image_url, sub.youtube_url, sub.spotify_url, sub.soundcloud_url,
        sub.submission_type === 'featured',
      ]
    );

    await pool.query(
      'UPDATE music_submissions SET submission_status=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2',
      ['approved', id]
    );

    res.json({ message: "Article published successfully", article: article.rows[0] });
  } catch (error) {
    console.error('Error publishing submission:', error.message);
    res.status(500).json({ message: "Failed to publish article" });
  }
});

// ── @route PUT /api/submissions/:id/status ────────────────────────────────────
router.put("/:id/status", async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!['pending','approved','rejected'].includes(status))
    return res.status(400).json({ message: "Invalid status" });

  try {
    const result = await pool.query(
      'UPDATE music_submissions SET submission_status=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2 RETURNING *',
      [status, id]
    );
    if (!result.rows.length) return res.status(404).json({ message: "Submission not found" });
    res.json({ message: "Status updated", submission: result.rows[0] });
  } catch (error) {
    console.error('Error updating status:', error.message);
    res.status(500).json({ message: "Failed to update status" });
  }
});

export default router;
