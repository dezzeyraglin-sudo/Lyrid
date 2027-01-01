// api/_lib/nba/scratchRiskCap.js
//
// Late-scratch TAKE cap. A starter or top-3 usage teammate who is still
// Questionable, Doubtful, Day-To-Day, or a game-time decision can sit and
// then be ruled out after the board has already printed TAKE. Unders are
// the expensive miss: the absence adds minutes and shots.
//
// While that status is unresolved, the verdict cannot be TAKE. LEAN is the
// ceiling. AVOID stays AVOID. Once the teammate is Active/Available or Out,
// this cap lifts and the normal verdict path (including usage-spike /
// teammates-out / Maxey) decides again.
//
// The same ceiling applies when the player himself is Questionable,
// Day-To-Day, or a game-time decision.
//
// Guards only downgrade. Apply after funnel promotions, Maxey, and NUKE so
// a rescan cannot upgrade a capped prop back to TAKE.

import { sameNbaTeam, normalizeNbaTeam } from './teamAbbr.js';
import {
  TOP_USAGE_TEAMMATE,
  isStarterRole,
} from './maxeyRule.js';

export const SCRATCH_RISK_TAG = 'scratch_risk_cap';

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

function roleUnknown(player) {
  if (!player) return true;
  return player.usgPct == null
    && player.mpg == null
    && player.gsRatio == null
    && !player.estimatedRole
    && player.confirmedStarter !== true
    && player.confirmedStarter !== false;
}

export function isQualifyingScratchTeammate(player, teamCtx) {
  if (!player) return false;
  if (isStarterRole(player)) return true;
  const ranked = (teamCtx && teamCtx.ranked) || [];
  const topIds = new Set(ranked.slice(0, TOP_USAGE_TEAMMATE).map((p) => String(p.id)));
  if (player.id != null && topIds.has(String(player.id))) return true;
  const rank = player.id != null && teamCtx && teamCtx.rankById
    ? teamCtx.rankById[String(player.id)]
    : null;
  if (rank != null && rank <= TOP_USAGE_TEAMMATE) return true;
  // A named injury-report teammate with no usage/role row cannot be proven
  // to be a bench body. Cap rather than print TAKE on missing role data.
  return roleUnknown(player);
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
    gsRatio: extra.gsRatio != null ? extra.gsRatio : (base && base.gsRatio),
    estimatedRole: extra.estimatedRole || (base && base.estimatedRole) || null,
    confirmedStarter: extra.confirmedStarter != null ? extra.confirmedStarter : (base && base.confirmedStarter),
  };
}

export function unresolvedScratchTeammates(row, teamCtx, snapshot = null) {
  if (!row) return [];
  const selfId = row.playerId != null ? String(row.playerId) : null;
  const team = normalizeNbaTeam(row.team || row.currentTeam) || row.team || row.currentTeam;
  const byId = new Map();

  for (const p of (teamCtx && teamCtx.roster) || []) {
    if (!p || (selfId && String(p.id) === selfId)) continue;
    byId.set(String(p.id), { ...p, id: String(p.id) });
  }
  for (const p of snapshotTeammates(snapshot, team, selfId)) {
    const id = String(p.id);
    byId.set(id, mergeTeammate(byId.get(id), p));
  }

  const out = [];
  for (const p of byId.values()) {
    if (!isUnresolvedScratchStatus(statusOfPlayer(p))) continue;
    if (!isQualifyingScratchTeammate(p, teamCtx)) continue;
    out.push({
      id: p.id || null,
      name: p.name || null,
      status: statusOfPlayer(p),
      pos: p.pos || null,
    });
  }
  return out;
}

export function evaluateScratchRisk(row, teamCtx, snapshot = null) {
  const empty = {
    cap: false,
    reason: null,
    self: null,
    teammates: [],
  };
  if (!row) return empty;

  const selfStatus = selfStatusOf(row);
  const selfCap = isSelfScratchStatus(selfStatus);
  const teammates = unresolvedScratchTeammates(row, teamCtx, snapshot);
  if (!selfCap && !teammates.length) return empty;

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
  };
}

export function applyScratchRiskCapToRow(row, teamCtx, snapshot = null) {
  if (!row) return row;
  const risk = evaluateScratchRisk(row, teamCtx, snapshot);
  const next = {
    ...row,
    scratchRiskCap: {
      cap: !!risk.cap,
      reason: risk.reason,
      self: risk.self,
      teammates: risk.teammates,
    },
  };
  if (!risk.cap) return next;

  const tags = [...new Set([...(next.shadowTags || []), SCRATCH_RISK_TAG])];
  const verdict = String(next.verdict || '').toUpperCase();
  const capped = {
    ...next,
    shadowTags: tags,
    scratchRiskCap: next.scratchRiskCap,
  };
  if (verdict !== 'TAKE' && !next.nuke) return capped;

  const tier = String(next.tier || '').toUpperCase();
  return {
    ...capped,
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
    const team = normalizeNbaTeam(row.team || row.currentTeam);
    const ctx = team && teamsByAbbr ? teamsByAbbr[team] : null;
    return applyScratchRiskCapToRow(row, ctx, snapshot);
  });
}

export default {
  applyScratchRiskCap,
  applyScratchRiskCapToRow,
  evaluateScratchRisk,
  isUnresolvedScratchStatus,
  isSelfScratchStatus,
  SCRATCH_RISK_TAG,
};
