// api/_lib/nba/usageFunnel.js
//
// NBA usage-funnel SHADOW detector. Records who is likely to absorb minutes or
// usage when a rotation star / high-usage teammate is Out or Doubtful.
//
// This module does not change live minutes, projections, guards, calibration,
// or TAKE / LEAN / AVOID. Suggested bumps are logged only.
//
// Rules from research/usage-funnel/FINDINGS.md:
//   source  = Out/Doubtful AND mpg >= 18 AND (mpg >= 28 OR USG% >= 24 OR ppg >= 18)
//   minutes beneficiary = same position, not already at a 30-mpg ceiling
//   usage beneficiary   = prior USG% 16-28, especially the same-position next man
//   funnelActive        = at least one real source AND this player is a beneficiary

import { nameKey } from './espnRoster.js';
import { sameNbaTeam } from './teamAbbr.js';

export const ROTATION_MPG = 18;
export const STAR_MPG = 28;
export const HIGH_USG = 24;
export const STAR_PPG = 18;
export const MINUTES_CEILING = 30;
export const USAGE_BENEFICIARY_LO = 16;
export const USAGE_BENEFICIARY_HI = 28;

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);

export function posGroup(pos) {
  const s = String(pos || '').toUpperCase();
  if (!s) return null;
  if (s.includes('C')) return 'C';
  if (s.includes('G')) return 'G';
  if (s.includes('F')) return 'F';
  return s;
}

export function isFunnelUnavailable(status) {
  const s = String(status || '').trim().toLowerCase();
  return s === 'out' || s === 'doubtful' || /\bout\b/.test(s) || /\bdoubtful\b/.test(s);
}

function meanPlayed(gameLog, key, n = 10) {
  const vals = (gameLog || [])
    .filter((r) => r && r.min > 0 && r[key] != null)
    .slice(0, n)
    .map((r) => Number(r[key]))
    .filter((x) => Number.isFinite(x));
  if (vals.length < 5) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

export function ratesFromGameLog(gameLog) {
  return {
    mpg: meanPlayed(gameLog, 'min'),
    ppg: meanPlayed(gameLog, 'pts'),
  };
}

export function bbrefMpg(adv) {
  const mp = num(adv && adv.mp);
  const g = num(adv && adv.g);
  if (mp == null) return null;
  // Basketball-Reference advanced MP is minutes per game. Guard a totals dump.
  if (mp > 48 && g > 0) return mp / g;
  return mp;
}

function lookupAdv(bbrefAdv, player) {
  if (!bbrefAdv || !player) return null;
  const keys = [player.nameKey, player.ppKey, player.name].filter(Boolean).map((k) => nameKey(k) || k);
  for (const k of keys) {
    const hit = bbrefAdv.get?.(k) || bbrefAdv[k];
    if (hit) return hit;
  }
  return null;
}

function playerRates(player, adv, gameLog) {
  const fromLog = ratesFromGameLog(gameLog || player.gameLog);
  return {
    mpg: fromLog.mpg ?? num(player.seasonMpg) ?? bbrefMpg(adv),
    ppg: fromLog.ppg ?? num(player.seasonPpg),
    usgPct: num(player.usgPct) ?? num(player.drivers && player.drivers.usgPct) ?? num(adv && adv.usgPct),
  };
}

export function isRotationSource(rates) {
  return rates && rates.mpg != null && rates.mpg >= ROTATION_MPG;
}

export function isStarOrHighUsage(rates) {
  if (!rates) return false;
  return (rates.mpg != null && rates.mpg >= STAR_MPG)
    || (rates.usgPct != null && rates.usgPct >= HIGH_USG)
    || (rates.ppg != null && rates.ppg >= STAR_PPG);
}

// Build one team's pregame funnel context from roster, injuries, bbref, and
// any slate game-log rates already computed for analyze.
export function buildNbaFunnelTeam({
  teamAbbr,
  rosterIndex,
  injuryIdx,
  bbrefAdv,
  slatePlayers = [],
} = {}) {
  const slateById = {};
  for (const p of slatePlayers || []) {
    if (p && p.id != null) slateById[String(p.id)] = p;
  }

  const roster = [];
  const byId = rosterIndex && rosterIndex.byId ? rosterIndex.byId : {};
  for (const id of Object.keys(byId)) {
    const p = byId[id];
    if (!p || !sameNbaTeam(p.team, teamAbbr)) continue;
    const inj = injuryIdx && injuryIdx[id];
    const status = (inj && (inj.status || inj.designation)) || 'Available';
    const slate = slateById[String(id)] || {};
    const adv = lookupAdv(bbrefAdv, { ...p, ...slate });
    const rates = playerRates({ ...p, ...slate }, adv, slate.gameLog);
    roster.push({
      id: String(id),
      name: p.name || slate.name || null,
      pos: p.pos || slate.pos || (adv && adv.pos) || null,
      status,
      unavailable: isFunnelUnavailable(status),
      mpg: rates.mpg,
      usgPct: rates.usgPct,
      ppg: rates.ppg,
    });
  }

  const sources = roster
    .filter((p) => p.unavailable && isRotationSource(p) && isStarOrHighUsage(p))
    .map((p) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      pos: p.pos,
      mpg: round1(p.mpg),
      usgPct: round1(p.usgPct),
      ppg: round1(p.ppg),
    }));

  return {
    team: teamAbbr,
    roster,
    sources,
    missingMinutes: sources.length ? round1(sources.reduce((s, p) => s + (p.mpg || 0), 0)) : 0,
    missingUsage: sources.length ? round1(sources.reduce((s, p) => s + (p.usgPct || 0), 0)) : 0,
  };
}

