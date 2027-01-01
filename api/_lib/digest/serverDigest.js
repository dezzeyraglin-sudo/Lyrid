// api/_lib/digest/serverDigest.js
// -----------------------------------------------------------------------------
// Server-side "Today's Top Signals" builder for the noon Discord digest.
//
// Used by api/cron/post-digest.js when nobody opened the app today (no
// digest_cache row). It does NOT invent a model: it runs the same server
// endpoints the boards call (api/nba/analyze.js, api/nfl/slate.js) in-process
// and keeps only the picks those engines themselves mark as bets.
//
//   NBA  -> candidates[] whose live verdict is TAKE, engine tier is STRONG
//           (TAKE-level, never a LEAN row), and the player is not Questionable /
//           Doubtful / Out. Ranked by edge. NBA leads the digest and fills up
//           to MAX_PLAYS.
//   NFL  -> picks[] where featured.ok === true (the board's single "Proven Edge"
//           rule). NFL tier_candidate tiers are NOT used: graded NFL tiers ran
//           ~33% and the board itself says only the featured rule is validated.
//           NFL is omitted from published digests while NFL_PUBLISHED_SIGNALS
//           is false (api/_lib/digest/publishedSports.js); the NFL board itself
//           is unchanged. Flip that flag to mix NFL proven-edge plays back in.
//   MLB / WNBA are out of season in winter and are not generated here.
//
// Output plays use the digest shape the embed already renders:
//   { sport, market, matchup, lean, tier, confidence, sample_n }
// -----------------------------------------------------------------------------

import { FREE_TEASER } from '../access-config.js';
import { filterPublishedPlays, nflPublishedSignalsEnabled } from './publishedSports.js';
import { normalizeNbaTeam } from '../nba/teamAbbr.js';

const MAX_PLAYS = 8;
const BANNED = /\b(guarantee[sd]?|locks?)\b/i;

const NBA_MARKET_LABEL = {
  points: 'Points', rebounds: 'Rebounds', assists: 'Assists', pra: 'Pts+Reb+Ast',
  pts_rebs: 'Pts+Reb', pts_asts: 'Pts+Ast', rebs_asts: 'Reb+Ast', threes: '3-Pointers',
};
const BLOCKED_INJURY = /^(out|doubtful|questionable|gtd|day-to-day|day to day|dtd)\b/i;

export function isDigestInjuryBlocked(c) {
  if (!c) return false;
  if (c.listedOut === true || c.listedDoubtful === true) return true;
  const bits = [c.injuryStatus, c.designation, c.injuryFlag, c.availability && c.availability.status]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  return bits.some((s) => BLOCKED_INJURY.test(s) || /^(out|doubtful|questionable)$/i.test(s));
}

export function isPublishedNbaTake(c) {
  if (!c || c.isBet !== true || isAvoidCandidate(c) || isDigestInjuryBlocked(c)) return false;
  if (c.scratchRiskCap && c.scratchRiskCap.cap) return false;
  const verdict = String(c.verdict || '').trim().toUpperCase();
  if (verdict && verdict !== 'TAKE') return false;
  const tier = String(c.engineTier || c.tier || '').trim().toUpperCase();
  if (tier === 'LEAN' || tier === 'PASS' || tier === 'PROVISIONAL') return false;
  return true;
}

export function isPublishedDigestPlay(p) {
  if (!p) return false;
  if (String(p.sport || '').toUpperCase() !== 'NBA') return true;
  const tier = String(p.tier || '').trim().toUpperCase();
  if (tier === 'LEAN') return false;
  if (isDigestInjuryBlocked(p)) return false;
  const verdict = String(p.verdict || '').trim().toUpperCase();
  if (verdict && verdict !== 'TAKE') return false;
  return true;
}

