// STRIPE_WEBHOOK_MODE controls whether verified Stripe events are applied.
//
//   live (default, and when unset -- the current Vercel behaviour)
//        events are processed normally.
//   hold signatures are still verified (anything unsigned/forged gets 400), but
//        valid events are only acknowledged (200, {"held": true}) and logged
//        by ID -- no database writes, no emails. Used while the Dell runs in
//        parallel with the old backend, so the same Stripe event is never
//        applied (and emailed) by both. Payments that arrive during HOLD are
//        reconciled from the Stripe API at cutover.
//
// Any other value fails CLOSED to "hold" (logged), never to "live".

export const WEBHOOK_MODES = ['live', 'hold'];

export function stripeWebhookMode(raw = process.env.STRIPE_WEBHOOK_MODE) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'live') return 'live';
  if (v === 'hold') return 'hold';
  console.error('STRIPE_WEBHOOK_MODE has an unknown value; webhook is in HOLD (no events applied)');
  return 'hold';
}
