-- Lyrid · Keep NBA prop-log reads current after injury news and line moves,
-- while preserving the opening snapshot the nightly grader and noon free-pick
-- lock already use.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- api/_lib/nba/propLog.js still inserts the first capture with ignore-duplicates
-- so `line` / `side` stay the opening values api/cron/nba-grade.js settles.
-- On a later analyze or the pre-tip rescan, ungraded rows get their live
-- verdict / projection / injury context rewritten, and `latest_line` keeps
-- tracking the current market. Opening verdict and projection are copied into
-- opening_* the first time a row is rescored.
--
-- nba_prop_log_history stores the opening snapshot and every material rescore
-- (line move of about 1 point, player status change, teammate ruled out, or
-- verdict change) so each published read can still be graded later.
--
-- discord_digest_posts gains the Discord message id plus the noon snapshot and
-- correction log, so the pre-tip rescan can edit the original "Today's Top
-- Signals" message in place.
--
-- Until this migration is applied, the writer detects missing columns/tables
-- and keeps first-capture + latest_line behavior, so merging the code first
-- cannot break live logging or grading.
--
-- Do not apply this from CI or from an agent against production.

alter table public.nba_prop_log add column if not exists opening_verdict text;
alter table public.nba_prop_log add column if not exists opening_projection numeric;
alter table public.nba_prop_log add column if not exists rescored_at timestamptz;
alter table public.nba_prop_log add column if not exists rescore_reason text;
alter table public.nba_prop_log add column if not exists superseded boolean not null default false;

comment on column public.nba_prop_log.opening_verdict is
  'TAKE / LEAN / AVOID at first capture. Live verdict may change after a rescore.';
comment on column public.nba_prop_log.opening_projection is
  'Projection at first capture. Live projection may change after a rescore.';
comment on column public.nba_prop_log.rescored_at is
  'When the live verdict / projection was last rewritten after a rescan.';
comment on column public.nba_prop_log.rescore_reason is
  'Why the row was last rescored: line_move, injury_status, teammate_out, verdict, missing_from_slate.';
comment on column public.nba_prop_log.superseded is
  'True when a later rescan no longer lists this pick_id (side flip or line pulled). Grader still settles line/side.';

create table if not exists public.nba_prop_log_history (
  id bigserial primary key,
  pick_id text not null,
  date text not null,
  captured_at timestamptz not null default now(),
  kind text not null,
  reason text,
  side text,
  line numeric,
  latest_line numeric,
  projection numeric,
  verdict text,
  verdict_side text,
  injury_status text,
  teammates_out jsonb,
  payload jsonb
);
create index if not exists nba_prop_log_history_pick on public.nba_prop_log_history (pick_id, captured_at);
create index if not exists nba_prop_log_history_date on public.nba_prop_log_history (date, captured_at);

comment on table public.nba_prop_log_history is
  'Opening and rescore snapshots of nba_prop_log rows so published reads can be graded after later updates.';

alter table public.nba_prop_log_history enable row level security;

alter table public.discord_digest_posts add column if not exists message_id text;
alter table public.discord_digest_posts add column if not exists original_plays jsonb;
alter table public.discord_digest_posts add column if not exists corrections jsonb not null default '[]'::jsonb;
alter table public.discord_digest_posts add column if not exists updated_at timestamptz;

comment on column public.discord_digest_posts.message_id is
  'Discord message id of the noon Top Signals post, used to edit it after a rescore.';
comment on column public.discord_digest_posts.original_plays is
  'Plays shown in the noon post, kept after later corrections.';
comment on column public.discord_digest_posts.corrections is
  'Each in-place edit or follow-up correction: pulled/added signals and reasons.';