export function chicagoDate(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

// Minimal Vercel-style res double so endpoint handlers can run in-process.
function captureRes() {
  const out = { status: 200, body: null };
  const res = {
    status(code) { out.status = code; return res; },
    json(body) { out.body = body; return res; },
    send(body) { out.body = body; return res; },
    setHeader() { return res; },
    getHeader() { return undefined; },
    end() { return res; },
  };
  return { res, out };
}

async function runHandler(loader, date) {
  const mod = await loader();
  const { res, out } = captureRes();
  // __lyridInternal: in-process cron call, skips the paywall (api/_lib/paywall.js).
  await mod.default({ method: 'GET', query: { date }, headers: {}, body: {}, __lyridInternal: true }, res);
  if (out.status >= 400) throw new Error(`handler ${out.status}: ${JSON.stringify(out.body).slice(0, 200)}`);
  return out.body || {};
}

function pct(v) {
  if (v == null || v === '') return '';
  const n = Number(v);
  if (!isFinite(n)) return '';
  return Math.round(n <= 1 ? n * 100 : n);
}

function clean(plays) {
  return plays.filter(p => p.matchup && p.lean &&
    !BANNED.test([p.lean, p.matchup, p.tier, p.market].filter(Boolean).join(' ')));
}

const nk = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function isAvoidCandidate(c) {
  if (!c) return false;
  return String(c.verdict || c.action || '').trim().toUpperCase() === 'AVOID';
}

export function nbaPlaysFromAnalysis(out) {
  const cands = Array.isArray(out?.candidates) ? out.candidates : [];
  const bets = cands.filter(c => c && isPublishedNbaTake(c) && c.player && c.line != null &&
    String(c.lean || c.side || '').toLowerCase() !== 'pass');
  bets.sort((a, b) => (Number(b.edge) || 0) - (Number(a.edge) || 0));
  const pairs = bets.map(c => {
    const sideLower = String(c.lean && c.lean !== 'pass' ? c.lean : c.side || '').toLowerCase();
    const side = sideLower.toUpperCase();
    const tier = String(c.engineTier || c.tier || '').toUpperCase();
    const cal = c.calibration || {};
    const live = cal.liveRate != null && cal.n ? pct(cal.liveRate) : '';
    const marketKey = String(c.market || '').toLowerCase();
    const pickDate = c.date || out?.date || null;
    const play = {
      sport: 'NBA',
      market: NBA_MARKET_LABEL[marketKey] || c.market || 'Prop',
      matchup: [c.player, c.opponent ? `vs ${normalizeNbaTeam(c.opponent) || c.opponent}` : (c.team ? `(${normalizeNbaTeam(c.team) || c.team})` : '')].filter(Boolean).join(' '),
      lean: `${side} ${c.line}`.trim(),
      tier: tier === 'PASS' ? '' : tier,
      confidence: live,
      sample_n: live ? cal.n : '',
    };
    const sample = {
      pickId: pickDate ? `${pickDate}|${c.playerId != null ? c.playerId : nk(c.player)}|${marketKey}|${sideLower}` : null,
      date: pickDate,
      gameId: c.gameId != null ? String(c.gameId) : null,
      player: c.player,
      playerId: c.playerId != null ? String(c.playerId) : null,
      market: marketKey,
      side: sideLower,
      line: Number(c.line),
      projection: c.projection != null ? Number(c.projection) : null,
      tier: tier === 'PASS' ? null : tier,
    };
    return { play, sample };
  }).filter(({ play }) => clean([play]).length > 0);

  // One best market per player: a single player stacking 3-4 correlated combo TAKEs
  // (e.g. Alvarado / Kolek) must not fill the Top Signals / free teaser.
  {
    const seenPlayers = new Set();
    for (let i = 0; i < pairs.length; i++) {
      const sm = pairs[i].sample;
      const k = sm.playerId != null ? 'id:' + sm.playerId : 'nm:' + nk(sm.player);
      if (seenPlayers.has(k)) { pairs.splice(i, 1); i--; } else seenPlayers.add(k);
    }
  }

  const plays = pairs.map(x => x.play);
  const freeSamples = pairs.slice(0, FREE_TEASER.picksPerSport || 2).map(x => x.sample);
  return { plays, freeSamples, considered: cands.length, reason: out?.reason || null };
}

export function nflPlaysFromSlate(out) {
  const picks = Array.isArray(out?.picks) ? out.picks : [];
  const featured = picks.filter(p => p && p.featured && p.featured.ok === true && p.player);
  const plays = featured.map(p => {
    const v = p.verdict || {};
    const fs = String(p.featured.side || '').toLowerCase();
    const side = fs === 'under' ? 'UNDER' : fs === 'over' ? 'OVER'
      : (String(v.pick || '').toLowerCase() === 'lower' ? 'UNDER' : 'OVER');
    return {
      sport: 'NFL',
      market: p.propLabel || 'Prop',
      matchup: [p.player, p.opponent ? `vs ${p.opponent}` : ''].filter(Boolean).join(' '),
      lean: `${side} ${v.line ?? ''}`.trim(),
      tier: 'PROVEN EDGE',
      confidence: '',
      sample_n: '',
    };
  });
  return { plays: clean(plays), considered: picks.length, source: out?.source || null };
}

/**
 * Build today's digest server-side.
 * @param {object} [opts]
 * @param {string} [opts.date] Chicago date YYYY-MM-DD
 * @param {object} [opts.loaders] override endpoint loaders (tests)
 * @param {boolean} [opts.nflPublished] override NFL_PUBLISHED_SIGNALS (tests)
 */
export async function buildServerDigest(opts = {}) {
  const date = opts.date || chicagoDate();
  const includeNfl = nflPublishedSignalsEnabled(opts);
  // Static specifiers so Vercel's bundler traces these endpoints into the cron function.
  const loaders = {
    nba: () => import('../../nba/analyze.js'),
    nfl: () => import('../../nfl/slate.js'),
    ...(opts.loaders || {}),
  };
  const sports = {};
  const jobs = [runHandler(loaders.nba, date).then(nbaPlaysFromAnalysis)];
  if (includeNfl) jobs.push(runHandler(loaders.nfl, date).then(nflPlaysFromSlate));
  const settled = await Promise.allSettled(jobs);
  const nba = settled[0];
  const nfl = includeNfl ? settled[1] : null;

  let plays = [];
  if (nba.status === 'fulfilled') {
    sports.nba = { plays: nba.value.plays.length, candidates: nba.value.considered, reason: nba.value.reason };
    plays.push(...nba.value.plays);
  } else {
    sports.nba = { error: String(nba.reason?.message || nba.reason) };
  }
  if (!includeNfl) {
    sports.nfl = { skipped: 'unpublished', reason: 'NFL published signals are off while the NFL engine is still in testing' };
  } else if (nfl.status === 'fulfilled') {
    sports.nfl = { plays: nfl.value.plays.length, picks: nfl.value.considered, source: nfl.value.source };
    plays.push(...nfl.value.plays); // NBA leads, NFL proven-edge plays follow
  } else {
    sports.nfl = { error: String(nfl.reason?.message || nfl.reason) };
  }

  const seen = new Set();
  plays = filterPublishedPlays(plays, { nflPublished: includeNfl }).filter(p => {
    const k = `${p.sport}|${p.matchup}|${p.market}|${p.lean}`.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k); return true;
  }).slice(0, MAX_PLAYS);

  const freeSamples = {
    nba: nba.status === 'fulfilled' ? (nba.value.freeSamples || []) : [],
  };
  return { date, plays, sports, freeSamples };
}
