// api/_lib/nba/nbaMarketCalibration.config.js
//
// Versioned per-market projection calibration. Factors are multiplicative
// (calibrated = raw_projection * factor), never a flat subtraction.
//
// Live method (2026-12-31.2): rolling-origin per-market MEDIAN calibration
//   k_m = median(actual / raw_projection)
// fit only on graded rows with date strictly before the slate. Expanding
// window, matching the Dec 31 chronological backtest. Thin markets fall
// back to the pooled median, then to the Dec 30 frozen seed factors.
//
// Phase 1 (2026-12-31.1) mean-ratio factors stay exported for audit of
// historical variant (c) reads. They are no longer the live board.

export const MARKET_CALIBRATION_VERSION = '2026-12-31.2';
export const PHASE1_CALIBRATION_VERSION = '2026-12-31.1';

// Single live gate. Default off: published projections and verdicts stay on
// the pre-#46 uncalibrated board (liveVariant=a). Rolling factors, variant
// reads, shadow tracks, and the report script keep running. Re-enable only
// after logged-side grading is preserved and the minutes model is refit, so
// Lyrid does not correct the same minutes bias twice.
export const NBA_LIVE_MARKET_CALIBRATION = false;

export const CALIBRATION_MARKETS = [
  'points', 'rebounds', 'assists', 'pts_rebs', 'pts_asts', 'rebs_asts', 'pra',
];

// Chronological OOS factors frozen after the 2026-12-30 slate
// (k_m fit on dates < 2026-12-31). Used only when live history is too thin.
export const SEED_MEDIAN_FACTORS = {
  assists: 0.8621,
  points: 0.8889,
  rebounds: 0.8094,
  pts_rebs: 0.8908,
  pts_asts: 0.8936,
  rebs_asts: 0.8696,
  pra: 0.8937,
};

export const SEED_POOLED_FACTOR = 0.8811;

export const MARKET_CALIBRATION = {
  version: MARKET_CALIBRATION_VERSION,
  live: NBA_LIVE_MARKET_CALIBRATION,
  method: 'rolling per-market median(actual / raw_projection), multiplicative, prior dates only',
  window: 'expanding',
  minSample: 40,
  minPooledSample: 80,
  minFactor: 0.70,
  maxFactor: 1.08,
  seedFactors: SEED_MEDIAN_FACTORS,
  seedPooled: SEED_POOLED_FACTOR,
  source: 'nba_prop_log graded rows with actual + raw projection; locked pre-tip grade when present',
};

// In-sample Phase 1 fit kept for historical comparison only.
export const PHASE1_MARKET_CALIBRATION = {
  version: PHASE1_CALIBRATION_VERSION,
  fittedThrough: '2026-12-29',
  source: 'nba_prop_log graded win/loss rows with actual and projection',
  method: 'per-market multiplicative factor, shrunk by n/(n+150), capped to [0.92, 1.02]',
  shrinkK: 150,
  minFactor: 0.92,
  maxFactor: 1.02,
  markets: {
    points:    { n: 875, rawFactor: 0.9053, signedError: 1.419, mae: 5.343, pctAbove: 38.6, factor: 0.9200 },
    rebounds:  { n: 591, rawFactor: 0.8921, signedError: 0.644, mae: 2.352, pctAbove: 36.4, factor: 0.9200 },
    assists:   { n: 307, rawFactor: 0.9320, signedError: 0.328, mae: 1.924, pctAbove: 41.7, factor: 0.9543 },
    pts_rebs:  { n: 878, rawFactor: 0.9124, signedError: 1.781, mae: 6.437, pctAbove: 39.2, factor: 0.9252 },
    pts_asts:  { n: 798, rawFactor: 0.9230, signedError: 1.487, mae: 6.067, pctAbove: 39.1, factor: 0.9352 },
    rebs_asts: { n: 663, rawFactor: 0.9099, signedError: 0.866, mae: 3.122, pctAbove: 37.7, factor: 0.9265 },
    pra:       { n: 871, rawFactor: 0.9173, signedError: 1.949, mae: 7.015, pctAbove: 38.0, factor: 0.9295 },
  },
};

export default MARKET_CALIBRATION;
