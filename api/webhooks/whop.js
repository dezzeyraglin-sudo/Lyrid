// api/webhooks/whop.js
//
// WHOP WEBHOOK -> LYRID ACCESS (rewritten Dec 17, 2026)
//
// Paste this URL into Whop (Dashboard -> Developer -> Webhooks):
//     https://lyrid.app/api/webhooks/whop
// Events to tick: membership.activated, membership.deactivated,
//   membership.updated, membership.cancel_at_period_end_changed,
//   payment.succeeded, payment.failed, refund.created, refund.updated,
//   dispute.created   (invoice.paid / invoice.past_due optional)
//
// What happens per event
//   purchase / trial start   membership.activated (trialing|active) -> tier = Member or Pro
//   renewal                  payment.succeeded -> status active, paid-through date moves
//   cancel (end of period)   membership.cancel_at_period_end_changed -> flag saved, access kept
//   expiry / cancel now      membership.deactivated -> tier = free
//   failed payment           payment.failed -> past_due, access kept PAST_DUE_GRACE_DAYS
//   refund / chargeback      refund.created / dispute.created -> access revoked now
//
// Safety
//   - Signature (Standard Webhooks, ws_ secret) checked on every request, and
//     the request is refused when WHOP_WEBHOOK_SECRET is missing. The old
//     handler skipped the check entirely when the secret was unset.
//   - Timestamps older/newer than 5 minutes are refused (replays).
//   - Each webhook-id is recorded in whop_webhook_events; repeats return 200
//     without touching the profile. Updates are also state-based, so even a
//     repeat that slips through sets the same values again.
//   - With WHOP_API_KEY set, the membership's CURRENT state is read from the
//     Whop API before writing, so out-of-order deliveries can't leave a stale
//     state. Without it, events older than the last applied one are skipped.
//   - Buyers who haven't signed in to lyrid.app yet are stored as 'unmatched'
//     and applied on their first sign-in (api/_lib/reconcile-entitlement.js).
//
// Responses: 200 handled/ignored/duplicate/unmatched · 400 bad JSON ·
// 401 bad signature · 500 database error (Whop retries ~3 days) ·
// 503 webhook secret not configured.

import { getSupabaseAdmin, isSupabaseConfigured } from '../_lib/supabase-admin.js';
import {
  verifyWhopSignature, parseWhopEvent, isHandled, decideProfileUpdate,
  fetchMembership, fetchPaymentMembershipId, lowerHeaders, tierForWhop,
} from '../_lib/whop.js';

// ---------------------------------------------------------------------------
// Supabase helpers (exported for tests and the reconcile step)
// ---------------------------------------------------------------------------

const MISSING_TABLE = new Set(['42P01', 'PGRST205']);
const MISSING_COLUMN = new Set(['42703', 'PGRST204']);
const LEGACY_PROFILE_COLUMNS = ['tier', 'subscription_source', 'subscription_id', 'subscription_status', 'subscription_period_end', 'updated_at'];

/** Record the delivery. Returns 'new' | 'duplicate' | 'retry' | 'untracked'. */
export async function claimDelivery(supabase, ev) {
  if (!ev.webhookId) return 'untracked';
  const row = {
    webhook_id: ev.webhookId,
    event_type: ev.type,
    membership_id: ev.membershipId || null,
    email: ev.membership?.email || null,
    discord_id: ev.membership?.discordId || null,
    status: 'received',
    payload: ev.raw,
  };
  const { error } = await supabase.from('whop_webhook_events').insert(row);
  if (!error) return 'new';
  if (MISSING_TABLE.has(error.code)) return 'untracked';
  if (error.code === '23505') {
    const { data } = await supabase.from('whop_webhook_events').select('status').eq('webhook_id', ev.webhookId).maybeSingle();
    // A previous attempt that crashed half-way ('received'/'error') is retried.
    if (data && (data.status === 'received' || data.status === 'error')) return 'retry';
    return 'duplicate';
  }
  console.warn('[whop-webhook] delivery log insert failed:', error.message);
  return 'untracked';
}

export async function finishDelivery(supabase, ev, { status, userId = null, result = null, error = null }) {
  if (!ev.webhookId) return;
  const { error: e } = await supabase.from('whop_webhook_events')
    .update({ status, user_id: userId, result, error, processed_at: new Date().toISOString() })
    .eq('webhook_id', ev.webhookId);
  if (e && !MISSING_TABLE.has(e.code)) console.warn('[whop-webhook] delivery log update failed:', e.message);
}

