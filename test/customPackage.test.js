// Custom packages (Cry808 Custom 1): webhook rules, the checkout route, the
// emails, and -- when TEST_DATABASE_URL points at a THROWAWAY database -- the
// migration + real SQL. No network, no real Stripe, no real email.
// Run: npm test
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
const { createPgWebhookStore } = await import('../routes/stripeWebhook.js');
const { createPackagesRouter, createPriceGuard } = await import('../routes/packages.js');
const { buildPackageOwnerEmail, buildPackageCustomerEmail } = await import('../utils/email.js');
const { PACKAGES, checkPackagePrice } = await import('../utils/packages.js');

const PKG = PACKAGES.cry808_custom_1;
const REF = 'c1_' + 'a'.repeat(32);
const OTHER_REF = 'c1_' + 'b'.repeat(32);

function memoryStore(rows) {
  const db = new Map(rows.map((r) => [String(r.id), { ...r }]));
  const sessionOk = (r, m) => r.stripe_session_id === m.sessionId || (m.allowMissingStoredSession && r.stripe_session_id == null);
  return {
    db,
    store: {
      async find(id) {
        const r = db.get(String(id));
        return r ? { id: r.id, stripe_session_id: r.stripe_session_id, payment_status: r.payment_status, submission_type: r.submission_type, bundle_ref: r.bundle_ref ?? null, package: r.package ?? null } : null;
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
const pkgSession = (over = {}) => ({
  id: 'cs_pkg_1', object: 'checkout.session', payment_status: 'paid', amount_total: 500, currency: 'usd', payment_intent: 'pi_pkg_1',
  metadata: { source: 'server808', package: 'cry808_custom_1', order_ref: REF, submission_id: '7' },
  ...over,
});
const ev = (type, session) => ({ id: `evt_p_${++seq}`, type, data: { object: session } });
const pkgRow = (over = {}) => ({ id: 7, submission_type: 'custom', package: 'cry808_custom_1', bundle_ref: REF, payment_status: 'pending', stripe_session_id: 'cs_pkg_1', payment_amount: 500, ...over });

describe('package webhook rules', () => {
  test('paid $5 USD package completes once, records $5, notifies once (repeats + concurrency)', async () => {
    const { db, store } = memoryStore([pkgRow()]);
    const notified = [];
    const deps = { store, notifyCompleted: async (r) => { notified.push(r); } };
    const e = ev('checkout.session.completed', pkgSession());
    assert.equal(await processStripeEvent(e, deps), 'completed');
    assert.equal(db.get('7').payment_status, 'completed');
    assert.equal(db.get('7').payment_amount, 500);
    assert.equal(db.get('7').payment_id, 'pi_pkg_1');
    const again = await Promise.all([processStripeEvent(e, deps), processStripeEvent(ev('checkout.session.completed', pkgSession()), deps)]);
    assert.deepEqual(again, ['duplicate', 'duplicate']);
    assert.equal(notified.length, 1);
    assert.equal(notified[0].submission_type, 'custom');
    assert.equal(notified[0].package, 'cry808_custom_1');
  });

  test('concurrent first deliveries complete exactly once', async () => {
    const { store } = memoryStore([pkgRow()]);
    const notified = [];
    const deps = { store, notifyCompleted: async (r) => { notified.push(r); } };
    const out = await Promise.all([1, 2, 3, 4].map(() => processStripeEvent(ev('checkout.session.completed', pkgSession()), deps)));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    assert.equal(notified.length, 1);
  });

  for (const [name, over, expected] of [
    ['wrong amount ($10)', { amount_total: 1000 }, 'ignored_wrong_amount'],
    ['wrong amount ($0 coupon)', { amount_total: 0 }, 'ignored_wrong_amount'],
    ['wrong currency', { currency: 'eur' }, 'ignored_wrong_currency'],
    ['unpaid (async payment pending)', { payment_status: 'unpaid' }, 'ignored_unpaid'],
    ['no_payment_required (100% coupon)', { payment_status: 'no_payment_required' }, 'ignored_unpaid'],
  ]) {
    test(`${name} -> ${expected}; row stays pending, no email`, async () => {
      const { db, store } = memoryStore([pkgRow()]);
      const notified = [];
      assert.equal(await processStripeEvent(ev('checkout.session.completed', pkgSession(over)), { store, notifyCompleted: async (r) => notified.push(r) }), expected);
      assert.equal(db.get('7').payment_status, 'pending');
      assert.equal(notified.length, 0);
    });
  }

  test('package identity: every mismatch is rejected and changes nothing', async () => {
    const md = pkgSession().metadata;
    const cases = [
      [pkgSession({ metadata: { ...md, package: 'cry808_custom_2' } }), [pkgRow()], 'ignored_package_mismatch'],      // unknown package
      [pkgSession({ metadata: { ...md, package: 'toString' } }), [pkgRow()], 'ignored_package_mismatch'],             // prototype key
      [pkgSession({ metadata: { ...md, order_ref: OTHER_REF } }), [pkgRow()], 'ignored_package_mismatch'],            // other order
      [pkgSession({ metadata: { ...md, order_ref: undefined } }), [pkgRow()], 'ignored_package_mismatch'],
      [pkgSession({ metadata: { ...md, source: 'serverheat' } }), [pkgRow()], 'ignored_other_source'],
      [pkgSession({ metadata: { ...md, source: undefined } }), [pkgRow()], 'ignored_package_mismatch'],
      [pkgSession({ metadata: { ...md, bundle: 'double_feature' } }), [pkgRow()], 'ignored_bundle_mismatch'],
      // a package session pointing at an ordinary $5 row
      [pkgSession(), [pkgRow({ submission_type: 'priority', package: null, bundle_ref: null })], 'ignored_package_mismatch'],
      // a package session pointing at a Double Feature row
      [pkgSession(), [pkgRow({ submission_type: 'bundle', package: null })], 'ignored_bundle_mismatch'],
      // an ordinary $5 session pointing at a package row
      [pkgSession({ metadata: { source: 'server808', submission_id: '7' } }), [pkgRow()], 'ignored_package_mismatch'],
      // a legacy session without source pointing at a package row
      [pkgSession({ metadata: { submission_id: '7' } }), [pkgRow()], 'ignored_package_mismatch'],
      // right package, but a different Checkout Session than the one stored
      [pkgSession({ id: 'cs_other' }), [pkgRow()], 'ignored_session_mismatch'],
    ];
    for (const [session, rows, expected] of cases) {
      const { db, store } = memoryStore(rows);
      assert.equal(await processStripeEvent(ev('checkout.session.completed', session), { store, notifyCompleted: async () => assert.fail('no email') }), expected, JSON.stringify(session.metadata));
      assert.equal(db.get('7').payment_status, 'pending');
    }
  });

  test('canceled/expired session -> abandoned; never clobbers a completed row; no email', async () => {
    const { db, store } = memoryStore([pkgRow(), pkgRow({ id: 8, payment_status: 'completed', stripe_session_id: 'cs_pkg_8', bundle_ref: OTHER_REF })]);
    const deps = { store, notifyCompleted: async () => assert.fail('no email') };
    assert.equal(await processStripeEvent(ev('checkout.session.expired', pkgSession({ payment_status: 'unpaid' })), deps), 'abandoned');
    assert.equal(db.get('7').payment_status, 'abandoned');
    const s8 = pkgSession({ id: 'cs_pkg_8', metadata: { ...pkgSession().metadata, submission_id: '8', order_ref: OTHER_REF } });
    assert.equal(await processStripeEvent(ev('checkout.session.expired', s8), deps), 'not_pending');
    assert.equal(db.get('8').payment_status, 'completed');
  });

  test('standard $5 sessions and Double Feature sessions are unaffected', async () => {
    const { db, store } = memoryStore([
      { id: 9, submission_type: 'priority', payment_status: 'pending', stripe_session_id: 'cs_single' },
      { id: 10, submission_type: 'bundle', bundle_ref: 'df_' + 'e'.repeat(32), payment_status: 'pending', stripe_session_id: 'cs_df' },
    ]);
    const deps = { store, notifyCompleted: async () => {} };
    assert.equal(await processStripeEvent(ev('checkout.session.completed', { id: 'cs_single', payment_status: 'paid', amount_total: 500, currency: 'usd', payment_intent: 'pi_s', metadata: { source: 'server808', submission_id: '9' } }), deps), 'completed');
    assert.equal(db.get('9').payment_amount, 500);
    assert.equal(await processStripeEvent(ev('checkout.session.completed', { id: 'cs_df', payment_status: 'paid', amount_total: 1000, currency: 'usd', payment_intent: 'pi_df', metadata: { source: 'server808', bundle: 'double_feature', bundle_ref: 'df_' + 'e'.repeat(32), submission_id: '10', artistheat_submission_id: '3' } }), deps), 'completed');
    assert.equal(db.get('10').payment_amount, 500);
  });
});

describe('package price check', () => {
  const good = { object: 'price', active: true, type: 'one_time', currency: 'usd', unit_amount: 500 };
  test('accepts the $5 USD one-time price only', () => {
    assert.equal(checkPackagePrice(good, PKG), null);
    assert.equal(checkPackagePrice({ ...good, unit_amount: 700 }, PKG), 'wrong_amount');
    assert.equal(checkPackagePrice({ ...good, currency: 'eur' }, PKG), 'wrong_currency');
    assert.equal(checkPackagePrice({ ...good, active: false }, PKG), 'inactive');
    assert.equal(checkPackagePrice({ ...good, type: 'recurring' }, PKG), 'not_one_time');
    assert.equal(checkPackagePrice(null, PKG), 'not_a_price');
  });

  test('price guard reads the existing $5 Cry808 price env var and caches a good price', async () => {
    const calls = [];
    const stripe = { prices: { retrieve: async (id) => { calls.push(id); return good; } } };
    const guard = createPriceGuard({ stripe, env: { STRIPE_PRICE_ID_PRIORITY: 'price_existing_5' }, log: () => {} });
    assert.equal(await guard(PKG), 'price_existing_5');
    assert.equal(await guard(PKG), 'price_existing_5');
    assert.deepEqual(calls, ['price_existing_5']);
    const bad = createPriceGuard({ stripe: { prices: { retrieve: async () => ({ ...good, unit_amount: 1000 }) } }, env: { STRIPE_PRICE_ID_PRIORITY: 'p' }, log: () => {} });
    assert.equal(await bad(PKG), null);
    const none = createPriceGuard({ stripe, env: {}, log: () => {} });
    assert.equal(await none(PKG), null);
  });
});

// ── Route ─────────────────────────────────────────────────────────────────────
function fakeDb({ failInsertCode } = {}) {
  const rows = [];
  return {
    rows,
    async query(sql, params = []) {
      if (/^SELECT 1 FROM music_submissions WHERE bundle_ref/.test(sql)) return { rows: rows.filter((r) => r.params[11] === params[0]) };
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

async function withApp(deps, fn, slug = 'cry808-custom-1') {
  const app = express();
  app.use(express.json());
  app.use('/api/packages', createPackagesRouter(deps));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}/api/packages/${slug}/checkout`); } finally { server.close(); }
}

const png = () => new Blob([Buffer.from('89504e470d0a1a0a', 'hex')], { type: 'image/png' });
const validForm = (over = {}, { cover = true, extras = 2 } = {}) => {
  const fd = new FormData();
  const fields = {
    artist_name: 'Test Artist', email: 'artist@example.invalid', instagram_url: '@testartist',
    spotify_url: 'https://open.spotify.com/track/abc', content: 'Please mention my tour.', order_ref: REF, ...over,
  };
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) v.forEach((x) => fd.append(k, x));
    else if (v !== undefined) fd.append(k, v);
  }
  if (cover) fd.append('image', png(), 'cover.png');
  for (let i = 0; i < extras; i++) fd.append('additional_images', png(), `pic${i}.png`);
  return fd;
};

const ORIGIN = 'https://pluggpress.com';
const okStripe = (created) => ({ checkout: { sessions: { create: async (p) => { created.push(p); return { id: 'cs_new', url: 'https://checkout.stripe.test/cs_new' }; } } } });
const okPrice = async () => 'price_existing_5';
let up = 0;
const okUpload = (uploads) => async (buf, folder, o) => { uploads.push(o); return `https://media.cry808.test/cry808/submissions/${++up}.png`; };

describe('POST /api/packages/cry808-custom-1/checkout', () => {
  test('creates ONE pending custom row + ONE $5 session on the existing price; all images uploaded', async () => {
    const db = fakeDb(); const created = []; const uploads = [];
    await withApp({ stripe: okStripe(created), db, verifiedPrice: okPrice, uploadArtwork: okUpload(uploads) }, async (url) => {
      const r = await fetch(url, { method: 'POST', body: validForm({ snippet_urls: ['https://snippets.example/1.mp3', 'https://snippets.example/2'] }, { extras: 4 }), headers: { Origin: ORIGIN } });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { url: 'https://checkout.stripe.test/cs_new' });
    });
    assert.equal(uploads.length, 5);
    assert.ok(uploads.every((o) => o.site === 'cry808'));
    assert.equal(db.rows.length, 1);
    const p = db.rows[0].params;
    assert.equal(p[0], 'Test Artist');
    assert.equal(p[2], 'Please mention my tour.');
    assert.equal(p[7], '@testartist');
    assert.match(p[8], /^https:\/\/media\.cry808\.test\//);
    assert.equal(p[9], 'custom');
    assert.equal(p[10], 500);
    assert.equal(p[11], REF);
    assert.equal(p[12], 'cry808_custom_1');
    const details = JSON.parse(p[13]);
    assert.equal(details.additional_images.length, 4);
    assert.deepEqual(details.snippet_links, ['https://snippets.example/1.mp3', 'https://snippets.example/2']);
    assert.equal(db.rows[0].stripe_session_id, 'cs_new');
    assert.equal(created.length, 1);
    const s = created[0];
    assert.deepEqual(s.line_items, [{ price: 'price_existing_5', quantity: 1 }]);
    assert.equal(s.mode, 'payment');
    assert.equal(s.success_url, `${ORIGIN}/submit-cry808-custom-1?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(s.cancel_url, `${ORIGIN}/submit-cry808-custom-1?checkout=canceled`);
    assert.deepEqual(s.metadata, { source: 'server808', package: 'cry808_custom_1', order_ref: REF, submission_id: '41' });
    assert.equal(s.payment_intent_data.metadata.submission_type, undefined);
    assert.equal(s.payment_intent_data.metadata.email, undefined);
  });

  test('validation: required fields, links, images, snippets, order reference', async () => {
    const cases = [
      [validForm({ artist_name: '' }), 400],
      [validForm({ email: 'nope' }), 400],
      [validForm({ instagram_url: '' }), 400],
      [validForm({ spotify_url: '' }), 400],                                       // no music link
      [validForm({ spotify_url: 'javascript:alert(1)' }), 400],
      [validForm({ snippet_urls: ['not a link'] }), 400],
      [validForm({ snippet_urls: Array.from({ length: 6 }, (_, i) => `https://s.example/${i}`) }), 400],
      [validForm({ order_ref: 'df_' + 'a'.repeat(32) }), 400],
      [validForm({ order_ref: '' }), 400],
      [validForm({ content: 'x'.repeat(10001) }), 400],
      [validForm({}, { cover: false }), 400],                                      // cover required
      [validForm({}, { extras: 5 }), 400],                                         // max 4 extra pictures
    ];
    for (const [fd, status] of cases) {
      const db = fakeDb(); const created = [];
      await withApp({ stripe: okStripe(created), db, verifiedPrice: okPrice, uploadArtwork: okUpload([]) }, async (url) => {
        const r = await fetch(url, { method: 'POST', body: fd, headers: { Origin: ORIGIN } });
        assert.equal(r.status, status);
      });
      assert.equal(db.rows.length, 0);
      assert.equal(created.length, 0);
    }
  });

  test('rejects SVG and oversized images', async () => {
    for (const [blob, name] of [
      [new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'x.svg'],
      [new Blob([Buffer.alloc(5 * 1024 * 1024 + 1)], { type: 'image/png' }), 'big.png'],
    ]) {
      const db = fakeDb();
      await withApp({ stripe: okStripe([]), db, verifiedPrice: okPrice, uploadArtwork: okUpload([]) }, async (url) => {
        const fd = validForm({}, { cover: false, extras: 0 });
        fd.append('image', blob, name);
        const r = await fetch(url, { method: 'POST', body: fd, headers: { Origin: ORIGIN } });
        assert.equal(r.status, 400);
      });
      assert.equal(db.rows.length, 0);
    }
  });

  test('unknown package -> 404; foreign origin -> 403; price not verified -> 503 (nothing saved)', async () => {
    let db = fakeDb();
    await withApp({ stripe: okStripe([]), db, verifiedPrice: okPrice, uploadArtwork: okUpload([]) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 404);
    }, 'cry808-custom-99');
    await withApp({ stripe: okStripe([]), db, verifiedPrice: okPrice, uploadArtwork: okUpload([]) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: 'https://evil.example' } })).status, 403);
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: 'https://cry808.com' } })).status, 403);
    });
    assert.equal(db.rows.length, 0);
    db = fakeDb();
    await withApp({ stripe: okStripe([]), db, verifiedPrice: async () => null, uploadArtwork: okUpload([]) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 503);
    });
    await withApp({ stripe: okStripe([]), db, verifiedPrice: async () => { throw new Error('stripe down'); }, uploadArtwork: okUpload([]) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 503);
    });
    assert.equal(db.rows.length, 0);
  });

  test('same order reference twice -> 409, one row, one session, no second upload', async () => {
    const db = fakeDb(); const created = []; const uploads = [];
    await withApp({ stripe: okStripe(created), db, verifiedPrice: okPrice, uploadArtwork: okUpload(uploads) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 200);
      const n = uploads.length;
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 409);
      assert.equal(uploads.length, n);
    });
    assert.equal(db.rows.length, 1);
    assert.equal(created.length, 1);
    // Unique-index race (both requests passed the pre-check) is also a 409.
    await withApp({ stripe: okStripe([]), db: fakeDb({ failInsertCode: '23505' }), verifiedPrice: okPrice, uploadArtwork: okUpload([]) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 409);
    });
  });

  test('Stripe failure -> 500 and the orphan row is marked abandoned; upload failure -> 500, nothing saved', async () => {
    const db = fakeDb();
    const stripe = { checkout: { sessions: { create: async () => { throw new Error('stripe down'); } } } };
    await withApp({ stripe, db, verifiedPrice: okPrice, uploadArtwork: okUpload([]) }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 500);
    });
    assert.equal(db.rows[0].payment_status, 'abandoned');
    const db2 = fakeDb();
    await withApp({ stripe: okStripe([]), db: db2, verifiedPrice: okPrice, uploadArtwork: async () => { throw new Error('storage down'); } }, async (url) => {
      assert.equal((await fetch(url, { method: 'POST', body: validForm(), headers: { Origin: ORIGIN } })).status, 500);
    });
    assert.equal(db2.rows.length, 0);
  });
});

