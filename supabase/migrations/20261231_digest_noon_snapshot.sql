-- Lyrid · Persist the noon digest snapshot and Discord message id.
-- NOT YET APPLIED. Run once in the Supabase SQL editor (lyrid-prod). Idempotent.
--
-- The 6:30 AM CT wrap-up grades original_plays (the noon list). Corrections
-- rewrite plays, so original_plays must be saved at the first post. message_id
-- lets a later rescan edit the original Discord message instead of posting a
-- new correction.
--
-- These columns were first added in 20261230_nba_prop_log_rescore.sql. This
-- file re-asserts them so a project that skipped that migration can still
-- store the noon snapshot. Do not apply from CI or from an agent against
-- production.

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
