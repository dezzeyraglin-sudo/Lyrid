// api/_lib/nba/nbaBestBets.js
// Hardened so playerCards always receive projection/floor/ceiling/cashRate.

import { decide } from './nbaVerdict.js';
import { lookupLine } from './prizepicks.js';

function provisionalTier(edge) {
  return edge >= 0.15 ? 'STRONG' : edge >= 0.08 ? 'LEAN' : 'PASS';
}

function minutesReasons(mp) {
  const r = [];
  const mf = (mp.minutes && mp.minutes.flags) || {};
  if (mf.reducedMinutes) r.push('projected minutes cut (under zone)');
  if (mf.designation && mf.designation !== 'available') r.push(`injury designation: ${mf.designation}`);
  if (mf.b2b) r.push('back-to-back minutes cut');
  if (mf.blowoutRisk >= 0.5) r.push('blowout starter-pull risk');
  if (mf.blowoutGarbageTime) r.push('bench garbage-time minutes');
  if (mf.teammatesOut) r.push('teammate out — usage funnel');
  if (mp.flags?.roleUncertain) r.push('role uncertain (team change)');
  return r;
}

// A player listed Out has his minutes zeroed (designation haircut 0, clamped to the
// minutes floor), so his projection collapses and the under shows a giant fake edge.
// He must never be a bet. Bet cutoffs themselves are unchanged.
export function isListedOut(mp) {
  const d = mp?.minutes?.flags?.designation;
  if (d && String(d).toLowerCase() === 'out') return true;
  const st = mp?.injuryStatus || mp?.availability?.status;
  if (st && String(st).trim().toLowerCase() === 'out') return true;
  if (mp?.availability && mp.availability.available === false && /^out$/i.test(String(mp.availability.raw || ''))) return true;
  return false;
}

// A player listed Doubtful gets a 50% minutes haircut, so his projection collapses
// and the under can show a big fake edge. He must never be a bet either (he either
// sits and voids, or plays closer to normal minutes). Bet cutoffs are unchanged.
export function isListedDoubtful(mp) {
  const d = mp?.minutes?.flags?.designation;
  if (d && String(d).toLowerCase() === 'doubtful') return true;
  const st = mp?.injuryStatus || mp?.availability?.status;
  if (st && String(st).trim().toLowerCase() === 'doubtful') return true;
  if (mp?.availability && mp.availability.available === false && /^doubtful$/i.test(String(mp.availability.raw || ''))) return true;
  return false;
}

function rowFromVerdict(mp, market, ln, v) {
  const tier = provisionalTier(v.edge);
  const listedOut = isListedOut(mp);
  const listedDoubtful = !listedOut && isListedDoubtful(mp);
  const isBet = !listedOut && !listedDoubtful && v.lean !== 'pass' && tier !== 'PASS';
  const why = [...new Set([...minutesReasons(mp), ...(v.reasons || [])])];
  const dist = v.distribution || {};

  return {
    player: mp.name,
    playerId: mp.id,
    team: mp.currentTeam,
    opponent: mp.opponent,
    home: mp.home || null,
    away: mp.away || null,
    isHome: mp.isHome != null ? mp.isHome : null,
    gameId: mp.gameId || '',
    date: mp.date || null,
    tipoff: mp.tipoff || null,
    gameStatus: mp.gameStatus || null,
    market,
    side: v.side,
    line: ln.line,
    prob: v.prob,
    edge: v.edge,
    tier,
    isBet,
    lineStatus: ln.lineStatus || 'standard',
    started: mp.starter ?? null,
    why,
    _v: v,

    // Fields buildPlayerCards expects
    projection: dist.mean ?? null,
    floor: dist.floor ?? null,
    ceiling: dist.ceiling ?? null,
    cashRate: v.prob ?? null,
    proj: dist.mean ?? null,

    // High-floor / scheme surface
    schemeFlags: v.schemeFlags || {},
    schemeScore: v.schemeScore ?? 50,
    schemeUnderFactors: v.schemeUnderFactors || 0,
    preferredProfile: v.preferredProfile || false,
    highFloorGlassScore: v.highFloorGlassScore ?? v.schemeScore ?? 50,
    weakestStat: v.weakestStat || market,
    riskExplanation: v.riskExplanation || '',
    injuryFlag: v.injuryFlag || null,
    listedOut,
    listedDoubtful,
    designation: listedOut ? 'out' : listedDoubtful ? 'doubtful' : ((mp.minutes && mp.minutes.flags && mp.minutes.flags.designation) || null),
    lean: v.lean,
    flags: v.schemeFlags || {},
    // Logging context already known at evaluate time (does not affect isBet / tier).
    injuryStatus: mp.injuryStatus || (mp.availability && mp.availability.status) || null,
    injuryAvailable: mp.availability && typeof mp.availability.available === 'boolean' ? mp.availability.available : null,
    minutesFlags: (mp.minutes && mp.minutes.flags) || null,
    projMinutes: mp.projMinutes ?? null,
    drivers: mp.drivers || null,
    roleUncertain: !!(mp.flags && mp.flags.roleUncertain),
  };
}