describe('package emails', () => {
  const sub = {
    id: 12, artist_name: 'Test <b>Artist</b>', email: 'artist@example.invalid', instagram_url: '@test',
    spotify_url: 'https://open.spotify.com/track/abc', youtube_url: 'javascript:alert(1)',
    content: 'Tour <script>x</script>', image_url: 'https://media.cry808.test/c.png',
    package: 'cry808_custom_1', payment_amount: 500, bundle_ref: REF, stripe_session_id: 'cs_pkg_1',
    package_details: { additional_images: ['https://media.cry808.test/1.png', 'javascript:x'], snippet_links: ['https://s.example/1'] },
  };

  test('owner email: package name, $5.00, all services, every link and picture; input escaped', () => {
    const { subject, html } = buildPackageOwnerEmail(sub);
    assert.match(subject, /Cry808 Custom 1/);
    assert.match(html, /\$5\.00 paid/);
    for (const s of PKG.services) assert.ok(html.includes(s), s);
    assert.ok(html.includes('https://media.cry808.test/c.png'));
    assert.ok(html.includes('https://media.cry808.test/1.png'));
    assert.ok(html.includes('https://s.example/1'));
    assert.ok(html.includes('@test'));
    assert.ok(html.includes('Tour &lt;script&gt;'));
    assert.ok(!html.includes('<script>'));
    assert.ok(!html.includes('javascript:'));
    assert.ok(html.includes('Nothing is published automatically'));
  });

  test('customer email: package name, $5.00, services; no internal IDs', () => {
    const { subject, html } = buildPackageCustomerEmail(sub);
    assert.match(subject, /Cry808 Custom 1 confirmed/);
    assert.match(html, /\$5\.00/);
    for (const s of PKG.services) assert.ok(html.includes(s), s);
    assert.ok(html.includes('Test &lt;b&gt;Artist&lt;/b&gt;'));
    assert.ok(!html.includes('cs_pkg_1'));
    assert.ok(!html.includes(REF));
  });
});

