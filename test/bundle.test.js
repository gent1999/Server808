// Double Feature Bundle (Server808 side): webhook rules, the checkout route,
// the emails, and -- when TEST_DATABASE_URL points at a THROWAWAY database --
// the migration + real SQL. No network, no real Stripe, no real email.
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import express from 'express';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
// utils/storage.js builds an ImageKit client at import time; inert values (never used: uploads are faked).
process.env.IMAGEKIT_PUBLIC_KEY ||= 'unit_test';
process.env.IMAGEKIT_PRIVATE_KEY ||= 'unit_test';
process.env.IMAGEKIT_URL_ENDPOINT ||= 'https://imagekit.invalid/unit';
const TEST_DB = process.env.TEST_DATABASE_URL;

const { processStripeEvent } = await import('../utils/stripeWebhookCore.js');
const { createPgWebhookStore } = await import('../routes/stripeWebhook.js');
const { createBundlesRouter } = await import('../routes/bundles.js');
const { buildBundleOwnerEmail, buildBundleCustomerEmail } = await import('../utils/email.js');
const { BUNDLE_SHARE_CENTS } = await import('../utils/bundle.js');

const REF = 'df_' + 'a'.repeat(32);
const OTHER_REF = 'df_' + 'b'.repeat(32);

function memoryStore(rows) {
  const db = new Map(rows.map((r) => [String(r.id), { ...r }]));
  const sessionOk = (r, m) => r.stripe_session_id === m.sessionId || (m.allowMissingStoredSession && r.stripe_session_id == null);
  return {
    db,
    store: {
      async find(id) {
        const r = db.get(String(id));
        return r ? { id: r.id, stripe_session_id: r.stripe_session_id, payment_status: r.payment_status, submission_type: r.submission_type, bundle_ref: r.bundle_ref ?? null } : null;
      },
      async markCompleted(m, d) {
        const r = db.get(String(m.id));
        if (!r || r.payment_status === 'completed' || !sessionOk(r, m)) return null;
        Object.assign(r, { payment_status: 'completed', payment_amount: d.amountTotal, payment_id: d.paymentIntentId, stripe_session_id: m.sessionId });
        return { ...r };
      },
      async markAbandoned(m) {
        const r = db.get(String(m.id));
        if (!r || r.payment_status !== 'pending' || !sessionOk(r, m)) return false;
        r.payment_status = 'abandoned';
        return true;
      },
    },
  };
}

let seq = 0;
const bundleSession = (over = {}) => ({
  id: 'cs_bundle_1', object: 'checkout.session', payment_status: 'paid', amount_total: 1000, currency: 'usd', payment_intent: 'pi_bundle_1',
  metadata: { source: 'server808', bundle: 'double_feature', bundle_ref: REF, submission_id: '7', artistheat_submission_id: '3' },
  ...over,
});
const ev = (type, session) => ({ id: `evt_b_${++seq}`, type, data: { object: session } });
const bundleRow = (over = {}) => ({ id: 7, submission_type: 'bundle', bundle_ref: REF, bundle_partner_id: 3, payment_status: 'pending', stripe_session_id: 'cs_bundle_1', payment_amount: 500, ...over });

