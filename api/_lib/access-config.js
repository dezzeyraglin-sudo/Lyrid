// api/_lib/access-config.js
//
// ONE PLACE TO EDIT WHO GETS WHAT.
//
// Every paid check on the server (api/_lib/paywall.js) and every lock/upgrade
// prompt in the browser (served to it by /api/access) reads this file. Change a
// feature's tier here and both sides follow on the next deploy.
//
// Tiers, lowest to highest:
//   free   — anyone, signed in or not
//   member — Whop "Member" product ($24/mo, 7-day trial; or $8/wk, 3-day trial)
//   pro    — Whop "Pro" product ($44/mo, 30-day trial)
// The legacy 'sharp' tier in the database is treated as 'pro'.

export const TIERS = ['free', 'member', 'pro'];

export const TIER_LABELS = { free: 'Free', member: 'Member', pro: 'Pro' };

// feature key -> lowest tier that unlocks it.
// teaser: true means lower tiers still get a small preview (FREE_TEASER below)
// instead of a hard lock.
export const FEATURES = {
  // Public: results, records and grading history stay open to everyone.
  'results.public':  { tier: 'free',   label: 'Results & records' },

  // Member: the full daily boards for the main sports.
  'nba.board':       { tier: 'member', label: 'NBA board',  teaser: true },
  'nfl.board':       { tier: 'member', label: 'NFL board',  teaser: true },
  'wnba.board':      { tier: 'member', label: 'WNBA board', teaser: true },
  'mlb.board':       { tier: 'member', label: 'MLB game breakdowns' },

  // Pro: everything, including the premium tools.
  'mlb.deep':        { tier: 'member', label: 'MLB deep mode' }, // metered: DAILY_QUOTAS below
  'tennis':          { tier: 'pro',    label: 'Tennis' },
  'cs2':             { tier: 'pro',    label: 'CS2' },
  'parlay.maker':    { tier: 'pro',    label: 'Parlay Maker' },
  'parlay.bestslip': { tier: 'pro',    label: 'Best Slip' },
};

// What a free visitor sees on a teaser board: this many of the day's top picks
// for that sport. The rest of the board is withheld by the server.
export const FREE_TEASER = { picksPerSport: 2 };

// Daily caps on metered features, per tier (Infinity = unlimited).
export const DAILY_QUOTAS = {
  free:   { deep_analyses: 0 },
  member: { deep_analyses: 3 },
  pro:    { deep_analyses: Infinity },
};

// Access grace windows.
//   PAST_DUE_GRACE_DAYS: after a failed renewal Whop marks the membership
//     past_due and retries the card. Keep access this many days past the
//     paid-through date while Whop retries.
export const PAST_DUE_GRACE_DAYS = 3;
//   REVOKE_ON_REFUND / REVOKE_ON_DISPUTE: cut access as soon as a refund or
//     chargeback is opened, instead of waiting for Whop to end the membership.
export const REVOKE_ON_REFUND = true;
export const REVOKE_ON_DISPUTE = true;

// Checkout links shown on upgrade prompts. Env vars win so you can swap plans
// without a code change. The fallback is the Lyrid Whop store page, which lists
// every plan.
const STORE_URL = 'https://whop.com/lyrid-analytics';
export function checkoutLinks(env = process.env) {
  return {
    store: env.WHOP_STORE_URL || STORE_URL,
    pro: env.WHOP_CHECKOUT_PRO_URL || 'https://whop.com/checkout/plan_1RYyy7yMPOyXV/',
    memberMonthly: env.WHOP_CHECKOUT_MEMBER_MONTHLY_URL || env.WHOP_STORE_URL || STORE_URL,
    memberWeekly: env.WHOP_CHECKOUT_MEMBER_WEEKLY_URL || env.WHOP_STORE_URL || STORE_URL,
    manage: env.WHOP_MANAGE_URL || env.WHOP_STORE_URL || STORE_URL,
  };
}

export const PLAN_COPY = {
  member: { price: '$24/mo · 7-day free trial (or $8/wk · 3-day trial)', blurb: 'Full daily NBA, NFL, WNBA and MLB boards.' },
  pro:    { price: '$44/mo · 30-day free trial', blurb: 'Everything in Member plus Parlay Maker, Best Slip, Tennis, CS2 and MLB deep mode.' },
};

export const RESPONSIBLE_LINE = '21+ | Bet responsibly.';

// Google Analytics 4 (optional). Set GA4_MEASUREMENT_ID (G-XXXXXXXXXX) in the
// Vercel env vars to turn on tracking; /api/access hands the public ID to
// public/lyrid-analytics.js. Unset or malformed -> null, and tracking stays off.
const GA4_ID_RE = /^G-[A-Z0-9]+$/;
export function analyticsConfig(env = process.env) {
  const raw = String(env.GA4_MEASUREMENT_ID || env.NEXT_PUBLIC_GA_MEASUREMENT_ID || '').trim().toUpperCase();
  return { gaMeasurementId: GA4_ID_RE.test(raw) ? raw : null };
}
