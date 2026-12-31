-- Lyrid · Backfill opening_result and locked_result from stored actuals.
-- OWNER APPLIES THIS. Do not run from CI or from an agent against production.
--
-- Apply supabase/migrations/20261231_nba_prop_log_dual_grades.sql first.
-- Prefer applying supabase/migrations/20261231_nba_prop_log_pretip_lock.sql
-- and scripts/repair-nba-pretip-reads-2026-12-30.sql before this backfill so
-- locked_* is populated for rows rewritten after tip.
--
-- Opening grade: opening `side` vs opening `line`.
-- Locked grade: locked_verdict_side (else verdict_side, else side) vs
-- locked_line (else last history snapshot at/before locked_at, else
-- latest_line, else opening line).
-- Void rows stay void on both grades. `result` is rewritten to locked_result
-- so the public alias matches the locked pre-tip grade.
--
-- Preview first. Then run the transaction. Default ends with ROLLBACK so a
-- paste into the SQL editor cannot commit by accident. Change the last line
-- to COMMIT after the preview looks right.

-- ---------- preview: Lendeborg / Hart and any split grades ----------
select
  p.pick_id,
  p.date,
  p.player,
  p.market,
  p.side,
  p.line as opening_line,
  p.locked_line,
  p.latest_line,
  p.actual,
  p.result as current_result,
  p.opening_verdict,
  p.locked_verdict,
  p.verdict_side,
  p.locked_verdict_side
from public.nba_prop_log p
where p.date = '2026-12-30'
  and (
    p.player ilike '%Lendeborg%'
    or p.player ilike '%Hart%'
    or (p.line is distinct from coalesce(p.locked_line, p.latest_line, p.line))
  )
order by p.player, p.market, p.side;

-- ---------- preview: computed grades ----------
with graded as (
  select
    p.pick_id,
    p.player,
    p.market,
    p.side as opening_side,
    coalesce(p.locked_verdict_side, p.verdict_side, p.side) as locked_side,
    p.line as opening_line,
    coalesce(
      p.locked_line,
      h.latest_line,
      h.line,
      p.latest_line,
      p.line
    ) as locked_line,
    p.actual,
    p.result as current_result,
    case
      when p.result = 'void' then 'void'
      when p.actual is null or p.line is null or p.side is null then null
      when p.actual = p.line then 'push'
      when (p.side = 'over' and p.actual > p.line) or (p.side = 'under' and p.actual < p.line) then 'win'
      else 'loss'
    end as opening_result,
    case
      when p.result = 'void' then 'void'
      when p.actual is null then null
      when coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line) is null then null
      when p.actual = coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line) then 'push'
      when (
        coalesce(p.locked_verdict_side, p.verdict_side, p.side) = 'over'
        and p.actual > coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) or (
        coalesce(p.locked_verdict_side, p.verdict_side, p.side) = 'under'
        and p.actual < coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) then 'win'
      else 'loss'
    end as locked_result
  from public.nba_prop_log p
  left join lateral (
    select hist.latest_line, hist.line, hist.verdict_side, hist.captured_at
    from public.nba_prop_log_history hist
    where hist.pick_id = p.pick_id
      and (
        (p.locked_at is not null and hist.captured_at <= p.locked_at)
        or (p.locked_at is null and p.rescored_at is not null and hist.captured_at < p.rescored_at)
        or (p.locked_at is null and p.rescored_at is null)
      )
    order by hist.captured_at desc
    limit 1
  ) h on true
  where p.result in ('win', 'loss', 'push', 'void')
)
select
  pick_id,
  player,
  market,
  opening_side,
  locked_side,
  opening_line,
  locked_line,
  actual,
  current_result,
  opening_result,
  locked_result
from graded
where opening_result is distinct from locked_result
   or current_result is distinct from locked_result
   or player ilike '%Lendeborg%'
   or player ilike '%Hart%'
order by player, market, pick_id;

begin;

with graded as (
  select
    p.pick_id,
    case
      when p.result = 'void' then 'void'
      when p.actual is null or p.line is null or p.side is null then p.opening_result
      when p.actual = p.line then 'push'
      when (p.side = 'over' and p.actual > p.line) or (p.side = 'under' and p.actual < p.line) then 'win'
      else 'loss'
    end as opening_result,
    case
      when p.result = 'void' then 'void'
      when p.actual is null then p.locked_result
      when coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line) is null then p.locked_result
      when p.actual = coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line) then 'push'
      when (
        coalesce(p.locked_verdict_side, h.verdict_side, p.verdict_side, p.side) = 'over'
        and p.actual > coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) or (
        coalesce(p.locked_verdict_side, h.verdict_side, p.verdict_side, p.side) = 'under'
        and p.actual < coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) then 'win'
      else 'loss'
    end as locked_result
  from public.nba_prop_log p
  left join lateral (
    select hist.latest_line, hist.line, hist.verdict_side, hist.captured_at
    from public.nba_prop_log_history hist
    where hist.pick_id = p.pick_id
      and (
        (p.locked_at is not null and hist.captured_at <= p.locked_at)
        or (p.locked_at is null and p.rescored_at is not null and hist.captured_at < p.rescored_at)
        or (p.locked_at is null and p.rescored_at is null)
      )
    order by hist.captured_at desc
    limit 1
  ) h on true
  where p.result in ('win', 'loss', 'push', 'void')
)
update public.nba_prop_log p
set
  opening_result = g.opening_result,
  locked_result = g.locked_result,
  result = coalesce(g.locked_result, p.result)
from graded g
where p.pick_id = g.pick_id;

-- Inspect Lendeborg / Hart before committing:
-- select pick_id, player, market, side, line, locked_line, actual,
--        opening_result, locked_result, result
-- from public.nba_prop_log
-- where date = '2026-12-30'
--   and (player ilike '%Lendeborg%' or player ilike '%Hart%');

rollback;
-- COMMIT;  -- owner: uncomment after preview + Lendeborg/Hart check look right
