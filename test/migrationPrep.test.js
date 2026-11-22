// Tests for the Dell-migration preparation changes (Server808):
//   1. config/pgSsl.js        -- optional TLS for a local PostgreSQL, Neon unchanged
//   2. config/trustProxy.js   -- trust proxy for Cloudflare Tunnel
//   3. STRIPE_WEBHOOK_MODE    -- HOLD / LIVE on the real signed-webhook handler
//   4. utils/directPayment.js + POST /api/submissions/submit hardening
//   5. routes/health.js       -- read-only health endpoint
// No network, no real Stripe keys, no real database. The suite at the bottom
// runs real SQL (and boots server.js) only against a THROWAWAY local
// PostgreSQL when TEST_DATABASE_URL is set.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import express from 'express';
import rateLimit from 'express-rate-limit';
import Stripe from 'stripe';

process.env.STRIPE_SECRET_KEY ||= 'sk_test_unit_tests_only';
// utils/storage.js (imported via routes/submissions.js) constructs ImageKit at
// import time, which throws without these. Inert placeholders, never used.
process.env.IMAGEKIT_PUBLIC_KEY ||= 'public_unit_tests_only';
process.env.IMAGEKIT_PRIVATE_KEY ||= 'private_unit_tests_only';
process.env.IMAGEKIT_URL_ENDPOINT ||= 'https://ik.imagekit.io/unit-tests-only';
const TEST_DB = process.env.TEST_DATABASE_URL;

const { pgSslOption, isLocalDatabaseHost } = await import('../config/pgSsl.js');
const { trustProxySetting } = await import('../config/trustProxy.js');
const { stripeWebhookMode } = await import('../utils/stripeWebhookMode.js');
const { checkDirectPayment, PAYMENT_INTENT_ID, insertOncePerPayment } = await import('../utils/directPayment.js');
const { createHealthHandler } = await import('../routes/health.js');
const { createStripeWebhookHandler } = await import('../routes/stripeWebhook.js');
const { createDirectSubmitHandler } = await import('../routes/submissions.js');

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { server, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(() => r())) };
}
// Silences expected console.warn/error noise from the code under test; the
// messages are kept in `captured` so a failing assertion can show them.
const captured = [];
const quiet = async (fn) => {
  const w = console.warn, e = console.error;
  console.warn = console.error = (...a) => { captured.push(a.map(String).join(' ').slice(0, 300)); };
  try { return await fn(); } finally { console.warn = w; console.error = e; }
};

// ── 1. PostgreSQL TLS ─────────────────────────────────────────────────────────
describe('pgSslOption: local PostgreSQL without TLS, Neon unchanged', () => {
  const NEON = 'postgresql://u:p@ep-example-123.us-east-1.aws.neon.tech/neondb?sslmode=require';
  test('default (unset) and "require" keep the exact previous setting', () => {
    assert.deepEqual(pgSslOption(NEON, {}), { rejectUnauthorized: false });
    assert.deepEqual(pgSslOption(NEON, { DATABASE_SSL: '' }), { rejectUnauthorized: false });
    assert.deepEqual(pgSslOption(NEON, { DATABASE_SSL: 'require' }), { rejectUnauthorized: false });
    assert.deepEqual(pgSslOption(undefined, {}), { rejectUnauthorized: false });
  });
  test('"disable" works for Docker service names, loopback and private IPs', () => {
    for (const h of ['server808-postgres', 'postgres', 'localhost', '127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.229', '[::1]']) {
      assert.equal(pgSslOption(`postgresql://u:p@${h}:5432/db`, { DATABASE_SSL: 'disable' }), false, h);
    }
  });
  test('"disable" is refused for a remote host (credentials never sent in clear text)', () => {
    for (const u of [NEON, 'postgresql://u:p@8.8.8.8/db', 'postgresql://u:p@172.32.0.1/db', 'postgresql://u:p@db.example.com/db', 'not a url']) {
      assert.throws(() => pgSslOption(u, { DATABASE_SSL: 'disable' }), /only allowed for a local/);
    }
  });
  test('unknown DATABASE_SSL values are rejected', () => {
    assert.throws(() => pgSslOption(NEON, { DATABASE_SSL: 'off' }), /must be/);
    assert.throws(() => pgSslOption(NEON, { DATABASE_SSL: 'verify-full' }), /must be/);
  });
  test('host classifier', () => {
    assert.equal(isLocalDatabaseHost('ep-x.neon.tech'), false);
    assert.equal(isLocalDatabaseHost(''), false);
    assert.equal(isLocalDatabaseHost('server808-postgres'), true);
  });
});

