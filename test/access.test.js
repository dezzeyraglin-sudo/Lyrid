// test/access.test.js
//
// Access rules + server-side paywall.
// Run: node test/access.test.js

import assert from 'assert';
import { createMockSupabase, makeRes, harness } from './helpers/mockSupabase.js';

process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test_service_role_key';
delete process.env.PAYWALL_ENFORCED;
delete process.env.FOUNDER_USER_ID;

const { computeAccess, canUse, isAdminUser, accessSummary } = await import('../api/_lib/entitlements.js');
const { paywall, hollowPayload, accessFor } = await import('../api/_lib/paywall.js');
const { FEATURES } = await import('../api/_lib/access-config.js');
const { _setAdminClientForTesting } = await import('../api/_lib/supabase-admin.js');
const { buildServerDigest, nbaPlaysFromAnalysis } = await import('../api/_lib/digest/serverDigest.js');
const { default: accessHandler } = await import('../api/access.js');
const { default: meHandler } = await import('../api/auth/me.js');
const { default: tennisHandler } = await import('../api/tennis/analyze.mjs');
const { default: cs2LinesHandler } = await import('../api/cs2/lines.mjs');

const { test, suite, run } = harness();
const DAY = 864e5;
const future = new Date(Date.now() + 10 * DAY).toISOString();
const past = new Date(Date.now() - 10 * DAY).toISOString();

