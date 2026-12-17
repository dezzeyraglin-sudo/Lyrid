// Tests for api/auth/me.js
//
// Covers: pre-monetization mode, unauthenticated request, authenticated
// requests across tier values, OPTIONS preflight, wrong methods.

import assert from 'assert';

// Set env vars BEFORE importing the handler
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test_service_role_key';
delete process.env.MONETIZATION_LAUNCHED;  // default pre-monetization mode

const { default: handler } = await import('../api/auth/me.js');
const { _setAdminClientForTesting } = await import('../api/_lib/supabase-admin.js');
const { createMockSupabase } = await import('./helpers/mockSupabase.js');

let passed = 0, failed = 0;
const allTests = [];
function test(name, fn) { allTests.push({ name, fn }); }
function suite(name) { allTests.push({ name, isSuite: true }); }

async function runAll() {
  for (const t of allTests) {
    if (t.isSuite) {
      console.log(`\n${t.name}`);
      continue;
    }
    try {
      await t.fn();
      console.log(`  PASS  ${t.name}`);
      passed++;
    } catch (e) {
      console.log(`  FAIL  ${t.name}`);
      console.log(`        ${e.message}`);
      failed++;
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

function makeReq({ method = 'GET', headers = {} } = {}) {
  return { method, headers };
}
function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    headersSent: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
    end() { this.headersSent = true; return this; }
  };
}

// =============================================================
// PRE-MONETIZATION MODE (MONETIZATION_LAUNCHED not set)
// =============================================================

suite('Pre-monetization mode');

test('returns Pro user state for any request (no auth needed)', async () => {
  const req = makeReq();
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.authenticated, true);
  assert.strictEqual(res.body.user.tier, 'pro');
  assert.strictEqual(res.body.user.isPro, true);
  assert.strictEqual(res.body.user.isSharp, false);
  assert.strictEqual(res.body.preMonetization, true);
});

test('does not fetch daily usage in pre-monetization (would fail with no DB)', async () => {
  const req = makeReq();
  const res = makeRes();
  await handler(req, res);
  assert.strictEqual(res.body.usage, null);
});

// =============================================================
// METHOD HANDLING
// =============================================================

suite('HTTP method handling');

test('OPTIONS returns 200 with CORS headers', async () => {
  const req = makeReq({ method: 'OPTIONS' });
  const res = makeRes();
  await handler(req, res);
  assert.strictEqual(res.statusCode, 200);
  assert.ok(res.headers['Access-Control-Allow-Origin']);
});

test('POST is rejected with 405', async () => {
  const req = makeReq({ method: 'POST' });
  const res = makeRes();
  await handler(req, res);
  assert.strictEqual(res.statusCode, 405);
});

// =============================================================
// LIVE MODE — MONETIZATION_LAUNCHED=true
// =============================================================

suite('Live monetization mode');

test('unauthenticated request returns 401 when monetization launched', async () => {
  process.env.MONETIZATION_LAUNCHED = 'true';

  const req = makeReq();  // no Authorization header
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.authenticated, false);
  assert.strictEqual(res.body.code, 'AUTH_REQUIRED');

  delete process.env.MONETIZATION_LAUNCHED;
});

function liveMock(profile, user) {
  return createMockSupabase({
    tables: { profiles: [profile], daily_usage: [{ user_id: profile.id, date: 'x', deep_analyses_count: 0 }], whop_webhook_events: [], subscription_events: [] },
    users: [{ ...user, token: 'valid_token' }],
  });
}

test('authenticated Pro user returns tier=pro and usage', async () => {
  process.env.MONETIZATION_LAUNCHED = 'true';
  _setAdminClientForTesting(liveMock(
    { id: 'uuid-pro-user', email: 'pro@example.com', tier: 'pro', subscription_source: 'whop', subscription_status: 'active', subscription_period_end: '2099-07-01T00:00:00Z' },
    { id: 'uuid-pro-user', email: 'pro@example.com' }));

  const req = makeReq({ headers: { authorization: 'Bearer valid_token' } });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.authenticated, true);
  assert.strictEqual(res.body.user.id, 'uuid-pro-user');
  assert.strictEqual(res.body.user.tier, 'pro');
  assert.strictEqual(res.body.user.isPro, true);
  assert.strictEqual(res.body.user.isSharp, false);
  assert.strictEqual(res.body.preMonetization, false);
  assert.strictEqual(res.body.access.tier, 'pro');

  _setAdminClientForTesting(null);
  delete process.env.MONETIZATION_LAUNCHED;
});

test('free tier user gets tier=free, isPro=false', async () => {
  process.env.MONETIZATION_LAUNCHED = 'true';
  _setAdminClientForTesting(liveMock({ id: 'uuid-free', email: 'free@example.com', tier: 'free' }, { id: 'uuid-free', email: 'free@example.com' }));

  const req = makeReq({ headers: { authorization: 'Bearer valid_token' } });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.user.tier, 'free');
  assert.strictEqual(res.body.user.isPro, false);
  assert.strictEqual(res.body.user.isSharp, false);
  assert.strictEqual(res.body.access.features['nba.board'].allowed, false);

  _setAdminClientForTesting(null);
  delete process.env.MONETIZATION_LAUNCHED;
});

test('legacy sharp tier is treated as Pro (isPro and isSharp true)', async () => {
  process.env.MONETIZATION_LAUNCHED = 'true';
  _setAdminClientForTesting(liveMock(
    { id: 'uuid-sharp', email: 's@example.com', tier: 'sharp', subscription_source: 'whop', subscription_status: 'active', subscription_period_end: '2099-12-01' },
    { id: 'uuid-sharp', email: 's@example.com' }));

  const req = makeReq({ headers: { authorization: 'Bearer valid_token' } });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.body.user.tier, 'pro');
  assert.strictEqual(res.body.user.isPro, true);
  assert.strictEqual(res.body.user.isSharp, true);

  _setAdminClientForTesting(null);
  delete process.env.MONETIZATION_LAUNCHED;
});

test('invalid token returns 401', async () => {
  process.env.MONETIZATION_LAUNCHED = 'true';

  const mockSupabase = {
    auth: {
      async getUser(token) {
        return { data: { user: null }, error: { message: 'Invalid token' } };
      }
    },
    from() { throw new Error('should not query DB for invalid token'); }
  };

  _setAdminClientForTesting(mockSupabase);

  const req = makeReq({ headers: { authorization: 'Bearer bogus_token' } });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(res.body.code, 'AUTH_REQUIRED');

  _setAdminClientForTesting(null);
  delete process.env.MONETIZATION_LAUNCHED;
});

test('missing Bearer prefix returns 401', async () => {
  process.env.MONETIZATION_LAUNCHED = 'true';

  const req = makeReq({ headers: { authorization: 'just_a_token_no_bearer' } });
  const res = makeRes();
  await handler(req, res);

  assert.strictEqual(res.statusCode, 401);

  delete process.env.MONETIZATION_LAUNCHED;
});

runAll();
