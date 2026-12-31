// api/_lib/nba/nbaMarketCalibration.config.js
//
// Versioned per-market projection calibration. Factors are multiplicative
// (calibrated = projection * factor), never a flat subtraction.
//
// Fit: graded nba_prop_log rows with actual + projection, dates through
// 2026-12-29 (lyrid-prod, read-only). rawFactor = sum(actual) / sum(projection).
// Each market's applied factor shrinks the raw miss toward 1.0 by sample size
// and is capped so no market moves more than 8% down or 2% up.
//
//   shrink = n / (n + 150)
//   unclipped = 1 + shrink * (rawFactor - 1)
//   factor = clamp(unclipped, 0.92, 1.02)
//
// Live board stays on the uncalibrated baseline. Variant (c) applies these
// factors so the next two weeks of unseen games can prove the adjustment.

export const MARKET_CALIBRATION_VERSION = '2026-12-31.1';

export const MARKET_CALIBRATION = {
  version: MARKET_CALIBRATION_VERSION,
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
