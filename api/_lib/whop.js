// api/_lib/whop.js
//
// Whop helpers shared by the webhook (api/webhooks/whop.js) and the login-time
// reconcile (api/_lib/reconcile-entitlement.js). Pure functions + a tiny API
// client; no Supabase here.
//
// Docs used (Dec 2026): https://docs.whop.com/developer/guides/webhooks
//   - Standard Webhooks headers: webhook-id, webhook-timestamp, webhook-signature
//   - signed string: "{webhook-id}.{webhook-timestamp}.{raw body}", HMAC-SHA256, base64
//   - key: the UTF-8 bytes of the whole "ws_..." secret (prefix included). Older
//     "whsec_..." secrets are base64 after the prefix (Standard Webhooks default).
//   - reject timestamps more than 5 minutes from now (replay protection)
//   - at-least-once delivery, retries keep the same webhook-id, order not guaranteed
//   - membership statuses: trialing, active, past_due, completed, canceled,
//     expired, unresolved, scheduled

import crypto from 'crypto';
import { REVOKE_ON_REFUND, REVOKE_ON_DISPUTE } from './access-config.js';

export const WHOP_API_BASE = 'https://api.whop.com/api/v1';
export const SIGNATURE_TOLERANCE_SEC = 5 * 60;

// ---------------------------------------------------------------------------
// Signature
// ---------------------------------------------------------------------------

export function whopKeyBytes(secret) {
  if (!secret) return null;
  if (secret.startsWith('whsec_')) {
    const b = Buffer.from(secret.slice('whsec_'.length), 'base64');
    return b.length ? b : null;
  }
  return Buffer.from(secret, 'utf8'); // ws_... and anything else: raw UTF-8
}

/**
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyWhopSignature(rawBody, headers, secret, { now = Date.now(), toleranceSec = SIGNATURE_TOLERANCE_SEC } = {}) {
  if (!secret) return { ok: false, reason: 'no_secret' };
  if (typeof rawBody !== 'string') return { ok: false, reason: 'no_body' };
  const h = lowerHeaders(headers);
  const id = h['webhook-id'];
  const ts = h['webhook-timestamp'];
  const sigHeader = h['webhook-signature'];
  if (!id || !ts || !sigHeader) return { ok: false, reason: 'missing_headers' };

  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return { ok: false, reason: 'bad_timestamp' };
  if (toleranceSec != null && Math.abs(now / 1000 - tsNum) > toleranceSec) return { ok: false, reason: 'timestamp_out_of_range' };

  const key = whopKeyBytes(secret);
  if (!key) return { ok: false, reason: 'bad_secret' };
  const expected = crypto.createHmac('sha256', key).update(id + '.' + ts + '.' + rawBody).digest();

  for (const part of String(sigHeader).split(' ')) {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) continue;
    let provided;
    try { provided = Buffer.from(sig, 'base64'); } catch { continue; }
    if (provided.length === expected.length && crypto.timingSafeEqual(provided, expected)) return { ok: true };
  }
  return { ok: false, reason: 'mismatch' };
}

export function signWhopPayload(rawBody, { id, timestamp, secret }) {
  const sig = crypto.createHmac('sha256', whopKeyBytes(secret)).update(id + '.' + timestamp + '.' + rawBody).digest('base64');
  return 'v1,' + sig;
}

export function lowerHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[String(k).toLowerCase()] = Array.isArray(v) ? v[0] : v;
  return out;
}

// ---------------------------------------------------------------------------
// Product -> tier
// ---------------------------------------------------------------------------

function csv(v) { return String(v || '').split(',').map(s => s.trim()).filter(Boolean); }

/**
 * Map a Whop product (or plan) to a Lyrid tier. Env lists may hold several ids,
 * comma separated (e.g. the Member monthly and weekly plans).
 */
