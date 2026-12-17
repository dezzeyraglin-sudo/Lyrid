# Payments & paywall (Whop → Lyrid)

Added Dec 17, 2026 (PR "Whop payment automation + server-side paywall").

## Who gets what

The whole map lives in **api/_lib/access-config.js**. Edit it there; the server checks and the upgrade prompts both follow.

| Feature | Free | Member ($24/mo, 7-day trial · $8/wk, 3-day trial) | Pro ($44/mo, 30-day trial) |
|---|---|---|---|
| Results, records, History / Track tabs | ✅ | ✅ | ✅ |
| NBA / NFL / WNBA boards | Top 2 picks per sport (preview) | ✅ full board, incl. NBA player cards | ✅ |
| MLB game breakdowns | — | ✅ | ✅ |
| MLB deep mode | — | 3 per day | Unlimited |
| Parlay Maker + Best Slip | — | — | ✅ |
| Tennis, CS2 | — | — | ✅ |

Owner/admins (FOUNDER_USER_ID, LYRID_ADMIN_USER_IDS, LYRID_ADMIN_EMAILS, LYRID_ADMIN_DISCORD_IDS) always get Pro.
Comps: set profiles.access_override = 'member' or 'pro' (see the bottom of the migration for the SQL).
Lifetime/manual grants (subscription_source = 'lifetime' | 'manual' | 'comp') are never changed by Whop events.

## How a purchase turns into access

1. Buyer checks out on Whop. Whop sends a signed webhook to https://lyrid.app/api/webhooks/whop.
2. api/webhooks/whop.js checks the signature, records the delivery (dedupe by webhook-id),
   optionally reads the membership's current state from the Whop API, finds the Lyrid account
   (membership id → Discord id → email), and updates public.profiles.
3. If the buyer hasn't signed in to lyrid.app yet, the delivery is saved as 'unmatched'. The first
   time they sign in with Discord, /api/auth/me applies it (match by email or Discord id).
4. Every paid endpoint calls api/_lib/paywall.js, which reads the profile and decides
   (api/_lib/entitlements.js). The page only draws the prompt; the server withholds the data.

| Whop event | Result |
|---|---|
| membership.activated (trialing / active) | tier = member or pro (by product) |
| payment.succeeded / invoice.paid | status active, paid-through date moves forward |
| membership.cancel_at_period_end_changed | flag saved; access stays until the paid-through date |
| membership.deactivated (expired / canceled) | tier = free |
| payment.failed / invoice.past_due | past_due; access kept 3 days past the paid-through date |
| refund.created / dispute.created | access removed immediately |
| anything else | logged, acknowledged |

## Endpoints

| Path | Access |
|---|---|
| /api/nba/analyze, /api/nfl/slate, /api/wnba/slate | Member (free gets the 2-pick preview) |
| /api/analyze (MLB) | Member; deep mode metered |
| /api/tennis/analyze, batch, prizepicks, log (POST) | Pro |
| /api/cs2/analyze, /api/cs2/lines | Pro |
| /api/nba/results, /api/nfl/results, /api/wnba/results, /api/nfl/history, schedules, health | Public |
| /api/cron/* | CRON_SECRET (unchanged); the digest calls the boards in-process and bypasses the paywall |
| /api/access | Public: the visitor's tier + feature map for the UI |
| /api/publish-insight, /api/digest/cache | Owner/admins only (now fail closed) |

Emergency off switch: set PAYWALL_ENFORCED=false in Vercel and redeploy. Everyone gets full access; nothing else changes.

## Known limits

- Parlay Maker and Best Slip run in the browser from board data. They're hidden for non-Pro users,
  and the board data they use is server-gated at Member, but a Member who edits the page could still
  run them. Moving them server-side is a follow-up.
- Static files in public/ (for example cs2_reads.json, cs2_kpr_index.json) are served by Vercel's CDN
  and can't be gated without moving them behind an API route.
- A buyer whose Whop email AND Discord id don't match their lyrid.app login stays 'unmatched'. Find
  them with the SQL at the bottom of the migration, then set access_override or fix the email.