function nextManForSource(teamCtx, source, selfId) {
  const group = posGroup(source.pos);
  if (!group) return null;
  const remaining = (teamCtx.roster || [])
    .filter((p) => !p.unavailable && p.id !== String(source.id) && posGroup(p.pos) === group && p.mpg != null)
    .sort((a, b) => b.mpg - a.mpg);
  return remaining[0] || null;
}

export function emptyFunnelSnapshot() {
  return {
    shadow: true,
    funnelActive: false,
    funnelSources: [],
    missingMinutes: 0,
    missingUsage: 0,
    role: 'none',
    samePositionSource: false,
    nextMan: false,
    minutesBump: 0,
    usageBump: 0,
  };
}

// Per-player shadow read. `player` needs id/pos and preferably mpg/usgPct.
export function detectNbaUsageFunnel(player = {}, teamCtx = null) {
  const snap = emptyFunnelSnapshot();
  if (!teamCtx || !Array.isArray(teamCtx.sources) || !teamCtx.sources.length) return snap;

  const selfId = player.id != null ? String(player.id) : (player.playerId != null ? String(player.playerId) : null);
  const self = (teamCtx.roster || []).find((p) => p.id === selfId) || {};
  if (self.unavailable || isFunnelUnavailable(player.injuryStatus || player.status)) {
    return { ...snap, funnelSources: teamCtx.sources, missingMinutes: teamCtx.missingMinutes, missingUsage: teamCtx.missingUsage };
  }

  const sources = teamCtx.sources.filter((s) => s.id !== selfId);
  if (!sources.length) return snap;

  const mpg = num(player.seasonMpg) ?? num(player.mpg) ?? num(self.mpg);
  const usgPct = num(player.usgPct) ?? num(player.drivers && player.drivers.usgPct) ?? num(self.usgPct);
  const pos = player.pos || self.pos;
  const samePositionSource = sources.some((s) => posGroup(s.pos) && posGroup(s.pos) === posGroup(pos));
  const nextMan = sources.some((s) => {
    const next = nextManForSource(teamCtx, s, selfId);
    return next && selfId && next.id === selfId;
  });

  const atMinutesCeiling = mpg != null && mpg >= MINUTES_CEILING;
  const rotation = mpg != null && mpg >= ROTATION_MPG;
  const minutesBeneficiary = samePositionSource && !atMinutesCeiling && (nextMan || rotation);
  const usageBeneficiary = usgPct != null
    && usgPct >= USAGE_BENEFICIARY_LO
    && usgPct < USAGE_BENEFICIARY_HI
    && (nextMan || samePositionSource);

  let role = 'none';
  if (minutesBeneficiary && usageBeneficiary) role = 'both';
  else if (minutesBeneficiary) role = 'minutes_beneficiary';
  else if (usageBeneficiary) role = 'usage_beneficiary';

  return {
    shadow: true,
    funnelActive: role !== 'none',
    funnelSources: sources,
    missingMinutes: teamCtx.missingMinutes,
    missingUsage: teamCtx.missingUsage,
    role,
    samePositionSource,
    nextMan,
    minutesBump: minutesBeneficiary ? (nextMan ? 2.5 : 1.5) : 0,
    usageBump: usageBeneficiary ? (nextMan ? 2.0 : 1.0) : 0,
    playerMpg: round1(mpg),
    playerUsgPct: round2(usgPct),
  };
}

export function attachNbaUsageFunnel(rows, funnelById) {
  return (rows || []).map((r) => {
    if (!r) return r;
    const snap = r.playerId != null && funnelById ? funnelById[String(r.playerId)] : null;
    return { ...r, usageFunnel: snap || r.usageFunnel || null };
  });
}

export default {
  detectNbaUsageFunnel,
  buildNbaFunnelTeam,
  attachNbaUsageFunnel,
  emptyFunnelSnapshot,
};
