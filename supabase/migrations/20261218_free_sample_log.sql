-- Lyrid · Daily Free-sample pick snapshot & verified record log.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- api/_lib/freeSampleLog.js writes, grades, and reads public.free_sample_log.
-- All runtime endpoints and crons degrade gracefully (no 500s, no broken UI)
-- when this table does not exist yet.

create table if not exists public.free_sample_log (
  date text not null,
  sport text not null default 'nba',
  rank smallint not null,
  pick_id text,
  game_id text,
  player text not null,
  player_id text,
  market text not null,
  side text not null,
  line numeric not null,
  projection numeric,
  tier text,
  captured_at timestamptz not null default now(),
  result text,
  actual numeric,
  graded_at timestamptz,
  primary key (date, sport, rank),
  constraint free_sample_log_rank_check check (rank >= 1),
  constraint free_sample_log_side_check check (side in ('over', 'under')),
  constraint free_sample_log_result_check check (result is null or result in ('win', 'loss', 'push', 'void'))
);

create index if not exists free_sample_log_sport_date_result_idx
  on public.free_sample_log (sport, date, result);

-- Server-only table: RLS on, no anon/authenticated policies. The service-role key
-- used by the API bypasses RLS.
alter table public.free_sample_log enable row level security;
