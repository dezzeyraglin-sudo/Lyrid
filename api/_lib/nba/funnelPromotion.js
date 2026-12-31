// api/_lib/nba/funnelPromotion.js
//
// Live TAKE promotion for two usage-funnel segments only:
//   funnel_forward_under  — flagged forward unders
//   funnel_reb_under      — flagged rebound unders
// Centers and moderate-edge flagged overs stay shadow-tagged.
// Flagged guard unders are suppressed to AVOID on the live board.
//
// A promotion uses variant (b) injury-snapshot inputs: projection under the
// line and a positive edge. Other props stay on live variant (a).

import { sameNbaTeam } from './teamAbbr.js';

export const PROMOTE_CAP = 4;
export const DEMOTE_MIN_N = 40;
export const DEMOTE_RATE = 0.58;
export const LOSING_SLATE_MIN = 6;
export const LINE_MOVE_AGAINST = 1;

export const PROMOTION_REASONS = {
  funnel_forward_under: 'Usage-funnel edge: forward under',
  funnel_reb_under: 'Usage-funnel edge: rebound under',
};

function posGroup(pos) {
  const s = String(pos || '').toUpperCase();
  if (!s) return null;
  if (s.includes('C')) return 'C';
  if (s.includes('G')) return 'G';
  if (s.includes('F')) return 'F';
  return s;
}

function sideOf(row) {
  const s = String((row && (row.verdictSide || row.lean || row.side)) || '').toLowerCase();
  return s === 'over' || s === 'under' ? s : null;
}

function flagged(row) {
  if (!row) return false;
  if (row.usageFunnel && typeof row.usageFunnel === 'object') return !!row.usageFunnel.funnelActive;
  return row.usageFunnel === true || row.usage_funnel === true;
}

function statusOf(row) {
  return String(row?.injuryStatus || row?.injury_status || row?.designation || '').trim().toLowerCase();
}

export function isPlayerAvailable(row) {
  if (!row) return false;
  if (row.listedOut || row.listedDoubtful) return false;
  if (row.injuryAvailable === false) return false;
  const s = statusOf(row);
  if (!s || s === 'available' || s === 'probable') return true;
  return false;
}

export function isUncertainReturnStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return false;
  return /question|doubt|gtd|game time|day-to-day|day to day|dtd/.test(s);
}

export function segmentOf(row) {
  if (!row || !flagged(row) || sideOf(row) !== 'under') return null;
  const pos = posGroup(row.pos || row.player_pos || row.playerPos);
  if (pos === 'C' || pos === 'G') return null;
  if (String(row.market || '') === 'rebounds') return 'funnel_reb_under';
  if (pos === 'F') return 'funnel_forward_under';
  return null;
}

export function variantBOf(row) {
  return (row && row.variants && row.variants.b) || null;
}

export function lineMovedAgainstUnder(openingLine, currentLine) {
  if (openingLine == null || currentLine == null) return false;
  return Number(currentLine) <= Number(openingLine) - LINE_MOVE_AGAINST + 1e-9;
}

export function uncertainTeammateReturn(row, snapshot) {
  if (!row || !snapshot) return false;
  const team = row.team || row.currentTeam;
  const self = row.playerId != null ? String(row.playerId) : null;
  return (snapshot.players || []).some((p) => {
    if (!p || (self && String(p.id) === self)) return false;
    if (team && p.team && !sameNbaTeam(p.team, team)) return false;
    return isUncertainReturnStatus(p.status);
  });
}

export function promotionBlockReason(row, { snapshot = null, openingLine = null, demoted = {} } = {}) {
  const segment = segmentOf(row);
  if (!segment) return 'not_eligible_segment';
  if (demoted && demoted[segment]) return 'segment_demoted';
  if (!isPlayerAvailable(row)) return 'player_not_available';
  const b = variantBOf(row);
  if (!b || b.projection == null || row.line == null) return 'missing_variant_b';
  if (!(Number(b.projection) < Number(row.line))) return 'variant_b_projection_not_under';
  if (!(Number(b.edge) > 0)) return 'no_positive_edge';
  if (lineMovedAgainstUnder(openingLine != null ? openingLine : row.openingLine, row.line)) {
    return 'line_moved_against_under';
  }
  if (uncertainTeammateReturn(row, snapshot)) return 'teammate_return_uncertain';
  return null;
}

export function evaluateDemotion(gradedPromoted = []) {
  const bySegment = {
    funnel_forward_under: [],
    funnel_reb_under: [],
  };
  for (const row of gradedPromoted || []) {
    const segment = row.promotion_reason || row.promotionReason
      || (Array.isArray(row.shadow_tags) && row.shadow_tags.find((t) => bySegment[t]))
      || (Array.isArray(row.shadowTags) && row.shadowTags.find((t) => bySegment[t]));
    if (!segment || !bySegment[segment]) continue;
    if (row.result !== 'win' && row.result !== 'loss') continue;
    bySegment[segment].push(row);
  }

  const demoted = {};
  const detail = {};
  for (const segment of Object.keys(bySegment)) {
    const rows = bySegment[segment].slice().sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    const last = rows.slice(-DEMOTE_MIN_N);
    const wins = last.filter((r) => r.result === 'win').length;
    const rate = last.length ? wins / last.length : null;
    const rateDemote = last.length >= DEMOTE_MIN_N && rate < DEMOTE_RATE;

    const byDate = {};
    for (const r of rows) {
      const d = r.date || '';
      if (!byDate[d]) byDate[d] = { n: 0, w: 0, l: 0 };
      byDate[d].n += 1;
      if (r.result === 'win') byDate[d].w += 1;
      else byDate[d].l += 1;
    }
    const slates = Object.keys(byDate).sort();
    let losingRun = 0;
    let slateDemote = false;
    for (const d of slates) {
      const s = byDate[d];
      if (s.n >= LOSING_SLATE_MIN && s.l > s.w) losingRun += 1;
      else losingRun = 0;
      if (losingRun >= 2) slateDemote = true;
    }

    demoted[segment] = !!(rateDemote || slateDemote);
    detail[segment] = {
      n: rows.length,
      lastN: last.length,
      lastRate: rate != null ? +rate.toFixed(3) : null,
      rateDemote,
      slateDemote,
      demoted: demoted[segment],
    };
  }
  return { demoted, detail };
}

