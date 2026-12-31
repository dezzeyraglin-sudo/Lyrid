-- Lyrid · NBA phase-1 injury snapshot + side-by-side variant reads.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod) after owner
-- approval. Idempotent.
--
-- api/_lib/nba/injurySnapshot.js writes one timestamped snapshot per game.
-- api/_lib/nba/propLog.js stores the snapshot id on each logged prop and the
-- four variant reads (baseline / +injury / +calibration / +confidence filter).
-- Until this migration is applied, the writer detects missing columns/tables
-- and keeps logging analysis_context, so merging the code first cannot break
-- live logging, grading, the noon free-pick snapshot, or the PR #39 rescan.
--
-- Do not apply this from CI or from an agent against production.

create table if not exists public.nba_injury_snapshots (
  snapshot_id text not null,
  date text,
  game_id text not null,
  captured_at timestamptz not null default now(),
  payload jsonb,
  primary key (snapshot_id, game_id)
);
create index if not exists nba_injury_snapshots_date
  on public.nba_injury_snapshots (date, captured_at);

comment on table public.nba_injury_snapshots is
  'One timestamped NBA injury snapshot per game per analyze/rescan. Every player market on that game reads this snapshot.';

alter table public.nba_injury_snapshots enable row level security;

alter table public.nba_prop_log add column if not exists injury_snapshot_id text;
alter table public.nba_prop_log add column if not exists injury_snapshot_at timestamptz;
alter table public.nba_prop_log add column if not exists variant_reads jsonb;
alter table public.nba_prop_log add column if not exists shadow_tags jsonb;
alter table public.nba_prop_log add column if not exists live_variant text;
alter table public.nba_prop_log add column if not exists promotion_reason text;

comment on column public.nba_prop_log.injury_snapshot_id is
  'Id of the game injury snapshot used when this prop was analyzed or rescored.';
comment on column public.nba_prop_log.injury_snapshot_at is
  'When that injury snapshot was captured.';
comment on column public.nba_prop_log.variant_reads is
  'Side-by-side pregame reads: a baseline, b injury snapshot, c market calibration, d confidence filter.';
comment on column public.nba_prop_log.shadow_tags is
  'Paper-track tags (forward unders, rebound unders, centers, moderate-edge flagged overs).';
comment on column public.nba_prop_log.live_variant is
  'Which variant the live board showed. Phase 1 default is a (unchanged baseline).';
comment on column public.nba_prop_log.promotion_reason is
  'Set when a usage-funnel segment was promoted to live TAKE: funnel_forward_under or funnel_reb_under.';

create index if not exists nba_prop_log_injury_snapshot
  on public.nba_prop_log (injury_snapshot_id);
