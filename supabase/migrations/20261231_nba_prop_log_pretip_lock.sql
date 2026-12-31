-- Lyrid · Lock NBA prop-log reads at tip-off.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- After a game starts, api/_lib/nba/propLog.js stops rewriting verdict,
-- projection, latest_line, and superseded. The first post-tip observation
-- copies the last pre-tip live read into locked_* so grading, records, and
-- the morning wrap-up can ignore a later slip.
--
-- Data repair for rows already rewritten after tip lives in
-- scripts/repair-nba-pretip-reads-2026-12-30.sql and is NOT part of this
-- migration. Do not apply either file from CI or from an agent against production.

alter table public.nba_prop_log add column if not exists locked_at timestamptz;
alter table public.nba_prop_log add column if not exists locked_verdict text;
alter table public.nba_prop_log add column if not exists locked_projection numeric;
alter table public.nba_prop_log add column if not exists locked_line numeric;
alter table public.nba_prop_log add column if not exists locked_verdict_side text;

comment on column public.nba_prop_log.locked_at is
  'When the live read was frozen at tip-off. Graders prefer locked_* after this is set.';
comment on column public.nba_prop_log.locked_verdict is
  'TAKE / LEAN / AVOID at tip-off. Later live rewrites must not replace this.';
comment on column public.nba_prop_log.locked_projection is
  'Projection at tip-off.';
comment on column public.nba_prop_log.locked_line is
  'Last pre-tip market line (latest_line, else opening line) frozen at tip-off.';
comment on column public.nba_prop_log.locked_verdict_side is
  'Side the locked verdict applies to.';