// Users for the live-mode tests
const USERS = [
  { id: 'free1', email: 'free@x.com', token: 'tok_free' },
  { id: 'mem1', email: 'member@x.com', token: 'tok_member' },
  { id: 'pro1', email: 'pro@x.com', token: 'tok_pro' },
  { id: 'owner', email: 'owner@x.com', token: 'tok_owner', identities: [{ provider: 'discord', id: '999' }] },
  { id: 'comp1', email: 'comp@x.com', token: 'tok_comp' },
];
const PROFILES = [
  { id: 'free1', email: 'free@x.com', tier: 'free' },
  { id: 'mem1', email: 'member@x.com', tier: 'member', subscription_source: 'whop', subscription_id: 'mem_a', subscription_status: 'trialing', subscription_period_end: future },
  { id: 'pro1', email: 'pro@x.com', tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_b', subscription_status: 'active', subscription_period_end: future },
  { id: 'owner', email: 'owner@x.com', tier: 'free' },
  { id: 'comp1', email: 'comp@x.com', tier: 'free', access_override: 'pro' },
];
function live() {
  process.env.MONETIZATION_LAUNCHED = 'true';
  const sb = createMockSupabase({ tables: { profiles: PROFILES, whop_webhook_events: [], subscription_events: [], daily_usage: [] }, users: USERS });
  _setAdminClientForTesting(sb);
  return sb;
}
function off() { delete process.env.MONETIZATION_LAUNCHED; _setAdminClientForTesting(null); }
const req = (token, extra = {}) => ({ method: 'GET', query: {}, headers: token ? { authorization: 'Bearer ' + token } : {}, ...extra });

// ---------------------------------------------------------------------------
suite('computeAccess: who gets what');

test('free / member / pro from active Whop memberships', () => {
  assert.strictEqual(computeAccess({ tier: 'free' }).tier, 'free');
  assert.strictEqual(computeAccess({ tier: 'member', subscription_source: 'whop', subscription_status: 'trialing' }).tier, 'member');
  assert.strictEqual(computeAccess({ tier: 'pro', subscription_source: 'whop', subscription_status: 'active' }).tier, 'pro');
  assert.strictEqual(computeAccess({ tier: 'sharp', subscription_source: 'whop', subscription_status: 'active' }).tier, 'pro');
});

test('canceled keeps access until the paid-through date, then drops', () => {
  const p = { tier: 'pro', subscription_source: 'whop', subscription_status: 'canceled', subscription_period_end: future };
  assert.strictEqual(computeAccess(p).tier, 'pro');
  assert.strictEqual(computeAccess({ ...p, subscription_period_end: past }).tier, 'free');
});

test('expired / refunded / disputed => free', () => {
  for (const s of ['expired', 'refunded', 'disputed', 'unresolved']) {
    assert.strictEqual(computeAccess({ tier: 'pro', subscription_source: 'whop', subscription_status: s, subscription_period_end: future }).tier, 'free', s);
  }
});

test('past_due: grace for 3 days past the paid-through date', () => {
  const p = { tier: 'member', subscription_source: 'whop', subscription_status: 'past_due', subscription_period_end: new Date().toISOString() };
  assert.strictEqual(computeAccess(p).tier, 'member');
  assert.strictEqual(computeAccess(p, { now: Date.now() + 4 * DAY }).tier, 'free');
});

test('lifetime/manual grants and hand-set Pro rows (no status ever written) keep access', () => {
  assert.strictEqual(computeAccess({ tier: 'pro', subscription_source: 'lifetime', subscription_status: 'canceled' }).tier, 'pro');
  assert.strictEqual(computeAccess({ tier: 'pro', subscription_source: null, subscription_status: null }).tier, 'pro');
});

test('access_override comps a user up, never down', () => {
  assert.strictEqual(computeAccess({ tier: 'free', access_override: 'pro' }).tier, 'pro');
  assert.strictEqual(computeAccess({ tier: 'pro', subscription_source: 'whop', subscription_status: 'active', access_override: 'member' }).tier, 'pro');
});

test('owner/admin env lists always get Pro', () => {
  const env = { FOUNDER_USER_ID: 'owner', LYRID_ADMIN_EMAILS: 'Boss@X.com', LYRID_ADMIN_DISCORD_IDS: '42' };
  assert.strictEqual(computeAccess({ tier: 'free' }, { user: { id: 'owner' }, env }).tier, 'pro');
  assert.ok(isAdminUser({ email: 'boss@x.com' }, env));
  assert.ok(isAdminUser({ discordId: '42' }, env));
  assert.ok(!isAdminUser({ id: 'someone' }, env));
  assert.ok(!isAdminUser({ id: 'someone' }, {}));   // nothing configured -> nobody is admin (fail closed)
});

// ---------------------------------------------------------------------------
suite('Tier -> feature map (api/_lib/access-config.js)');

test('free: results only; member: main boards; pro: everything', () => {
  const allowed = (t) => Object.keys(FEATURES).filter(f => canUse(t, f)).sort();
  assert.deepStrictEqual(allowed('free'), ['results.public']);
  assert.deepStrictEqual(allowed('member'), ['mlb.board', 'mlb.deep', 'nba.board', 'nfl.board', 'results.public', 'wnba.board']);
  assert.deepStrictEqual(allowed('pro'), Object.keys(FEATURES).sort());
});

test('access summary carries checkout links and the 21+ line, no banned words', () => {
  const s = accessSummary('free');
  assert.ok(s.checkout.pro.startsWith('https://whop.com/'));
  assert.strictEqual(s.responsible, '21+ | Bet responsibly.');
  const text = JSON.stringify(s).toLowerCase();
  assert.ok(!/\block\b|guarantee/.test(text));
});

// ---------------------------------------------------------------------------
suite('paywall(): server-side enforcement');

const nbaBody = {
  date: '2026-12-17', count: 3,
  candidates: [
    { isBet: true, player: 'Player A', market: 'points', line: 24.5, side: 'over', lean: 'over', engineTier: 'STRONG', verdict: 'TAKE', edge: 3 },
    { isBet: true, player: 'Player B', market: 'rebounds', line: 8.5, side: 'under', lean: 'under', engineTier: 'STRONG', verdict: 'TAKE', edge: 2 },
    { isBet: true, player: 'Player C', market: 'assists', line: 6.5, side: 'over', lean: 'over', engineTier: 'STRONG', verdict: 'TAKE', edge: 1 },
  ],
  players: [{ player: 'Player A' }], playerCards: [{}], verdictBoard: { takes: [1] }, diagnostics: { probe: { secret: 1 } }, reason: null,
};
async function runGated(token, feature, body = nbaBody, extra = {}) {
  const res = makeRes();
  const gate = await paywall(req(token, extra), res, feature, { teaser: (b) => ({ picks: nbaPlaysFromAnalysis(b).plays, total: b.candidates.length }) });
  if (!gate.done) res.status(200).json(body);
  return { res, gate };
}

test('anonymous on the NBA board gets the 2-pick preview, nothing else', async () => {
  live();
  try {
    const { res } = await runGated(null, 'nba.board');
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['x-lyrid-paywall'], 'teaser');
    assert.strictEqual(res.body.teaserPicks.length, 2);
    assert.deepStrictEqual(res.body.candidates, []);
    assert.deepStrictEqual(res.body.players, []);
    assert.deepStrictEqual(res.body.diagnostics, {});
    assert.strictEqual(res.body.paywall.requiredTier, 'member');
    assert.strictEqual(res.body.paywall.total, 3);
    assert.ok(!JSON.stringify(res.body).includes('Player C'));
    assert.strictEqual(res.headers['cache-control'], 'private, no-store');
  } finally { off(); }
});

