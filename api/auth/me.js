// api/auth/me.js
//
// CURRENT USER + ACCESS (called by the page on every load with the Supabase
// session token). Returns the user's tier, subscription state and the access
// map the page uses to draw locks and upgrade prompts.
//
// On each call it first runs the Whop reconcile (api/_lib/reconcile-entitlement.js)
// so a purchase made before the buyer ever signed in is applied right away.
//
// PRE-MONETIZATION MODE: with MONETIZATION_LAUNCHED unset, tryAuth() returns
// a canned Pro user and nothing is gated (unchanged from before).

import { tryAuth, getDailyUsage, authenticate } from '../_lib/auth.js';
import { getSupabaseAdmin, isSupabaseConfigured } from '../_lib/supabase-admin.js';
import { reconcileEntitlement } from '../_lib/reconcile-entitlement.js';
import { accessFor } from '../_lib/paywall.js';
import { DAILY_QUOTAS } from '../_lib/access-config.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  let user = await tryAuth(req, res);
  if (res.headersSent) return;

  if (!user) {
    return res.status(401).json({ authenticated: false, error: 'Not signed in', code: 'AUTH_REQUIRED', access: accessFor(null) });
  }

  if (user.id && !user.preMonetization && isSupabaseConfigured()) {
    try {
      const admin = await getSupabaseAdmin();
      const recon = await reconcileEntitlement(admin, { id: user.id, email: user.email, discordId: user.discordId });
      if (recon.reconciled) user = (await authenticate(req)) || user;
    } catch (err) {
      console.warn('[me] reconcile failed:', err.message);
    }
  }

  let usage = null;
  if (user.id && !user.preMonetization) {
    try { usage = await getDailyUsage(user.id); } catch (err) { console.warn('[me] getDailyUsage failed:', err.message); }
  }
  const limit = DAILY_QUOTAS[user.tier]?.deep_analyses;

  return res.status(200).json({
    authenticated: true,
    user: {
      id: user.id,
      email: user.email,
      tier: user.tier,
      isMember: Boolean(user.isMember),
      isPro: Boolean(user.isPro),
      isSharp: Boolean(user.isSharp),
      isAdmin: Boolean(user.isAdmin),
      displayName: user.profile?.display_name || null,
      subscriptionStatus: user.profile?.subscription_status || null,
      subscriptionPeriodEnd: user.profile?.subscription_period_end || null,
      cancelAtPeriodEnd: user.profile?.cancel_at_period_end ?? null,
    },
    usage,
    quotas: { deep_analyses: { used: usage?.deep_analyses ?? 0, limit: limit === Infinity || limit == null ? null : limit } },
    access: accessFor(user),
    preMonetization: Boolean(user.preMonetization),
  });
}
