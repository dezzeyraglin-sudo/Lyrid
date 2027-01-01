// api/_lib/nba/scratchRiskCap.js
//
// Late-scratch TAKE cap. A starter or top-3 usage teammate who is still
// Questionable, Doubtful, Day-To-Day, or a game-time decision can sit and
// then be ruled out after the board has already printed TAKE. Unders are
// the expensive miss: the absence adds minutes and shots.
//
// A teammate qualifies only with positive role evidence: confirmed or
// estimated starter, top-3 usage among rotation players, or recent
// meaningful minutes. Missing role data does not qualify. Deep-bench
// players never qualify.
//
// While that status is unresolved, the verdict cannot be TAKE. LEAN is the
// ceiling. AVOID stays AVOID. Once the teammate is Active/Available or Out,
// this cap lifts and the normal verdict path decides again.
//
// The same ceiling applies when the player himself is Questionable,
// Day-To-Day, or a game-time decision.
//
// Guards only downgrade. Apply after funnel promotions, Maxey, and NUKE so
// a rescan cannot upgrade a capped prop back to TAKE.

import { sameNbaTeam, normalizeNbaTeam, getByNbaTeam } from './teamAbbr.js';
import { TOP_USAGE_TEAMMATE } from './maxeyRule.js';

export const SCRATCH_RISK_TAG = 'scratch_risk_cap';
export const SCRATCH_RISK_UNKNOWN_TAG = 'scratch_risk_unknown_role';
export const ROTATION_MPG = 15;
export const MEANINGFUL_L10_MPG = 24;
export const STARTER_GS_RATIO = 0.5;
export const STARTER_SAMPLE_GAMES = 10;

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

const lastName = (n) => {
  const p = String(n || '').trim().split(/\s+/);
  return p[p.length - 1] || n;
};

export function isUnresolvedScratchStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return false;
  if (s === 'available' || s === 'probable' || s === 'active') return false;
  if (/\bout\b/.test(s) && !/doubt/.test(s)) return false;
  return /question|doubt|gtd|game[- ]time|day-to-day|day to day|\bdtd\b/.test(s);
}

export function isSelfScratchStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return false;
  if (/doubt/.test(s) || (/\bout\b/.test(s) && !/doubt/.test(s))) return false;
  return /question|gtd|game[- ]time|day-to-day|day to day|\bdtd\b/.test(s);
}

export function isResolvedAvailable(status) {
  const s = String(status || '').trim().toLowerCase();
  return !s || s === 'available' || s === 'probable' || s === 'active';
}

function statusOfPlayer(p) {
  if (!p) return null;
  return p.status || p.injuryStatus || p.designation || null;
}

function selfStatusOf(row) {
  if (!row) return null;
  return row.injuryStatus || row.injury_status || row.designation
    || (row.availability && row.availability.status)
    || null;
}

export function recentMpgOf(player) {
  if (!player) return null;
  return num(player.minL10) ?? num(player.mpg) ?? num(player.seasonMpg);
}

export function roleEvidenceUnknown(player) {
  if (!player) return true;
  return recentMpgOf(player) == null
    && num(player.usgPct) == null
    && num(player.gsRatio) == null
    && player.confirmedStarter !== true
    && player.confirmedStarter !== false
    && !player.estimatedRole;
}

function isOutOfRotation(player) {
  const mpg = recentMpgOf(player);
  return mpg != null && mpg < ROTATION_MPG;
}

function isEstimatedStarter(player) {
  if (!player) return false;
  if (player.confirmedStarter === true) return true;
  const gs = num(player.gsRatio);
  const games = num(player.games) ?? num(player.g);
  if (gs != null && gs >= STARTER_GS_RATIO && games != null && games >= STARTER_SAMPLE_GAMES) return true;
  return false;
}

