-- Lyrid · Backfill opening_result and locked_result from stored actuals.
-- OWNER APPLIES THIS. Do not run from CI or from an agent against production.
--
-- Apply supabase/migrations/20261231_nba_prop_log_dual_grades.sql first.
-- Prefer applying supabase/migrations/20261231_nba_prop_log_pretip_lock.sql
-- and scripts/repair-nba-pretip-reads-2026-12-30.sql before this backfill so
-- locked_* is populated for rows rewritten after tip.
--
-- Both grades use the row's logged `side`. pick_id is date|player|market|side,
-- so each row is one side of a prop. Opening grade uses opening `line`.
-- Locked grade uses locked_line (else last history snapshot at/before
-- locked_at, else latest_line, else opening line).
--
-- verdict_side / locked_verdict_side are not used for grading. On AVOID rows
-- verdict_side can name the opposite side ("Avoid Under"); that opposite side
-- already has its own logged row.
--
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
  p.verdict,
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
    p.side,
    p.verdict_side,
    p.locked_verdict_side,
    coalesce(p.locked_verdict, p.verdict, 'UNKNOWN') as verdict,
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
        p.side = 'over'
        and p.actual > coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) or (
        p.side = 'under'
        and p.actual < coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) then 'win'
      else 'loss'
    end as locked_result
  from public.nba_prop_log p
  left join lateral (
    select hist.latest_line, hist.line, hist.captured_at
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
  side,
  verdict,
  verdict_side,
  locked_verdict_side,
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

-- ---------- preview: per-verdict before / after totals ----------
-- before = currently stored `result`
-- after  = locked_result graded on the logged `side` and locked/pre-tip line
-- verdict_side columns show how many rows the previous backfill would have flipped.
with graded as (
  select
    p.pick_id,
    coalesce(p.locked_verdict, p.verdict, 'UNKNOWN') as verdict,
    p.side,
    p.verdict_side,
    p.locked_verdict_side,
    p.result as current_result,
    case
      when p.result = 'void' then 'void'
      when p.actual is null then null
      when coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line) is null then null
      when p.actual = coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line) then 'push'
      when (
        p.side = 'over'
        and p.actual > coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) or (
        p.side = 'under'
        and p.actual < coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) then 'win'
      else 'loss'
    end as locked_result,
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
    end as verdict_side_locked_result
  from public.nba_prop_log p
  left join lateral (
    select hist.latest_line, hist.line, hist.captured_at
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
  verdict,
  count(*) as rows,
  count(*) filter (where current_result = 'win') as before_wins,
  count(*) filter (where current_result = 'loss') as before_losses,
  count(*) filter (where current_result = 'push') as before_pushes,
  count(*) filter (where current_result = 'void') as before_voids,
  (count(*) filter (where current_result = 'win'))::text
    || '-' || (count(*) filter (where current_result = 'loss'))::text
    || '-' || (count(*) filter (where current_result = 'push'))::text as before_record,
  count(*) filter (where locked_result = 'win') as after_wins,
  count(*) filter (where locked_result = 'loss') as after_losses,
  count(*) filter (where locked_result = 'push') as after_pushes,
  count(*) filter (where locked_result = 'void') as after_voids,
  (count(*) filter (where locked_result = 'win'))::text
    || '-' || (count(*) filter (where locked_result = 'loss'))::text
    || '-' || (count(*) filter (where locked_result = 'push'))::text as after_record,
  count(*) filter (where current_result is distinct from locked_result) as result_changes,
  count(*) filter (
    where coalesce(locked_verdict_side, verdict_side, side) is distinct from side
  ) as rows_where_verdict_side_differs,
  count(*) filter (
    where locked_result is distinct from verdict_side_locked_result
  ) as rows_flipped_if_graded_on_verdict_side
from graded
group by verdict
order by verdict;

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
        p.side = 'over'
        and p.actual > coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) or (
        p.side = 'under'
        and p.actual < coalesce(p.locked_line, h.latest_line, h.line, p.latest_line, p.line)
      ) then 'win'
      else 'loss'
    end as locked_result
  from public.nba_prop_log p
  left join lateral (
    select hist.latest_line, hist.line, hist.captured_at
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
-- COMMIT;  -- owner: uncomment after preview + per-verdict totals look right
