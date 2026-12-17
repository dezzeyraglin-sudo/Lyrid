-- supabase/migrations/20261217_whop_entitlements.sql
--
-- Whop payment automation + server-side paywall (PR: feat/whop-paywall-automation)
--
-- RUN THIS IN THE SUPABASE SQL EDITOR (it hasn't been run yet; safe to run after the merge too).
-- It is idempotent (safe to run twice) and only adds things; it never drops data.
--
-- What it does
--   1. Allows tier = 'member' (the old CHECK only allowed free/pro/sharp, so
--      Member buyers were stored as 'free' and got nothing).
--   1b. Allows every subscription_status the webhook writes (completed, canceling,
--      expired, unresolved, refunded, disputed) on top of the existing ones.
--   2. Adds Whop/Discord columns to profiles + an owner comp column
--      (access_override).
--   3. Creates whop_webhook_events: one row per Whop delivery (dedupe by
--      webhook-id, audit trail, and 'unmatched' purchases waiting for the buyer
--      to sign in).
--   4. Backfills existing Member buyers (stored as 'free') to 'member'.
--   5. Refreshes the entitlements view so it understands 'member'.

-- 1. tier CHECK -----------------------------------------------------------
do $$
declare c record;
begin
  for c in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public' and rel.relname = 'profiles'
      and con.contype = 'c' and pg_get_constraintdef(con.oid) ilike '%tier%'
  loop
    execute format('alter table public.profiles drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.profiles
  add constraint profiles_tier_check check (tier in ('free', 'member', 'pro', 'sharp'));

-- 1b. subscription_status CHECK ---------------------------------------------
-- The live constraint only allows active, past_due, canceled, inactive and
-- trialing. The webhook also writes:
--   completed   one-time purchase finished (membership.activated / updated)
--   canceling   Whop status on membership.updated
--   expired     membership.deactivated
--   unresolved  membership ended without payment
--   refunded    refund.created / refund.updated
--   disputed    dispute.created
-- Without this, those updates fail with 23514 and the account keeps its old
-- access. Existing values are kept; NULL stays allowed, as before.
do $mig$
declare c record;
begin
  for c in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public' and rel.relname = 'profiles'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%subscription_status%'
  loop
    execute format('alter table public.profiles drop constraint %I', c.conname);
  end loop;
end $mig$;

alter table public.profiles
  add constraint profiles_subscription_status_check check (
    subscription_status is null
    or subscription_status in (
      'inactive', 'trialing', 'active', 'past_due', 'completed', 'canceling',
      'canceled', 'expired', 'unresolved', 'refunded', 'disputed'
    )
  );

-- 2. new profile columns ---------------------------------------------------
alter table public.profiles add column if not exists discord_id text;
alter table public.profiles add column if not exists whop_user_id text;
alter table public.profiles add column if not exists whop_product_id text;
alter table public.profiles add column if not exists whop_plan_id text;
alter table public.profiles add column if not exists cancel_at_period_end boolean;
alter table public.profiles add column if not exists whop_event_at timestamptz;
-- Owner comp / override: set to 'member' or 'pro' to give someone access no
-- matter what Whop says. NULL = no override.
alter table public.profiles add column if not exists access_override text;
alter table public.profiles add column if not exists access_override_note text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_access_override_check') then
    alter table public.profiles
      add constraint profiles_access_override_check check (access_override is null or access_override in ('member', 'pro'));
  end if;
end $$;

create index if not exists profiles_email_lower_idx on public.profiles (lower(email));
create index if not exists profiles_subscription_id_idx on public.profiles (subscription_id);
create index if not exists profiles_discord_id_idx on public.profiles (discord_id);

-- 3. delivery log ----------------------------------------------------------
create table if not exists public.whop_webhook_events (
  webhook_id    text primary key,              -- Whop "webhook-id" header; same on every retry
  event_type    text not null,
  membership_id text,
  email         text,                          -- lower-cased buyer email (for login matching)
  discord_id    text,
  user_id       uuid,
  status        text not null default 'received',  -- received | processed | ignored | unmatched | error
  result        jsonb,
  error         text,
  payload       jsonb,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz
);
create index if not exists whop_webhook_events_unmatched_email_idx
  on public.whop_webhook_events (email) where status = 'unmatched';
create index if not exists whop_webhook_events_unmatched_discord_idx
  on public.whop_webhook_events (discord_id) where status = 'unmatched';
create index if not exists whop_webhook_events_membership_idx
  on public.whop_webhook_events (membership_id, received_at desc);

-- Service role only (no policies = no browser access).
alter table public.whop_webhook_events enable row level security;

-- 4. backfill Member buyers -------------------------------------------------
-- Member product id from the old webhook header comment. CHECK IT matches your
-- WHOP_MEMBER_PRODUCT_ID env var before running; edit here if not.
update public.profiles p
set tier = 'member', updated_at = now()
where p.tier = 'free'
  and p.subscription_source = 'whop'
  and p.subscription_status in ('active', 'trialing')
  and p.subscription_id is not null
  and exists (
    select 1 from public.subscription_events e
    where e.source = 'whop'
      and coalesce(e.raw_payload->'data'->>'id', e.raw_payload->'data'->>'membership_id') = p.subscription_id
      and coalesce(e.raw_payload->'data'->'product'->>'id', e.raw_payload->'data'->>'product_id') = 'prod_zcXCHFY02Q5pf'
  );

-- 5. entitlements view (kept for anything still reading it) -----------------
create or replace view public.entitlements as
select
  p.id as user_id,
  p.tier,
  p.subscription_status,
  p.subscription_period_end,
  case
    when p.access_override = 'pro' then true
    when p.tier not in ('pro', 'sharp') then false
    when p.subscription_source in ('lifetime', 'manual', 'comp') then true
    when p.subscription_status in ('active', 'trialing', 'completed') then true
    when p.subscription_status = 'past_due' and coalesce(p.subscription_period_end, p.updated_at) + interval '3 days' > now() then true
    when p.subscription_status = 'canceled' and p.subscription_period_end > now() then true
    else false
  end as is_pro_active,
  case
    when p.tier <> 'sharp' then false
    when p.subscription_status in ('active', 'trialing') then true
    when p.subscription_status = 'canceled' and p.subscription_period_end > now() then true
    else false
  end as is_sharp_active,
  case
    when p.access_override in ('member', 'pro') then true
    when p.tier = 'free' then false
    when p.subscription_source in ('lifetime', 'manual', 'comp') then true
    when p.subscription_status in ('active', 'trialing', 'completed') then true
    when p.subscription_status = 'past_due' and coalesce(p.subscription_period_end, p.updated_at) + interval '3 days' > now() then true
    when p.subscription_status = 'canceled' and p.subscription_period_end > now() then true
    else false
  end as is_member_active
from public.profiles p;

-- ---------------------------------------------------------------------------
-- Handy owner queries (not run by this migration)
--
-- Give someone free Pro:
--   update public.profiles set access_override = 'pro', access_override_note = 'comp: reason'
--   where lower(email) = lower('person@example.com');
-- Remove it:
--   update public.profiles set access_override = null where lower(email) = lower('person@example.com');
-- Purchases waiting for the buyer to sign in (or bought with a different email):
--   select received_at, event_type, email, membership_id from public.whop_webhook_events
--   where status = 'unmatched' order by received_at desc;
-- ---------------------------------------------------------------------------
