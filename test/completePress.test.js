// Complete Press Bundle (Server808 side): the $15 (pre-tax) bundle kind, its
// webhook rules, the Cry808 finance entry with its share of the ONE Stripe fee,
// the checkout route (Stripe Tax, separate Genius artwork, PluggPress order),
// and -- with TEST_DATABASE_URL pointing at a THROWAWAY database -- the real SQL.
// No network, no real Stripe, no real email.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
process.env.IMAGEKIT_PUBLIC_KEY ||= 'unit_test';
process.env.IMAGEKIT_PRIVATE_KEY ||= 'unit_test';
process.env.IMAGEKIT_URL_ENDPOINT ||= 'https://imagekit.invalid/unit';
const TEST_DB = process.env.TEST_DATABASE_URL;

const { processStripeEvent } = await import('../utils/stripeWebhookCore.js');
const { createPgWebhookStore, notifyCompleted } = await import('../routes/stripeWebhook.js');
const { createBundlesRouter } = await import('../routes/bundles.js');
const { BUNDLES, checkBundlePayment, feeShareCents, bundleByRef, refMatchesKind } = await import('../utils/bundle.js');

const CP = 'cp_' + 'a'.repeat(32);
const DF = 'df_' + 'a'.repeat(32);
let seq = 0;
const ev = (type, session) => ({ id: `evt_cp_${++seq}`, type, data: { object: session } });
const cpSession = (over = {}) => ({
  id: 'cs_cp_1', object: 'checkout.session', status: 'complete', payment_status: 'paid', currency: 'usd', payment_intent: 'pi_cp_1',
  amount_subtotal: 1500, amount_total: 1620, total_details: { amount_tax: 120, amount_discount: 0, amount_shipping: 0 },
  metadata: { source: 'server808', bundle: 'complete_press', bundle_ref: CP, submission_id: '7', artistheat_submission_id: '3', pluggpress_order_id: '11' },
  ...over,
});
const cpRow = (over = {}) => ({ id: 7, submission_type: 'bundle', bundle_ref: CP, payment_status: 'pending', stripe_session_id: 'cs_cp_1', payment_amount: 500, ...over });

function memoryStore(rows) {
  const db = new Map(rows.map((r) => [String(r.id), { ...r }]));
  const finance = [];
  const sessionOk = (r, m) => r.stripe_session_id === m.sessionId || (m.allowMissingStoredSession && r.stripe_session_id == null);
  return {
    db, finance,
    store: {
      async find(id) { const r = db.get(String(id)); return r ? { ...r } : null; },
      async markCompleted(m, d) {
        const r = db.get(String(m.id));
        if (!r || r.payment_status === 'completed' || !sessionOk(r, m)) return null;
        Object.assign(r, { payment_status: 'completed', payment_amount: d.amountTotal, payment_id: d.paymentIntentId, stripe_session_id: m.sessionId });
        if (d.finance) finance.push(d.finance);
        return { ...r };
      },
      async markAbandoned(m) { const r = db.get(String(m.id)); if (!r || r.payment_status !== 'pending' || !sessionOk(r, m)) return false; r.payment_status = 'abandoned'; return true; },
    },
  };
}

describe('Complete Press bundle definition', () => {
  test('$15 pre-tax, $5 share, own reference prefix, own page, Stripe Tax', () => {
    const b = BUNDLES.complete_press;
    assert.deepEqual([b.priceCents, b.shareCents, b.returnPath, b.automaticTax, b.priceEnv], [1500, 500, '/submit-complete-press', true, 'STRIPE_PRICE_ID_COMPLETE_PRESS']);
    assert.equal(bundleByRef(CP), b); assert.equal(bundleByRef(DF), BUNDLES.double_feature);
    assert.ok(!refMatchesKind(DF, b) && !refMatchesKind(CP, BUNDLES.double_feature));
    assert.equal(bundleByRef('cp_' + 'A'.repeat(32)), undefined ?? null);
  });
  test('payment check: subtotal must be $15, total = subtotal + tax, USD, paid', () => {
    const b = BUNDLES.complete_press;
    assert.equal(checkBundlePayment(cpSession(), b), null);
    assert.equal(checkBundlePayment(cpSession({ amount_total: 1500, total_details: { amount_tax: 0 } }), b), null, 'no tax due');
    assert.equal(checkBundlePayment(cpSession({ amount_subtotal: 1000 }), b), 'ignored_wrong_amount');
    assert.equal(checkBundlePayment(cpSession({ amount_total: 1500 }), b), 'ignored_wrong_amount', 'total must include the tax');
    assert.equal(checkBundlePayment(cpSession({ currency: 'eur' }), b), 'ignored_wrong_currency');
    assert.equal(checkBundlePayment(cpSession({ payment_status: 'unpaid' }), b), 'ignored_unpaid');
    // Double Feature unchanged: the total must be exactly $10
    assert.equal(checkBundlePayment({ payment_status: 'paid', currency: 'usd', amount_total: 1000 }, BUNDLES.double_feature), null);
    assert.equal(checkBundlePayment({ payment_status: 'paid', currency: 'usd', amount_total: 1080 }, BUNDLES.double_feature), 'ignored_wrong_amount');
  });
  test('the ONE Stripe fee is split exactly once (shares always add up to the fee)', () => {
    for (const fee of [0, 1, 2, 74, 75, 76, 79, 100, 12345]) {
      const parts = ['cry808', 'artistheat', 'pluggpress'].map((b) => feeShareCents(fee, b));
      assert.equal(parts.reduce((a, c) => a + c, 0), fee, `fee ${fee}`);
      assert.ok(parts.every((p) => p >= 0));
    }
    assert.deepEqual(['cry808', 'artistheat', 'pluggpress'].map((b) => feeShareCents(79, b)), [26, 26, 27]);
    assert.throws(() => feeShareCents(10, 'other'));
  });
});