export function evaluateSlate(mergedPlayers, byPlayerMarket, opts = {}) {
  const {
    league = 'NBA',
    markets = ['points', 'rebounds', 'assists', 'pra', 'pts_rebs', 'pts_asts', 'rebs_asts'],
    gradedHistory = [],
    trace = null,
  } = opts;

  const rows = [];
  const skip = (k) => { if (trace) trace[k] = (trace[k] || 0) + 1; };

  for (const mp of mergedPlayers || []) {
    for (const market of markets) {
      const ln = byPlayerMarket
        ? (mp.ppKey ? byPlayerMarket[mp.ppKey + '|' + market] : lookupLine(byPlayerMarket, mp.name, market))
        : (mp.line && mp.line.market === market ? mp.line : null);

      if (!ln) { skip('noLine'); continue; }
      if (ln.isStandard === false) { skip('nonStandardLine'); continue; }
      if (ln.line == null) { skip('nullLine'); continue; }

      const v = decide(mp, market, ln.line, {
        league,
        gradedHistory,
        cadenceShares: mp.cadenceShares,
        gameScript: mp.gameScript,
        shotZone: mp.shotZone,
        date: mp.date,
      });

      if (!v.ok) { skip('decide:' + (v.reason || v.error || 'ok:false')); continue; }

      rows.push(rowFromVerdict(mp, market, ln, v));
    }
  }
  return rows;
}

export function rankBestBets(mergedPlayers, byPlayerMarket, opts = {}) {
  const {
    league = 'NBA',
    minEdge = null,
    markets = ['points', 'rebounds', 'assists', 'pra', 'pts_rebs', 'pts_asts', 'rebs_asts'],
    gradedHistory = [],
  } = opts;

  const ranked = [];
  for (const mp of mergedPlayers || []) {
    for (const market of markets) {
      const ln = byPlayerMarket
        ? (mp.ppKey ? byPlayerMarket[mp.ppKey + '|' + market] : lookupLine(byPlayerMarket, mp.name, market))
        : (mp.line && mp.line.market === market ? mp.line : null);

      if (!ln || ln.isStandard === false || ln.line == null) continue;

      const v = decide(mp, market, ln.line, {
        league,
        gradedHistory,
        cadenceShares: mp.cadenceShares,
        gameScript: mp.gameScript,
        shotZone: mp.shotZone,
        date: mp.date,
      });

      if (!v.ok || v.lean === 'pass') continue;
      if (minEdge != null && v.edge < minEdge) continue;

      const tier = provisionalTier(v.edge);
      if (tier === 'PASS') continue;

      ranked.push(rowFromVerdict(mp, market, ln, v));
    }
  }

  ranked.sort((a, b) => b.edge - a.edge);
  return ranked;
}

