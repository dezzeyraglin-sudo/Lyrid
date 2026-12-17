// api/_lib/entitlements.js
//
// Pure functions that decide what a user can access. No I/O here, so the rules
// are easy to unit test (test/access.test.js).
//
// Source of truth is the public.profiles row:
//   tier                     'free' | 'member' | 'pro' | 'sharp'(legacy = pro)
//   subscription_source      'whop' | 'lifetime' | 'manual' | 'stripe' | null
//   subscription_status      Whop membership status, or 'refunded' / 'disputed'
//   subscription_period_end  paid-through date (renewal_period_end from Whop)
//   access_override          'member' | 'pro' | null  (owner comp; migration 20261217_whop_entitlements)
//
// Owner/admin override: anyone listed in FOUNDER_USER_ID, LYRID_ADMIN_USER_IDS,
// LYRID_ADMIN_EMAILS or LYRID_ADMIN_DISCORD_IDS always gets Pro and passes
// admin-only checks.

import { TIERS, FEATURES, PAST_DUE_GRACE_DAYS, FREE_TEASER, TIER_LABELS, checkoutLinks, PLAN_COPY, RESPONSIBLE_LINE } from './access-config.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function normalizeTier(t) {
  const s = String(t || '').toLowerCase();
  if (s === 'sharp') return 'pro';
  return TIERS.includes(s) ? s : 'free';
}

export function tierRank(t) {
  return TIERS.indexOf(normalizeTier(t));
}

export function tierAtLeast(have, need) {
  return tierRank(have) >= tierRank(need);
}

// Whop statuses that grant access. 'completed' = a finished one-time purchase.
const ACCESS_STATUSES = new Set(['active', 'trialing', 'completed']);

function csv(v) {
  return String(v || '').split(',').map(s => s.trim()).filter(Boolean);
}

/**
 * Is this user the owner or an admin? Env lists only, so it can't be granted
 * from the database or the browser.
 */
export function isAdminUser(user, env = process.env) {
  if (!user) return false;
  const ids = new Set([env.FOUNDER_USER_ID, ...csv(env.LYRID_ADMIN_USER_IDS)].filter(Boolean).map(String));
  if (user.id && ids.has(String(user.id))) return true;
  const emails = new Set(csv(env.LYRID_ADMIN_EMAILS).map(e => e.toLowerCase()));
  if (user.email && emails.has(String(user.email).toLowerCase())) return true;
  const discord = new Set(csv(env.LYRID_ADMIN_DISCORD_IDS));
  if (user.discordId && discord.has(String(user.discordId))) return true;
  return false;
}

/**
 * Decide the effective tier from a profile row.
 * @returns {{ tier: 'free'|'member'|'pro', reason: string, purchasedTier: string, status: string|null }}
 */
export function computeAccess(profile, { now = Date.now(), user = null, env = process.env } = {}) {
  if (isAdminUser(user, env)) {
    return { tier: 'pro', reason: 'admin', purchasedTier: normalizeTier(profile?.tier), status: profile?.subscription_status || null };
  }
  if (!profile) return { tier: 'free', reason: 'no_profile', purchasedTier: 'free', status: null };

  const purchased = normalizeTier(profile.tier);
  const status = profile.subscription_status ? String(profile.subscription_status).toLowerCase() : null;
  const source = profile.subscription_source ? String(profile.subscription_source).toLowerCase() : null;
  const override = profile.access_override ? normalizeTier(profile.access_override) : null;
  const periodEnd = profile.subscription_period_end ? Date.parse(profile.subscription_period_end) : NaN;

  let subTier = 'free';
  let reason = 'free';

  if (purchased !== 'free') {
    if (source === 'lifetime' || source === 'manual' || source === 'comp') {
      subTier = purchased; reason = source;
    } else if (status === null && source !== 'whop') {
      // Granted by hand before webhooks existed (no status ever written). Honor it.
      subTier = purchased; reason = 'manual_grant';
    } else if (ACCESS_STATUSES.has(status)) {
      subTier = purchased; reason = status;
    } else if (status === 'past_due') {
      const graceEnd = (Number.isFinite(periodEnd) ? periodEnd : Date.parse(profile.updated_at || 0)) + PAST_DUE_GRACE_DAYS * DAY_MS;
      if (now < graceEnd) { subTier = purchased; reason = 'past_due_grace'; }
      else reason = 'past_due_expired';
    } else if (status === 'canceled' || status === 'canceling') {
      // Paid-through date still in the future: keep access until it passes.
      if (Number.isFinite(periodEnd) && periodEnd > now) { subTier = purchased; reason = 'canceled_paid_through'; }
      else reason = 'canceled';
    } else {
      reason = status || 'inactive'; // expired, refunded, disputed, unresolved, ...
    }
  }

  if (override && tierRank(override) > tierRank(subTier)) {
    return { tier: override, reason: 'override', purchasedTier: purchased, status };
  }
  return { tier: subTier, reason, purchasedTier: purchased, status };
}

export function featureInfo(feature) {
  const f = FEATURES[feature];
  if (!f) throw new Error('Unknown feature: ' + feature);
  return f;
}

export function canUse(tier, feature) {
  return tierAtLeast(tier, featureInfo(feature).tier);
}

/**
 * Everything the browser needs to draw locks and upgrade prompts, generated
 * from access-config.js so the UI can never drift from the server rules.
 */
export function accessSummary(tier, { signedIn = false, reason = null, env = process.env } = {}) {
  const t = normalizeTier(tier);
  const features = {};
  for (const [key, f] of Object.entries(FEATURES)) {
    features[key] = { allowed: tierAtLeast(t, f.tier), requiredTier: f.tier, teaser: Boolean(f.teaser), label: f.label };
  }
  return {
    tier: t,
    tierLabel: TIER_LABELS[t],
    signedIn: Boolean(signedIn),
    reason,
    features,
    teaser: { ...FREE_TEASER },
    checkout: checkoutLinks(env),
    plans: PLAN_COPY,
    responsible: RESPONSIBLE_LINE,
  };
}