describe('bundle webhook rules (Server808)', () => {
  test('paid $10 USD bundle completes the Cry808 row once, records $5, emails once', async () => {
    const { db, store } = memoryStore([bundleRow()]);
    const notified = [];
    const deps = { store, notifyCompleted: async (r) => { notified.push(r); } };
    const e = ev('checkout.session.completed', bundleSession());
    assert.equal(await processStripeEvent(e, deps), 'completed');
    assert.equal(db.get('7').payment_status, 'completed');
    assert.equal(db.get('7').payment_amount, BUNDLE_SHARE_CENTS);
    assert.equal(db.get('7').payment_id, 'pi_bundle_1');
    // Stripe redelivers the same event (and a second one concurrently)
    const again = await Promise.all([processStripeEvent(e, deps), processStripeEvent(ev('checkout.session.completed', bundleSession()), deps)]);
    assert.deepEqual(again, ['duplicate', 'duplicate']);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].submission_type, 'bundle');
  });

  test('concurrent first deliveries complete exactly once', async () => {
    const { store } = memoryStore([bundleRow()]);
    const notified = [];
    const deps = { store, notifyCompleted: async (r) => { notified.push(r); } };
    const out = await Promise.all([1, 2, 3].map(() => processStripeEvent(ev('checkout.session.completed', bundleSession()), deps)));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    assert.equal(notified.length, 1);
  });

  for (const [name, over, expected] of [
    ['wrong amount ($5)', { amount_total: 500 }, 'ignored_wrong_amount'],
    ['wrong amount ($20)', { amount_total: 2000 }, 'ignored_wrong_amount'],
    ['wrong currency', { currency: 'eur' }, 'ignored_wrong_currency'],
    ['unpaid (async payment pending)', { payment_status: 'unpaid' }, 'ignored_unpaid'],
    ['no_payment_required (e.g. 100% coupon)', { payment_status: 'no_payment_required' }, 'ignored_unpaid'],
  ]) {
    test(`${name} -> ${expected}, row stays pending, no email`, async () => {
      const { db, store } = memoryStore([bundleRow()]);
      const notified = [];
      assert.equal(await processStripeEvent(ev('checkout.session.completed', bundleSession(over)), { store, notifyCompleted: async (r) => notified.push(r) }), expected);
      assert.equal(db.get('7').payment_status, 'pending');
      assert.equal(notified.length, 0);
    });
  }

  test('bundle identity: wrong bundle_ref, bad kind, foreign source, non-bundle row all rejected', async () => {
    const cases = [
      [bundleSession({ metadata: { ...bundleSession().metadata, bundle_ref: OTHER_REF } }), [bundleRow()], 'ignored_bundle_mismatch'],
      [bundleSession({ metadata: { ...bundleSession().metadata, bundle_ref: 'nope' } }), [bundleRow()], 'ignored_bundle_mismatch'],
      [bundleSession({ metadata: { ...bundleSession().metadata, bundle: 'triple_feature' } }), [bundleRow()], 'ignored_bundle_mismatch'],
      [bundleSession({ metadata: { ...bundleSession().metadata, source: 'serverheat' } }), [bundleRow()], 'ignored_other_source'],
      // a bundle session pointing at an ordinary $5 row
      [bundleSession(), [bundleRow({ submission_type: 'priority', bundle_ref: null })], 'ignored_bundle_mismatch'],
      // an ordinary (non-bundle) session pointing at a bundle row
      [bundleSession({ metadata: { source: 'server808', submission_id: '7' } }), [bundleRow()], 'ignored_bundle_mismatch'],
      // right bundle, but a different Checkout Session than the one stored
      [bundleSession({ id: 'cs_other' }), [bundleRow()], 'ignored_session_mismatch'],
    ];
    for (const [session, rows, expected] of cases) {
      const { db, store } = memoryStore(rows);
      assert.equal(await processStripeEvent(ev('checkout.session.completed', session), { store, notifyCompleted: async () => assert.fail('no email') }), expected);
      assert.equal(db.get('7').payment_status, 'pending');
    }
  });

  test('expired bundle session -> abandoned; never clobbers a completed row', async () => {
    const { db, store } = memoryStore([bundleRow(), bundleRow({ id: 8, payment_status: 'completed', stripe_session_id: 'cs_bundle_8' })]);
    const deps = { store, notifyCompleted: async () => assert.fail('no email') };
    assert.equal(await processStripeEvent(ev('checkout.session.expired', bundleSession({ payment_status: 'unpaid' })), deps), 'abandoned');
    assert.equal(db.get('7').payment_status, 'abandoned');
    const s8 = bundleSession({ id: 'cs_bundle_8', metadata: { ...bundleSession().metadata, submission_id: '8' } });
    assert.equal(await processStripeEvent(ev('checkout.session.expired', s8), deps), 'not_pending');
    assert.equal(db.get('8').payment_status, 'completed');
  });

  test('ordinary $5 sessions are unaffected (still record their own amount)', async () => {
    const { db, store } = memoryStore([{ id: 9, submission_type: 'priority', payment_status: 'pending', stripe_session_id: 'cs_single' }]);
    const e = ev('checkout.session.completed', { id: 'cs_single', payment_status: 'paid', amount_total: 500, currency: 'usd', payment_intent: 'pi_s', metadata: { source: 'server808', submission_id: '9' } });
    assert.equal(await processStripeEvent(e, { store, notifyCompleted: async () => {} }), 'completed');
    assert.equal(db.get('9').payment_amount, 500);
  });
});