/**
 * Key Reads — FAVORABLE only when final lean is over (not merely proj > line).
 * PROJECTED SHORT when lean is under. Raw proj edge is still available on the row.
 */
export function buildKeyReads(rows, opts = {}) {
  const { maxItems = 12, markets = null } = opts;

  const pool = (rows || []).filter(r => {
    if (!markets) {
      // Default: prefer rebounds for classic high-floor board; allow explicit override
      const m = (r.market || '').toLowerCase();
      return m === 'rebounds' || m === 'reb' || m.includes('reb');
    }
    return markets.includes(r.market);
  });

  const leanOf = (r) => (r.lean || r.side || '').toLowerCase();

  // FAVORABLE = final lean over (schemeRisk + form already applied)
  const favorable = pool
    .filter(r => leanOf(r) === 'over')
    .sort((a, b) => {
      const edgeA = (a.edge ?? 0);
      const edgeB = (b.edge ?? 0);
      if (edgeB !== edgeA) return edgeB - edgeA;
      return (b.schemeScore ?? 0) - (a.schemeScore ?? 0);
    })
    .slice(0, maxItems)
    .map(r => ({
      ...r,
      matchupTag: 'FAVORABLE',
      decisionTag: 'LEAN OVER',
      decisionSub: r.riskExplanation || r.preferredProfile || null,
    }));

  // PROJECTED SHORT = final lean under
  const short = pool
    .filter(r => leanOf(r) === 'under')
    .sort((a, b) => {
      const edgeA = (a.edge ?? 0);
      const edgeB = (b.edge ?? 0);
      if (edgeB !== edgeA) return edgeB - edgeA;
      return (a.schemeScore ?? 50) - (b.schemeScore ?? 50);
    })
    .slice(0, maxItems)
    .map(r => ({
      ...r,
      matchupTag: null, // never FAVORABLE on under
      decisionTag: 'PROJECTED SHORT',
      decisionSub: r.riskExplanation || (r.schemeFlags?.minutesRisk ? 'minutes risk' : null),
    }));

  return {
    favorable,
    short,
    all: [...favorable, ...short],
  };
}

export function toCandidates(ranked, data = {}) {
  return (ranked || []).map((r) => ({
    player: r.player,
    playerId: r.playerId,
    team: r.team,
    opponent: r.opponent,
    home: r.home || null,
    away: r.away || null,
    isHome: r.isHome != null ? r.isHome : null,
    gameId: r.gameId,
    date: r.date,
    tipoff: r.tipoff || null,
    gameStatus: r.gameStatus || null,
    market: r.market,
    side: r.side,
    line: r.line,
    prob: r.prob,
    edge: r.edge,
    tier: r.tier,
    isBet: r.isBet,
    why: r.why,
    // keep card fields
    projection: r.projection,
    floor: r.floor,
    ceiling: r.ceiling,
    cashRate: r.cashRate,
    proj: r.proj,
    preferredProfile: r.preferredProfile,
    schemeScore: r.schemeScore,
    schemeFlags: r.schemeFlags,
    schemeUnderFactors: r.schemeUnderFactors,
    riskExplanation: r.riskExplanation,
    injuryFlag: r.injuryFlag,
    listedOut: !!r.listedOut,
    listedDoubtful: !!r.listedDoubtful,
    designation: r.designation || null,
    lean: r.lean,
    injuryStatus: r.injuryStatus || null,
    injuryAvailable: r.injuryAvailable != null ? !!r.injuryAvailable : null,
    minutesFlags: r.minutesFlags || null,
    projMinutes: r.projMinutes ?? null,
    drivers: r.drivers || null,
    roleUncertain: !!r.roleUncertain,
    ...data,
  }));
}

export default {
  evaluateSlate,
  rankBestBets,
  buildKeyReads,
  toCandidates,
};
