// test/whop-webhook.test.js
//
// Whop payment automation: signature checks, every lifecycle event, repeats,
// out-of-order deliveries, unmatched buyers + login reconcile.
// Run: node test/whop-webhook.test.js

import assert from 'assert';
import { createMockSupabase, makeRes, harness } from './helpers/mockSupabase.js';

const SECRET = 'ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.WHOP_WEBHOOK_SECRET = SECRET;
process.env.WHOP_PRO_PRODUCT_ID = 'prod_lmpUuEximUX8d';
process.env.WHOP_MEMBER_PRODUCT_ID = 'prod_zcXCHFY02Q5pf';
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test_service_role_key';
delete process.env.WHOP_API_KEY;
delete process.env.WHOP_DISCORD_NOTIFY;

const whop = await import('../api/_lib/whop.js');
const { default: handler, applyWhopEvent } = await import('../api/webhooks/whop.js');
const { reconcileEntitlement } = await import('../api/_lib/reconcile-entitlement.js');
const { _setAdminClientForTesting } = await import('../api/_lib/supabase-admin.js');
const { computeAccess } = await import('../api/_lib/entitlements.js');

const { test, suite, run } = harness();
const PRO = 'prod_lmpUuEximUX8d', MEMBER = 'prod_zcXCHFY02Q5pf';
const FUTURE = new Date(Date.now() + 20 * 864e5).toISOString();
const PAST = new Date(Date.now() - 2 * 864e5).toISOString();

let seq = 0;
function delivery(type, data, { id, ts, secret = SECRET, timestamp } = {}) {
  const webhookId = id || 'msg_test_' + (++seq);
  const t = ts || Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ id: webhookId, type, api_version: 'v1', timestamp: timestamp || new Date(t * 1000).toISOString(), data });
  return {
    method: 'POST',
    rawBody: body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': webhookId,
      'webhook-timestamp': String(t),
      'webhook-signature': whop.signWhopPayload(body, { id: webhookId, timestamp: t, secret }),
    },
  };
}
function membership(over = {}) {
  return { id: 'mem_1', status: 'active', product: { id: PRO }, user: { id: 'user_w1', email: 'buyer@example.com' },
    renewal_period_end: FUTURE, cancel_at_period_end: false, ...over };
}
function setup(opts = {}) {
  const sb = createMockSupabase({
    tables: {
      profiles: [{ id: 'u1', email: 'buyer@example.com', tier: 'free', subscription_source: null, subscription_id: null, subscription_status: null, ...(opts.profile || {}) }],
      whop_webhook_events: [], subscription_events: [],
      ...(opts.tables || {}),
    },
    users: [{ id: 'u1', email: 'buyer@example.com', token: 'tok_u1', identities: [{ provider: 'discord', id: 'd111' }] }, ...(opts.users || [])],
    missingTables: opts.missingTables || [],
    allowedTiers: opts.allowedTiers,
  });
  _setAdminClientForTesting(sb);
  return sb;
}
async function send(req) { const res = makeRes(); await handler(req, res); return res; }
const profile = (sb, id = 'u1') => sb.db.profiles.find(p => p.id === id);

// ---------------------------------------------------------------------------
suite('Signature verification (Standard Webhooks, Whop ws_ secret)');

test('matches the worked example in the Whop docs', () => {
  const body = '{"id":"msg_bQPHmO2eBnHYtWWuxAN9K3Xd","type":"payment.succeeded","api_version":"v1"}';
  const r = whop.verifyWhopSignature(body, {
    'webhook-id': 'msg_bQPHmO2eBnHYtWWuxAN9K3Xd', 'webhook-timestamp': '1786381404',
    'webhook-signature': 'v1,046B11XXOpx7zrQSTM+XYW8FwYZ+NqHCuvMDAF5Wr/A=',
  }, SECRET, { toleranceSec: null });
  assert.deepStrictEqual(r, { ok: true });
});

test('legacy whsec_ (base64) secrets still verify', () => {
  const secret = 'whsec_' + Buffer.from('legacy-key-bytes').toString('base64');
  const body = '{"a":1}'; const ts = Math.floor(Date.now() / 1000);
  const sig = whop.signWhopPayload(body, { id: 'msg_x', timestamp: ts, secret });
  assert.ok(whop.verifyWhopSignature(body, { 'webhook-id': 'msg_x', 'webhook-timestamp': String(ts), 'webhook-signature': sig }, secret).ok);
});

