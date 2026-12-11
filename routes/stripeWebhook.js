import pool from "../config/db.js";
import Stripe from "stripe";
import {
  sendOwnerNotification, sendCustomerConfirmation, sendBundleOwnerNotification, sendBundleCustomerConfirmation,
  sendPackageOwnerNotification, sendPackageCustomerConfirmation,
} from "../utils/email.js";
import { processStripeEvent } from "../utils/stripeWebhookCore.js";
import { COMPLETE_PRESS_REF, stripeFeeCents } from "../utils/bundle.js";
import { stripeWebhookMode } from "../utils/stripeWebhookMode.js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Conditional UPDATEs: the WHERE clause re-checks the session match and the
// current status inside the database, so concurrent or repeated deliveries of
// the same event can change the row (and send the emails) at most once.
export function createPgWebhookStore(db) {
  return {
    async find(id) {
      // SELECT * so this works with or without the optional migrations
      // (add-double-feature-bundle.sql, add-custom-packages.sql): a column that
      // doesn't exist yet reads as null, and no bundle/package row can exist then.
      const { rows } = await db.query('SELECT * FROM music_submissions WHERE id = $1', [id]);
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        stripe_session_id: r.stripe_session_id ?? null,
        payment_status: r.payment_status ?? null,
        submission_type: r.submission_type ?? null,
        bundle_ref: r.bundle_ref ?? null,
        package: r.package ?? null,
      };
    },

    async markCompleted(match, data) {
      if (data.finance) return markCompletedWithFinance(db, match, data);
      const { rows } = await db.query(
        `UPDATE music_submissions
           SET payment_status = 'completed',
               payment_amount = $1,
               payment_id = $2,
               stripe_session_id = $3,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = $4
           AND payment_status IS DISTINCT FROM 'completed'
           AND (stripe_session_id = $3 OR ($5::boolean AND stripe_session_id IS NULL))
         RETURNING *`,
        [data.amountTotal, data.paymentIntentId, match.sessionId, match.id, match.allowMissingStoredSession]
      );
      return rows[0] || null;
    },

    async markAbandoned(match) {
      // Only touch it if it's still pending -- never clobber a completed payment.
      const { rowCount } = await db.query(
        `UPDATE music_submissions
           SET payment_status = 'abandoned', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND payment_status = 'pending'
           AND (stripe_session_id = $2 OR ($3::boolean AND stripe_session_id IS NULL))`,
        [match.id, match.sessionId, match.allowMissingStoredSession]
      );
      return rowCount === 1;
    },
  };
}

// Complete Press (utils/bundle.js): the row update and this business's finance
// entry (Cry808 hub, source "pluggpress.com") in ONE statement -- the entry is
// inserted only when the conditional UPDATE changed the row, so retries and
// duplicate deliveries can never add a second one.
const cents = (c) => (Math.round(Number(c) || 0) / 100).toFixed(2);
async function markCompletedWithFinance(db, match, data) {
  const f = data.finance;
  const notes = `${f.bundleName}: Cry808 share $${cents(f.grossCents)} of $${cents(f.totalCents)} (one Stripe payment; Stripe fee split once across the three services; sales tax $${cents(f.taxCents)} collected separately, not revenue). Checkout ${match.sessionId}`;
  const { rows } = await db.query(
    `WITH u AS (
       UPDATE music_submissions
          SET payment_status = 'completed',
              payment_amount = $1,
              payment_id = $2,
              stripe_session_id = $3,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $4
          AND payment_status IS DISTINCT FROM 'completed'
          AND (stripe_session_id = $3 OR ($5::boolean AND stripe_session_id IS NULL))
        RETURNING *
     ), e AS (
       INSERT INTO revenue_entries (date, source_id, article_title, client_name, gross_amount, fee_amount, net_amount,
                                    payment_status, payout_status, notes, site)
       SELECT CURRENT_DATE,
              (SELECT id FROM revenue_sources WHERE site = 'cry808' AND lower(name) = 'pluggpress.com' ORDER BY id LIMIT 1),
              u.title, u.artist_name, $6::numeric, $7::numeric, $6::numeric - $7::numeric, 'paid', 'not_ready', $8, 'cry808'
         FROM u
       RETURNING id
     )
     SELECT u.*, (SELECT id FROM e) AS finance_entry_id FROM u`,
    [data.amountTotal, data.paymentIntentId, match.sessionId, match.id, match.allowMissingStoredSession,
     cents(f.grossCents), cents(f.feeCents), notes]
  );
  return rows[0] || null;
}

