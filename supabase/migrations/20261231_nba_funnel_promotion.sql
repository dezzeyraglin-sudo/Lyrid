-- Lyrid · Mark usage-funnel TAKE promotions on nba_prop_log.
-- NOT YET APPLIED. Idempotent. Owner approval required.
-- Safe if 20261231_nba_phase1_variants.sql was already applied.
-- Do not apply this from CI or from an agent against production.

alter table public.nba_prop_log add column if not exists promotion_reason text;

comment on column public.nba_prop_log.promotion_reason is
  'Set when a usage-funnel segment was promoted to live TAKE: funnel_forward_under or funnel_reb_under.';
