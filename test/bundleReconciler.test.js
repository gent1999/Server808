// Automatic bundle reconciliation (Server808): timer rules only, no network/DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileIntervalMinutes, startBundleReconciler } from '../utils/bundleReconciler.js';

const fakeTimer = () => { const t = { fn: null, ms: 0, unref() {} }; return { t, setTimer: (fn, ms) => Object.assign(t, { fn, ms }) }; };

test('off unless BUNDLE_RECONCILE_MINUTES is a sane whole number', () => {
  for (const v of [undefined, '', '0', '-5', 'abc', '1.5', '99999']) assert.equal(reconcileIntervalMinutes(v), 0, String(v));
  assert.equal(reconcileIntervalMinutes('15'), 15);
  assert.equal(reconcileIntervalMinutes(' 5 '), 5);
});

test('runs every N minutes; logs only changes and problems (IDs only)', async () => {
  const { t, setTimer } = fakeTimer(); const logs = [];
  const r = startBundleReconciler({ minutes: 15, setTimer, isHeld: () => false, log: (s) => logs.push(s),
    run: async () => [{ session: 'cs_1', outcome: 'duplicate' }, { session: 'cs_2', outcome: 'completed' }, { session: 'cs_3', outcome: 'ignored_wrong_amount' }] });
  assert.equal(t.ms, 15 * 60 * 1000);
  assert.equal(await r.tick(), 'changed');
  assert.equal(logs.filter((l) => l.includes('cs_2')).length, 1);
  assert.equal(logs.filter((l) => l.includes('cs_3')).length, 1);
  assert.equal(logs.filter((l) => l.includes('cs_1')).length, 0);
});

test('never runs while the webhook is on HOLD', async () => {
  let ran = 0;
  const r = startBundleReconciler({ minutes: 5, setTimer: fakeTimer().setTimer, isHeld: () => true, log: () => {}, run: async () => { ran++; return []; } });
  assert.equal(await r.tick(), 'held');
  assert.equal(ran, 0);
});

test('never overlaps two passes; a failing pass is logged and the next one still runs', async () => {
  let release; let calls = 0; const logs = [];
  const r = startBundleReconciler({ minutes: 5, setTimer: fakeTimer().setTimer, isHeld: () => false, log: (s) => logs.push(s),
    run: () => { calls++; if (calls === 1) return new Promise((res) => { release = () => res([]); }); throw new Error('stripe down'); } });
  const first = r.tick();
  assert.equal(await r.tick(), 'busy');
  release(); assert.equal(await first, 'ok');
  assert.equal(await r.tick(), 'error');
  assert.ok(logs.some((l) => l.includes('stripe down')));
});
