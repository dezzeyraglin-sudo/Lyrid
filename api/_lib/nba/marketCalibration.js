// api/_lib/nba/marketCalibration.js
//
// Per-market projection calibration. Applies the versioned factors in
// nbaMarketCalibration.config.js. Never subtracts a flat amount from every
// projection. Live board does not call this; variant (c) does.

import { MARKET_CALIBRATION } from './nbaMarketCalibration.config.js';

const MARKETS = ['points', 'rebounds', 'assists', 'pts_rebs', 'pts_asts', 'rebs_asts', 'pra'];

export function calibrationConfig(cfg = MARKET_CALIBRATION) {
  return cfg || MARKET_CALIBRATION;
}

export function marketFactor(market, cfg = MARKET_CALIBRATION) {
  const row = cfg && cfg.markets && cfg.markets[market];
  if (!row || row.factor == null || !Number.isFinite(Number(row.factor))) return 1;
  const minF = cfg.minFactor != null ? cfg.minFactor : 0.92;
  const maxF = cfg.maxFactor != null ? cfg.maxFactor : 1.02;
  return Math.max(minF, Math.min(maxF, Number(row.factor)));
}

export function applyMarketCalibration(projection, market, cfg = MARKET_CALIBRATION) {
  if (projection == null || !Number.isFinite(Number(projection))) return projection;
  const factor = marketFactor(market, cfg);
  return +(Number(projection) * factor).toFixed(2);
}

export function calibrationNote(market, cfg = MARKET_CALIBRATION) {
  const row = (cfg && cfg.markets && cfg.markets[market]) || null;
  const factor = marketFactor(market, cfg);
  if (!row) return `market calibration ${cfg.version || ''}`.trim();
  const pct = ((factor - 1) * 100).toFixed(1);
  return `${market} × ${factor.toFixed(4)} (${pct}% ; raw ${row.rawFactor}, n=${row.n}, v${cfg.version})`;
}

// Reprice one evaluated row after a projection-only calibration. Side flips
// only when the calibrated projection crosses the line. TAKE is never created
// here: a flipped or weakened row can only stay or drop.
export function repriceCalibratedRow(row, cfg = MARKET_CALIBRATION) {
  if (!row || row.projection == null || row.line == null) {
    return { ...row, calibrationApplied: false };
  }
  const factor = marketFactor(row.market, cfg);
  const calibrated = applyMarketCalibration(row.projection, row.market, cfg);
  const line = Number(row.line);
  const oldSide = String(row.side || row.lean || '').toLowerCase() === 'over' ? 'over' : 'under';
  const newSide = calibrated > line ? 'over' : 'under';
  const oldGap = Math.abs(Number(row.projection) - line);
  const newGap = Math.abs(calibrated - line);
  const edge = Number(row.edge) || 0;
  const shrunkEdge = oldGap > 0.05 ? +(edge * Math.min(1, newGap / oldGap)).toFixed(3) : edge;
  const flipped = newSide !== oldSide;
  const weakened = newGap + 1e-9 < oldGap;

  const next = {
    ...row,
    projection: calibrated,
    proj: calibrated,
    calibrationApplied: true,
    calibrationVersion: cfg.version || null,
    calibrationFactor: factor,
    calibrationNote: calibrationNote(row.market, cfg),
    uncalibratedProjection: row.projection,
  };

  if (flipped) {
    next.side = newSide;
    next.lean = newSide;
    next.edge = Math.min(shrunkEdge, 0.049);
    next.isBet = false;
    next.tier = 'PASS';
  } else if (weakened) {
    next.edge = shrunkEdge;
    if (shrunkEdge < 0.08) {
      next.isBet = false;
      if (String(next.tier || '').toUpperCase() === 'STRONG' || String(next.tier || '').toUpperCase() === 'ELITE') {
        next.tier = shrunkEdge >= 0.05 ? 'LEAN' : 'PASS';
      }
    }
  }
  return next;
}

export function applyMarketCalibrationToRows(rows, cfg = MARKET_CALIBRATION) {
  return (rows || []).map((r) => repriceCalibratedRow(r, cfg));
}

export function knownMarkets() {
  return MARKETS.slice();
}

export default {
  marketFactor,
  applyMarketCalibration,
  repriceCalibratedRow,
  applyMarketCalibrationToRows,
  MARKET_CALIBRATION,
};