// ── 2. trust proxy ────────────────────────────────────────────────────────────
describe('TRUST_PROXY for Cloudflare Tunnel', () => {
  test('parsing', () => {
    assert.equal(trustProxySetting(undefined), null);
    assert.equal(trustProxySetting(''), null);
    assert.equal(trustProxySetting('1'), 1);
    assert.equal(trustProxySetting('false'), false);
    assert.deepEqual(trustProxySetting('loopback, 172.30.0.0/16'), ['loopback', '172.30.0.0/16']);
    assert.throws(() => trustProxySetting('true'), /spoof/);
    assert.throws(() => trustProxySetting('0'), /1-5/);
    assert.throws(() => trustProxySetting('99'), /1-5/);
    assert.throws(() => trustProxySetting('everyone'), /unsupported/);
  });

  // Cloudflare appends the real visitor IP as the LAST X-Forwarded-For entry.
  const app = (setting) => {
    const a = express();
    if (setting !== null) a.set('trust proxy', setting);
    a.use(rateLimit({ windowMs: 60_000, max: 2, standardHeaders: true, legacyHeaders: false }));
    a.get('/ip', (req, res) => res.json({ ip: req.ip }));
    return a;
  };
  const get = (base, xff) => fetch(base + '/ip', { headers: xff ? { 'X-Forwarded-For': xff } : {} });

  test('TRUST_PROXY=1: req.ip is the visitor; spoofed left-hand entries are ignored', async () => {
    const s = await listen(app(trustProxySetting('1')));
    try {
      assert.equal((await (await get(s.base, '203.0.113.9')).json()).ip, '203.0.113.9');
      // Same visitor trying to dodge the limit by forging extra XFF entries:
      const r = await get(s.base, '1.1.1.1, 203.0.113.9');
      assert.equal((await r.json()).ip, '203.0.113.9');
      assert.equal((await get(s.base, '9.9.9.9, 203.0.113.9')).status, 429, 'forged entries do not create a new bucket');
      // A different visitor has their own budget.
      assert.equal((await get(s.base, '198.51.100.7')).status, 200);
    } finally { await s.close(); }
  });

  test('unset (Vercel today): Express default untouched, X-Forwarded-For not trusted', async () => {
    const s = await listen(app(trustProxySetting(undefined)));
    try {
      const r = await get(s.base, '203.0.113.9');
      assert.match((await r.json()).ip, /127\.0\.0\.1/);
    } finally { await s.close(); }
  });
});

