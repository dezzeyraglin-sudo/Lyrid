// api/_lib/nba/nukeTier.js
//
// NUKE sits above TAKE. A nuke is a single TAKE that has cleared a strict,
// data-backed bar. Most nights should print zero nukes.
//
// Live bar, from graded TAKE / legacy bet rows:
//   - still a TAKE after the Maxey rule
//   - market+side TAKE hit rate >= 65% over >= 40 picks and >= 15 players
//   - player and both teams' top-3 usage teammates have final statuses
//   - line has not moved against the pick since the opening snapshot
//   - edge >= 10%
//   - not a back-to-back with minutes uncertainty
//
// As of Dec 29 no TAKE segment clears 65% / 40 / 15, so the live board should
// show no nukes until a segment earns that sample. Verdict stays TAKE so the
// grader, digest, and TAKE record keep working. The board label is NUKE and
// the row is tagged shadow_tags: ["nuke"].

import { normalizeNbaTeam } from './teamAbbr.js';
import { isFinalAvailable, isRiskStatus } from './maxeyRule.js';

export const NUKE_MIN_RATE = 0.65;
export const NUKE_MIN_N = 40;
export const NUKE_MIN_PLAYERS = 15;
export const NUKE_MIN_EDGE = 0.10;
export const NUKE_LINE_MOVE = 0.5;

export function segmentKey(row) {
  const market = String((row && row.market) || '');
  const side = String((row && (row.verdictSide || row.side || row.lean)) || '').toLowerCase();
  if (!market || (side !== 'over' && side !== 'under')) return null;
  return `${market}|${side}`;
}

export function buildNukeSegments(gradedTakes = []) {
  const groups = {};
  for (const row of gradedTakes || []) {
    if (!row || (row.result !== 'win' && row.result !== 'loss')) continue;
    const verdict = String(row.verdict || '').toUpperCase();
    if (verdict && verdict !== 'TAKE') continue;
    const key = segmentKey(row);
    if (!key) continue;
    if (!groups[key]) groups[key] = { n: 0, wins: 0, players: new Set() };
    groups[key].n += 1;
    if (row.result === 'win') groups[key].wins += 1;
    if (row.player_id != null || row.playerId != null || row.player) {
      groups[key].players.add(String(row.player_id || row.playerId || row.player));
    }
  }
  const out = {};
  for (const [key, g] of Object.entries(groups)) {
    const rate = g.n ? g.wins / g.n : 0;
    const players = g.players.size;
    out[key] = {
      n: g.n,
      wins: g.wins,
      losses: g.n - g.wins,
      players,
      rate: +rate.toFixed(3),
      eligible: g.n >= NUKE_MIN_N && players >= NUKE_MIN_PLAYERS && rate >= NUKE_MIN_RATE - 1e-9,
    };
  }
  return out;
}

export function lineMovedAgainst(side, openingLine, currentLine) {
  if (openingLine == null || currentLine == null) return false;
  const open = Number(openingLine);
  const cur = Number(currentLine);
  if (!Number.isFinite(open) || !Number.isFinite(cur)) return false;
  if (side === 'under') return cur <= open - NUKE_LINE_MOVE + 1e-9;
  if (side === 'over') return cur >= open + NUKE_LINE_MOVE - 1e-9;
  return false;
}

function topUsageUnsettled(teamCtx, selfId) {
  if (!teamCtx) return true;
  const top = (teamCtx.ranked || []).slice(0, 3);
  return top.some((p) => p && p.id !== String(selfId) && !isFinalAvailable(p.status));
}

function minutesUncertain(row) {
  const flags = row.minutesFlags || {};
  const why = Array.isArray(row.why) ? row.why.join(' | ').toLowerCase() : String(row.why || '').toLowerCase();
  const b2b = !!(flags.b2b || /back-to-back/.test(why));
  if (!b2b) return false;
  const cardRisk = row.cardInfo && row.cardInfo.minutesRisk && row.cardInfo.minutesRisk.flag;
  return !!(cardRisk || flags.reducedMinutes || flags.minutesRisk
    || (row.schemeFlags && row.schemeFlags.minutesRisk)
    || /minutes risk|minutes cut|minutes floor low/.test(why));
}

