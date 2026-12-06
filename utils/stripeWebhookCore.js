// Server808 shares one Stripe account with ServerHeat (ArtistHeat; also used
// by PluggPress's /submit-artistheat page). Stripe delivers every subscribed
// event in the account to EVERY webhook endpoint, and both backends number
// their submissions 1, 2, 3... in separate databases -- so an event is only
// allowed to touch a submission when it provably belongs to it:
//   1. metadata.source, when present, must be ours (sessions created before
//      the tag existed have none and fall through to rule 2);
//   2. the event's Checkout Session ID must equal the stripe_session_id we
//      stored when we created that session.
// Anything else is acknowledged with 200 (so Stripe stops retrying) and
// changes nothing. Mirrors ServerHeat's src/lib/stripeWebhookCore.ts.
//
// Double Feature Bundle sessions (metadata.bundle, see utils/bundle.js) are
// created by THIS backend, so they follow the same two rules plus: the stored
// row must be a 'bundle' submission with the same bundle_ref, and a completed
// payment must be exactly the bundle price (amount, currency, status 'paid').
// The row records its $5 share, not the $10 total.
//
// Custom package sessions (metadata.package, see utils/packages.js), e.g.
// Cry808 Custom 1, are also created by THIS backend: the stored row must be a
// 'custom' submission for the same package, and a completed payment must be
// exactly that package's price (amount, currency, status 'paid').
import { BUNDLE_KIND, BUNDLE_REF, BUNDLE_SHARE_CENTS, checkBundlePayment } from './bundle.js';
import { ORDER_REF, PACKAGE_SUBMISSION_TYPE, checkPackagePayment, packageByKey } from './packages.js';

export const STRIPE_SOURCE = 'server808';

const PAID_STATUSES = new Set(['paid', 'no_payment_required']);

/**
 * @param {object} event  verified Stripe event
 * @param {{ store: { find(id: string): Promise<{id: string, stripe_session_id: string|null, payment_status: string|null,
 *                                               submission_type?: string|null, bundle_ref?: string|null,
 *                                               package?: string|null}|null>,
 *                    markCompleted(match: {id: string, sessionId: string, allowMissingStoredSession: boolean},
 *                                  data: {amountTotal: number, paymentIntentId: string|null}): Promise<object|null>,
 *                    markAbandoned(match: object): Promise<boolean> },
 *           notifyCompleted(row: object): Promise<void> }} deps
 * @returns {Promise<string>} outcome
 */
export async function processStripeEvent(event, deps) {
  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.expired') {
    return 'ignored_event_type';
  }
  const session = event.data.object;
  const source = session.metadata?.source;
  if (source && source !== STRIPE_SOURCE) return 'ignored_other_source';

  const rawId = session.metadata?.submission_id;
  if (!rawId || !/^\d{1,15}$/.test(String(rawId))) return 'ignored_no_submission_id';
  const id = String(rawId);

  const stored = await deps.store.find(id);
  if (!stored) return 'ignored_unknown_submission';

  // A bundle session may only touch the bundle row it was created for, and a
  // bundle row may only be touched by its own bundle session.
  const bundle = session.metadata?.bundle;
  const isBundle = bundle !== undefined && bundle !== null && bundle !== '';
  if (isBundle || stored.submission_type === 'bundle') {
    if (bundle !== BUNDLE_KIND || source !== STRIPE_SOURCE || stored.submission_type !== 'bundle') return 'ignored_bundle_mismatch';
    const ref = session.metadata?.bundle_ref;
    if (!BUNDLE_REF.test(String(ref ?? '')) || stored.bundle_ref !== ref) return 'ignored_bundle_mismatch';
  }

  // Same rule for custom packages: a package session may only touch the row
  // created for that package, and a package row only its own package session.
  const packageKey = session.metadata?.package;
  const isPackage = packageKey !== undefined && packageKey !== null && packageKey !== '';
  const pkg = isPackage ? packageByKey(packageKey) : null;
  if (isPackage || stored.submission_type === PACKAGE_SUBMISSION_TYPE) {
    if (!pkg || isBundle || source !== STRIPE_SOURCE || stored.submission_type !== PACKAGE_SUBMISSION_TYPE || stored.package !== pkg.key
        || !ORDER_REF.test(String(session.metadata?.order_ref ?? '')) || stored.bundle_ref !== session.metadata.order_ref) {
      return 'ignored_package_mismatch';
    }
  }

  const allowMissingStoredSession = stored.stripe_session_id == null && source === STRIPE_SOURCE;
  if (stored.stripe_session_id !== session.id && !allowMissingStoredSession) return 'ignored_session_mismatch';
  const match = { id, sessionId: session.id, allowMissingStoredSession };

  if (event.type === 'checkout.session.expired') {
    return (await deps.store.markAbandoned(match)) ? 'abandoned' : 'not_pending';
  }

  // checkout.session.completed
  if (!PAID_STATUSES.has(session.payment_status)) return 'ignored_unpaid';
  if (isBundle) {
    const reason = checkBundlePayment(session);
    if (reason) return reason;
  }
  if (pkg) {
    const reason = checkPackagePayment(session, pkg);
    if (reason) return reason;
  }
  if (stored.payment_status === 'completed') return 'duplicate';
  const row = await deps.store.markCompleted(match, {
    amountTotal: isBundle ? BUNDLE_SHARE_CENTS : pkg ? pkg.amountCents : (session.amount_total ?? 0),
    paymentIntentId: typeof session.payment_intent === 'string' ? session.payment_intent : null,
  });
  // null = another delivery of the same event got there first (concurrent retry).
  if (!row) return 'duplicate';
  await deps.notifyCompleted(row);
  return 'completed';
}