function rotationUsageRank(player, teamCtx) {
  if (!player || player.id == null || !teamCtx) return null;
  const rotation = (teamCtx.roster || [])
    .filter((p) => p && num(p.usgPct) != null && !isOutOfRotation(p) && recentMpgOf(p) != null)
    .slice()
    .sort((a, b) => num(b.usgPct) - num(a.usgPct));
  const idx = rotation.findIndex((p) => String(p.id) === String(player.id));
  return idx >= 0 ? idx + 1 : null;
}

export function isQualifyingScratchTeammate(player, teamCtx) {
  if (!player) return false;
  if (isOutOfRotation(player)) return false;
  if (roleEvidenceUnknown(player)) return false;
  if (isEstimatedStarter(player)) return true;
  const recent = recentMpgOf(player);
  if (recent != null && recent >= MEANINGFUL_L10_MPG) return true;
  const rank = rotationUsageRank(player, teamCtx);
  return rank != null && rank <= TOP_USAGE_TEAMMATE;
}

function snapshotTeammates(snapshot, teamAbbr, selfId) {
  if (!snapshot || !teamAbbr) return [];
  const self = selfId != null ? String(selfId) : null;
  return (snapshot.players || []).filter((p) => {
    if (!p || (self && String(p.id) === self)) return false;
    return sameNbaTeam(p.team, teamAbbr);
  });
}

function mergeTeammate(base, extra) {
  if (!extra) return base;
  return {
    ...(base || {}),
    ...extra,
    id: String((extra.id != null ? extra.id : (base && base.id)) || ''),
    name: extra.name || (base && base.name) || null,
    status: statusOfPlayer(extra) || statusOfPlayer(base),
    pos: extra.pos || (base && base.pos) || null,
    usgPct: extra.usgPct != null ? extra.usgPct : (base && base.usgPct),
    mpg: extra.mpg != null ? extra.mpg : (base && base.mpg),
    minL10: extra.minL10 != null ? extra.minL10 : (base && base.minL10),
    seasonMpg: extra.seasonMpg != null ? extra.seasonMpg : (base && base.seasonMpg),
    gsRatio: extra.gsRatio != null ? extra.gsRatio : (base && base.gsRatio),
    games: extra.games != null ? extra.games : (base && base.games),
    estimatedRole: extra.estimatedRole || (base && base.estimatedRole) || null,
    confirmedStarter: extra.confirmedStarter != null ? extra.confirmedStarter : (base && base.confirmedStarter),
  };
}

export function teamOfRow(row, snapshot = null) {
  if (!row) return null;
  const direct = normalizeNbaTeam(row.team || row.currentTeam);
  if (direct) return direct;
  const snap = snapshot && row.playerId != null && snapshot.byPlayerId
    ? snapshot.byPlayerId[String(row.playerId)]
    : null;
  return snap ? normalizeNbaTeam(snap.team) : null;
}

function collectUnresolved(row, teamCtx, snapshot = null) {
  const selfId = row.playerId != null ? String(row.playerId) : null;
  const team = teamOfRow(row, snapshot);
  const byId = new Map();

  for (const p of (teamCtx && teamCtx.roster) || []) {
    if (!p || (selfId && String(p.id) === selfId)) continue;
    byId.set(String(p.id), { ...p, id: String(p.id) });
  }
  for (const p of snapshotTeammates(snapshot, team, selfId)) {
    const id = String(p.id);
    byId.set(id, mergeTeammate(byId.get(id), p));
  }

  const qualifying = [];
  const unknown = [];
  for (const p of byId.values()) {
    if (!isUnresolvedScratchStatus(statusOfPlayer(p))) continue;
    const entry = {
      id: p.id || null,
      name: p.name || null,
      status: statusOfPlayer(p),
      pos: p.pos || null,
      mpg: recentMpgOf(p),
      usgPct: num(p.usgPct),
      gsRatio: num(p.gsRatio),
    };
    if (isQualifyingScratchTeammate(p, teamCtx)) qualifying.push(entry);
    else if (roleEvidenceUnknown(p)) unknown.push(entry);
  }
  return { qualifying, unknown };
}