test('signed-in free user: same preview; Member and Pro get the full board', async () => {
  live();
  try {
    assert.strictEqual((await runGated('tok_free', 'nba.board')).res.body.teaserPicks.length, 2);
    for (const t of ['tok_member', 'tok_pro']) {
      const { res } = await runGated(t, 'nba.board');
      assert.strictEqual(res.body.candidates.length, 3, t);
      assert.strictEqual(res.body.paywall, undefined, t);
    }
  } finally { off(); }
});

test('Pro-only tools: 401 anonymous, 403 free/member, allowed for Pro and comps', async () => {
  live();
  try {
    let r = await runGated(null, 'tennis');
    assert.strictEqual(r.res.statusCode, 401);
    assert.strictEqual(r.res.body.code, 'AUTH_REQUIRED');
    r = await runGated('tok_free', 'parlay.maker');
    assert.strictEqual(r.res.statusCode, 403);
    assert.strictEqual(r.res.body.code, 'UPGRADE_REQUIRED');
    assert.strictEqual(r.res.body.requiredTier, 'pro');
    assert.strictEqual(r.res.body.responsible, '21+ | Bet responsibly.');
    assert.ok(r.res.body.checkout.pro);
    r = await runGated('tok_member', 'cs2');
    assert.strictEqual(r.res.statusCode, 403);
    r = await runGated('tok_pro', 'cs2');
    assert.strictEqual(r.res.statusCode, 200);
    r = await runGated('tok_comp', 'tennis');
    assert.strictEqual(r.res.statusCode, 200);
  } finally { off(); }
});

test('owner listed in FOUNDER_USER_ID gets everything even with a free profile', async () => {
  live();
  process.env.FOUNDER_USER_ID = 'owner';
  try {
    const r = await runGated('tok_owner', 'tennis');
    assert.strictEqual(r.res.statusCode, 200);
  } finally { delete process.env.FOUNDER_USER_ID; off(); }
});

test('forged or expired token is treated as anonymous', async () => {
  live();
  try {
    const r = await runGated('tok_forged', 'cs2');
    assert.strictEqual(r.res.statusCode, 401);
  } finally { off(); }
});

test('in-process cron calls (req.__lyridInternal) bypass; HTTP headers cannot fake it', async () => {
  live();
  try {
    let r = await runGated(null, 'nba.board', nbaBody, { __lyridInternal: true });
    assert.strictEqual(r.res.body.candidates.length, 3);
    r = await runGated(null, 'nba.board', nbaBody, { headers: { 'x-lyrid-internal': 'true', '__lyridinternal': 'true' } });
    assert.strictEqual(r.res.body.candidates.length, 0);
  } finally { off(); }
});

