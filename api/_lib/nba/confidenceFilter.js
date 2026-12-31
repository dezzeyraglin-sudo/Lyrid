// api/_lib/nba/confidenceFilter.js
//
// Provisional confidence filter. Variant (d) only — not the live board.
// Suppresses flagged guard unders to AVOID (105-133, 44.1% in the Dec 22-29
// sample). Shadow-tags forward unders, rebound unders, centers, and
// moderate-edge (8-20%) flagged overs for paper tracking.
// Never promotes a row to TAKE.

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

function edgeOf(row) {
  const e = Number(row && (row.edge != null ? row.edge : row.analysis_context && row.analysis_context.edge));
  return Number.isFinite(e) ? e : null;
}

function flagged(row) {
  if (!row) return false;
  if (row.usageFunnel && typeof row.usageFunnel === 'object') return !!row.usageFunnel.funnelActive;
  if (row.usage_funnel === true) return true;
  if (row.usageFunnel === true) return true;
  return false;
}

export function shadowTagsFor(row) {
  const tags = [];
  if (!row || !flagged(row)) return tags;
  const side = sideOf(row);
  const pos = posGroup(row.pos || row.player_pos || row.playerPos);
  const market = String(row.market || '');
  const edge = edgeOf(row);
  if (side === 'under' && pos === 'F') tags.push('shadow_forward_under');
  if (side === 'under' && market === 'rebounds') tags.push('shadow_rebound_under');
  if (pos === 'C') tags.push('shadow_center');
  if (side === 'over' && edge != null && edge >= 0.08 && edge < 0.20) tags.push('shadow_moderate_edge_flagged_over');
  return tags;
}

export function isFlaggedGuardUnder(row) {
  if (!row || !flagged(row)) return false;
  return sideOf(row) === 'under' && posGroup(row.pos || row.player_pos || row.playerPos) === 'G';
}

// Apply the provisional filter to one row. Downgrades only.
export function applyConfidenceFilter(row) {
  if (!row) return row;
  const tags = shadowTagsFor(row);
  const next = {
    ...row,
    shadowTags: tags,
    confidenceFilter: {
      applied: false,
      reason: null,
      shadowTags: tags,
    },
  };

  if (isFlaggedGuardUnder(row)) {
    next.verdict = 'AVOID';
    next.isBet = false;
    if (String(next.tier || '').toUpperCase() !== 'PASS') next.tier = 'PASS';
    next.verdictReason = 'Flagged guard under held at AVOID (provisional confidence filter)';
    next.confidenceFilter = {
      applied: true,
      reason: 'flagged_guard_under',
      shadowTags: tags,
      fromVerdict: row.verdict || null,
    };
  }

  // Never promote.
  if (String(row.verdict || '').toUpperCase() !== 'TAKE' && String(next.verdict || '').toUpperCase() === 'TAKE') {
    next.verdict = row.verdict || 'AVOID';
    next.isBet = !!row.isBet;
  }
  return next;
}

export function applyConfidenceFilterToRows(rows) {
  return (rows || []).map(applyConfidenceFilter);
}

export default { applyConfidenceFilter, applyConfidenceFilterToRows, shadowTagsFor, isFlaggedGuardUnder };
