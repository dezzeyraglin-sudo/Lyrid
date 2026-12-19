-- Lyrid · Save the TAKE / LEAN / AVOID verdict on each NBA prop-log row.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- api/_lib/nba/propLog.js writes nba_prop_log.verdict at first capture
-- (api/nba/analyze.js). Until this migration is applied, the writer detects the
-- missing column (42703 / PGRST204) and logs the row without `verdict`, so
-- merging the code first can never break live NBA logging.
--
-- Existing rows stay NULL: the verdict was never stored, and `tier` holds the
-- calibration badge (PROVISIONAL), not TAKE / LEAN / AVOID, so they cannot be
-- backfilled reliably.

alter table public.nba_prop_log add column if not exists verdict text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nba_prop_log_verdict_check'
      and conrelid = 'public.nba_prop_log'::regclass
  ) then
    alter table public.nba_prop_log
      add constraint nba_prop_log_verdict_check
      check (verdict is null or verdict in ('TAKE', 'LEAN', 'AVOID'));
  end if;
end $$;

comment on column public.nba_prop_log.verdict is
  'Board verdict at first capture: TAKE, LEAN or AVOID. NULL for rows logged before verdict logging or when the verdict was unknown.';

create index if not exists nba_prop_log_date_verdict
  on public.nba_prop_log (date, verdict);