// ── Route ─────────────────────────────────────────────────────────────────────
function fakeDb({ failInsertCode } = {}) {
  const rows = [];
  const queries = [];
  return {
    rows, queries,
    async query(sql, params = []) {
      queries.push(sql);
      if (/^\s*INSERT INTO music_submissions/.test(sql)) {
        if (failInsertCode) { const e = new Error('dup'); e.code = failInsertCode; throw e; }
        rows.push({ id: rows.length + 41, params, stripe_session_id: null, payment_status: 'pending' });
        return { rows: [{ id: rows.length + 40 }] };
      }
      if (/SET stripe_session_id/.test(sql)) { rows.find((r) => String(r.id) === String(params[1])).stripe_session_id = params[0]; return { rowCount: 1 }; }
      if (/SET payment_status = 'abandoned'/.test(sql)) { const r = rows.find((x) => String(x.id) === String(params[0])); if (r) r.payment_status = 'abandoned'; return { rowCount: 1 }; }
      throw new Error('unexpected query ' + sql);
    },
  };
}

async function withApp(deps, fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/bundles', createBundlesRouter(deps));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/api/bundles/double-feature/checkout`); } finally { server.close(); }
}

const validForm = (over = {}) => {
  const fd = new FormData();
  const fields = {
    artist_name: 'Test Artist', email: 'artist@example.invalid', title: 'Song', content: 'x'.repeat(60),
    spotify_url: 'https://open.spotify.com/track/abc', bundle_ref: REF, artistheat_submission_id: '3', ...over,
  };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, v);
  return fd;
};

