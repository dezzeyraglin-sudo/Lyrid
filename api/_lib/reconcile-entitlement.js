// api/_lib/reconcile-entitlement.js
//
// LOGIN-TIME ENTITLEMENT SYNC
//
// The usual Whop flow is: buy on Whop -> Whop's bot adds the buyer to Discord ->
// only then do they open lyrid.app and sign in with Discord. When the webhook
// fired, no Lyrid account existed yet, so the event was stored as 'unmatched'.
// /api/auth/me calls this on every app load to close that gap:
//
//   1. Unmatched Whop deliveries (whop_webhook_events) whose buyer email or
//      Discord id matches the signed-in user are applied, newest per membership.
//   2. Before the migration exists, it falls back to the older scan of
//      subscription_events by email (the "billythreet12345" fix).
//   3. If the user's Whop membership looks overdue for renewal (paid-through
//      date passed while still marked active) and WHOP_API_KEY is set, the
//      current state is pulled from Whop so a missed renewal webhook can't
//      lock out a paying user, and a missed cancel can't leave access on.
//
// Never touches lifetime/manual/comp grants. Safe to call repeatedly.

import { parseWhopEvent, fetchMembership, decideProfileUpdate } from './whop.js';
import { applyWhopEvent, loadProfile, updateProfile } from '../webhooks/whop.js';

const MISSING_TABLE = new Set(['42P01', 'PGRST205']);
const PROTECTED = new Set(['lifetime', 'manual', 'comp']);

/**
 * @param {object} supabase service-role client
 * @param {{id:string, email?:string|null, discordId?:string|null}} authUser
 * @returns {Promise<{ reconciled: boolean, reason?: string, tier?: string, applied?: number }>}
 */
export async function reconcileEntitlement(supabase, authUser, { env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (!authUser?.id) return { reconciled: false, reason: 'missing_input' };
  const email = authUser.email ? String(authUser.email).trim().toLowerCase() : null;
  const discordId = authUser.discordId ? String(authUser.discordId) : null;

  const profile = await loadProfile(supabase, authUser.id).catch(() => null);
  if (PROTECTED.has(String(profile?.subscription_source || '').toLowerCase())) return { reconciled: false, reason: 'manual_grant' };

  const userHint = { id: authUser.id, email };
  let applied = 0, lastTier = null;

  // Store the Discord id on the profile so future webhooks match instantly.
  if (discordId && profile && !profile.discord_id && 'discord_id' in profile) {
    await supabase.from('profiles').update({ discord_id: discordId }).eq('id', authUser.id);
  }

  // 1) Unmatched deliveries from whop_webhook_events
  let tableMissing = false;
  if (email || discordId) {
    const ors = [];
    const q = (s) => '"' + String(s).replace(/["\\]/g, '') + '"';
    if (email) ors.push('email.eq.' + q(email));
    if (discordId) ors.push('discord_id.eq.' + q(discordId));
    const { data: rows, error } = await supabase.from('whop_webhook_events')
      .select('webhook_id, payload, received_at, email, discord_id, membership_id, status')
      .eq('status', 'unmatched')
      .or(ors.join(','))
      .order('received_at', { ascending: true })
      .limit(50);
    if (error && MISSING_TABLE.has(error.code)) tableMissing = true;
    else if (rows && rows.length) {
      // Oldest first, so the newest event for each membership wins.
      for (const row of rows) {
        const ev = parseWhopEvent(row.payload, { 'webhook-id': row.webhook_id });
        if (!ev) continue;
        try {
          const out = await applyWhopEvent(supabase, ev, { env, fetchImpl, userHint, skipLog: true });
          if (out.status === 'processed') { applied++; lastTier = out.result.tier; }
          await supabase.from('whop_webhook_events')
            .update({ status: out.status === 'unmatched' ? 'unmatched' : 'processed', user_id: authUser.id, result: { ...out.result, via: 'login_reconcile' }, processed_at: new Date().toISOString() })
            .eq('webhook_id', row.webhook_id);
        } catch (e) {
          console.warn('[reconcile] apply failed:', e && e.message);
        }
      }
    }
  }

  // 2) Legacy fallback: subscription_events scan by email (pre-migration data)
  if (tableMissing && email) {
    const { data: events } = await supabase.from('subscription_events')
      .select('id, user_id, event_type, raw_payload, created_at')
      .eq('source', 'whop').is('user_id', null)
      .order('created_at', { ascending: true }).limit(200);
    for (const row of events || []) {
      const ev = parseWhopEvent(row.raw_payload || {}, {});
      if (!ev || ev.membership?.email !== email) continue;
      try {
        const out = await applyWhopEvent(supabase, ev, { env, fetchImpl, userHint, skipLog: true });
        if (out.status === 'processed') { applied++; lastTier = out.result.tier; }
        await supabase.from('subscription_events').update({ user_id: authUser.id }).eq('id', row.id);
      } catch (e) {
        console.warn('[reconcile] legacy apply failed:', e && e.message);
      }
    }
  }

  // 3) Overdue renewal / missed cancel: refresh from the Whop API
  const fresh = applied ? await loadProfile(supabase, authUser.id).catch(() => profile) : profile;
  if (env.WHOP_API_KEY && fresh && fresh.subscription_source === 'whop' && fresh.subscription_id) {
    const end = fresh.subscription_period_end ? Date.parse(fresh.subscription_period_end) : NaN;
    const activeish = ['active', 'trialing', 'past_due'].includes(String(fresh.subscription_status || ''));
    if (activeish && Number.isFinite(end) && end < now) {
      const m = await fetchMembership(fresh.subscription_id, { apiKey: env.WHOP_API_KEY, fetchImpl });
      if (m) {
        const ev = { type: 'membership.updated', resource: 'membership', membership: m, membershipId: m.id, occurredAt: null, raw: null };
        const d = decideProfileUpdate(ev, fresh, { env, fromApi: true });
        if (d.action !== 'none') {
          await updateProfile(supabase, authUser.id, d.patch);
          applied++; lastTier = d.tier;
        }
      }
    }
  }

  return applied ? { reconciled: true, tier: lastTier, applied } : { reconciled: false, reason: 'nothing_to_apply' };
}

/** Back-compat wrapper for the older call signature (api/me.js). */
export async function reconcileEntitlementByEmail(supabase, userId, email) {
  return reconcileEntitlement(supabase, { id: userId, email });
}
