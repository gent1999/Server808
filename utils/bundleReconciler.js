// Automatic Double Feature reconciliation (opt-in). When BUNDLE_RECONCILE_MINUTES
// is set (1-1440), the API re-runs scripts/reconcile-bundles.js --apply every N
// minutes: recent bundle Checkout Sessions are re-read from Stripe and anything
// a webhook missed is applied (idempotent -- the conditional UPDATEs make a
// repeat a no-op, and the bundle emails can only go out once).
//
// Never runs while STRIPE_WEBHOOK_MODE is "hold" (the Dell-migration switch):
// HOLD means "apply nothing", and that includes repairs.
// Off by default: unset/0/invalid -> no timer.

export function reconcileIntervalMinutes(raw = process.env.BUNDLE_RECONCILE_MINUTES) {
  const n = Number(String(raw ?? '').trim());
  return Number.isInteger(n) && n >= 1 && n <= 1440 ? n : 0;
}

const CHANGED = new Set(['completed', 'abandoned', 'abandoned_no_checkout']);

/**
 * @param {{ minutes: number, run: () => Promise<Array<{outcome: string}>>, isHeld: () => boolean,
 *           log?: (s: string) => void, setTimer?: typeof setInterval }} opts
 * @returns {{ stop(): void, tick(): Promise<string> }}
 */
export function startBundleReconciler({ minutes, run, isHeld, log = console.log, setTimer = setInterval }) {
  let running = false;
  async function tick() {
    if (isHeld()) return 'held';
    if (running) return 'busy'; // never overlap two passes
    running = true;
    try {
      const results = await run();
      const changed = results.filter((r) => CHANGED.has(r.outcome));
      const problems = results.filter((r) => /^ignored_|MISSING/.test(r.outcome));
      for (const r of [...changed, ...problems]) log(`[bundle-reconcile] ${JSON.stringify(r)}`); // IDs only
      return changed.length ? 'changed' : 'ok';
    } catch (err) {
      log(`[bundle-reconcile] pass failed: ${err.message}`);
      return 'error';
    } finally {
      running = false;
    }
  }
  const timer = setTimer(tick, minutes * 60 * 1000);
  timer.unref?.();
  log(`[bundle-reconcile] automatic reconciliation every ${minutes} min`);
  return { stop: () => clearInterval(timer), tick };
}
