// Verification for POST /api/submissions/submit -- the older on-page
// PaymentElement flow (Cry808 still uses it for Genius submissions): the browser
// confirms a PaymentIntent created by /create-payment-intent, then posts the
// form with that PaymentIntent's ID.
//
// The Stripe account is shared with ServerHeat (ArtistHeat), and before this
// check ANY succeeded PaymentIntent ID on that account -- any amount, any app,
// or one already used -- created a "completed" submission. Now the
// PaymentIntent must be one /create-payment-intent made for this exact
// submission, and each one can be used once.

import { STRIPE_SOURCE } from './stripeWebhookCore.js';

export const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9]{8,64}$/;

/**
 * @returns {string|null} null when acceptable, otherwise a short reason code
 * (logged; never shown with customer data).
 */
export function checkDirectPayment(pi, { submissionType, email, expectedAmount, currency = 'usd' }) {
  if (!pi || pi.object !== 'payment_intent') return 'not_found';
  if (pi.status !== 'succeeded') return 'not_succeeded';
  if (String(pi.currency).toLowerCase() !== currency) return 'wrong_currency';
  const received = pi.amount_received ?? pi.amount;
  if (pi.amount !== expectedAmount || received !== expectedAmount) return 'wrong_amount';

  const md = pi.metadata || {};
  // Tagged by another backend on the shared account (e.g. ServerHeat).
  if (md.source && md.source !== STRIPE_SOURCE) return 'other_source';
  // /create-payment-intent always records the type and e-mail. PaymentIntents
  // created by Stripe Checkout (ours or ArtistHeat's) carry neither, so they
  // can't be replayed through this route.
  if (!md.submission_type || md.submission_type !== submissionType) return 'type_mismatch';
  if (!md.email || String(md.email).trim().toLowerCase() !== String(email).trim().toLowerCase()) return 'email_mismatch';
  return null;
}

/** Fast pre-check (before uploading files): has this PaymentIntent been used? */
export async function paymentAlreadyUsed(db, paymentIntentId) {
  const { rowCount } = await db.query('SELECT 1 FROM music_submissions WHERE payment_id = $1 LIMIT 1', [paymentIntentId]);
  return rowCount > 0;
}

/**
 * Inserts the submission only if no row uses this PaymentIntent yet. A
 * transaction-scoped advisory lock on the PaymentIntent ID serialises
 * concurrent requests (also across serverless instances), so two requests with
 * the same ID can never both insert -- no schema change required.
 * @returns {Promise<{inserted: true, result: any} | {inserted: false}>}
 */
export async function insertOncePerPayment(pool, paymentIntentId, insert) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`server808:direct-payment:${paymentIntentId}`]);
    if (await paymentAlreadyUsed(client, paymentIntentId)) {
      await client.query('ROLLBACK');
      return { inserted: false };
    }
    const result = await insert(client);
    await client.query('COMMIT');
    return { inserted: true, result };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