describe('Complete Press webhook rules (Server808)', () => {
  const deps = (m, fee = 79) => ({ store: m.store, notifyCompleted: async () => { m.notified = (m.notified || 0) + 1; }, feeCents: async () => fee });

  test('paid: Cry808 row completed once at $5, finance entry with its fee share, tax kept apart', async () => {
    const m = memoryStore([cpRow()]);
    assert.equal(await processStripeEvent(ev('checkout.session.completed', cpSession()), deps(m)), 'completed');
    assert.equal(await processStripeEvent(ev('checkout.session.completed', cpSession()), deps(m)), 'duplicate');
    const r = m.db.get('7');
    assert.deepEqual([r.payment_status, r.payment_amount, r.payment_id], ['completed', 500, 'pi_cp_1']);
    assert.equal(m.finance.length, 1);
    assert.deepEqual(m.finance[0], { grossCents: 500, feeCents: 26, bundleName: 'Complete Press Bundle', totalCents: 1500, taxCents: 120 });
    assert.equal(m.notified, 1);
  });
  test('a fee lookup failure changes nothing and throws (HTTP 500 -> Stripe retries)', async () => {
    const m = memoryStore([cpRow()]);
    await assert.rejects(processStripeEvent(ev('checkout.session.completed', cpSession()), { ...deps(m), feeCents: async () => { throw new Error('bt not ready'); } }));
    assert.equal(m.db.get('7').payment_status, 'pending');
    assert.equal(m.finance.length, 0);
  });
  for (const [name, over, out] of [
    ['wrong subtotal', { amount_subtotal: 1000, amount_total: 1000, total_details: { amount_tax: 0 } }, 'ignored_wrong_amount'],
    ['unpaid', { payment_status: 'unpaid' }, 'ignored_unpaid'],
    ['wrong currency', { currency: 'eur' }, 'ignored_wrong_currency'],
    ['df reference on a cp session', { metadata: { ...cpSession().metadata, bundle_ref: DF } }, 'ignored_bundle_mismatch'],
    ['cp row, double_feature kind', { metadata: { ...cpSession().metadata, bundle: 'double_feature' } }, 'ignored_bundle_mismatch'],
    ['unknown kind', { metadata: { ...cpSession().metadata, bundle: 'triple' } }, 'ignored_bundle_mismatch'],
    ['other session', { id: 'cs_other' }, 'ignored_session_mismatch'],
  ]) {
    test(`${name} -> ${out}; nothing written`, async () => {
      const m = memoryStore([cpRow()]);
      assert.equal(await processStripeEvent(ev('checkout.session.completed', cpSession(over)), deps(m)), out);
      assert.equal(m.db.get('7').payment_status, 'pending'); assert.equal(m.finance.length, 0);
    });
  }
  test('expired -> abandoned (never clobbers a paid row)', async () => {
    const m = memoryStore([cpRow()]);
    assert.equal(await processStripeEvent(ev('checkout.session.expired', cpSession({ status: 'expired', payment_status: 'unpaid' })), deps(m)), 'abandoned');
    const p = memoryStore([cpRow({ payment_status: 'completed' })]);
    assert.equal(await processStripeEvent(ev('checkout.session.expired', cpSession({ status: 'expired' })), deps(p)), 'not_pending');
  });
  test('Double Feature sessions never write a finance entry', async () => {
    const m = memoryStore([cpRow({ bundle_ref: DF })]);
    const s = cpSession({ amount_subtotal: 1000, amount_total: 1000, total_details: { amount_tax: 0 }, metadata: { ...cpSession().metadata, bundle: 'double_feature', bundle_ref: DF } });
    assert.equal(await processStripeEvent(ev('checkout.session.completed', s), deps(m)), 'completed');
    assert.equal(m.finance.length, 0);
  });
  test('Complete Press rows send NO email from Cry808 (PluggPress sends the bundle emails)', async () => {
    // notifyCompleted returns before touching the mailer for a cp_ bundle row.
    await notifyCompleted({ submission_type: 'bundle', bundle_ref: CP, email: 'x@example.invalid' });
  });
});

