-- Lyrid · One-time backfill of the Dec 30 noon digest snapshot.
-- OWNER APPLIES THIS. Do not run from CI or from an agent against production.
--
-- The Dec 30 discord_digest_posts row currently has plays=[] and
-- original_plays=null after a repair emptied the corrected list. The 6:30 AM
-- wrap-up then skipped with skipped_no_graded_picks.
--
-- After supabase/migrations/20261231_digest_noon_snapshot.sql (or
-- 20261230_nba_prop_log_rescore.sql) is applied, preview the row, rebuild
-- original_plays from the last pre-tip TAKE reads, and COMMIT only after the
-- preview looks right. Default ends with ROLLBACK.
--
-- This script does not recover message_id: Discord webhook posts that never
-- stored an id cannot be edited after the fact.

-- ---------- preview ----------
select date, source, plays, original_plays, message_id, corrections, posted_at, updated_at
from public.discord_digest_posts
where date = '2026-12-30';

select pick_id, player, market, side, line, latest_line, locked_line, verdict, locked_verdict,
       projection, locked_projection, game_id, logged_at, rescored_at, locked_at
from public.nba_prop_log
where date = '2026-12-30'
  and coalesce(locked_verdict, verdict) = 'TAKE'
order by player, market, side;

begin;

-- Rebuild original_plays from last pre-tip TAKE reads. One market per player,
-- strongest |projection - line| first, matching the noon digest cap of 8.
-- Opponent is left off the matchup when it was never stored; wrap-up grading
-- keys on player name.
with pretip as (
  select
    p.player,
    p.player_id,
    p.market,
    p.side,
    coalesce(p.locked_line, p.latest_line, p.line) as line,
    coalesce(p.locked_projection, p.projection) as projection,
    abs(coalesce(p.locked_projection, p.projection) - coalesce(p.locked_line, p.latest_line, p.line)) as gap
  from public.nba_prop_log p
  where p.date = '2026-12-30'
    and coalesce(p.locked_verdict, p.verdict) = 'TAKE'
    and p.player is not null
    and lower(p.side) in ('over', 'under')
),
ranked as (
  select distinct on (coalesce(player_id, player))
    player, market, side, line, gap
  from pretip
  order by coalesce(player_id, player), gap desc
),
top as (
  select *
  from ranked
  order by gap desc
  limit 8
)
update public.discord_digest_posts d
set
  original_plays = coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'sport', 'NBA',
        'market', case t.market
          when 'points' then 'Points'
          when 'rebounds' then 'Rebounds'
          when 'assists' then 'Assists'
          when 'pra' then 'Pts+Reb+Ast'
          when 'pts_rebs' then 'Pts+Reb'
          when 'pts_asts' then 'Pts+Ast'
          when 'rebs_asts' then 'Reb+Ast'
          when 'threes' then '3-Pointers'
          else t.market
        end,
        'matchup', t.player,
        'lean', upper(t.side) || ' ' || t.line::text,
        'tier', 'STRONG',
        'confidence', '',
        'sample_n', ''
      )
      order by t.gap desc
    )
    from top t
  ), '[]'::jsonb),
  updated_at = now()
where d.date = '2026-12-30'
  and (d.original_plays is null or d.original_plays = '[]'::jsonb);

-- Inspect before committing:
-- select date, original_plays, plays, message_id from public.discord_digest_posts where date = '2026-12-30';

rollback;
-- COMMIT;  -- owner: uncomment after preview looks right
