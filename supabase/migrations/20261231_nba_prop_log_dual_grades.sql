-- Lyrid · Keep opening and locked pre-tip NBA prop grades separately.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- `result` stays on the table for backward compatibility. After this change it
-- is the public alias of `locked_result`: the grade of the recommendation
-- actually shown before tip (locked line + locked verdict/side, falling back
-- to the last pre-tip history snapshot, then opening).
--
-- `opening_result` grades the first-capture line and side. A line move can
-- make these two grades differ (opening over 7 / actual 7 = push; locked
-- over 6.5 / actual 7 = win). Both values stay intact.
--
-- Historical rows are filled by scripts/backfill-nba-dual-grades.sql.
-- Do not apply this from CI or from an agent against production.

alter table public.nba_prop_log add column if not exists opening_result text;
alter table public.nba_prop_log add column if not exists locked_result text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nba_prop_log_opening_result_check'
      and conrelid = 'public.nba_prop_log'::regclass
  ) then
    alter table public.nba_prop_log
      add constraint nba_prop_log_opening_result_check
      check (opening_result is null or opening_result in ('win', 'loss', 'push', 'void'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'nba_prop_log_locked_result_check'
      and conrelid = 'public.nba_prop_log'::regclass
  ) then
    alter table public.nba_prop_log
      add constraint nba_prop_log_locked_result_check
      check (locked_result is null or locked_result in ('win', 'loss', 'push', 'void'));
  end if;
end $$;

comment on column public.nba_prop_log.opening_result is
  'Grade of the opening recommendation: opening side vs opening line. Kept for audit.';
comment on column public.nba_prop_log.locked_result is
  'Grade of the last pre-tip recommendation: locked verdict/side vs locked line, else last pre-tip history snapshot, else opening.';
comment on column public.nba_prop_log.result is
  'Public / default grade. Alias of locked_result after dual-grade writes. Older rows may still hold a mixed opening/pre-tip grade until the dual-grade backfill is committed.';

create index if not exists nba_prop_log_locked_grade
  on public.nba_prop_log (date, locked_result);
create index if not exists nba_prop_log_opening_grade
  on public.nba_prop_log (date, opening_result);
