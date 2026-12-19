-- Lyrid · Record exactly which "Today's Top Signals" the noon Discord digest posted.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- api/cron/post-digest.js writes one row per Chicago date right after Discord
-- accepts the digest (plays = the embed fields Discord showed, in order, max 8).
-- api/cron/post-nba-results.js reads yesterday's row so the 6:30 AM CT Discord
-- wrap-up grades the exact top signals Discord members saw.
--
-- Until this migration is applied, the digest post is unaffected (the write fails
-- quietly and is logged) and the morning wrap-up falls back to recomputing
-- yesterday's top signals from nba_prop_log with the digest's ranking rule,
-- clearly labelled as recomputed.

create table if not exists public.discord_digest_posts (
  date text primary key,
  source text,
  plays jsonb not null default '[]'::jsonb,
  posted_at timestamptz not null default now()
);

comment on table public.discord_digest_posts is
  'Exact plays shown in the noon Discord "Today''s Top Signals" post, one row per Chicago date.';

-- Server-only table: RLS on, no anon/authenticated policies. The service-role key
-- used by the API bypasses RLS.
alter table public.discord_digest_posts enable row level security;
