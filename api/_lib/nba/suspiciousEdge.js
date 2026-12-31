// api/_lib/nba/suspiciousEdge.js
//
// Extreme disagreement with the market is a data-quality warning, not a
// high-confidence pick. Chronological OOS: the top ~5% of calibrated
// |proj − line| / line hit only 44–46%. Thresholds are the per-market 95th
// percentile of that gap on graded history strictly before the slate.
// Flagged TAKE / NUKE rows drop to AVOID pending a recheck of injury news,
// minutes, and data freshness. Re-runs on every pre-tip analyze/rescan.

import { percentile, rawProjectionOf, lockedLineOf, marketFactor, dedupeCalibrationRows, eligibleCalibrationRow } from './marketCalibration.js';
import { MARKET_CALIBRATION, CALIBRATION_MARKETS } from './nbaMarketCalibration.config.js';

export const SUSPICIOUS_EDGE_PERCENTILE = 95;
export const SUSPICIOUS_EDGE_MIN_SAMPLE = 40;
export const SUSPICIOUS_EDGE_REASON =
  'Projection far from the line — recheck injury news, minutes, and data freshness';

// Seed p95 gaps used only when history is thinner than minSample.
// Conservative: slightly inside the old 30% extreme-edge cap so the live
// check is at least as strict until rolling percentiles accumulate.
export const SEED_SUSPICIOUS_THRESHOLDS = {
  points: 0.28,
  rebounds: 0.32,
  assists: 0.34,
  pts_rebs: 0.26,
  pts_asts: 0.26,
  rebs_asts: 0.30,
  pra: 0.25,
  pooled: 0.28,
};

export function gapRatio(projection, line) {
  const p = Number(projection);
  const l = Number(line);
  if (!Number.isFinite(p) || !Number.isFinite(l) || !(Math.abs(l) > 0)) return null;
  return Math.abs(p - l) / Math.abs(l);
}

function calibratedHistProjection(row, fitted) {
  const raw = rawProjectionOf(row);
  if (raw == null) return null;
  const factor = marketFactor(row.market, fitted || MARKET_CALIBRATION);
  return raw * factor;
}

export function fitSuspiciousEdgeThresholds(history, {
  beforeDate = null,
  fitted = MARKET_CALIBRATION,
  percentileRank = SUSPICIOUS_EDGE_PERCENTILE,
  minSample = SUSPICIOUS_EDGE_MIN_SAMPLE,
} = {}) {
  const eligible = dedupeCalibrationRows(history).filter((r) => eligibleCalibrationRow(r, { beforeDate }));
  const byMarket = {};
  const pooled = [];
  for (const row of eligible) {
    const line = lockedLineOf(row);
    const proj = calibratedHistProjection(row, fitted);
    const gap = gapRatio(proj, line);
    if (gap == null) continue;
    pooled.push(gap);
    if (!byMarket[row.market]) byMarket[row.market] = [];
    byMarket[row.market].push(gap);
  }

  const pooledP = percentile(pooled, percentileRank);
  const markets = {};
  for (const market of CALIBRATION_MARKETS) {
    const gaps = byMarket[market] || [];
    const p = percentile(gaps, percentileRank);
    if (gaps.length >= minSample && p != null) {
      markets[market] = { n: gaps.length, threshold: +p.toFixed(4), source: 'market' };
    } else if (pooled.length >= minSample && pooledP != null) {
      markets[market] = { n: pooled.length, threshold: +pooledP.toFixed(4), source: 'pooled' };
    } else {
      const seed = SEED_SUSPICIOUS_THRESHOLDS[market] != null
        ? SEED_SUSPICIOUS_THRESHOLDS[market]
        : SEED_SUSPICIOUS_THRESHOLDS.pooled;
      markets[market] = { n: gaps.length, threshold: seed, source: 'seed' };
    }
  }

  return {
    percentile: percentileRank,
    minSample,
    beforeDate: beforeDate || null,
    pooled: {
      n: pooled.length,
      threshold: pooledP != null && pooled.length >= minSample
        ? +pooledP.toFixed(4)
        : SEED_SUSPICIOUS_THRESHOLDS.pooled,
      source: pooled.length >= minSample && pooledP != null ? 'pooled' : 'seed',
    },
    markets,
  };
}