// ── 3. Webhook HOLD / LIVE ────────────────────────────────────────────────────
describe('STRIPE_WEBHOOK_MODE', () => {
  test('parsing: unset/live -> live, hold -> hold, anything else fails closed to hold', async () => {
    assert.equal(stripeWebhookMode(undefined), 'live');
    assert.equal(stripeWebhookMode(''), 'live');
    assert.equal(stripeWebhookMode(' LIVE '), 'live');
    assert.equal(stripeWebhookMode('hold'), 'hold');
    await quiet(() => { assert.equal(stripeWebhookMode('lve'), 'hold'); assert.equal(stripeWebhookMode('on'), 'hold'); });
  });

  const secret = 'whsec_unit_test_' + 'z'.repeat(24);
  const stripe = new Stripe('sk_test_unit_tests_only');
  let s; let mode = 'hold'; const touched = []; const notified = [];
  const store = {
    async find(id) { touched.push(['find', id]); return { id, stripe_session_id: 'cs_mode', payment_status: 'pending' }; },
    async markCompleted(m) { touched.push(['complete', m.id]); return { id: m.id }; },
    async markAbandoned(m) { touched.push(['abandon', m.id]); return true; },
  };
  before(async () => {
    const a = express();
    a.post('/hook', express.raw({ type: 'application/json' }), createStripeWebhookHandler({
      constructEvent: (b, sig) => stripe.webhooks.constructEvent(b, sig, secret),
      store, notifyCompleted: async (r) => { notified.push(r); }, getMode: () => mode,
    }));
    s = await listen(a);
  });
  after(() => s.close());
  const payload = JSON.stringify({ id: 'evt_mode_1', object: 'event', type: 'checkout.session.completed',
    data: { object: { id: 'cs_mode', object: 'checkout.session', payment_status: 'paid', amount_total: 500, payment_intent: 'pi_x',
      metadata: { submission_id: '7', source: 'server808' } } } });
  const post = (body, sig) => fetch(s.base + '/hook', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(sig ? { 'Stripe-Signature': sig } : {}) }, body });

  test('HOLD: valid signed event -> 200 {held:true}, no database access, no email', async () => {
    mode = 'hold';
    const r = await quiet(() => post(payload, stripe.webhooks.generateTestHeaderString({ payload, secret })));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { received: true, held: true });
    assert.deepEqual(touched, []); assert.deepEqual(notified, []);
  });
  test('HOLD: unsigned / forged / wrong-secret requests are still rejected with 400', async () => {
    mode = 'hold';
    await quiet(async () => {
      assert.equal((await post(payload)).status, 400);
      assert.equal((await post(payload, stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_wrong_' + 'q'.repeat(24) }))).status, 400);
      assert.equal((await post(payload.replace('"amount_total":500', '"amount_total":1'), stripe.webhooks.generateTestHeaderString({ payload, secret }))).status, 400);
    });
    assert.deepEqual(touched, []);
  });
  test('LIVE: the same event is applied exactly as before (once, with notification)', async () => {
    mode = 'live';
    const r = await post(payload, stripe.webhooks.generateTestHeaderString({ payload, secret }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { received: true });
    assert.deepEqual(touched.map((t) => t[0]), ['find', 'complete']);
    assert.equal(notified.length, 1);
  });
});

// ── 4. Direct paid submission (/api/submissions/submit) ───────────────────────
const goodPi = (over = {}) => ({
  id: 'pi_3TestAbcdefgh123', object: 'payment_intent', status: 'succeeded', currency: 'usd',
  amount: 500, amount_received: 500,
  metadata: { artist_name: 'A', email: 'artist@example.invalid', submission_type: 'genius', source: 'server808' },
  ...over,
});
const want = { submissionType: 'genius', email: 'artist@example.invalid', expectedAmount: 500 };

describe('checkDirectPayment', () => {
  test('accepts a PaymentIntent from /create-payment-intent (tagged, and legacy untagged)', () => {
    assert.equal(checkDirectPayment(goodPi(), want), null);
    const { source, ...legacyMd } = goodPi().metadata;
    assert.equal(checkDirectPayment(goodPi({ metadata: legacyMd }), want), null, 'PaymentIntents created before this change');
    assert.equal(checkDirectPayment(goodPi(), { ...want, email: ' Artist@Example.INVALID ' }), null, 'email compared case-insensitively');
  });
  test('rejects mismatched, unrelated or unpaid PaymentIntents', () => {
    const cases = {
      not_found: [null, { object: 'charge' }],
      not_succeeded: [goodPi({ status: 'processing' }), goodPi({ status: 'requires_payment_method' })],
      wrong_currency: [goodPi({ currency: 'eur' })],
      wrong_amount: [goodPi({ amount: 100, amount_received: 100 }), goodPi({ amount: 1000, amount_received: 1000 }), goodPi({ amount_received: 0 })],
      other_source: [goodPi({ metadata: { ...goodPi().metadata, source: 'serverheat' } })],
      // Stripe Checkout PaymentIntents (ArtistHeat's, or our own Checkout flow) have no metadata:
      type_mismatch: [goodPi({ metadata: {} }), goodPi({ metadata: { ...goodPi().metadata, submission_type: 'priority' } })],
      email_mismatch: [goodPi({ metadata: { ...goodPi().metadata, email: 'someone-else@example.invalid' } }), goodPi({ metadata: { submission_type: 'genius' } })],
    };
    for (const [reason, pis] of Object.entries(cases)) for (const pi of pis) assert.equal(checkDirectPayment(pi, want), reason);
  });
  test('legacy "featured" type expects its own $7 amount', () => {
    const pi = goodPi({ amount: 700, amount_received: 700, metadata: { ...goodPi().metadata, submission_type: 'featured' } });
    assert.equal(checkDirectPayment(pi, { ...want, submissionType: 'featured', expectedAmount: 700 }), null);
    assert.equal(checkDirectPayment(pi, { ...want, submissionType: 'featured', expectedAmount: 500 }), 'wrong_amount');
  });
  test('PaymentIntent ID format', () => {
    assert.ok(PAYMENT_INTENT_ID.test('pi_3TestAbcdefgh123'));
    for (const bad of ['', 'cs_test_123456789', 'pi_', 'pi_abc/../x', 'pi_123 OR 1=1', 'ch_12345678']) assert.ok(!PAYMENT_INTENT_ID.test(bad), bad);
  });
});

// In-memory stand-in for the pg pool: understands the queries the route issues,
// and serialises pg_advisory_xact_lock per key like PostgreSQL does.
function fakePool() {
  const used = new Set(); const locks = new Map(); const rows = [];
  const usedQuery = (params) => ({ rowCount: used.has(params[0]) ? 1 : 0, rows: [] });
  return {
    used, rows,
    async query(sql, params) { if (/FROM music_submissions WHERE payment_id/.test(sql)) return usedQuery(params); throw new Error('unexpected: ' + sql); },
    async connect() {
      let release = null;
      const client = {
        async query(sql, params) {
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql)) { if (sql !== 'BEGIN' && release) { release(); release = null; } return {}; }
          if (/pg_advisory_xact_lock/.test(sql)) {
            const key = params[0];
            while (locks.has(key)) await locks.get(key);
            let r; locks.set(key, new Promise((res) => { r = res; })); release = () => { locks.delete(key); r(); };
            return {};
          }
          if (/FROM music_submissions WHERE payment_id/.test(sql)) return usedQuery(params);
          throw new Error('unexpected: ' + sql);
        },
        release() {},
      };
      return client;
    },
    insert: async (fields) => { await new Promise((r) => setTimeout(r, 5)); used.add(fields.payment_id); rows.push(fields); return { rows: [{ id: rows.length, submission_type: fields.submission_type }] }; },
  };
}