test('wrong signature, tampered body, missing headers and stale timestamps are rejected', () => {
  const d = delivery('membership.activated', membership());
  assert.strictEqual(whop.verifyWhopSignature(d.rawBody, { ...d.headers, 'webhook-signature': 'v1,AAAA' }, SECRET).reason, 'mismatch');
  assert.strictEqual(whop.verifyWhopSignature(d.rawBody.replace('mem_1', 'mem_2'), d.headers, SECRET).reason, 'mismatch');
  assert.strictEqual(whop.verifyWhopSignature(d.rawBody, { 'webhook-id': 'x' }, SECRET).reason, 'missing_headers');
  const old = delivery('membership.activated', membership(), { ts: Math.floor(Date.now() / 1000) - 600 });
  assert.strictEqual(whop.verifyWhopSignature(old.rawBody, old.headers, SECRET).reason, 'timestamp_out_of_range');
  assert.strictEqual(whop.verifyWhopSignature(d.rawBody, d.headers, '').reason, 'no_secret');
});

test('one valid signature among several is accepted', () => {
  const d = delivery('membership.activated', membership());
  const h = { ...d.headers, 'webhook-signature': 'v1,bm9wZQ== ' + d.headers['webhook-signature'] };
  assert.ok(whop.verifyWhopSignature(d.rawBody, h, SECRET).ok);
});

test('handler: 401 on bad signature, nothing written', async () => {
  const sb = setup();
  const d = delivery('membership.activated', membership());
  d.headers['webhook-signature'] = 'v1,' + Buffer.from('x'.repeat(32)).toString('base64');
  const res = await send(d);
  assert.strictEqual(res.statusCode, 401);
  assert.strictEqual(sb.calls.length, 0);
});

test('handler: refuses everything (503) when WHOP_WEBHOOK_SECRET is missing', async () => {
  setup();
  delete process.env.WHOP_WEBHOOK_SECRET;
  try {
    const res = await send(delivery('membership.activated', membership()));
    assert.strictEqual(res.statusCode, 503);
  } finally { process.env.WHOP_WEBHOOK_SECRET = SECRET; }
});

test('handler: 405 for GET', async () => {
  const res = makeRes(); await handler({ method: 'GET', headers: {} }, res);
  assert.strictEqual(res.statusCode, 405);
});

// ---------------------------------------------------------------------------
suite('Product -> tier');

test('Pro and Member products map to pro/member; plan id lists work; unknown is null', () => {
  assert.strictEqual(whop.tierForWhop({ productId: PRO }), 'pro');
  assert.strictEqual(whop.tierForWhop({ productId: MEMBER }), 'member');
  const env = { WHOP_MEMBER_PLAN_IDS: 'plan_month, plan_week', WHOP_PRO_PRODUCT_ID: PRO };
  assert.strictEqual(whop.tierForWhop({ planId: 'plan_week' }, env), 'member');
  assert.strictEqual(whop.tierForWhop({ productId: 'prod_other' }), null);
});

// ---------------------------------------------------------------------------
suite('Lifecycle events end to end (handler + mocked Supabase)');

test('trial start on Member -> tier member, status trialing', async () => {
  const sb = setup();
  const res = await send(delivery('membership.activated', membership({ status: 'trialing', product: { id: MEMBER } })));
  assert.strictEqual(res.statusCode, 200);
  const p = profile(sb);
  assert.strictEqual(p.tier, 'member');
  assert.strictEqual(p.subscription_status, 'trialing');
  assert.strictEqual(p.subscription_id, 'mem_1');
  assert.strictEqual(computeAccess(p).tier, 'member');
  assert.strictEqual(sb.db.whop_webhook_events[0].status, 'processed');
});

test('Pro purchase -> tier pro with paid-through date', async () => {
  const sb = setup();
  await send(delivery('membership.activated', membership()));
  assert.strictEqual(profile(sb).tier, 'pro');
  assert.strictEqual(profile(sb).subscription_period_end, FUTURE);
});

