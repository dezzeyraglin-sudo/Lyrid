-- Lyrid · Save analysis context on each NBA prop-log row.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- api/_lib/nba/propLog.js writes these columns at first capture so later audits
-- can group misses by player type, injury, teammate-out usage shift, and the
-- reason a pick was not a TAKE. Until this migration is applied, the writer
-- detects the missing columns (42703 / PGRST204) and logs the existing row
-- shape, so merging the code first can never break live NBA logging or grading.
--
-- Do not apply this from CI or from an agent against production.
-- Existing rows stay NULL: this context was never stored.

alter table public.nba_prop_log add column if not exists archetype text;
alter table public.nba_prop_log add column if not exists archetype_key text;
alter table public.nba_prop_log add column if not exists injury_status text;
alter table public.nba_prop_log add column if not exists designation text;
alter table public.nba_prop_log add column if not exists player_pos text;
alter table public.nba_prop_log add column if not exists teammates_out jsonb;
alter table public.nba_prop_log add column if not exists teammates_out_count integer;
alter table public.nba_prop_log add column if not exists teammate_out_risk boolean;
alter table public.nba_prop_log add column if not exists teammate_out_reason text;
alter table public.nba_prop_log add column if not exists usage_shift jsonb;
alter table public.nba_prop_log add column if not exists usage_funnel boolean;
alter table public.nba_prop_log add column if not exists usg_pct numeric;
alter table public.nba_prop_log add column if not exists verdict_reason text;
alter table public.nba_prop_log add column if not exists why_reasons jsonb;
alter table public.nba_prop_log add column if not exists analysis_context jsonb;

comment on column public.nba_prop_log.archetype is
  'Shot-type archetype label at first capture (Playmaking Guard, Stretch Big, ...). NULL when unknown.';
comment on column public.nba_prop_log.archetype_key is
  'Stable archetype key at first capture (PLAYMAKER, CREATOR, SLASHER, ...). NULL when unknown.';
comment on column public.nba_prop_log.injury_status is
  'Player injury status at first capture (Available, Out, Doubtful, Questionable, ...). NULL when unknown.';
comment on column public.nba_prop_log.designation is
  'Minutes-model / board injury designation at first capture. NULL when unknown.';
comment on column public.nba_prop_log.player_pos is
  'Roster position at first capture. NULL when unknown.';
comment on column public.nba_prop_log.teammates_out is
  'Out / unavailable teammates at first capture: [{name, status, pos}]. NULL when unknown.';
comment on column public.nba_prop_log.teammates_out_count is
  'Count of OUT teammates at first capture, for grouping usage-shift spots. NULL when unknown.';
comment on column public.nba_prop_log.teammate_out_risk is
  'True when the teammate-out UNDER guard fired on this prop. NULL when unknown.';
comment on column public.nba_prop_log.teammate_out_reason is
  'Guard reason when teammate_out_risk is true. NULL otherwise.';
comment on column public.nba_prop_log.usage_shift is
  'Usage-shift context the NBA engine already had: teammate-out count, minutes bump flag, usage-funnel why, season rates. NULL when unknown.';
comment on column public.nba_prop_log.usage_funnel is
  'True when the engine saw a teammate-out usage funnel / minutes bump. NULL when unknown.';
comment on column public.nba_prop_log.usg_pct is
  'Season usage rate at first capture. NULL when unknown.';
comment on column public.nba_prop_log.verdict_reason is
  'Board verdict reason at first capture (why TAKE / LEAN / AVOID). NULL when unknown.';
comment on column public.nba_prop_log.why_reasons is
  'Engine why-list at first capture. NULL when unknown.';
comment on column public.nba_prop_log.analysis_context is
  'Full analysis snapshot at first capture: archetype object, injury, teammates, usage shift, guards, scheme flags, calibration, signals.';

create index if not exists nba_prop_log_date_archetype
  on public.nba_prop_log (date, archetype);
create index if not exists nba_prop_log_date_archetype_key
  on public.nba_prop_log (date, archetype_key);
create index if not exists nba_prop_log_date_injury_status
  on public.nba_prop_log (date, injury_status);
create index if not exists nba_prop_log_date_teammate_out_risk
  on public.nba_prop_log (date, teammate_out_risk);
create index if not exists nba_prop_log_date_usage_funnel
  on public.nba_prop_log (date, usage_funnel);
create index if not exists nba_prop_log_date_verdict_reason
  on public.nba_prop_log (date, verdict_reason);
