// api/_lib/nba/avoidBoardShadow.js
//
// Four AVOID-board hypotheses from the Dec 31 chronological backtest.
// Tag them for prospective shadow tracking. Never promote to TAKE / NUKE.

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

function usageOf(row) {
  const u = row && (row.usgPct ?? row.usg_pct ?? (row.drivers && row.drivers.usgPct)
    ?? (row.usageShift && row.usageShift.usgPct));
  const n = Number(u);
  return Number.isFinite(n) ? n : null;
}

// Projection-gap edge, matching the backtest's |proj − line| / line.
export function projectionEdge(row) {
  if (!row || row.projection == null || row.line == null) return null;
  const line = Number(row.line);
  if (!Number.isFinite(line) || !(Math.abs(line) > 0)) return null;
  return Math.abs(Number(row.projection) - line) / Math.abs(line);
}

export const HIGH_EDGE_OVER_MIN = 0.15;
export const HIGH_EDGE_OVER_TAG = 'shadow_high_edge_over';

export const AVOID_BOARD_SHADOW_TAGS = [
  'shadow_low_usage_under',
  'shadow_rebounds_under',
  'shadow_forwards_under',
  'shadow_unflagged_under_15_20',
];

export const SHADOW_TRACK_TAGS = [
  ...AVOID_BOARD_SHADOW_TAGS,
  HIGH_EDGE_OVER_TAG,
];

export function avoidBoardShadowTags(row) {
  const tags = [];
  if (!row || sideOf(row) !== 'under') return tags;
  const usg = usageOf(row);
  if (usg != null && usg < 16) tags.push('shadow_low_usage_under');
  if (String(row.market || '') === 'rebounds') tags.push('shadow_rebounds_under');
  if (posGroup(row.pos || row.player_pos || row.playerPos) === 'F') tags.push('shadow_forwards_under');
  const edge = projectionEdge(row);
  if (!flagged(row) && edge != null && edge >= 0.15 - 1e-12 && edge < 0.20 - 1e-12) {
    tags.push('shadow_unflagged_under_15_20');
  }
  return tags;
}

// Separate shadow track: calibrated projection at least 15% above the line.
// Tag only — never changes verdict, isBet, or NUKE.
export function highEdgeOverShadowTags(row) {
  if (!row || row.line == null) return [];
  const shadowProj = row.marketCalibration && row.marketCalibration.calibratedProjection != null
    ? row.marketCalibration.calibratedProjection
    : (row.variants && row.variants.c && row.variants.c.projection != null
      ? row.variants.c.projection
      : row.projection);
  if (shadowProj == null) return [];
  const line = Number(row.line);
  const proj = Number(shadowProj);
  if (!Number.isFinite(line) || !Number.isFinite(proj) || !(Math.abs(line) > 0)) return [];
  if (!(proj > line)) return [];
  const edge = (proj - line) / Math.abs(line);
  if (edge + 1e-12 < HIGH_EDGE_OVER_MIN) return [];
  return [HIGH_EDGE_OVER_TAG];
}

export function shadowTrackTags(row) {
  return [...avoidBoardShadowTags(row), ...highEdgeOverShadowTags(row)];
}

export function attachAvoidBoardShadowTags(row) {
  if (!row) return row;
  const extra = shadowTrackTags(row);
  if (!extra.length) return row;
  return {
    ...row,
    shadowTags: [...new Set([...(row.shadowTags || []), ...extra])],
  };
}

export function attachAvoidBoardShadowTagsToRows(rows) {
  return (rows || []).map(attachAvoidBoardShadowTags);
}

export default {
  avoidBoardShadowTags,
  highEdgeOverShadowTags,
  shadowTrackTags,
  attachAvoidBoardShadowTags,
  attachAvoidBoardShadowTagsToRows,
  AVOID_BOARD_SHADOW_TAGS,
  HIGH_EDGE_OVER_TAG,
  HIGH_EDGE_OVER_MIN,
};