export function nukeBlockReason(row, { segments = {}, teamsByAbbr = {}, openingLine = null } = {}) {
  if (!row) return 'missing_row';
  if (String(row.verdict || '').toUpperCase() !== 'TAKE' || row.isBet === false) return 'not_take';
  if (row.dataQualityFlag || row.suspiciousEdge && row.suspiciousEdge.flagged) return 'suspicious_edge';
  if (row.maxeyRule && row.maxeyRule.block) return 'maxey_rule';
  const key = segmentKey(row);
  const seg = key ? segments[key] : null;
  if (!seg || !seg.eligible) return 'segment_below_nuke_bar';
  const status = row.injuryStatus || row.designation || 'Available';
  if (!isFinalAvailable(status) || isRiskStatus(status)) return 'player_status_unsettled';
  const team = normalizeNbaTeam(row.team || row.currentTeam);
  const opp = normalizeNbaTeam(row.opponent);
  const selfId = row.playerId != null ? String(row.playerId) : null;
  if (topUsageUnsettled(teamsByAbbr[team], selfId)) return 'team_status_unsettled';
  if (opp && topUsageUnsettled(teamsByAbbr[opp], null)) return 'opponent_status_unsettled';
  const side = String(row.verdictSide || row.side || '').toLowerCase();
  const open = openingLine != null ? openingLine : row.openingLine;
  const current = row.line;
  if (lineMovedAgainst(side, open, current)) return 'line_moved_against';
  if (!(Number(row.edge) >= NUKE_MIN_EDGE - 1e-9)) return 'edge_below_nuke_bar';
  if (minutesUncertain(row)) return 'b2b_minutes_uncertainty';
  return null;
}

export function applyNukeTier(rows, opts = {}) {
  const openingByKey = opts.openingLines || {};
  return (rows || []).map((row) => {
    if (!row) return row;
    const id = row.playerId != null ? String(row.playerId) : String(row.player || '');
    const openingLine = openingByKey[`${row.date || ''}|${id}|${row.market}|${row.side}`] != null
      ? openingByKey[`${row.date || ''}|${id}|${row.market}|${row.side}`]
      : (openingByKey[`${id}|${row.market}`] != null ? openingByKey[`${id}|${row.market}`] : row.openingLine);
    const block = nukeBlockReason(row, {
      segments: opts.segments || {},
      teamsByAbbr: opts.teamsByAbbr || {},
      openingLine,
    });
    if (block) {
      return {
        ...row,
        nuke: false,
        nukeBlock: block,
      };
    }
    const tags = [...new Set([...(row.shadowTags || []), 'nuke'])];
    return {
      ...row,
      nuke: true,
      nukeBlock: null,
      shadowTags: tags,
      verdictReason: row.verdictReason
        ? `NUKE · ${row.verdictReason}`
        : 'NUKE · high-confidence TAKE',
    };
  });
}

export async function readNukeHistory({ beforeDate = null, limit = 4000 } = {}) {
  const BASE = process.env.SUPABASE_URL || null;
  const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
  if (!BASE || !KEY) return [];
  let url = `${BASE}/rest/v1/nba_prop_log?select=date,player,player_id,market,side,verdict,verdict_side,result,locked_result,locked_verdict,locked_verdict_side&result=in.(win,loss)&order=date.asc&limit=${limit}`;
  if (beforeDate) url += `&date=lt.${encodeURIComponent(beforeDate)}`;
  try {
    let res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) {
      url = `${BASE}/rest/v1/nba_prop_log?select=date,player,player_id,market,side,verdict,verdict_side,result&result=in.(win,loss)&order=date.asc&limit=${limit}`;
      if (beforeDate) url += `&date=lt.${encodeURIComponent(beforeDate)}`;
      res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
      if (!res.ok) return [];
    }
    const rows = await res.json().catch(() => []);
    return (rows || []).filter((r) => {
      const v = r.locked_verdict || r.verdict;
      return v == null || String(v).toUpperCase() === 'TAKE';
    }).map((r) => ({
      date: r.date,
      player: r.player,
      player_id: r.player_id,
      market: r.market,
      side: r.locked_verdict_side || r.verdict_side || r.side,
      verdict: r.locked_verdict || r.verdict,
      result: r.locked_result || r.result,
    }));
  } catch (_) {
    return [];
  }
}

export default {
  buildNukeSegments,
  applyNukeTier,
  nukeBlockReason,
  readNukeHistory,
  segmentKey,
};