export function suppressFlaggedGuardUnders(rows) {
  return (rows || []).map((row) => {
    if (!row || !flagged(row) || sideOf(row) !== 'under') return row;
    if (posGroup(row.pos || row.player_pos || row.playerPos) !== 'G') return row;
    return {
      ...row,
      verdict: 'AVOID',
      verdictSide: 'under',
      isBet: false,
      tier: 'PASS',
      verdictReason: 'Flagged guard under held at AVOID',
      guardUndersSuppressed: true,
    };
  });
}

function playerKey(row) {
  return String(row.playerId != null ? row.playerId : row.player || '');
}

export function applyFunnelPromotions(rows, opts = {}) {
  const suppressed = suppressFlaggedGuardUnders(rows);
  const openingByKey = opts.openingLines || {};
  const candidates = [];

  for (const row of suppressed) {
    const key = `${row.date || ''}|${playerKey(row)}|${row.market}|${row.side}`;
    const openingLine = openingByKey[key] != null ? openingByKey[key]
      : (openingByKey[`${playerKey(row)}|${row.market}`] != null ? openingByKey[`${playerKey(row)}|${row.market}`] : row.openingLine);
    const block = promotionBlockReason(row, {
      snapshot: opts.snapshot || null,
      openingLine,
      demoted: (opts.demotion && opts.demotion.demoted) || opts.demoted || {},
    });
    if (block) continue;
    const b = variantBOf(row);
    candidates.push({ row, edge: Number(b.edge) || 0, segment: segmentOf(row) });
  }

  candidates.sort((a, b) => b.edge - a.edge);
  const chosen = [];
  const seenPlayers = new Set();
  for (const c of candidates) {
    const pk = playerKey(c.row);
    if (seenPlayers.has(pk)) continue;
    seenPlayers.add(pk);
    chosen.push(c);
    if (chosen.length >= (opts.cap != null ? opts.cap : PROMOTE_CAP)) break;
  }
  const chosenKeys = new Set(chosen.map((c) => `${playerKey(c.row)}|${c.row.market}|${c.row.side}|${c.row.line}`));

  return suppressed.map((row) => {
    const key = `${playerKey(row)}|${row.market}|${row.side}|${row.line}`;
    if (!chosenKeys.has(key)) return row;
    const segment = segmentOf(row);
    const b = variantBOf(row);
    const tags = [...new Set([...(row.shadowTags || []), segment])];
    return {
      ...row,
      verdict: 'TAKE',
      verdictSide: 'under',
      isBet: true,
      projection: b && b.projection != null ? b.projection : row.projection,
      proj: b && b.projection != null ? b.projection : row.proj,
      edge: b && b.edge != null ? b.edge : row.edge,
      promotionReason: segment,
      shadowTags: tags,
      verdictReason: PROMOTION_REASONS[segment],
      promotedFrom: row.verdict || null,
    };
  });
}

export async function readPromotionHistory({ limit = 400 } = {}) {
  const BASE = process.env.SUPABASE_URL || null;
  const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
  if (!BASE || !KEY) return [];
  const cols = 'date,player_id,market,result,locked_result,shadow_tags,analysis_context,promotion_reason';
  const url = `${BASE}/rest/v1/nba_prop_log?select=${cols}&result=in.(win,loss)&order=date.desc&limit=${limit}`;
  try {
    let res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) {
      const fallback = `${BASE}/rest/v1/nba_prop_log?select=date,player_id,market,result,analysis_context&result=in.(win,loss)&order=date.desc&limit=${limit}`;
      res = await fetch(fallback, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
      if (!res.ok) return [];
    }
    const rows = await res.json().catch(() => []);
    return (rows || []).map((r) => ({
      date: r.date,
      result: r.locked_result || r.result,
      promotionReason: r.promotion_reason
        || (r.analysis_context && r.analysis_context.promotionReason)
        || null,
      shadowTags: r.shadow_tags || (r.analysis_context && r.analysis_context.shadowTags) || [],
    })).filter((r) => r.promotionReason === 'funnel_forward_under' || r.promotionReason === 'funnel_reb_under'
      || (r.shadowTags || []).includes('funnel_forward_under')
      || (r.shadowTags || []).includes('funnel_reb_under'));
  } catch (_) {
    return [];
  }
}

export async function readOpeningLines(date) {
  const BASE = process.env.SUPABASE_URL || null;
  const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
  if (!BASE || !KEY || !date) return {};
  try {
    const url = `${BASE}/rest/v1/nba_prop_log?select=player_id,player,market,side,line&date=eq.${encodeURIComponent(date)}&limit=4000`;
    const res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) return {};
    const rows = await res.json().catch(() => []);
    const out = {};
    for (const r of rows || []) {
      const id = r.player_id != null ? String(r.player_id) : String(r.player || '');
      out[`${id}|${r.market}`] = r.line;
      out[`${date}|${id}|${r.market}|${r.side}`] = r.line;
    }
    return out;
  } catch (_) {
    return {};
  }
}

export default {
  applyFunnelPromotions,
  evaluateDemotion,
  suppressFlaggedGuardUnders,
  segmentOf,
  readPromotionHistory,
  readOpeningLines,
};