export function tierForWhop({ productId = null, planId = null } = {}, env = process.env) {
  const pro = new Set([...csv(env.WHOP_PRO_PRODUCT_ID), ...csv(env.WHOP_PRO_PLAN_IDS)]);
  const member = new Set([...csv(env.WHOP_MEMBER_PRODUCT_ID), ...csv(env.WHOP_MEMBER_PLAN_IDS)]);
  for (const id of [productId, planId]) {
    if (!id) continue;
    if (pro.has(id)) return 'pro';
    if (member.has(id)) return 'member';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Event parsing
// ---------------------------------------------------------------------------

export const ACCESS_STATUSES = new Set(['trialing', 'active', 'past_due', 'completed']);
export const TERMINAL_STATUSES = new Set(['canceled', 'expired', 'unresolved', 'refunded', 'disputed']);

function iso(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? new Date(v < 1e12 ? v * 1000 : v).toISOString() : null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Normalize a Whop membership object (webhook data or API response). */
export function normalizeMembership(m) {
  if (!m || typeof m !== 'object') return null;
  const user = m.user && typeof m.user === 'object' ? m.user : {};
  const member = m.member && typeof m.member === 'object' ? m.member : {};
  const ext = Array.isArray(m.external_accounts) ? m.external_accounts : [];
  const discordExt = ext.find(a => a && String(a.platform || '').toLowerCase() === 'discord');
  const discordId =
    m.discord_user_id || m.discord_id || user.discord_id || user.discord?.id ||
    m.discord?.id || m.discord_user?.id || discordExt?.external_id || null;
  return {
    id: m.id || m.membership_id || null,
    status: m.status ? String(m.status).toLowerCase() : null,
    productId: m.product_id || m.product?.id || null,
    planId: m.plan_id || m.plan?.id || m.variant_id || null,
    email: (user.email || m.email || m.user_email || member.email || null)?.toString().trim().toLowerCase() || null,
    discordId: discordId ? String(discordId) : null,
    whopUserId: m.user_id || user.id || null,
    periodEnd: iso(m.renewal_period_end || m.current_period_end || m.expires_at || m.period_end),
    cancelAtPeriodEnd: m.cancel_at_period_end == null ? null : Boolean(m.cancel_at_period_end),
    manageUrl: m.manage_url || null,
  };
}

/**
 * Parse a verified webhook body (+ headers) into the fields we act on.
 */
export function parseWhopEvent(payload, headers = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const h = lowerHeaders(headers);
  const type = payload.type || payload.event || payload.action || null;
  if (!type) return null;
  const t = String(type).replace(/_/g, '.').toLowerCase()
    // legacy names some older payloads used
    .replace(/^membership\.went\.valid$/, 'membership.activated')
    .replace(/^membership\.went\.invalid$/, 'membership.deactivated');
  const data = payload.data || payload.membership || {};
  const resource = t.split('.')[0];

  const ev = {
    webhookId: h['webhook-id'] || payload.id || null,
    type: t,
    resource,
    occurredAt: iso(payload.timestamp || payload.created_at) || iso(Number(h['webhook-timestamp'])) || null,
    membership: null,
    membershipId: null,
    paymentId: null,
    raw: payload,
  };

  if (resource === 'membership') {
    ev.membership = normalizeMembership(data);
    ev.membershipId = ev.membership?.id || null;
  } else if (resource === 'payment') {
    ev.paymentId = data.id || null;
    ev.membershipId = data.membership_id || data.membership?.id || null;
    const pm = data.membership && typeof data.membership === 'object' ? normalizeMembership(data.membership) : null;
    ev.membership = pm || {
      id: ev.membershipId, status: null,
      productId: data.product_id || data.product?.id || null,
      planId: data.plan_id || data.plan?.id || data.variant_id || null,
      email: (data.user?.email || data.email || null)?.toString().trim().toLowerCase() || null,
      discordId: null, whopUserId: data.user_id || data.user?.id || null,
      periodEnd: null, cancelAtPeriodEnd: null, manageUrl: null,
    };
  } else if (resource === 'refund' || resource === 'dispute') {
    const p = data.payment && typeof data.payment === 'object' ? data.payment : {};
    ev.paymentId = data.payment_id || p.id || null;
    ev.membershipId = data.membership_id || p.membership_id || p.membership?.id || null;
    ev.refundStatus = data.status ? String(data.status).toLowerCase() : null;
    ev.membership = {
      id: ev.membershipId, status: null,
      productId: p.product_id || p.product?.id || null, planId: p.plan_id || null,
      email: (p.user?.email || data.user?.email || null)?.toString().trim().toLowerCase() || null,
      discordId: null, whopUserId: p.user_id || null, periodEnd: null, cancelAtPeriodEnd: null, manageUrl: null,
    };
  } else if (resource === 'invoice') {
    ev.membershipId = data.membership_id || data.membership?.id || null;
    ev.membership = { id: ev.membershipId, status: null, productId: data.product_id || null, planId: data.plan_id || null,
      email: (data.user?.email || data.email || null)?.toString().trim().toLowerCase() || null,
      discordId: null, whopUserId: null, periodEnd: null, cancelAtPeriodEnd: null, manageUrl: null };
  }
  return ev;
}

/** Events that can change access. Everything else is logged and acknowledged. */
export const HANDLED_EVENTS = new Set([
  'membership.activated', 'membership.deactivated', 'membership.updated',
  'membership.cancel.at.period.end.changed', 'membership.trial.ending.soon',
  'payment.succeeded', 'payment.failed',
  'refund.created', 'refund.updated',
  'dispute.created',
  'invoice.paid', 'invoice.past.due',
]);
// Whop names this one membership.cancel_at_period_end_changed; parse turns _ into .
export function isHandled(type) { return HANDLED_EVENTS.has(type); }

/**
 * The membership status an event implies, when the event body itself doesn't
 * carry a fresher one.
 */
export function impliedStatus(ev) {
  const s = ev.membership?.status || null;
  switch (ev.type) {
    case 'membership.activated': return s && ACCESS_STATUSES.has(s) ? s : 'active';
    case 'membership.deactivated': return s && TERMINAL_STATUSES.has(s) ? s : 'expired';
    case 'membership.updated':
    case 'membership.cancel.at.period.end.changed':
    case 'membership.trial.ending.soon':
      return s;
    case 'payment.succeeded':
    case 'invoice.paid':
      return s && ACCESS_STATUSES.has(s) ? s : 'active';
    case 'payment.failed':
    case 'invoice.past.due':
      return 'past_due';
    case 'refund.created':
    case 'refund.updated':
      if (!REVOKE_ON_REFUND) return null;
      if (ev.refundStatus && ['failed', 'canceled', 'cancelled'].includes(ev.refundStatus)) return null;
      return 'refunded';
    case 'dispute.created':
      return REVOKE_ON_DISPUTE ? 'disputed' : null;
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// Decide the profile change
// ---------------------------------------------------------------------------

const RANK = { free: 0, member: 1, pro: 2, sharp: 2 };

/**
 * Pure decision: given a parsed event (optionally refreshed from the Whop API)
 * and the user's current profile, what should change?
 *
 * @returns {{ action: 'set'|'revoke'|'none', reason: string, patch?: object, tier?: string, newAccess?: boolean }}
 */
export function decideProfileUpdate(ev, profile, { env = process.env, fromApi = false } = {}) {
  const m = ev.membership || {};
  const membershipId = m.id || ev.membershipId || null;
  // Refunds/disputes don't end the Whop membership by themselves, so never let a
  // fresh API status (still 'active') undo the revoke.
  const useApiStatus = fromApi && m.status && ev.resource !== 'refund' && ev.resource !== 'dispute';
  const status = useApiStatus ? m.status : impliedStatus(ev);
  if (!status) return { action: 'none', reason: 'no_status_change' };

  const src = String(profile?.subscription_source || '').toLowerCase();
  if (src === 'lifetime' || src === 'manual' || src === 'comp') return { action: 'none', reason: 'manual_grant_protected' };

  const currentTier = String(profile?.tier || 'free');
  const currentSub = profile?.subscription_id || null;
  const sameMembership = !currentSub || !membershipId || currentSub === membershipId;

  // Out-of-order protection (skipped when the state came fresh from the API).
  if (!fromApi && sameMembership && profile?.whop_event_at && ev.occurredAt &&
      Date.parse(profile.whop_event_at) > Date.parse(ev.occurredAt)) {
    return { action: 'none', reason: 'stale_event' };
  }

  const stamp = { updated_at: new Date().toISOString() };
  if (ev.occurredAt) stamp.whop_event_at = ev.occurredAt;

  if (TERMINAL_STATUSES.has(status) || status === 'scheduled') {
    if (!sameMembership) return { action: 'none', reason: 'other_membership_terminal' };
    if (status === 'scheduled') return { action: 'none', reason: 'scheduled_not_started' };
    return {
      action: 'revoke', reason: status, tier: 'free',
      patch: { tier: 'free', subscription_status: status, subscription_source: 'whop', subscription_id: membershipId || currentSub, ...stamp },
    };
  }

  if (!ACCESS_STATUSES.has(status) && status !== 'canceling') return { action: 'none', reason: 'unknown_status:' + status };

  let tier = tierForWhop({ productId: m.productId, planId: m.planId }, env);
  if (!tier) {
    // Renewal/failed-payment events may not name the product; keep the tier we
    // already gave this same membership.
    if (sameMembership && currentSub && RANK[currentTier] > 0) tier = currentTier === 'sharp' ? 'pro' : currentTier;
    else return { action: 'none', reason: 'unknown_product' };
  }

  // Someone with an active Pro membership buys Member too: keep Pro.
  if (!sameMembership && ACCESS_STATUSES.has(String(profile?.subscription_status || '')) && RANK[currentTier] > RANK[tier]) {
    return { action: 'none', reason: 'kept_higher_tier' };
  }

  const newAccess = RANK[currentTier] === 0 || !ACCESS_STATUSES.has(String(profile?.subscription_status || '')) || !sameMembership;
  const patch = {
    tier,
    subscription_source: 'whop',
    subscription_id: membershipId || currentSub,
    subscription_status: status,
    ...stamp,
  };
  if (m.periodEnd) patch.subscription_period_end = m.periodEnd;
  if (m.productId) patch.whop_product_id = m.productId;
  if (m.planId) patch.whop_plan_id = m.planId;
  if (m.whopUserId) patch.whop_user_id = m.whopUserId;
  if (m.cancelAtPeriodEnd != null) patch.cancel_at_period_end = m.cancelAtPeriodEnd;
  if (m.discordId) patch.discord_id = m.discordId;
  return { action: 'set', reason: status, tier, patch, newAccess: newAccess && ev.type !== 'payment.failed' };
}

// ---------------------------------------------------------------------------
// Whop REST API (optional; needs WHOP_API_KEY)
// ---------------------------------------------------------------------------

async function whopGet(path, { apiKey, fetchImpl = globalThis.fetch, timeoutMs = 2500 } = {}) {
  if (!apiKey) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(WHOP_API_BASE + path, {
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!r.ok) { console.warn('[whop-api] GET', path, r.status); return null; }
    return await r.json();
  } catch (e) {
    console.warn('[whop-api] GET', path, 'failed:', e && e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Current state of a membership from Whop, normalized, or null. */
export async function fetchMembership(membershipId, opts = {}) {
  if (!membershipId) return null;
  const body = await whopGet('/memberships/' + encodeURIComponent(membershipId), opts);
  return body ? normalizeMembership(body.data || body) : null;
}

/** membership_id of a payment, or null. */
export async function fetchPaymentMembershipId(paymentId, opts = {}) {
  if (!paymentId) return null;
  const body = await whopGet('/payments/' + encodeURIComponent(paymentId), opts);
  const p = body && (body.data || body);
  return (p && (p.membership_id || p.membership?.id)) || null;
}