// ── Route ─────────────────────────────────────────────────────────────────────
function fakeDb() {
  const rows = [];
  return {
    rows,
    async query(sql, params = []) {
      if (/^\s*INSERT INTO music_submissions/.test(sql)) { rows.push({ id: rows.length + 41, params, stripe_session_id: null, payment_status: 'pending' }); return { rows: [{ id: rows.length + 40 }] }; }
      if (/SET stripe_session_id/.test(sql)) { rows.find((r) => String(r.id) === String(params[1])).stripe_session_id = params[0]; return { rowCount: 1 }; }
      if (/SET payment_status = 'abandoned'/.test(sql)) { const r = rows.find((x) => String(x.id) === String(params[0])); if (r) r.payment_status = 'abandoned'; return { rowCount: 1 }; }
      throw new Error('unexpected query ' + sql);
    },
  };
}
async function withApp(deps, fn) {
  const app = express();
  app.use('/api/bundles', createBundlesRouter(deps));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/api/bundles`); } finally { server.close(); }
}
const form = (over = {}, files = {}) => {
  const fd = new FormData();
  const fields = { artist_name: 'Test Artist', email: 'artist@example.invalid', title: 'Song', content: 'x'.repeat(60),
    spotify_url: 'https://open.spotify.com/track/abc', bundle_ref: CP, artistheat_submission_id: '3', pluggpress_order_id: '11', ...over };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, v);
  for (const [k, v] of Object.entries(files)) fd.append(k, new Blob([v], { type: 'image/png' }), `${k}.png`);
  return fd;
};

describe('POST /api/bundles/complete-press/checkout (Server808)', () => {
  const ORIGIN = 'https://pluggpress.com';
  const stripeMock = (created) => ({ checkout: { sessions: { create: async (p) => { created.push(p); return { id: 'cs_cp_new', url: 'https://checkout.stripe.test/cs_cp_new' }; } } } });

  test('one pending row, ONE taxed session with the $15 price, both artworks uploaded once each', async () => {
    const db = fakeDb(); const created = []; const uploads = [];
    const up = async (buf, folder, o) => { uploads.push(o.filename); return `https://media.cry808.test/cry808/submissions/${o.filename}`; };
    await withApp({ stripe: stripeMock(created), db, completePressPriceId: () => 'price_cp', priceId: () => 'price_df', uploadArtwork: up }, async (base) => {
      const r = await fetch(`${base}/complete-press/checkout`, { method: 'POST', body: form({}, { image: 'a', genius_image: 'b' }), headers: { Origin: ORIGIN } });
      assert.equal(r.status, 200, await r.clone().text());
      assert.equal((await r.json()).url, 'https://checkout.stripe.test/cs_cp_new');
    });
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].params[11], 500, '$5 share'); assert.equal(db.rows[0].params[12], CP);
    assert.deepEqual(uploads.sort(), ['genius_image.png', 'image.png']);
    const p = created[0];
    assert.deepEqual(p.line_items, [{ price: 'price_cp', quantity: 1 }]);
    assert.deepEqual(p.automatic_tax, { enabled: true });
    assert.equal(p.metadata.bundle, 'complete_press'); assert.equal(p.metadata.pluggpress_order_id, '11');
    assert.equal(p.metadata.submission_id, '41'); assert.equal(p.metadata.artistheat_submission_id, '3');
    assert.match(p.metadata.genius_image_url, /genius_image\.png$/); assert.match(p.metadata.image_url, /image\.png$/);
    assert.equal(p.success_url, `${ORIGIN}/submit-complete-press?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(p.cancel_url, `${ORIGIN}/submit-complete-press?checkout=canceled`);
    assert.equal(db.rows[0].stripe_session_id, 'cs_cp_new');
  });
  test('reused artwork: only one upload, no genius_image_url', async () => {
    const db = fakeDb(); const created = []; const uploads = [];
    await withApp({ stripe: stripeMock(created), db, completePressPriceId: () => 'price_cp', uploadArtwork: async (b, f, o) => { uploads.push(o); return 'https://media.cry808.test/x.png'; } }, async (base) => {
      assert.equal((await fetch(`${base}/complete-press/checkout`, { method: 'POST', body: form({}, { image: 'a' }), headers: { Origin: ORIGIN } })).status, 200);
    });
    assert.equal(uploads.length, 1); assert.equal(created[0].metadata.genius_image_url, undefined);
  });
  test('refused: wrong prefix, missing order id, other site, unconfigured price -- no session', async () => {
    const db = fakeDb(); const created = [];
    let price = () => 'price_cp';
    await withApp({ stripe: stripeMock(created), db, completePressPriceId: () => price() }, async (base) => {
      const post = (fd, origin = ORIGIN) => fetch(`${base}/complete-press/checkout`, { method: 'POST', body: fd, headers: { Origin: origin } });
      assert.equal((await post(form({ bundle_ref: DF }))).status, 400);
      assert.equal((await post(form({ pluggpress_order_id: undefined }))).status, 400);
      assert.equal((await post(form({ pluggpress_order_id: 'abc' }))).status, 400);
      assert.equal((await post(form(), 'https://cry808.com')).status, 403);
      price = () => undefined;
      assert.equal((await post(form())).status, 503);
    });
    assert.equal(created.length, 0); assert.equal(db.rows.length, 0);
  });
  test('Double Feature route unchanged: $10 price, no tax, no order id, cp references refused', async () => {
    const db = fakeDb(); const created = [];
    await withApp({ stripe: stripeMock(created), db, priceId: () => 'price_df', completePressPriceId: () => 'price_cp' }, async (base) => {
      const df = form({ bundle_ref: DF, pluggpress_order_id: undefined });
      assert.equal((await fetch(`${base}/double-feature/checkout`, { method: 'POST', body: df, headers: { Origin: ORIGIN } })).status, 200);
      assert.equal((await fetch(`${base}/double-feature/checkout`, { method: 'POST', body: form(), headers: { Origin: ORIGIN } })).status, 400);
    });
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].line_items, [{ price: 'price_df', quantity: 1 }]);
    assert.equal(created[0].automatic_tax, undefined); assert.equal(created[0].metadata.bundle, 'double_feature');
    assert.equal(created[0].metadata.pluggpress_order_id, undefined);
    assert.equal(created[0].success_url.includes('/submit-double-feature?'), true);
  });
});

describe('Complete Press SQL against a throwaway database', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let pool; let store;
  const EMAIL = 'cp-test@example.invalid';
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|s808-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: TEST_DB, max: 6 });
    await pool.query(fs.readFileSync(new URL('../migrations/add-double-feature-bundle.sql', import.meta.url), 'utf8'));
    store = createPgWebhookStore(pool);
    await pool.query('DELETE FROM music_submissions WHERE email = $1', [EMAIL]);
    await pool.query("DELETE FROM revenue_entries WHERE notes LIKE 'Complete Press Bundle:%cs_cp_sql%'");
  });
  after(async () => {
    await pool?.query('DELETE FROM music_submissions WHERE email = $1', [EMAIL]);
    await pool?.query("DELETE FROM revenue_entries WHERE notes LIKE 'Complete Press Bundle:%cs_cp_sql%'");
    await pool?.end();
  });

  test('concurrent deliveries: row completed once, ONE Cry808 finance entry ($5 gross, fee share, net), tax not revenue', async () => {
    const id = String((await pool.query(
      `INSERT INTO music_submissions (artist_name, email, title, content, submission_type, payment_amount, payment_status, bundle_ref, bundle_partner_id, stripe_session_id)
       VALUES ('CP Artist', $1, 'CP Song', 'x', 'bundle', 500, 'pending', $2, 3, 'cs_cp_sql') RETURNING id`, [EMAIL, CP])).rows[0].id);
    const s = cpSession({ id: 'cs_cp_sql', metadata: { ...cpSession().metadata, submission_id: id } });
    const deps = { store, notifyCompleted: async () => {}, feeCents: async () => 79 };
    const out = await Promise.all([1, 2, 3, 4].map(() => processStripeEvent(ev('checkout.session.completed', s), deps)));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    const e = (await pool.query("SELECT e.site, s.name AS source, e.article_title, e.client_name, e.gross_amount, e.fee_amount, e.net_amount, e.payment_status, e.notes FROM revenue_entries e LEFT JOIN revenue_sources s ON s.id = e.source_id WHERE e.notes LIKE '%cs_cp_sql%'")).rows;
    assert.equal(e.length, 1);
    assert.deepEqual([e[0].site, e[0].article_title, e[0].client_name, e[0].gross_amount, e[0].fee_amount, e[0].net_amount, e[0].payment_status], ['cry808', 'CP Song', 'CP Artist', '5.00', '0.26', '4.74', 'paid']);
    assert.match(e[0].notes, /sales tax \$1\.20 collected separately/);
    const row = (await pool.query('SELECT payment_status, payment_amount FROM music_submissions WHERE id = $1', [id])).rows[0];
    assert.deepEqual(row, { payment_status: 'completed', payment_amount: 500 });
  });
});