/** Legacy append-only audit log (kept: reconcile reads older rows from it). */
export async function logEvent(supabase, { userId, eventType, payload }) {
  const { error } = await supabase.from('subscription_events').insert({
    user_id: userId || null, source: 'whop', event_type: eventType, raw_payload: payload,
  });
  if (error) console.warn('[whop-webhook] Failed to log event:', error.message);
}

export async function findUserByEmail(supabase, email) {
  if (!email) return null;
  const target = String(email).trim().toLowerCase();
  if (!target) return null;
  try {
    const { data: rows } = await supabase.from('profiles').select('id, email').ilike('email', target).limit(1);
    if (rows && rows[0]?.id) return { id: rows[0].id, email: rows[0].email };
  } catch { /* fall through */ }
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) return null;
    for (const u of data.users) if (u.email && u.email.toLowerCase() === target) return u;
    if (data.users.length < 200) return null;
  }
  return null;
}

export async function findUserByDiscordId(supabase, discordUserId) {
  if (!discordUserId) return null;
  const want = String(discordUserId);
  try {
    const { data: rows, error } = await supabase.from('profiles').select('id, email').eq('discord_id', want).limit(1);
    if (!error && rows && rows[0]?.id) return rows[0];
  } catch { /* column may not exist yet */ }
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) return null;
    for (const user of data.users) {
      const meta = user.user_metadata || user.raw_user_meta_data || {};
      const ids = [meta.provider_id, meta.sub, meta.discord_id,
        ...(user.identities || []).filter(i => i.provider === 'discord').map(i => i.id || i.provider_id)]
        .filter(Boolean).map(String);
      if (ids.includes(want)) return user;
    }
    if (data.users.length < 200) return null;
  }
  return null;
}

export async function findUserByMembershipId(supabase, membershipId) {
  if (!membershipId) return null;
  const { data, error } = await supabase.from('profiles').select('id, email').eq('subscription_id', membershipId).limit(1);
  if (error || !data || !data[0]) return null;
  return data[0];
}

export async function loadProfile(supabase, userId) {
  const { data, error } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
  if (error) throw new Error('profile read failed: ' + error.message);
  return data || null;
}

/** Update a profile; if the new columns aren't there yet, retry with the old ones. */
export async function updateProfile(supabase, userId, patch) {
  let { error } = await supabase.from('profiles').update(patch).eq('id', userId);
  if (error && MISSING_COLUMN.has(error.code)) {
    const legacy = {};
    for (const k of LEGACY_PROFILE_COLUMNS) if (k in patch) legacy[k] = patch[k];
    ({ error } = await supabase.from('profiles').update(legacy).eq('id', userId));
  }
  if (error) {
    if (error.code === '23514') {
      throw new Error("profiles.tier rejected '" + patch.tier + "' - run migration 20261217_whop_entitlements.sql (adds the 'member' tier)");
    }
    throw new Error('profile update failed: ' + error.message);
  }
}

/**
 * Apply one parsed event to Supabase. Shared with the login-time reconcile.
 * @returns {Promise<{ status: 'processed'|'unmatched'|'ignored', userId?: string, result: object }>}
 */
export async function applyWhopEvent(supabase, ev, { env = process.env, fetchImpl, userHint = null, skipLog = false } = {}) {
  const apiKey = env.WHOP_API_KEY;
  let fromApi = false;

  // Resolve the membership id for payment/refund events that only name a payment.
  if (!ev.membershipId && ev.paymentId && apiKey) {
    ev.membershipId = await fetchPaymentMembershipId(ev.paymentId, { apiKey, fetchImpl });
    if (ev.membership) ev.membership.id = ev.membershipId;
  }
  // Read the membership's current state from Whop when we can.
  if (ev.membershipId && apiKey) {
    const fresh = await fetchMembership(ev.membershipId, { apiKey, fetchImpl });
    if (fresh) {
      ev.membership = { ...ev.membership, ...Object.fromEntries(Object.entries(fresh).filter(([, v]) => v != null)) };
      fromApi = true;
    }
  }

  const m = ev.membership || {};
  const user = userHint ||
    (await findUserByMembershipId(supabase, ev.membershipId)) ||
    (await findUserByEmail(supabase, m.email)) ||
    (await findUserByDiscordId(supabase, m.discordId));

  if (!skipLog) await logEvent(supabase, { userId: user?.id || null, eventType: ev.type, payload: ev.raw });

  if (!user) return { status: 'unmatched', result: { reason: 'no_user_match', email: m.email ? 'present' : 'missing' } };

  const profile = await loadProfile(supabase, user.id);
  // Auth user exists but the profiles row doesn't (yet): keep it for the login reconcile.
  if (!profile) return { status: 'unmatched', result: { reason: 'no_profile_row' } };
  const decision = decideProfileUpdate(ev, profile, { env, fromApi });
  if (decision.action === 'none') return { status: 'ignored', userId: user.id, result: { reason: decision.reason } };

  await updateProfile(supabase, user.id, decision.patch);
  return {
    status: 'processed', userId: user.id,
    result: { action: decision.action, tier: decision.tier, reason: decision.reason, newAccess: Boolean(decision.newAccess), fromApi },
  };
}