test('server digest (post-digest cron) still gets the full NBA board', async () => {
  live();
  try {
    const fakeNba = async () => ({ default: async (rq, rs) => {
      const g = await paywall(rq, rs, 'nba.board', { teaser: () => ({ picks: [] }) });
      if (g.done) return;
      rs.status(200).json(nbaBody);
    } });
    const fakeNfl = async () => ({ default: async (rq, rs) => rs.status(200).json({ picks: [] }) });
    const out = await buildServerDigest({ date: '2026-12-17', loaders: { nba: fakeNba, nfl: fakeNfl } });
    assert.strictEqual(out.sports.nba.plays, 3);
  } finally { off(); }
});

test('PAYWALL_ENFORCED=false is an instant off switch', async () => {
  live();
  process.env.PAYWALL_ENFORCED = 'false';
  try {
    const r = await runGated(null, 'tennis');
    assert.strictEqual(r.res.statusCode, 200);
  } finally { delete process.env.PAYWALL_ENFORCED; off(); }
});

test('pre-monetization mode (MONETIZATION_LAUNCHED unset) keeps everything open as before', async () => {
  off();
  const r = await runGated(null, 'tennis');
  assert.strictEqual(r.res.statusCode, 200);
});

test('error bodies pass through the teaser wrapper untouched', async () => {
  live();
  try {
    const res = makeRes();
    await paywall(req(null), res, 'nba.board', { teaser: () => ({ picks: [] }) });
    res.status(500).json({ error: 'boom' });
    assert.deepStrictEqual(res.body, { error: 'boom' });
  } finally { off(); }
});

// ---------------------------------------------------------------------------
suite('Real endpoints');

test('tennis/analyze and cs2/lines refuse anonymous and free before doing any work', async () => {
  live();
  try {
    let res = makeRes(); await tennisHandler(req(null, { query: { a: 'x', b: 'y' } }), res);
    assert.strictEqual(res.statusCode, 401);
    res = makeRes(); await cs2LinesHandler(req('tok_free'), res);
    assert.strictEqual(res.statusCode, 403);
  } finally { off(); }
});

test('/api/access reports the right tier for anonymous, free, member, pro', async () => {
  live();
  try {
    const tiers = {};
    for (const [k, t] of [['anon', null], ['free', 'tok_free'], ['member', 'tok_member'], ['pro', 'tok_pro']]) {
      const res = makeRes(); await accessHandler(req(t), res);
      tiers[k] = res.body.tier;
      if (k === 'member') {
        assert.strictEqual(res.body.features['nba.board'].allowed, true);
        assert.strictEqual(res.body.features['parlay.maker'].allowed, false);
      }
    }
    assert.deepStrictEqual(tiers, { anon: 'free', free: 'free', member: 'member', pro: 'pro' });
  } finally { off(); }
});

test('/api/auth/me returns tier + access map for a Member', async () => {
  live();
  try {
    const res = makeRes(); await meHandler(req('tok_member'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.user.tier, 'member');
    assert.strictEqual(res.body.user.isMember, true);
    assert.strictEqual(res.body.user.isPro, false);
    assert.strictEqual(res.body.access.features['nfl.board'].allowed, true);
    assert.strictEqual(res.body.quotas.deep_analyses.limit, 3);
  } finally { off(); }
});

test('hollowPayload keeps the shape but empties every list', () => {
  const h = hollowPayload({ a: [1], b: { c: 1 }, n: 5, s: 'x', reason: 'secret' }, { feature: 'nfl.board', teaserPicks: [1, 2, 3] });
  assert.deepStrictEqual(h.a, []); assert.deepStrictEqual(h.b, {}); assert.strictEqual(h.n, 0); assert.strictEqual(h.s, 'x');
  assert.ok(!('reason' in h));
  assert.strictEqual(h.teaserPicks.length, 2);
});

run();
