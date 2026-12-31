-- Lyrid · Restore last pre-tip NBA prop reads after post-tip rescoring.
-- OWNER APPLIES THIS. Do not run from CI or from an agent against production.
-- Safe to re-run: each UPDATE writes the same restored values.
--
-- Scope: dates on/after 2026-12-30 (PR #39 merged that afternoon). As of
-- 2026-12-31 06:00 UTC the only slate with post-tip rewrites is 2026-12-30.
-- Dec 31 games had not tipped yet.
--
-- Tip times from ESPN scoreboard dates=20261230:
--   401910220 NO@DET  2026-12-31 00:00 UTC
--   401910221 WSH@TOR 2026-12-31 00:30 UTC
--   401910222 BOS@CHI 2026-12-31 01:00 UTC
--   401910223 PHI@PHX 2026-12-31 02:00 UTC
--   401910224 NY@UTAH 2026-12-31 02:00 UTC
--   401910225 HOU@GS  2026-12-31 03:00 UTC
--
-- Restore order per row whose rescored_at is at/after that game's tip:
--   1. Last nba_prop_log_history snapshot with captured_at < tip
--   2. Else opening_verdict / opening_projection, and latest_line = opening
--      line when line_updated_at is also post-tip
-- Opening `line` / `side` are left unchanged (the writer never patched them).
-- After restore, locked_* is stamped from the restored live read.
--
-- Also rolls back the 05:00 UTC digest correction that added Zion Williamson
-- UNDER 8.5 after NO@DET was final. Last pre-tip digest plays were empty
-- after the 21:30 UTC correction.
--
-- Preview first. Then run the transaction. Default ends with ROLLBACK so a
-- paste into the SQL editor cannot commit by accident. Change the last line
-- to COMMIT after the preview looks right.
--
-- Apply supabase/migrations/20261231_nba_prop_log_pretip_lock.sql BEFORE the
-- locked_* updates. If those columns are missing, skip the lock UPDATE.

-- ---------- preview: rows rewritten after tip ----------
with tips(game_id, tip_at) as (
  values
    ('401910220', timestamptz '2026-12-31 00:00:00+00'),
    ('401910221', timestamptz '2026-12-31 00:30:00+00'),
    ('401910222', timestamptz '2026-12-31 01:00:00+00'),
    ('401910223', timestamptz '2026-12-31 02:00:00+00'),
    ('401910224', timestamptz '2026-12-31 02:00:00+00'),
    ('401910225', timestamptz '2026-12-31 03:00:00+00')
)
select
  p.pick_id,
  p.game_id,
  p.player,
  p.market,
  p.side,
  p.verdict as current_verdict,
  p.projection as current_projection,
  p.line as opening_line,
  p.latest_line as current_latest_line,
  p.rescored_at,
  p.rescore_reason,
  p.superseded,
  h.captured_at as pretip_captured_at,
  h.verdict as pretip_verdict,
  h.projection as pretip_projection,
  h.latest_line as pretip_latest_line
from public.nba_prop_log p
join tips t on t.game_id = p.game_id
left join lateral (
  select h.captured_at, h.verdict, h.projection, h.latest_line, h.line
  from public.nba_prop_log_history h
  where h.pick_id = p.pick_id
    and h.captured_at < t.tip_at
  order by h.captured_at desc
  limit 1
) h on true
where p.date >= '2026-12-30'
  and p.rescored_at is not null
  and p.rescored_at >= t.tip_at
order by p.game_id, p.player, p.market, p.side;

-- ---------- preview: digest ----------
select date, plays, original_plays, corrections, posted_at, updated_at
from public.discord_digest_posts
where date = '2026-12-30';

begin;

with tips(game_id, tip_at) as (
  values
    ('401910220', timestamptz '2026-12-31 00:00:00+00'),
    ('401910221', timestamptz '2026-12-31 00:30:00+00'),
    ('401910222', timestamptz '2026-12-31 01:00:00+00'),
    ('401910223', timestamptz '2026-12-31 02:00:00+00'),
    ('401910224', timestamptz '2026-12-31 02:00:00+00'),
    ('401910225', timestamptz '2026-12-31 03:00:00+00')
),
pretip as (
  select distinct on (h.pick_id)
    h.pick_id,
    h.verdict,
    h.verdict_side,
    h.projection,
    h.latest_line,
    h.line,
    h.injury_status,
    h.teammates_out,
    h.payload
  from public.nba_prop_log_history h
  join public.nba_prop_log p on p.pick_id = h.pick_id
  join tips t on t.game_id = p.game_id
  where p.date >= '2026-12-30'
    and h.captured_at < t.tip_at
  order by h.pick_id, h.captured_at desc
)
update public.nba_prop_log p
set
  verdict = coalesce(s.verdict, p.opening_verdict, p.verdict),
  verdict_side = coalesce(s.verdict_side, p.verdict_side),
  projection = coalesce(s.projection, p.opening_projection, p.projection),
  latest_line = coalesce(
    s.latest_line,
    s.line,
    case when p.line_updated_at is not null and p.line_updated_at >= t.tip_at then p.line else p.latest_line end
  ),
  injury_status = coalesce(s.injury_status, p.injury_status),
  teammates_out = coalesce(s.teammates_out, p.teammates_out),
  verdict_reason = coalesce(s.payload->>'verdict_reason', p.verdict_reason),
  superseded = false,
  rescore_reason = 'repaired_pretip'
from tips t
left join pretip s on s.pick_id = p.pick_id
where p.game_id = t.game_id
  and p.date >= '2026-12-30'
  and p.rescored_at is not null
  and p.rescored_at >= t.tip_at;

-- Stamp locked_* from the restored live read. Skip this statement if the
-- pretip-lock migration has not been applied yet.
with tips(game_id, tip_at) as (
  values
    ('401910220', timestamptz '2026-12-31 00:00:00+00'),
    ('401910221', timestamptz '2026-12-31 00:30:00+00'),
    ('401910222', timestamptz '2026-12-31 01:00:00+00'),
    ('401910223', timestamptz '2026-12-31 02:00:00+00'),
    ('401910224', timestamptz '2026-12-31 02:00:00+00'),
    ('401910225', timestamptz '2026-12-31 03:00:00+00')
)
update public.nba_prop_log p
set
  locked_at = t.tip_at,
  locked_verdict = p.verdict,
  locked_projection = p.projection,
  locked_line = coalesce(p.latest_line, p.line),
  locked_verdict_side = p.verdict_side
from tips t
where p.game_id = t.game_id
  and p.date >= '2026-12-30';

update public.discord_digest_posts
set
  plays = '[]'::jsonb,
  corrections = coalesce((
    select jsonb_agg(c)
    from jsonb_array_elements(corrections) c
    where (c->>'at') < '2026-12-31T00:00:00Z'
  ), '[]'::jsonb),
  updated_at = now()
where date = '2026-12-30';

-- Inspect restored Zion rows before committing:
-- select pick_id, verdict, projection, line, latest_line, locked_verdict, locked_line, superseded
-- from public.nba_prop_log
-- where pick_id in (
--   '2026-12-30|4395628|rebs_asts|under',
--   '2026-12-30|4395628|pts_rebs|under'
-- );

rollback;
-- COMMIT;  -- owner: uncomment after preview + restored Zion check look right