test('repeat delivery of the same webhook-id is a no-op', async () => {
  const sb = setup();
  const d = delivery('membership.activated', membership(), { id: 'msg_dup' });
  await send(d);
  const updatesAfterFirst = sb.calls.filter(c => c.table === 'profiles' && c.op === 'update').length;
  profile(sb).tier = 'free'; // if the repeat were processed it would set pro again
  const res2 = await send(d);
  assert.strictEqual(res2.statusCode, 200);
  assert.strictEqual(res2.body.duplicate, true);
  assert.strictEqual(sb.calls.filter(c => c.table === 'profiles' && c.op === 'update').length, updatesAfterFirst);
  assert.strictEqual(profile(sb).tier, 'free');
});

test('a delivery that crashed half-way is retried, not skipped', async () => {
  const sb = setup({ tables: { whop_webhook_events: [{ webhook_id: 'msg_retry', status: 'error' }] } });
  const res = await send(delivery('membership.activated', membership(), { id: 'msg_retry' }));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(profile(sb).tier, 'pro');
});

test('renewal (payment.succeeded without product) keeps tier, sets active', async () => {
  const sb = setup({ profile: { tier: 'member', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'past_due' } });
  await send(delivery('payment.succeeded', { id: 'pay_1', membership_id: 'mem_1', user: { email: 'buyer@example.com' } }));
  assert.strictEqual(profile(sb).tier, 'member');
  assert.strictEqual(profile(sb).subscription_status, 'active');
});

test('cancel at period end -> flag saved, access kept until the paid-through date', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active' } });
  await send(delivery('membership.cancel_at_period_end_changed', membership({ cancel_at_period_end: true })));
  assert.strictEqual(profile(sb).cancel_at_period_end, true);
  assert.strictEqual(computeAccess(profile(sb)).tier, 'pro');
});

test('expiry (membership.deactivated) -> free', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active' } });
  await send(delivery('membership.deactivated', membership({ status: 'expired' })));
  assert.strictEqual(profile(sb).tier, 'free');
  assert.strictEqual(computeAccess(profile(sb)).tier, 'free');
});

test('legacy underscore event names still work', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active' } });
  await send(delivery('membership_deactivated', membership({ status: undefined })));
  assert.strictEqual(profile(sb).tier, 'free');
  assert.strictEqual(profile(sb).subscription_status, 'expired');
});

test('payment failed -> past_due, access kept during the grace window', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active', subscription_period_end: new Date().toISOString() } });
  await send(delivery('payment.failed', { id: 'pay_2', membership_id: 'mem_1' }));
  assert.strictEqual(profile(sb).subscription_status, 'past_due');
  assert.strictEqual(computeAccess(profile(sb)).tier, 'pro');
  assert.strictEqual(computeAccess(profile(sb), { now: Date.now() + 5 * 864e5 }).tier, 'free');
});

test('refund -> access revoked immediately', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active', subscription_period_end: FUTURE } });
  await send(delivery('refund.created', { id: 'rf_1', status: 'succeeded', payment: { id: 'pay_1', membership_id: 'mem_1' } }));
  assert.strictEqual(profile(sb).tier, 'free');
  assert.strictEqual(profile(sb).subscription_status, 'refunded');
});