// ---------------------------------------------------------------------------
// Optional Discord shout-out for new subscribers (no names, no emails)
// ---------------------------------------------------------------------------

export function discordNoticeEnabled(env = process.env) {
  const v = String(env.WHOP_DISCORD_NOTIFY || '').toLowerCase();
  return v === 'on' || v === 'true' || v === '1' || v === 'yes';
}

export async function postNewSubscriberNotice({ tier, status }, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const url = env.DISCORD_SUBSCRIBER_WEBHOOK || env.DISCORD_PUBLISH_WEBHOOK;
  if (!discordNoticeEnabled(env) || !url) return false;
  const label = tier === 'pro' ? 'Pro' : 'Member';
  const what = status === 'trialing' ? 'started a ' + label + ' trial' : 'joined ' + label;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const r = await fetchImpl(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
      body: JSON.stringify({ username: 'Lyrid', content: 'Someone just ' + what + ' on Lyrid. Welcome in! lyrid.app' }),
    });
    return r.ok;
  } catch (e) {
    console.warn('[whop-webhook] discord notice failed:', e && e.message);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function readRawBody(req) {
  if (typeof req.rawBody === 'string') return req.rawBody;   // tests
  if (req.readable) {
    const chunks = [];
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
    return Buffer.concat(chunks).toString('utf8');
  }
  // Body was pre-parsed: re-serialising rarely matches the signed bytes, so the
  // signature check will usually (correctly) fail. bodyParser is off below.
  if (typeof req.body === 'string') return req.body;
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  return '';
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const secret = process.env.WHOP_WEBHOOK_SECRET;
  if (!secret) {
    // Fail closed. 503 makes Whop retry, so nothing is lost once the secret is set.
    console.error('[whop-webhook] WHOP_WEBHOOK_SECRET is not set; refusing unsigned traffic');
    return res.status(503).json({ error: 'Webhook not configured' });
  }

  const rawBody = await readRawBody(req);
  const headers = lowerHeaders(req.headers);
  const sig = verifyWhopSignature(rawBody, headers, secret);
  if (!sig.ok) {
    console.warn('[whop-webhook] rejected:', sig.reason);
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }
  const ev = parseWhopEvent(payload, headers);
  if (!ev) return res.status(400).json({ error: 'Could not parse event' });

  if (!isSupabaseConfigured()) {
    console.error('[whop-webhook] Supabase not configured');
    return res.status(500).json({ error: 'Storage not configured' });
  }

  let supabase;
  try { supabase = await getSupabaseAdmin(); } catch (e) {
    console.error('[whop-webhook] Supabase init failed:', e.message);
    return res.status(500).json({ error: 'Storage unavailable' });
  }

  const claim = await claimDelivery(supabase, ev);
  if (claim === 'duplicate') return res.status(200).json({ ok: true, duplicate: true });

  if (!isHandled(ev.type)) {
    await logEvent(supabase, { userId: null, eventType: ev.type, payload });
    await finishDelivery(supabase, ev, { status: 'ignored', result: { reason: 'event_not_used' } });
    return res.status(200).json({ ok: true, ignored: ev.type });
  }

  try {
    const out = await applyWhopEvent(supabase, ev);
    await finishDelivery(supabase, ev, { status: out.status, userId: out.userId || null, result: out.result });
    if (out.status === 'processed' && out.result.newAccess && ev.resource === 'membership') {
      await postNewSubscriberNotice({ tier: out.result.tier, status: ev.membership?.status });
    }
    return res.status(200).json({ ok: true, status: out.status, ...out.result });
  } catch (err) {
    console.error('[whop-webhook] processing failed:', err && err.message);
    await finishDelivery(supabase, ev, { status: 'error', error: String(err && err.message || err) }).catch(() => {});
    return res.status(500).json({ error: 'Processing failed' });
  }
}

// Kept for older imports.
export { tierForWhop };

// Raw body is needed for the signature check.
export const config = { api: { bodyParser: false } };
