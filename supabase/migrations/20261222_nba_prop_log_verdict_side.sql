-- Lyrid · Save the side each NBA board verdict applies to.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- TAKE / LEAN keep the engine side. AVOID can name the opposite side on a fair
-- line ("Avoid Under"), so verdict_side is stored separately from `side`.
-- Until this migration is applied, api/_lib/nba/propLog.js detects the missing
-- column (42703 / PGRST204) and logs TAKE / LEAN / AVOID without verdict_side.
--
-- Do not apply this from CI or from an agent against production.

alter table public.nba_prop_log add column if not exists verdict_side text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'nba_prop_log_verdict_side_check'
      and conrelid = 'public.nba_prop_log'::regclass
  ) then
    alter table public.nba_prop_log
      add constraint nba_prop_log_verdict_side_check
      check (verdict_side is null or verdict_side in ('over', 'under'));
  end if;
end $$;

comment on column public.nba_prop_log.verdict_side is
  'Side the stored verdict applies to: over or under. For AVOID this is the side to fade, which can differ from the engine side in `side`.';