describe('package SQL against a throwaway database', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let pool; let store;
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|s808-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString: TEST_DB, max: 6 });
    const dbsql = fs.readFileSync(new URL('../db.sql', import.meta.url), 'utf8');
    await pool.query(dbsql.match(/CREATE TABLE IF NOT EXISTS music_submissions \([\s\S]*?\n\);/)[0]);
    for (const f of ['add_soundcloud_to_submissions.sql', 'add-submission-fields.sql', 'add-stripe-checkout-session.sql', 'add-double-feature-bundle.sql', 'add-custom-packages.sql', 'add-custom-packages.sql']) {
      await pool.query(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8')); // last one twice: re-runnable
    }
    store = createPgWebhookStore(pool);
    await pool.query("DELETE FROM music_submissions WHERE email = 'pkg-test@example.invalid'");
  });
  after(async () => { await pool?.query("DELETE FROM music_submissions WHERE email = 'pkg-test@example.invalid'"); await pool?.end(); });

  const insertPkg = (ref, session) => pool.query(
    `INSERT INTO music_submissions (artist_name, email, content, submission_type, payment_amount, payment_status, bundle_ref, package, package_details, stripe_session_id)
     VALUES ('T', 'pkg-test@example.invalid', '', 'custom', 500, 'pending', $1, 'cry808_custom_1', $2, $3) RETURNING id`,
    [ref, JSON.stringify({ additional_images: ['https://m.test/1.png'], snippet_links: [] }), session]);

  test("migration allows 'custom' + every older type; order reference is unique", async () => {
    assert.ok((await insertPkg('c1_' + 'c'.repeat(32), 'cs_psql_1')).rows[0].id);
    await assert.rejects(insertPkg('c1_' + 'c'.repeat(32), 'cs_psql_2'), (e) => e.code === '23505');
    for (const t of ['regular', 'featured', 'free', 'priority', 'genius', 'bundle']) {
      await pool.query("INSERT INTO music_submissions (artist_name, email, content, submission_type, payment_amount) VALUES ('T','pkg-test@example.invalid','x',$1,0)", [t]);
    }
    await assert.rejects(pool.query("INSERT INTO music_submissions (artist_name, email, content, submission_type, payment_amount) VALUES ('T','pkg-test@example.invalid','x','bogus',0)"), (e) => e.code === '23514');
  });

  test('webhook store completes a package row once with $5 and returns its details', async () => {
    const ref = 'c1_' + 'd'.repeat(32);
    const id = String((await insertPkg(ref, 'cs_psql_ok')).rows[0].id);
    const notified = [];
    const s = pkgSession({ id: 'cs_psql_ok', metadata: { ...pkgSession().metadata, order_ref: ref, submission_id: id } });
    const deps = { store, notifyCompleted: async (r) => notified.push(r) };
    const out = await Promise.all([1, 2, 3].map(() => processStripeEvent(ev('checkout.session.completed', s), deps)));
    assert.equal(out.filter((o) => o === 'completed').length, 1);
    const row = (await pool.query('SELECT payment_status, payment_amount, payment_id FROM music_submissions WHERE id = $1', [id])).rows[0];
    assert.deepEqual(row, { payment_status: 'completed', payment_amount: 500, payment_id: 'pi_pkg_1' });
    assert.equal(notified.length, 1);
    assert.equal(notified[0].package, 'cry808_custom_1');
    assert.deepEqual(notified[0].package_details.additional_images, ['https://m.test/1.png']);
  });
});
