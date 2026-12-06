// Read-only finance feed for the PluggPress hub (routes/financeFeed.js).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const { createFinanceFeedRouter, tokenMatches } = await import('../routes/financeFeed.js');

const TOKEN = 'feed-test-' + 'b'.repeat(40);

function fakeDb() {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM revenue_sources/.test(sql)) return { rows: [{ id: 1, name: 'Fiverr' }] };
      if (/FROM revenue_entries/.test(sql)) return { rows: [{ id: 2, date: '2026-11-20', net_amount: '4.00' }] };
      if (/FROM payouts/.test(sql)) return { rows: [] };
      if (/FROM expenses/.test(sql)) return { rows: [{ id: 3, name: 'Domain', date: '2026-11-01' }] };
      throw new Error('unexpected query');
    },
  };
}

async function serve(router) {
  const app = express();
  app.use('/api/finance/feed', router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}/api/finance/feed` };
}

describe('finance feed', () => {
  let db, srv, off;
  before(async () => {
    db = fakeDb();
    srv = await serve(createFinanceFeedRouter({ db, env: { FINANCE_FEED_TOKEN: TOKEN } }));
    off = await serve(createFinanceFeedRouter({ db, env: {} }));
  });
  after(() => { srv.server.close(); off.server.close(); });
  const get = (base, { token, headers = {}, qs = '' } = {}) =>
    fetch(base + qs, { headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });

  test('returns only cry808 rows, with the shared token', async () => {
    const r = await get(srv.base, { token: TOKEN, qs: '?site=cry808' });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const body = await r.json();
    assert.equal(body.site, 'cry808');
    assert.deepEqual(Object.keys(body).sort(), ['entries', 'expenses', 'generatedAt', 'payouts', 'site', 'sources']);
    assert.equal(body.entries[0].date, '2026-11-20');
    assert.ok(db.calls.every((c) => c.params[0] === 'cry808'), 'every query is limited to the site');
    assert.ok(db.calls.every((c) => /^\s*SELECT/i.test(c.sql)), 'read-only');
  });

  test('wrong/missing token -> 401; other sites -> 404', async () => {
    assert.equal((await get(srv.base)).status, 401);
    assert.equal((await get(srv.base, { token: TOKEN + 'x' })).status, 401);
    assert.equal((await get(srv.base, { token: 'short' })).status, 401);
    assert.equal((await get(srv.base, { token: TOKEN, qs: '?site=2koveralls' })).status, 404);
  });

  test('requests through Cloudflare (public tunnel) are refused even with the token', async () => {
    assert.equal((await get(srv.base, { token: TOKEN, headers: { 'CF-Connecting-IP': '1.2.3.4' } })).status, 404);
    assert.equal((await get(srv.base, { token: TOKEN, headers: { 'CF-Ray': 'abc' } })).status, 404);
  });

  test('no token configured -> the route does not exist', async () => {
    assert.equal((await get(off.base, { token: TOKEN })).status, 404);
    assert.equal(tokenMatches(TOKEN, 'short'), false);
    assert.equal(tokenMatches(undefined, TOKEN), false);
    assert.equal(tokenMatches(TOKEN, TOKEN), true);
  });
});
