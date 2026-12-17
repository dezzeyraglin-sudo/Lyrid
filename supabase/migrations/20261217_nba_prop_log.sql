-- Lyrid · NBA server-side prop log + profile cache.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod) if the server-side
-- NBA log / nightly profile cache should work. Idempotent.
--
-- api/_lib/nba/propLog.js writes nba_prop_log; api/_lib/nba/profileStore.js writes
-- nba_matchup_profile. Neither table is created by any earlier migration in this repo.

create table if not exists public.nba_prop_log (
  pick_id text primary key,
  date text not null,
  game_id text,
  player text,
  player_id text,
  market text not null,
  side text not null,
  line numeric,
  projection numeric,
  tier text,
  regime text,
  signals jsonb,
  engine_version text,
  result text,
  actual numeric,
  logged_at timestamptz default now(),
  graded_at timestamptz
);
create index if not exists nba_prop_log_grade on public.nba_prop_log (date, result);

create table if not exists public.nba_matchup_profile (
  kind text not null,
  key text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (kind, key)
);

-- Server-only tables: RLS on, no anon/authenticated policies. The service-role key
-- used by the API bypasses RLS.
alter table public.nba_prop_log enable row level security;
alter table public.nba_matchup_profile enable row level security;
