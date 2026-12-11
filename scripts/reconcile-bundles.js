// Bundle reconciliation (Cry808 side; Double Feature + Complete Press). Mirrors ServerHeat's
// src/scripts/reconcileBundles.ts.
//
// Re-reads recent bundle Checkout Sessions FROM STRIPE (so the data is
// authentic) and runs each one through the exact webhook logic. Use it when
// one backend missed or failed a webhook: every step is idempotent, so a
// session that was already applied just reports "duplicate".
//
//   node scripts/reconcile-bundles.js              # report only (default)
//   node scripts/reconcile-bundles.js --apply      # apply missing updates (+ the one set of emails)
//   node scripts/reconcile-bundles.js --days 30    # look back further (default 14)
//
// Also reports bundle rows stuck in 'pending' with no Checkout Session (the
// browser never reached Stripe); --apply marks those older than 24 h abandoned.
// Prints IDs and statuses only -- never customer data or secrets.
import Stripe from "stripe";
import pool from "../config/db.js";
import { processStripeEvent, STRIPE_SOURCE } from "../utils/stripeWebhookCore.js";
import { createPgWebhookStore, notifyCompleted } from "../routes/stripeWebhook.js";
import { bundleByKind, stripeFeeCents } from "../utils/bundle.js";
import { stripeWebhookMode } from "../utils/stripeWebhookMode.js";

export async function reconcileBundles({ stripe, db, apply = false, days = 14, notify = notifyCompleted, log = console.log }) {
  if (apply && stripeWebhookMode() === 'hold') throw new Error('STRIPE_WEBHOOK_MODE is hold: not applying anything (report mode still works)');
  const store = createPgWebhookStore(db);
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const results = [];

  for await (const session of stripe.checkout.sessions.list({ created: { gte: since }, limit: 100 })) {
    const md = session.metadata || {};
    if (!bundleByKind(md.bundle) || md.source !== STRIPE_SOURCE) continue;
    if (session.status === 'open') { results.push({ session: session.id, outcome: 'still_open' }); continue; }
    const type = session.status === 'complete' ? 'checkout.session.completed' : 'checkout.session.expired';
    const row = await store.find(String(md.submission_id)).catch(() => null);
    let outcome;
    if (apply) {
      outcome = await processStripeEvent({ id: `reconcile_${session.id}`, type, data: { object: session } }, { store, notifyCompleted: notify, feeCents: (s) => stripeFeeCents(stripe, s) });
    } else {
      const want = type === 'checkout.session.completed' ? 'completed' : 'abandoned';
      outcome = !row ? 'MISSING_ROW' : row.payment_status === want || (want === 'abandoned' && row.payment_status === 'completed') ? 'in_sync' : `WOULD_UPDATE ${row.payment_status} -> ${want}`;
    }
    results.push({ session: session.id, bundle: md.bundle_ref, cry808: md.submission_id, artistheat: md.artistheat_submission_id, stripe: session.status, outcome });
  }

  const { rows: stale } = await db.query(
    `SELECT id FROM music_submissions
      WHERE submission_type = 'bundle' AND payment_status = 'pending' AND stripe_session_id IS NULL
        AND created_at < NOW() - INTERVAL '24 hours'`
  );
  for (const r of stale) {
    if (apply) {
      await db.query(
        "UPDATE music_submissions SET payment_status = 'abandoned', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND payment_status = 'pending' AND stripe_session_id IS NULL",
        [r.id]
      );
    }
    results.push({ cry808: String(r.id), outcome: apply ? 'abandoned_no_checkout' : 'WOULD_ABANDON (no checkout, >24h)' });
  }

  for (const r of results) log(JSON.stringify(r));
  log(`${results.length} bundle item(s) checked (${apply ? 'APPLIED' : 'report only; use --apply to fix'})`);
  return results;
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isMain) {
  const args = process.argv.slice(2);
  const daysArg = args.indexOf('--days');
  const days = daysArg >= 0 ? Number(args[daysArg + 1]) : 14;
  reconcileBundles({ stripe: new Stripe(process.env.STRIPE_SECRET_KEY), db: pool, apply: args.includes('--apply'), days: Number.isFinite(days) && days > 0 ? days : 14 })
    .then(() => pool.end())
    .catch((err) => { console.error('reconcile failed:', err.message); pool.end().finally(() => process.exit(1)); });
}