describe('POST /api/bundles/double-feature/checkout (Server808)', () => {
  const ORIGIN = 'https://pluggpress.com';

  test('creates ONE pending Cry808 row + ONE $10 session tagged with the bundle; artwork uploaded once', async () => {
    const db = fakeDb(); const created = []; const uploads = [];
    const stripe = { checkout: { sessions: { create: async (p) => { created.push(p); return { id: 'cs_new', url: 'https://checkout.stripe.test/cs_new' }; } } } };
    await withApp({ stripe, db, priceId: () => 'price_bundle', uploadArtwork: async (buf, folder, o) => { uploads.push(o); return 'https://media.cry808.test/cry808/submissions/x.png'; } }, async (url) => {
      const fd = validForm();
      fd.append('image', new Blob([Buffer.from('89504e47', 'hex')], { type: 'image/png' }), 'cover.png');
      const r = await fetch(url, { method: 'POST', body: fd, headers: { Origin: ORIGIN } });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { url: 'https://checkout.stripe.test/cs_new' });
    });
    assert.equal(uploads.length, 1);
    assert.equal(db.rows.length, 1);
    const p = db.rows[0].params;
    assert.equal(p[11], BUNDLE_SHARE_CENTS);           // $5 share
    assert.equal(p[12], REF);                          // bundle_ref
    assert.equal(p[13], '3');                          // ArtistHeat partner id
    assert.equal(p[10], 'https://media.cry808.test/cry808/submissions/x.png');
    assert.equal(db.rows[0].stripe_session_id, 'cs_new');
    assert.equal(created.length, 1);
    const s = created[0];
    assert.deepEqual(s.line_items, [{ price: 'price_bundle', quantity: 1 }]);
    assert.equal(s.mode, 'payment');
    assert.equal(s.customer_email, 'artist@example.invalid');
    assert.equal(s.success_url, 'https://pluggpress.com/submit-double-feature?checkout=success&session_id={CHECKOUT_SESSION_ID}');
    assert.equal(s.cancel_url, 'https://pluggpress.com/submit-double-feature?checkout=canceled');
    assert.deepEqual(s.metadata, { source: 'server808', bundle: 'double_feature', bundle_ref: REF, submission_id: '41', artistheat_submission_id: '3', image_url: 'https://media.cry808.test/cry808/submissions/x.png' });
    assert.deepEqual(s.payment_intent_data.metadata, { source: 'server808', bundle: 'double_feature', bundle_ref: REF });
  });

  test('rejects other sites, bad input, and an unconfigured price -- nothing saved, no session', async () => {
    const db = fakeDb();
    const stripe = { checkout: { sessions: { create: async () => assert.fail('no session') } } };
    await withApp({ stripe, db, priceId: () => 'price_bundle', uploadArtwork: async () => assert.fail('no upload') }, async (url) => {
      const post = (fd, origin = ORIGIN) => fetch(url, { method: 'POST', body: fd, headers: { Origin: origin } });
      assert.equal((await post(validForm(), 'https://cry808.com')).status, 403);
      assert.equal((await post(validForm(), 'https://evil.example')).status, 403);
      assert.equal((await post(validForm({ content: 'too short' }))).status, 400);
      assert.equal((await post(validForm({ spotify_url: undefined }))).status, 400);      // no streaming link
      assert.equal((await post(validForm({ spotify_url: 'javascript:alert(1)' }))).status, 400);
      assert.equal((await post(validForm({ bundle_ref: 'df_123' }))).status, 400);
      assert.equal((await post(validForm({ artistheat_submission_id: '3; drop' }))).status, 400);
      assert.equal((await post(validForm({ email: 'nope' }))).status, 400);
    });
    await withApp({ stripe, db, priceId: () => undefined }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 503);
    });
    assert.equal(db.rows.length, 0);
  });

  test('same bundle_ref twice -> 409, no second session', async () => {
    const stripe = { checkout: { sessions: { create: async () => assert.fail('no session') } } };
    await withApp({ stripe, db: fakeDb({ failInsertCode: '23505' }), priceId: () => 'price_bundle' }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 409);
    });
  });

  test('Stripe failure -> 500 and the orphan row is marked abandoned', async () => {
    const db = fakeDb();
    const stripe = { checkout: { sessions: { create: async () => { throw new Error('stripe down'); } } } };
    await withApp({ stripe, db, priceId: () => 'price_bundle' }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 500);
    });
    assert.equal(db.rows[0].payment_status, 'abandoned');
  });

  test('SVG and oversized artwork are refused', async () => {
    const stripe = { checkout: { sessions: { create: async () => assert.fail('no session') } } };
    await withApp({ stripe, db: fakeDb(), priceId: () => 'price_bundle', uploadArtwork: async () => assert.fail('no upload') }, async (url) => {
      const svg = validForm(); svg.append('image', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'x.svg');
      assert.equal((await fetch(url, { method: 'POST', body: svg, headers: { Origin: ORIGIN } })).status, 400);
      const big = validForm(); big.append('image', new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)], { type: 'image/png' }), 'big.png');
      assert.equal((await fetch(url, { method: 'POST', body: big, headers: { Origin: ORIGIN } })).status, 400);
    });
  });
});

