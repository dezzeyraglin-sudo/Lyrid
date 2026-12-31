// api/_lib/nba/marketCalibration.js
//
// Per-market projection calibration. Live board uses rolling-origin
// multiplicative MEDIAN factors fit on graded history strictly before the
// slate date. Never subtracts a flat amount from every projection.

import {
  MARKET_CALIBRATION,
  PHASE1_MARKET_CALIBRATION,
  CALIBRATION_MARKETS,
  SEED_MEDIAN_FACTORS,
  SEED_POOLED_FACTOR,
} from './nbaMarketCalibration.config.js';

const MARKETS = CALIBRATION_MARKETS;

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function calibrationConfig(cfg = MARKET_CALIBRATION) {
  return cfg || MARKET_CALIBRATION;
}

export function median(values) {
  const xs = (values || []).filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

export function percentile(values, p) {
  const xs = (values || []).filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (!xs.length) return null;
  const idx = Math.min(xs.length - 1, Math.max(0, Math.ceil((p / 100) * xs.length) - 1));
  return xs[idx];
}

function clampFactor(factor, cfg) {
  const minF = cfg.minFactor != null ? cfg.minFactor : 0.70;
  const maxF = cfg.maxFactor != null ? cfg.maxFactor : 1.08;
  return Math.max(minF, Math.min(maxF, factor));
}

// Raw (uncalibrated) projection used to fit k_m. After live calibration the
// logged projection is already multiplied, so history must recover the raw
// number from analysis_context.
export function rawProjectionOf(row) {
  if (!row) return null;
  const ctx = row.analysis_context || row.analysisContext || null;
  const marketCal = (ctx && (ctx.marketCalibration || (ctx.calibration && ctx.calibration.market))) || row.marketCalibration || null;
  const fromCtx = marketCal && (marketCal.uncalibratedProjection ?? marketCal.rawProjection);
  if (num(fromCtx) != null) return num(fromCtx);
  if (num(row.uncalibratedProjection) != null) return num(row.uncalibratedProjection);
  if (num(row.rawProjection) != null) return num(row.rawProjection);
  // Pre-live rows stored the uncalibrated engine projection.
  if (num(row.locked_projection) != null && !(marketCal && marketCal.factor != null)) {
    return num(row.locked_projection);
  }
  if (num(row.opening_projection) != null && !(marketCal && marketCal.factor != null)) {
    return num(row.opening_projection);
  }
  return num(row.projection);
}

export function lockedActualOf(row) {
  return num(row && row.actual);
}

export function lockedLineOf(row) {
  if (!row) return null;
  if (num(row.locked_line) != null) return num(row.locked_line);
  if (num(row.latest_line) != null) return num(row.latest_line);
  return num(row.line);
}

function gradeLoggedSide(side, actual, line) {
  const s = String(side || '').trim().toLowerCase();
  if (s !== 'over' && s !== 'under') return null;
  if (actual == null || line == null) return null;
  if (Number(actual) === Number(line)) return 'push';
  const wentOver = Number(actual) > Number(line);
  return (s === 'over') === wentOver ? 'win' : 'loss';
}

// Logged-side locked grade. Prefer a recomputation from `side` + locked line
// + actual so a verdict_side grade cannot enter k_m fitting.
export function lockedGradeOf(row) {
  if (!row) return null;
  const stored = String(row.locked_result || row.result || '').trim().toLowerCase();
  if (stored === 'void' || stored === 'dnp') return stored;
  const recomputed = gradeLoggedSide(row.side, lockedActualOf(row), lockedLineOf(row));
  if (recomputed) return recomputed;
  return stored || null;
}

function playerGameKey(row) {
  const player = row.player_id != null ? row.player_id : (row.playerId != null ? row.playerId : row.player);
  const game = row.game_id || row.gameId || row.date || '';
  return `${player}|${row.market}|${game}`;
}

// One observation per player-market-game, matching the chronological backtest.
export function dedupeCalibrationRows(rows) {
  const seen = new Map();
  for (const row of rows || []) {
    if (!row || !row.market) continue;
    const key = playerGameKey(row);
    if (!seen.has(key)) seen.set(key, row);
  }
  return [...seen.values()];
}

export function eligibleCalibrationRow(row, { beforeDate = null } = {}) {
  if (!row) return false;
  if (row.superseded === true) return false;
  if (beforeDate && row.date && String(row.date) >= String(beforeDate)) return false;
  const grade = lockedGradeOf(row);
  if (grade && grade !== 'win' && grade !== 'loss' && grade !== 'push') return false;
  const raw = rawProjectionOf(row);
  const actual = lockedActualOf(row);
  if (raw == null || actual == null || !(raw > 0) || actual < 0) return false;
  return true;
}

function ratiosFor(rows) {
  const out = [];
  for (const row of rows) {
    const raw = rawProjectionOf(row);
    const actual = lockedActualOf(row);
    if (raw == null || actual == null || !(raw > 0)) continue;
    out.push(actual / raw);
  }
  return out;
}

function seedFactor(market, cfg) {
  const seeds = (cfg && cfg.seedFactors) || SEED_MEDIAN_FACTORS;
  if (seeds && seeds[market] != null) return Number(seeds[market]);
  return cfg && cfg.seedPooled != null ? Number(cfg.seedPooled) : SEED_POOLED_FACTOR;
}

// Fit rolling median factors from graded history. `beforeDate` is exclusive:
// a 2026-12-31 slate never sees 2026-12-31 grades.
export function fitRollingMedianCalibration(history, {
  beforeDate = null,
  cfg = MARKET_CALIBRATION,
} = {}) {
  const config = calibrationConfig(cfg);
  const minSample = config.minSample != null ? config.minSample : 40;
  const minPooled = config.minPooledSample != null ? config.minPooledSample : 80;
  const eligible = dedupeCalibrationRows(history).filter((r) => eligibleCalibrationRow(r, { beforeDate }));

  const byMarket = {};
  for (const m of MARKETS) byMarket[m] = [];
  for (const row of eligible) {
    if (!byMarket[row.market]) byMarket[row.market] = [];
    byMarket[row.market].push(row);
  }

  const pooledRatios = ratiosFor(eligible);
  const pooledMedian = median(pooledRatios);
  const pooledReady = pooledRatios.length >= minPooled && pooledMedian != null;

  const markets = {};
  for (const market of [...MARKETS, ...Object.keys(byMarket)]) {
    if (markets[market]) continue;
    const rows = byMarket[market] || [];
    const ratios = ratiosFor(rows);
    const rawMedian = median(ratios);
    let factor;
    let source;
    if (ratios.length >= minSample && rawMedian != null) {
      factor = rawMedian;
      source = 'market';
    } else if (pooledReady) {
      factor = pooledMedian;
      source = 'pooled';
    } else {
      factor = seedFactor(market, config);
      source = 'seed';
    }
    markets[market] = {
      n: ratios.length,
      rawMedian: rawMedian != null ? +rawMedian.toFixed(4) : null,
      factor: +clampFactor(factor, config).toFixed(4),
      source,
    };
  }

  const dates = eligible.map((r) => r.date).filter(Boolean).sort();
  return {
    version: config.version,
    method: config.method,
    live: config.live !== false,
    beforeDate: beforeDate || null,
    fittedThrough: dates.length ? dates[dates.length - 1] : null,
    trainN: eligible.length,
    pooled: {
      n: pooledRatios.length,
      factor: pooledMedian != null ? +clampFactor(pooledMedian, config).toFixed(4) : +clampFactor(seedFactor('points', config), config).toFixed(4),
      source: pooledReady ? 'pooled' : 'seed',
    },
    minSample,
    minFactor: config.minFactor,
    maxFactor: config.maxFactor,
    markets,
  };
}

export function marketFactor(market, cfg = MARKET_CALIBRATION) {
  const row = cfg && cfg.markets && cfg.markets[market];
  if (row && row.factor != null && Number.isFinite(Number(row.factor))) {
    return clampFactor(Number(row.factor), cfg);
  }
  if (cfg && cfg.seedFactors && cfg.seedFactors[market] != null) {
    return clampFactor(Number(cfg.seedFactors[market]), cfg);
  }
  // Phase 1 configs stored factors under markets[m].factor and used tighter caps.
  if (cfg === PHASE1_MARKET_CALIBRATION || (cfg && cfg.version === PHASE1_MARKET_CALIBRATION.version)) {
    const p1 = PHASE1_MARKET_CALIBRATION.markets[market];
    if (p1) return Math.max(PHASE1_MARKET_CALIBRATION.minFactor, Math.min(PHASE1_MARKET_CALIBRATION.maxFactor, p1.factor));
  }
  return 1;
}

export function applyMarketCalibration(projection, market, cfg = MARKET_CALIBRATION) {
  if (projection == null || !Number.isFinite(Number(projection))) return projection;
  const factor = marketFactor(market, cfg);
  return +(Number(projection) * factor).toFixed(2);
}

export function calibrationNote(market, cfg = MARKET_CALIBRATION) {
  const row = (cfg && cfg.markets && cfg.markets[market]) || null;
  const factor = marketFactor(market, cfg);
  const pct = ((factor - 1) * 100).toFixed(1);
  if (!row) return `${market} × ${factor.toFixed(4)} (${pct}%, v${cfg.version || ''})`.trim();
  return `${market} × ${factor.toFixed(4)} (${pct}%; n=${row.n}, ${row.source || 'fit'}, v${cfg.version})`;
}

function scaleMaybe(value, factor) {
  if (value == null || !Number.isFinite(Number(value))) return value;
  return +(Number(value) * factor).toFixed(2);
}

// Reprice one evaluated row after a projection-only calibration. Side flips
// when the calibrated projection crosses the line. A flip never creates a TAKE.
export function repriceCalibratedRow(row, cfg = MARKET_CALIBRATION, { live = false } = {}) {
  if (!row || row.projection == null || row.line == null) {
    return { ...row, calibrationApplied: false };
  }
  const raw = row.uncalibratedProjection != null ? Number(row.uncalibratedProjection) : Number(row.projection);
  const factor = marketFactor(row.market, cfg);
  const calibrated = +(raw * factor).toFixed(2);
  const line = Number(row.line);
  const oldSide = String(row.engineSide || row.side || row.lean || '').toLowerCase() === 'over' ? 'over' : 'under';
  const newSide = calibrated > line ? 'over' : (calibrated < line ? 'under' : oldSide);
  const oldGap = Math.abs(raw - line);
  const newGap = Math.abs(calibrated - line);
  const edge = Number(row.edge) || 0;
  const shrunkEdge = oldGap > 0.05 ? +(edge * Math.min(1, newGap / oldGap)).toFixed(3) : edge;
  const flipped = newSide !== oldSide;
  const weakened = newGap + 1e-9 < oldGap;
  const marketRow = (cfg.markets && cfg.markets[row.market]) || {};

  const next = {
    ...row,
    engineSide: row.engineSide || oldSide,
    uncalibratedProjection: raw,
    projection: calibrated,
    proj: calibrated,
    floor: scaleMaybe(row.floor, factor),
    ceiling: scaleMaybe(row.ceiling, factor),
    calibrationApplied: true,
    calibrationVersion: cfg.version || null,
    calibrationFactor: factor,
    calibrationNote: calibrationNote(row.market, cfg),
    marketCalibration: {
      version: cfg.version || null,
      method: cfg.method || MARKET_CALIBRATION.method,
      factor,
      n: marketRow.n != null ? marketRow.n : null,
      source: marketRow.source || (cfg.markets ? 'fit' : 'seed'),
      fittedThrough: cfg.fittedThrough || null,
      beforeDate: cfg.beforeDate || null,
      uncalibratedProjection: raw,
      calibratedProjection: calibrated,
      live: !!live,
    },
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

export function applyMarketCalibrationToRows(rows, cfg = MARKET_CALIBRATION, opts = {}) {
  return (rows || []).map((r) => repriceCalibratedRow(r, cfg, opts));
}

export function applyLiveMarketCalibration(rows, fitted) {
  return applyMarketCalibrationToRows(rows, fitted, { live: true });
}

// Log the fitted factor and raw projection without changing the published
// projection, side, or verdict. Used while live calibration is held off.
export function stampShadowMarketCalibration(rows, fitted) {
  return (rows || []).map((row) => {
    if (!row || row.projection == null) return row;
    const raw = row.uncalibratedProjection != null ? Number(row.uncalibratedProjection) : Number(row.projection);
    const factor = marketFactor(row.market, fitted);
    const marketRow = (fitted && fitted.markets && fitted.markets[row.market]) || {};
    return {
      ...row,
      uncalibratedProjection: raw,
      calibrationFactor: factor,
      calibrationVersion: fitted && fitted.version ? fitted.version : null,
      marketCalibration: {
        version: fitted && fitted.version ? fitted.version : null,
        method: fitted && fitted.method ? fitted.method : MARKET_CALIBRATION.method,
        factor,
        n: marketRow.n != null ? marketRow.n : null,
        source: marketRow.source || 'fit',
        fittedThrough: fitted && fitted.fittedThrough ? fitted.fittedThrough : null,
        beforeDate: fitted && fitted.beforeDate ? fitted.beforeDate : null,
        uncalibratedProjection: raw,
        calibratedProjection: +(raw * factor).toFixed(2),
        live: false,
      },
    };
  });
}

export function knownMarkets() {
  return MARKETS.slice();
}

export default {
  marketFactor,
  applyMarketCalibration,
  repriceCalibratedRow,
  applyMarketCalibrationToRows,
  applyLiveMarketCalibration,
  fitRollingMedianCalibration,
  rawProjectionOf,
  MARKET_CALIBRATION,
};