export async function notifyCompleted(sub) {
  if (sub.submission_type === 'bundle' && COMPLETE_PRESS_REF.test(String(sub.bundle_ref ?? ''))) {
    // Complete Press: ServerPress (PluggPress) sends the bundle's one customer
    // confirmation and one internal notification -- it holds the Genius part.
    return;
  }
  // Must be awaited, not fire-and-forget -- on Vercel's serverless runtime the
  // function execution can freeze the instant the response is sent.
  if (sub.submission_type === 'bundle') {
    // Double Feature: the ONLY customer confirmation and the ONLY internal
    // notification for the whole bundle (ServerHeat sends none for bundles).
    await Promise.all([
      sendBundleOwnerNotification({ ...sub }).catch(err => console.error('Owner email error:', err.message)),
      sendBundleCustomerConfirmation({ ...sub }).catch(err => console.error('Customer email error:', err.message)),
    ]);
    return;
  }
  if (sub.submission_type === 'custom') {
    // Custom package (e.g. Cry808 Custom 1): one customer confirmation + one
    // internal notification. Runs only when the conditional UPDATE changed the
    // row, so repeated webhook deliveries can never send them twice.
    await Promise.all([
      sendPackageOwnerNotification({ ...sub }).catch(err => console.error('Owner email error:', err.message)),
      sendPackageCustomerConfirmation({ ...sub }).catch(err => console.error('Customer email error:', err.message)),
    ]);
    return;
  }
  await Promise.all([
    sendOwnerNotification({ ...sub }).catch(err => console.error('Owner email error:', err.message)),
    sendCustomerConfirmation({ ...sub }).catch(err => console.error('Customer email error:', err.message)),
  ]);
}

// ── @route POST /api/stripe/webhook ─────────────────────────────────────────────
// Mounted in server.js with express.raw() BEFORE the global express.json()
// parser -- Stripe's signature check needs the exact raw request body, not
// a re-serialized JSON object. This is the ONLY place a submission is ever
// marked "completed"; the client redirect back from Checkout is purely
// cosmetic and never writes payment_status itself.
//
// STRIPE_WEBHOOK_MODE (utils/stripeWebhookMode.js): "live" (default) applies
// events; "hold" still verifies the signature but only acknowledges valid
// events -- no database writes, no emails -- while the Dell runs alongside the
// old backend during migration.
export function createStripeWebhookHandler({ constructEvent, store, notifyCompleted: notify, feeCents = (session) => stripeFeeCents(stripe, session), getMode = () => stripeWebhookMode() }) {
  return async function stripeWebhookHandler(req, res) {
    let event;
    try {
      event = constructEvent(req.body, req.headers['stripe-signature']);
    } catch (err) {
      console.error('Stripe webhook signature verification failed:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (getMode() === 'hold') {
      // IDs only -- no customer data in logs. Reconciled from the Stripe API at cutover.
      console.warn(`Stripe webhook ${event.id} (${event.type}) HELD: not applied (STRIPE_WEBHOOK_MODE=hold)`);
      return res.json({ received: true, held: true });
    }

    try {
      const outcome = await processStripeEvent(event, { store, notifyCompleted: notify, feeCents });
      if (outcome.startsWith('ignored_') && outcome !== 'ignored_event_type') {
        // IDs only -- no customer data in logs.
        console.warn(`Stripe webhook ${event.id} (${event.type}) acknowledged without changes: ${outcome}`);
      }
      res.json({ received: true });
    } catch (error) {
      // Database errors: 500 so Stripe retries later (the conditional updates
      // make the retry safe).
      console.error('Error handling Stripe webhook:', error.message);
      res.status(500).json({ message: 'Webhook handler error' });
    }
  };
}

const handleStripeWebhook = createStripeWebhookHandler({
  constructEvent: (rawBody, signature) =>
    stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET),
  store: createPgWebhookStore(pool),
  notifyCompleted,
});

export default handleStripeWebhook;