test('chargeback (dispute.created) -> access revoked', async () => {
  const sb = setup({ profile: { tier: 'member', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active' } });
  await send(delivery('dispute.created', { id: 'dp_1', payment: { id: 'pay_1', membership_id: 'mem_1' } }));
  assert.strictEqual(profile(sb).subscription_status, 'disputed');
  assert.strictEqual(computeAccess(profile(sb)).tier, 'free');
});

test('a Member purchase never downgrades an active Pro on another membership', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_pro', subscription_status: 'active' } });
  const res = await send(delivery('membership.activated', membership({ id: 'mem_m', product: { id: MEMBER } })));
  assert.strictEqual(res.body.reason, 'kept_higher_tier');
  assert.strictEqual(profile(sb).tier, 'pro');
});

test('expiry of a different (old) membership does not revoke the current one', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_new', subscription_status: 'active' } });
  await send(delivery('membership.deactivated', membership({ id: 'mem_old', status: 'expired' })));
  assert.strictEqual(profile(sb).tier, 'pro');
});

test('out-of-order: an older event arriving late is skipped', async () => {
  const sb = setup({ profile: { tier: 'free', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'expired', whop_event_at: new Date().toISOString() } });
  const res = await send(delivery('membership.activated', membership(), { timestamp: new Date(Date.now() - 3600e3).toISOString() }));
  assert.strictEqual(res.body.reason, 'stale_event');
  assert.strictEqual(profile(sb).tier, 'free');
});

test('with WHOP_API_KEY the current state is read from Whop before writing', async () => {
  const sb = setup({ profile: { tier: 'free', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active' } });
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, auth: init.headers.Authorization }); return { ok: true, json: async () => membership({ status: 'expired' }) }; };
  const ev = whop.parseWhopEvent(JSON.parse(delivery('membership.activated', membership()).rawBody), {});
  const out = await applyWhopEvent(sb, ev, { env: { ...process.env, WHOP_API_KEY: 'k_test' }, fetchImpl });
  assert.strictEqual(seen[0].url, 'https://api.whop.com/api/v1/memberships/mem_1');
  assert.strictEqual(seen[0].auth, 'Bearer k_test');
  assert.strictEqual(out.result.action, 'revoke');
  assert.strictEqual(profile(sb).tier, 'free');
});

test('refund still revokes even though the API says the membership is active', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active' } });
  const fetchImpl = async () => ({ ok: true, json: async () => membership({ status: 'active' }) });
  const ev = whop.parseWhopEvent({ type: 'refund.created', data: { id: 'rf', payment: { id: 'pay', membership_id: 'mem_1' } } }, {});
  await applyWhopEvent(sb, ev, { env: { ...process.env, WHOP_API_KEY: 'k' }, fetchImpl });
  assert.strictEqual(profile(sb).tier, 'free');
});

test('lifetime/manual grants are never touched by Whop events', async () => {
  const sb = setup({ profile: { tier: 'pro', subscription_source: 'lifetime' } });
  const res = await send(delivery('membership.deactivated', membership({ status: 'expired' })));
  assert.strictEqual(res.body.reason, 'manual_grant_protected');
  assert.strictEqual(profile(sb).tier, 'pro');
});

test('unknown product is acknowledged but not applied', async () => {
  const sb = setup();
  const res = await send(delivery('membership.activated', membership({ product: { id: 'prod_mystery' } })));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.reason, 'unknown_product');
  assert.strictEqual(profile(sb).tier, 'free');
});

test('events we do not use are logged and acknowledged (200)', async () => {
  const sb = setup();
  const res = await send(delivery('payout.created', { id: 'po_1' }));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ignored, 'payout.created');
  assert.strictEqual(sb.db.whop_webhook_events[0].status, 'ignored');
});

test('before the migration: still processes Pro (no dedupe table, no new columns)', async () => {
  const sb = setup({ missingTables: ['whop_webhook_events'] });
  const res = await send(delivery('membership.activated', membership()));
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(profile(sb).tier, 'pro');
});

test('before the migration: Member write fails with 500 so Whop retries after it runs', async () => {
  const sb = setup({ allowedTiers: ['free', 'pro', 'sharp'] });
  const res = await send(delivery('membership.activated', membership({ product: { id: MEMBER } })));
  assert.strictEqual(res.statusCode, 500);
  assert.strictEqual(sb.db.whop_webhook_events[0].status, 'error');
  assert.match(sb.db.whop_webhook_events[0].error, /20261217_whop_entitlements/);
});

// ---------------------------------------------------------------------------
suite('Buyer has not signed in yet -> applied on first sign-in');

test('purchase with no matching account is stored as unmatched', async () => {
  const sb = setup({ profile: { email: 'someone-else@example.com' } });
  sb.db.profiles[0].email = 'someone-else@example.com';
  const res = await send(delivery('membership.activated', membership({ user: { id: 'uw', email: 'NewBuyer@Example.com' }, product: { id: MEMBER } })));
  assert.strictEqual(res.body.status, 'unmatched');
  const row = sb.db.whop_webhook_events[0];
  assert.strictEqual(row.status, 'unmatched');
  assert.strictEqual(row.email, 'newbuyer@example.com');
});