describe('bundle emails', () => {
  const sub = { id: 41, bundle_partner_id: 3, bundle_ref: REF, stripe_session_id: 'cs_x', artist_name: '<b>Evil</b>\r\nBcc: x', email: 'a@example.invalid', title: '<script>1</script>', content: 'hi & bye', spotify_url: 'javascript:alert(1)', youtube_url: 'https://youtu.be/x', image_url: 'https://media.cry808.test/a.png', submission_type: 'bundle', payment_amount: 500 };
  test('owner email names BOTH articles, both ids, $10 total split $5/$5; user input escaped', () => {
    const { subject, html } = buildBundleOwnerEmail(sub);
    assert.match(subject, /Double Feature/);
    assert.ok(!/[\r\n]/.test(subject), 'no header injection');
    assert.match(html, /Cry808: submission #41/);
    assert.match(html, /ArtistHeat: submission #3/);
    assert.match(html, /\$10\.00 paid/);
    assert.match(html, /\$5\.00 Cry808 \+ \$5\.00 ArtistHeat/);
    assert.ok(!html.includes('<script>') && !html.includes('<b>Evil'));
    assert.ok(!html.includes('javascript:'), 'unsafe link dropped');
    assert.match(html, /https:\/\/youtu\.be\/x/);
  });
  test('customer email: one confirmation covering both sites', () => {
    const { subject, html } = buildBundleCustomerEmail(sub);
    assert.ok(!/[\r\n]/.test(subject));
    assert.match(html, /\$10\.00/);
    assert.match(html, /Cry808/);
    assert.match(html, /ArtistHeat/);
    assert.ok(!html.includes('<script>'));
  });
});

// ── Real SQL against a throwaway database ────────────────────────────────────
describe('bundle SQL against a throwaway database', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let pool; let store;
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|s808-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: TEST_DB, max: 6 });
    await pool.query(fs.readFileSync(new URL('../migrations/add-double-feature-bundle.sql', import.meta.url), 'utf8'));
    store = createPgWebhookStore(pool);
    await pool.query("DELETE FROM music_submissions WHERE email = 'bundle-test@example.invalid'");
  });
  after(async () => { await pool?.query("DELETE FROM music_submissions WHERE email = 'bundle-test@example.invalid'"); await pool?.end(); });

  const insertBundle = (ref, session) => pool.query(
    `INSERT INTO music_submissions (artist_name, email, title, content, submission_type, payment_amount, payment_status, bundle_ref, bundle_partner_id, stripe_session_id)
     VALUES ('T', 'bundle-test@example.invalid', 'S', 'x', 'bundle', 500, 'pending', $1, 3, $2) RETURNING id`, [ref, session]);

  test("migration allows 'bundle' and keeps every old type valid; bundle_ref is unique", async () => {
    const { rows } = await insertBundle('df_' + 'c'.repeat(32), 'cs_sql_1');
    assert.ok(rows[0].id);
    await assert.rejects(insertBundle('df_' + 'c'.repeat(32), 'cs_sql_2'), (e) => e.code === '23505');
    await assert.rejects(pool.query("INSERT INTO music_submissions (artist_name, email, content, submission_type, payment_amount) VALUES ('T','bundle-test@example.invalid','x','bogus',0)"), (e) => e.code === '23514');
  });

  test('webhook store completes a bundle row once with the $5 share', async () => {
    const ref = 'df_' + 'd'.repeat(32);
    const id = String((await insertBundle(ref, 'cs_sql_ok')).rows[0].id);
    const notified = [];
    const s = bundleSession({ id: 'cs_sql_ok', metadata: { ...bundleSession().metadata, bundle_ref: ref, submission_id: id } });
    const deps = { store, notifyCompleted: async (r) => notified.push(r) };
    const out = await Promise.all([1, 2, 3].map(() => processStripeEvent(ev('checkout.session.completed', s), deps)));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    const row = (await pool.query('SELECT payment_status, payment_amount, payment_id FROM music_submissions WHERE id = $1', [id])).rows[0];
    assert.deepEqual(row, { payment_status: 'completed', payment_amount: 500, payment_id: 'pi_bundle_1' });
    assert.equal(notified.length, 1);
    assert.equal(notified[0].bundle_partner_id, '3');
  });
});
