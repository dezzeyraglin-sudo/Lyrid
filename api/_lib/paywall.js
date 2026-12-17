// api/_lib/paywall.js
//
// SERVER-SIDE PAYWALL. Every paid endpoint calls this before doing work, so
// hiding a button in the browser is never the only thing standing between a
// visitor and paid data.
//
//   const gate = await paywall(req, res, 'nba.board', { teaser: nbaTeaser });
//   if (gate.done) return;            // a 401/403 was already sent
//   ... run the handler as normal ...  // teaser users get a trimmed body
//
// Outcomes:
//   allowed       user's tier unlocks the feature -> handler runs untouched
//   teaser        feature has teaser:true and the user is below its tier ->
//                 handler runs, but res.json() is wrapped so only the top
//                 FREE_TEASER.picksPerSport picks leave the server
//   locked        everything else -> 401 (not signed in) / 403 (upgrade), JSON
//                 { code, requiredTier, checkout } the browser turns into an
//                 upgrade prompt
//
// Bypasses (never reachable from the internet):
//   - req.__lyridInternal === true: in-process calls from our own crons
//     (api/_lib/digest/serverDigest.js). An HTTP client can't set a property
//     on the Node request object.
//   - pre-monetization mode (MONETIZATION_LAUNCHED unset): everyone is Pro,
//     same as before this change.
//   - PAYWALL_ENFORCED=false: emergency off switch. Auth still runs, nothing
//     is blocked.

import { tryAuth } from './auth.js';
import { featureInfo, canUse, accessSummary, normalizeTier } from './entitlements.js';
import { FREE_TEASER, checkoutLinks, RESPONSIBLE_LINE, TIER_LABELS } from './access-config.js';

export function isPaywallEnforced(env = process.env) {
  const v = String(env.PAYWALL_ENFORCED ?? '').toLowerCase();
  return !(v === 'false' || v === '0' || v === 'no' || v === 'off');
}

function noStore(res) {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Authorization');
  } catch (_) { /* headers already sent */ }
}

/**
 * Turn a full board payload into the free preview: same top-level shape (so the
 * page's renderers don't throw), every list emptied, internals dropped, plus
 * { paywall, teaserPicks }.
 */
export function hollowPayload(body, { feature, teaserPicks = [], total = null, env = process.env } = {}) {
  const info = featureInfo(feature);
  const out = {};
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const [k, v] of Object.entries(body)) {
      if (Array.isArray(v)) out[k] = [];
      else if (v && typeof v === 'object') out[k] = {};
      else if (typeof v === 'number') out[k] = 0;
      else if (k === 'reason' || k === 'error' || k === 'stack') continue;
      else out[k] = v;
    }
  }
  const picks = (teaserPicks || []).slice(0, FREE_TEASER.picksPerSport);
  out.teaserPicks = picks;
  out.paywall = {
    teaser: true,
    feature,
    label: info.label,
    requiredTier: info.tier,
    requiredTierLabel: TIER_LABELS[info.tier],
    shown: picks.length,
    total: total == null ? null : Number(total) || 0,
    checkout: checkoutLinks(env),
    responsible: RESPONSIBLE_LINE,
  };
  return out;
}

function lockedBody(feature, user, env) {
  const info = featureInfo(feature);
  const signedIn = Boolean(user && user.id);
  return {
    error: signedIn ? (info.label + ' needs a ' + TIER_LABELS[info.tier] + ' plan') : 'Sign in to use ' + info.label,
    code: signedIn ? 'UPGRADE_REQUIRED' : 'AUTH_REQUIRED',
    feature,
    requiredTier: info.tier,
    requiredTierLabel: TIER_LABELS[info.tier],
    tier: normalizeTier(user?.tier),
    checkout: checkoutLinks(env),
    responsible: RESPONSIBLE_LINE,
  };
}

/**
 * @param {object} req
 * @param {object} res
 * @param {string} feature   key in access-config FEATURES
 * @param {object} [opts]
 * @param {(body:any)=>{picks:any[], total?:number}} [opts.teaser]  picks the preview out of the full body
 * @returns {Promise<{ done: boolean, allowed: boolean, teaser: boolean, user: object|null, tier: string }>}
 */
export async function paywall(req, res, feature, opts = {}) {
  const env = opts.env || process.env;
  const info = featureInfo(feature);

  if (req && req.__lyridInternal === true) {
    return { done: false, allowed: true, teaser: false, user: null, tier: 'pro', internal: true };
  }

  noStore(res);
  const user = await tryAuth(req, res);
  if (res.headersSent) return { done: true, allowed: false, teaser: false, user: null, tier: 'free' };

  const tier = normalizeTier(user?.tier);
  if (!isPaywallEnforced(env) || canUse(tier, feature)) {
    return { done: false, allowed: true, teaser: false, user, tier };
  }

  if (info.teaser && typeof opts.teaser === 'function') {
    const origJson = res.json.bind(res);
    res.json = (body) => {
      // Errors pass through unchanged; only successful board bodies are trimmed.
      const status = res.statusCode || 200;
      if (status >= 400 || !body || typeof body !== 'object') return origJson(body);
      let picks = [], total = null;
      try {
        const t = opts.teaser(body) || {};
        picks = Array.isArray(t.picks) ? t.picks : [];
        total = t.total ?? null;
      } catch (e) {
        console.warn('[paywall] teaser extractor failed:', e && e.message);
      }
      try { res.setHeader('X-Lyrid-Paywall', 'teaser'); } catch (_) {}
      return origJson(hollowPayload(body, { feature, teaserPicks: picks, total, env }));
    };
    return { done: false, allowed: false, teaser: true, user, tier };
  }

  const signedIn = Boolean(user && user.id);
  try { res.setHeader('X-Lyrid-Paywall', 'locked'); } catch (_) {}
  res.status(signedIn ? 403 : 401).json(lockedBody(feature, user, env));
  return { done: true, allowed: false, teaser: false, user, tier };
}

/** Access block for /api/access and /api/auth/me. */
export function accessFor(user, env = process.env) {
  const enforced = isPaywallEnforced(env);
  const tier = enforced ? normalizeTier(user?.tier) : 'pro';
  return { ...accessSummary(tier, { signedIn: Boolean(user && user.id), reason: user?.accessReason || null, env }), enforced };
}