export function thresholdFor(market, thresholds) {
  const row = thresholds && thresholds.markets && thresholds.markets[market];
  if (row && row.threshold != null) return Number(row.threshold);
  if (thresholds && thresholds.pooled && thresholds.pooled.threshold != null) {
    return Number(thresholds.pooled.threshold);
  }
  return SEED_SUSPICIOUS_THRESHOLDS[market] != null
    ? SEED_SUSPICIOUS_THRESHOLDS[market]
    : SEED_SUSPICIOUS_THRESHOLDS.pooled;
}

export function isSuspiciousEdge(row, thresholds) {
  if (!row) return false;
  const proj = row.projection != null ? row.projection : row.proj;
  const gap = gapRatio(proj, row.line);
  if (gap == null) return false;
  return gap + 1e-12 >= thresholdFor(row.market, thresholds);
}

export function applySuspiciousEdgeCheck(row, thresholds, { demote = true } = {}) {
  if (!row) return row;
  // Prefer the shadow calibrated projection when live calibration is held off,
  // so the flag still tracks the calibrated disagreement without changing
  // the published projection.
  const shadowProj = row.marketCalibration && row.marketCalibration.calibratedProjection != null
    ? row.marketCalibration.calibratedProjection
    : (row.variants && row.variants.c && row.variants.c.projection != null
      ? row.variants.c.projection
      : (row.projection != null ? row.projection : row.proj));
  const gap = gapRatio(shadowProj, row.line);
  const threshold = thresholdFor(row.market, thresholds);
  const flagged = gap != null && gap + 1e-12 >= threshold;
  const marketRow = (thresholds && thresholds.markets && thresholds.markets[row.market]) || {};
  const next = {
    ...row,
    dataQualityFlag: !!(flagged && demote),
    dataQualityReason: flagged ? SUSPICIOUS_EDGE_REASON : null,
    suspiciousEdge: {
      flagged: !!flagged,
      gap: gap != null ? +gap.toFixed(4) : null,
      threshold,
      source: marketRow.source || (thresholds && thresholds.pooled && thresholds.pooled.source) || 'seed',
      percentile: (thresholds && thresholds.percentile) || SUSPICIOUS_EDGE_PERCENTILE,
      demoted: !!(flagged && demote),
      shadowOnly: !demote,
    },
  };
  if (!flagged) return next;

  const tags = [...new Set([...(next.shadowTags || []), 'suspicious_edge'])];
  next.shadowTags = tags;
  if (!demote) return next;

  const verdict = String(next.verdict || '').toUpperCase();
  const wasTake = verdict === 'TAKE' || next.nuke === true || next.isBet === true;
  if (wasTake) {
    next.verdict = 'AVOID';
    next.isBet = false;
    next.nuke = false;
    next.nukeBlock = next.nukeBlock || 'suspicious_edge';
    next.tier = 'PASS';
    next.verdictReason = SUSPICIOUS_EDGE_REASON;
  } else if (verdict === 'LEAN') {
    next.verdictReason = next.verdictReason
      ? `${SUSPICIOUS_EDGE_REASON} · ${next.verdictReason}`
      : SUSPICIOUS_EDGE_REASON;
  } else if (!next.verdictReason) {
    next.verdictReason = SUSPICIOUS_EDGE_REASON;
  }
  return next;
}

export function applySuspiciousEdgeCheckToRows(rows, thresholds, opts = {}) {
  return (rows || []).map((r) => applySuspiciousEdgeCheck(r, thresholds, opts));
}

export default {
  fitSuspiciousEdgeThresholds,
  applySuspiciousEdgeCheck,
  applySuspiciousEdgeCheckToRows,
  isSuspiciousEdge,
  gapRatio,
  SUSPICIOUS_EDGE_REASON,
};
