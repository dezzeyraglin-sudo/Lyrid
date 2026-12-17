-- Lyrid · Discord daily digest tables (OPTIONAL).
-- The noon digest cron (api/cron/post-digest.js) builds today's picks itself when
-- there is no client cache, and still posts if these tables are missing; but
-- without published_insights it cannot guarantee one post per day.
-- Idempotent: safe to run even if the tables already exist. NOT run by the PR.

create table if not exists public.digest_cache (
  date date primary key,
  plays jsonb not null default '[]'::jsonb,
  updated_at timestamptz default now()
);

create table if not exists public.published_insights (
  insight_id text primary key,
  published_at timestamptz default now()
);

-- Server-only tables: RLS on, no policies, so only the service role can read/write.
alter table public.digest_cache enable row level security;
alter table public.published_insights enable row level security;