describe('POST /api/submissions/submit (direct PaymentIntent flow)', () => {
  let s; let db; let pis; const uploads = []; const emails = [];
  before(async () => {
    db = fakePool();
    pis = new Map();
    const a = express(); a.use(express.json());
    a.post('/submit', createDirectSubmitHandler({
      retrievePaymentIntent: async (id) => {
        if (!pis.has(id)) { const e = new Error('No such payment_intent'); e.type = 'StripeInvalidRequestError'; throw e; }
        return pis.get(id);
      },
      db, insert: db.insert,
      upload: async () => { uploads.push(1); return 'https://media.cry808.com/cry808/submissions/x.png'; },
      notifyOwner: async () => { emails.push('owner'); }, notifyCustomer: async () => { emails.push('customer'); },
    }));
    s = await listen(a);
  });
  after(() => s.close());
  const form = (over = {}) => ({ artist_name: 'A', email: 'artist@example.invalid', title: 'Song', content: 'lyrics', submission_type: 'genius', payment_id: 'pi_3TestAbcdefgh123', ...over });
  const post = (body) => quiet(() => fetch(s.base + '/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

  test('legitimate payment -> 201, stored as completed with the PaymentIntent amount, emails sent', async () => {
    pis.set('pi_3TestAbcdefgh123', goodPi());
    const r = await post(form());
    assert.equal(r.status, 201);
    assert.equal(db.rows.at(-1).payment_status, 'completed');
    assert.equal(db.rows.at(-1).payment_amount, 500);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(emails.sort(), ['customer', 'owner']);
  });
  test('reused PaymentIntent -> 409, nothing inserted', async () => {
    const before = db.rows.length;
    const r = await post(form());
    assert.equal(r.status, 409);
    assert.equal(db.rows.length, before);
  });
  test('concurrent requests with one new PaymentIntent create exactly one submission', async () => {
    pis.set('pi_3TestConcurrent99', goodPi({ id: 'pi_3TestConcurrent99' }));
    const before = db.rows.length;
    const codes = (await Promise.all(Array.from({ length: 6 }, () => post(form({ payment_id: 'pi_3TestConcurrent99' }))))).map((r) => r.status).sort();
    assert.deepEqual(codes, [201, 409, 409, 409, 409, 409]);
    assert.equal(db.rows.length, before + 1);
  });
  test('unrelated / mismatched / unpaid / unknown / malformed -> 4xx, nothing stored or uploaded', async () => {
    const before = db.rows.length; const up = uploads.length;
    pis.set('pi_3ArtistHeatCheckout', goodPi({ id: 'pi_3ArtistHeatCheckout', metadata: {} }));
    pis.set('pi_3OtherSourceTagged', goodPi({ id: 'pi_3OtherSourceTagged', metadata: { ...goodPi().metadata, source: 'serverheat' } }));
    pis.set('pi_3CheapPayment0001', goodPi({ id: 'pi_3CheapPayment0001', amount: 50, amount_received: 50 }));
    pis.set('pi_3NotPaidYet00001', goodPi({ id: 'pi_3NotPaidYet00001', status: 'requires_payment_method' }));
    const expect = [
      [form({ payment_id: 'pi_3ArtistHeatCheckout' }), 400],
      [form({ payment_id: 'pi_3OtherSourceTagged' }), 400],
      [form({ payment_id: 'pi_3CheapPayment0001' }), 400],
      [form({ payment_id: 'pi_3TestAbcdefgh123', submission_type: 'priority' }), 400], // type swap
      [form({ payment_id: 'pi_3TestAbcdefgh123', email: 'thief@example.invalid' }), 400],
      [form({ payment_id: 'pi_3NotPaidYet00001' }), 400],
      [form({ payment_id: 'pi_3DoesNotExist0001' }), 400],
      [form({ payment_id: 'cs_test_checkoutSession' }), 400],
    ];
    for (const [body, code] of expect) assert.equal((await post(body)).status, code, body.payment_id);
    const notPaid = await post(form({ payment_id: 'pi_3NotPaidYet00001' }));
    assert.equal((await notPaid.json()).message, 'Payment not completed', 'unchanged message for the not-paid case');
    assert.equal(db.rows.length, before); assert.equal(uploads.length, up);
  });
});

// ── 5. Health endpoint ────────────────────────────────────────────────────────
describe('GET /api/health', () => {
  const run = async (db, mode = 'live') => {
    const a = express(); a.get('/h', createHealthHandler({ db, getWebhookMode: () => mode, timeoutMs: 100 }));
    const s = await listen(a);
    try { const r = await fetch(s.base + '/h'); return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() }; } finally { await s.close(); }
  };
  test('database reachable -> 200 with only non-sensitive fields', async () => {
    const seen = [];
    const r = await run({ query: async (q) => { seen.push(q); return { rows: [{ '?column?': 1 }] }; } }, 'hold');
    assert.equal(r.status, 200); assert.equal(r.cache, 'no-store');
    assert.deepEqual(Object.keys(r.body).sort(), ['database', 'status', 'stripeWebhookMode', 'uptimeSeconds']);
    assert.equal(r.body.status, 'ok'); assert.equal(r.body.database, 'ok'); assert.equal(r.body.stripeWebhookMode, 'hold');
    assert.deepEqual(seen, ['SELECT 1'], 'read-only: a single SELECT 1');
  });
  test('database error -> 503, error text not exposed', async () => {
    const r = await run({ query: async () => { throw new Error('password authentication failed for user "secret_user"'); } });
    assert.equal(r.status, 503); assert.equal(r.body.database, 'unavailable');
    assert.ok(!JSON.stringify(r.body).includes('secret_user'));
  });
  test('database hanging -> 503 after the timeout', async () => {
    const r = await run({ query: () => new Promise(() => {}) });
    assert.equal(r.status, 503);
  });
});

// ── Real PostgreSQL (throwaway, local only) ───────────────────────────────────
describe('against a throwaway local PostgreSQL', { skip: !TEST_DB && 'TEST_DATABASE_URL not set' }, () => {
  let pg; let pool; let legacyPool;
  before(async () => {
    if (!/@(localhost|127\.0\.0\.1|s808-testdb)[:/]/.test(TEST_DB)) throw new Error('TEST_DATABASE_URL must point at a local throwaway database');
    ({ default: pg } = await import('pg'));
    pool = new pg.Pool({ connectionString: TEST_DB, max: 8, ssl: pgSslOption(TEST_DB, { DATABASE_SSL: 'disable' }) });
    const dbsql = fs.readFileSync(new URL('../db.sql', import.meta.url), 'utf8');
    const create = dbsql.match(/CREATE TABLE IF NOT EXISTS music_submissions \([\s\S]*?\n\);/)[0];
    // Current schema (public) and a pre-migration copy (legacy) to exercise safeInsert's fallback.
    await pool.query(create);
    for (const f of ['add_soundcloud_to_submissions.sql', 'add-submission-fields.sql', 'add-stripe-checkout-session.sql']) {
      await pool.query(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
    }
    // db.sql/migrations never add title / image_url / document_url, but
    // production has them (both INSERT branches in safeInsert write them) --
    // schema drift in the repo; mirror production here.
    const title = `ALTER TABLE music_submissions ADD COLUMN IF NOT EXISTS title VARCHAR(255),
      ADD COLUMN IF NOT EXISTS image_url TEXT, ADD COLUMN IF NOT EXISTS document_url TEXT`;
    await pool.query(title);
    await pool.query('DROP SCHEMA IF EXISTS s808_legacy CASCADE; CREATE SCHEMA s808_legacy');
    await pool.query('SET search_path TO s808_legacy; ' + create + '; '
      + fs.readFileSync(new URL('../migrations/add_soundcloud_to_submissions.sql', import.meta.url), 'utf8') + '; '
      + title + '; SET search_path TO public');
    legacyPool = new pg.Pool({ connectionString: TEST_DB, max: 4, ssl: false, options: '-c search_path=s808_legacy' });
  });
  after(async () => {
    await pool?.query("DELETE FROM music_submissions WHERE email = 'artist@example.invalid'");
    await pool?.query('DROP SCHEMA IF EXISTS s808_legacy CASCADE');
    await legacyPool?.end(); await pool?.end();
  });

  test('DATABASE_SSL=disable connects; the old forced-TLS setting fails against the same server', async () => {
    assert.equal((await pool.query('SELECT 1 AS one')).rows[0].one, 1);
    const old = new pg.Pool({ connectionString: TEST_DB, ssl: { rejectUnauthorized: false }, max: 1 });
    await assert.rejects(old.query('SELECT 1'), /does not support SSL/);
    await old.end();
  });

  const app = async (db) => {
    const a = express(); a.use(express.json());
    a.post('/submit', createDirectSubmitHandler({
      retrievePaymentIntent: async (id) => goodPi({ id }), db,
      upload: async () => null, notifyOwner: async () => {}, notifyCustomer: async () => {},
    }));
    return listen(a);
  };
  const body = (id) => JSON.stringify({ artist_name: 'A', email: 'artist@example.invalid', title: 'Song', content: 'x', submission_type: 'genius', payment_id: id });

  test('real SQL: 8 concurrent requests with one PaymentIntent -> exactly one row', async () => {
    const s = await app(pool);
    try {
      const codes = (await quiet(() => Promise.all(Array.from({ length: 8 }, () =>
        fetch(s.base + '/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body('pi_3DbConcurrent0001') }))))).map((r) => r.status).sort();
      assert.deepEqual(codes, [201, 409, 409, 409, 409, 409, 409, 409], captured.slice(-3).join(' | '));
      const { rows } = await pool.query("SELECT payment_status, payment_amount, submission_type FROM music_submissions WHERE payment_id = 'pi_3DbConcurrent0001'");
      assert.deepEqual(rows, [{ payment_status: 'completed', payment_amount: 500, submission_type: 'genius' }]);
    } finally { await s.close(); }
  });

  test('real SQL: pre-migration schema fallback still works inside the transaction (SAVEPOINT)', async () => {
    const s = await app(legacyPool);
    try {
      const r = await quiet(() => fetch(s.base + '/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body('pi_3DbLegacySchema01') }));
      assert.equal(r.status, 201, captured.slice(-3).join(' | '));
      const { rows } = await legacyPool.query("SELECT submission_type, payment_status FROM music_submissions WHERE payment_id = 'pi_3DbLegacySchema01'");
      assert.deepEqual(rows, [{ submission_type: 'regular', payment_status: 'completed' }]);
    } finally { await s.close(); }
  });

  test('insertOncePerPayment rolls back when the insert fails', async () => {
    await assert.rejects(insertOncePerPayment(pool, 'pi_3DbRollback000001', async (c) => {
      await c.query(`INSERT INTO music_submissions (artist_name, email, content, submission_type, payment_amount, payment_id, payment_status)
                     VALUES ('A', 'artist@example.invalid', 'x', 'genius', 500, 'pi_3DbRollback000001', 'completed')`);
      throw new Error('boom');
    }), /boom/);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM music_submissions WHERE payment_id = 'pi_3DbRollback000001'")).rows[0].n, 0);
  });

  test('server.js boots with the Dell settings: /api/health ok, webhook HOLD still verifies signatures', async () => {
    const port = 15000 + Math.floor(Math.random() * 2000);
    const child = spawn(process.execPath, ['server.js'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, PORT: String(port), DATABASE_URL: TEST_DB, DATABASE_SSL: 'disable', TRUST_PROXY: '1',
        STRIPE_WEBHOOK_MODE: 'hold', STRIPE_WEBHOOK_SECRET: 'whsec_boot_test_' + 'k'.repeat(24), JWT_SECRET: 'boot-test-only' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    try {
      for (let i = 0; i < 50 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
      const base = `http://127.0.0.1:${port}`;
      const h = await fetch(base + '/api/health', { headers: { 'X-Forwarded-For': '203.0.113.50' } });
      assert.equal(h.status, 200, out);
      assert.deepEqual({ ...(await h.json()), uptimeSeconds: 0 }, { status: 'ok', database: 'ok', stripeWebhookMode: 'hold', uptimeSeconds: 0 });
      const w = await fetch(base + '/api/stripe/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"type":"checkout.session.completed"}' });
      assert.equal(w.status, 400, 'unsigned webhook rejected even in HOLD');
    } finally { child.kill(); }
  });
});
