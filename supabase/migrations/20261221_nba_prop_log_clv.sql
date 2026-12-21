-- Lyrid · Line movement / closing-line value (CLV) columns on nba_prop_log.
-- OPTIONAL, NOT YET APPLIED. Run once in the Supabase SQL editor when ready. Idempotent.
--
-- `line` stays the OPENING line captured at first log. api/_lib/nba/propLog.js
-- records the latest seen line in `latest_line` and when it last moved in
-- `line_updated_at`. Until this migration is applied, the writer detects the
-- missing columns (42703 / PGRST204) and keeps the existing insert-only behavior,
-- so merging the code first can never break live NBA logging.

alter table public.nba_prop_log add column if not exists latest_line numeric;
alter table public.nba_prop_log add column if not exists line_updated_at timestamptz;

comment on column public.nba_prop_log.latest_line is
  'Most recent line seen for this pick on re-analysis. `line` remains the opening line at first capture.';
comment on column public.nba_prop_log.line_updated_at is
  'When latest_line was last written (first capture or a later line move).';