export function unresolvedScratchTeammates(row, teamCtx, snapshot = null) {
  if (!row) return [];
  return collectUnresolved(row, teamCtx, snapshot).qualifying;
}

export function evaluateScratchRisk(row, teamCtx, snapshot = null) {
  const empty = {
    cap: false,
    reason: null,
    self: null,
    teammates: [],
    unknownRole: [],
  };
  if (!row) return empty;

  const selfStatus = selfStatusOf(row);
  const selfCap = isSelfScratchStatus(selfStatus);
  const collected = collectUnresolved(row, teamCtx, snapshot);
  const teammates = collected.qualifying;
  if (!selfCap && !teammates.length) {
    return { ...empty, unknownRole: collected.unknown };
  }

  const bits = [];
  if (selfCap) bits.push('player ' + String(selfStatus));
  if (teammates.length) {
    const shown = teammates.slice(0, 3).map((t) => {
      const name = lastName(t.name) || 'teammate';
      return name + ' ' + t.status;
    }).join(', ') + (teammates.length > 3 ? ' +' + (teammates.length - 3) : '');
    bits.push(shown);
  }
  return {
    cap: true,
    reason: 'Scratch risk: ' + bits.join(' · ') + ' — held at LEAN until the status is Active or Out',
    self: selfCap ? { status: selfStatus } : null,
    teammates,
    unknownRole: collected.unknown,
  };
}

function wouldBeTake(row) {
  const verdict = String(row && row.verdict || '').toUpperCase();
  return verdict === 'TAKE' || !!(row && row.nuke);
}

export function applyScratchRiskCapToRow(row, teamCtx, snapshot = null) {
  if (!row) return row;
  const risk = evaluateScratchRisk(row, teamCtx, snapshot);
  const relevant = wouldBeTake(row);
  const team = teamOfRow(row, snapshot);
  const next = {
    ...row,
    team: team || row.team || null,
    scratchRiskCap: {
      cap: !!risk.cap,
      applied: false,
      reason: risk.reason,
      self: risk.self,
      teammates: risk.teammates,
      unknownRole: risk.unknownRole || [],
    },
  };

  let tags = [...(next.shadowTags || [])].filter((t) => t !== SCRATCH_RISK_TAG && t !== SCRATCH_RISK_UNKNOWN_TAG);
  if (relevant && risk.unknownRole && risk.unknownRole.length) tags.push(SCRATCH_RISK_UNKNOWN_TAG);

  if (!risk.cap) {
    return { ...next, shadowTags: tags.length ? tags : next.shadowTags };
  }

  if (!relevant) {
    return { ...next, shadowTags: tags.length ? tags : next.shadowTags };
  }

  tags = [...new Set([...tags, SCRATCH_RISK_TAG])];
  const tier = String(next.tier || '').toUpperCase();
  return {
    ...next,
    shadowTags: tags,
    scratchRiskCap: { ...next.scratchRiskCap, applied: true },
    verdict: 'LEAN',
    isBet: false,
    nuke: false,
    tier: (tier === 'STRONG' || tier === 'ELITE' || tier === 'NUKE') ? 'LEAN' : next.tier,
    verdictReason: risk.reason,
    promotionReason: next.promotionReason || null,
  };
}

export function applyScratchRiskCap(rows, teamsByAbbr, snapshot = null) {
  return (rows || []).map((row) => {
    if (!row) return row;
    const team = teamOfRow(row, snapshot);
    const ctx = team && teamsByAbbr ? getByNbaTeam(teamsByAbbr, team) : null;
    return applyScratchRiskCapToRow(row, ctx, snapshot);
  });
}

export default {
  applyScratchRiskCap,
  applyScratchRiskCapToRow,
  evaluateScratchRisk,
  isUnresolvedScratchStatus,
  isSelfScratchStatus,
  isQualifyingScratchTeammate,
  SCRATCH_RISK_TAG,
  SCRATCH_RISK_UNKNOWN_TAG,
};