test('reconcile on login applies the stored purchase by email', async () => {
  // Real order: buy on Whop first, sign in to lyrid.app later.
  const sb = setup();
  await send(delivery('membership.activated', membership({ id: 'mem_9', user: { email: 'newbuyer@example.com' }, product: { id: MEMBER } })));
  assert.strictEqual(sb.db.whop_webhook_events[0].status, 'unmatched');
  sb.db.profiles.push({ id: 'u2', email: 'newbuyer@example.com', tier: 'free' }); // signup trigger
  const out = await reconcileEntitlement(sb, { id: 'u2', email: 'newbuyer@example.com' });
  assert.strictEqual(out.reconciled, true);
  assert.strictEqual(profile(sb, 'u2').tier, 'member');
  assert.strictEqual(sb.db.whop_webhook_events[0].status, 'processed');
  const again = await reconcileEntitlement(sb, { id: 'u2', email: 'newbuyer@example.com' });
  assert.strictEqual(again.reconciled, false);
});

test('reconcile matches by Discord id when the emails differ', async () => {
  const sb = setup();
  sb.db.profiles = [{ id: 'u3', email: 'discord-email@example.com', tier: 'free' }];
  await send(delivery('membership.activated', membership({ id: 'mem_d', user: { email: 'whop-email@example.com', discord: { id: 'd333' } } })));
  assert.strictEqual(sb.db.whop_webhook_events[0].status, 'unmatched');
  const out = await reconcileEntitlement(sb, { id: 'u3', email: 'discord-email@example.com', discordId: 'd333' });
  assert.strictEqual(out.reconciled, true);
  assert.strictEqual(profile(sb, 'u3').tier, 'pro');
});

test('legacy fallback (before migration): old subscription_events rows by email', async () => {
  const sb = setup({ missingTables: ['whop_webhook_events'] });
  sb.db.profiles = [{ id: 'u4', email: 'old@example.com', tier: 'free' }];
  sb.db.subscription_events.push({ id: 1, source: 'whop', user_id: null, event_type: 'membership.activated', raw_payload: { type: 'membership.activated', data: membership({ id: 'mem_o', user: { email: 'old@example.com' } }) } });
  const out = await reconcileEntitlement(sb, { id: 'u4', email: 'old@example.com' });
  assert.strictEqual(out.reconciled, true);
  assert.strictEqual(profile(sb, 'u4').tier, 'pro');
  assert.strictEqual(sb.db.subscription_events[0].user_id, 'u4');
});

test('reconcile refreshes an overdue renewal from the Whop API', async () => {
  const sb = setup({ profile: { tier: 'member', subscription_source: 'whop', subscription_id: 'mem_1', subscription_status: 'active', subscription_period_end: PAST } });
  const fetchImpl = async () => ({ ok: true, json: async () => membership({ product: { id: MEMBER }, status: 'active', renewal_period_end: FUTURE }) });
  const out = await reconcileEntitlement(sb, { id: 'u1', email: 'buyer@example.com' }, { env: { ...process.env, WHOP_API_KEY: 'k' }, fetchImpl });
  assert.strictEqual(out.reconciled, true);
  assert.strictEqual(profile(sb).subscription_period_end, FUTURE);
});

// ---------------------------------------------------------------------------
suite('New-subscriber Discord notice (opt-in)');

test('off by default; when on, posts once with no name or email', async () => {
  const sb = setup();
  const posts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true }; };
  try {
    await send(delivery('membership.activated', membership({ status: 'trialing' })));
    assert.strictEqual(posts.length, 0);
    process.env.WHOP_DISCORD_NOTIFY = 'on';
    process.env.DISCORD_PUBLISH_WEBHOOK = 'https://discord.test/hook';
    sb.db.profiles[0] = { id: 'u1', email: 'buyer@example.com', tier: 'free' };
    await send(delivery('membership.activated', membership({ id: 'mem_2', status: 'trialing' })));
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].url, 'https://discord.test/hook');
    assert.match(posts[0].body.content, /started a Pro trial/);
    assert.ok(!/buyer@example\.com/.test(posts[0].body.content));
    // renewal of an existing subscriber: no new post
    await send(delivery('membership.updated', membership({ id: 'mem_2', status: 'active' })));
    assert.strictEqual(posts.length, 1);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.WHOP_DISCORD_NOTIFY; delete process.env.DISCORD_PUBLISH_WEBHOOK;
  }
});

run();
