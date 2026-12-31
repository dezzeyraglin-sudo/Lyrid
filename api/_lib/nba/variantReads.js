// api/_lib/nba/variantReads.js
//
// Side-by-side reads logged beside the live board:
//   a  uncalibrated baseline
//   b  + injury snapshot redistribution
//   c  + rolling per-market median calibration
//   d  + provisional confidence filter
//
// Users see variant (a) while NBA_LIVE_MARKET_CALIBRATION is off.
// Variant (c) still logs the rolling median calibration in shadow.

import { evaluateSlate, toCandidates } from './nbaBestBets.js';
import { applyAccuracyGuards } from './accuracyGuards.js';
import { withVerdicts } from './propVerdict.js';
import { attachNbaUsageFunnel } from './usageFunnel.js';
import { applyRedistributionToMerged } from './usageRedistribution.js';
import { applyMarketCalibrationToRows } from './marketCalibration.js';
import { applyConfidenceFilterToRows, shadowTagsFor } from './confidenceFilter.js';
import { MARKET_CALIBRATION, NBA_LIVE_MARKET_CALIBRATION } from './nbaMarketCalibration.config.js';
import { gradeTier } from './calibration.js';
import { CONFIGS } from './leagueConfig.js';

export const LIVE_VARIANT = NBA_LIVE_MARKET_CALIBRATION ? 'cal' : 'a';
export const VARIANT_IDS = ['a', 'b', 'c', 'd'];

function rowKey(r) {
  return `${r.playerId != null ? r.playerId : r.player}|${r.market}|${r.side}|${r.line}`;
}

function compactRead(r) {
  if (!r) return null;
  return {
    verdict: r.verdict || null,
    verdictSide: r.verdictSide || r.side || null,
    verdictReason: r.verdictReason || null,
    projection: r.projection != null ? r.projection : null,
    side: r.side || null,
    lean: r.lean || null,
    edge: r.edge != null ? r.edge : null,
    tier: r.tier || null,
    isBet: r.isBet != null ? !!r.isBet : null,
    line: r.line != null ? r.line : null,
    shadowTags: r.shadowTags || shadowTagsFor(r),
    calibrationFactor: r.calibrationFactor != null ? r.calibrationFactor : null,
    injuryRedistribution: r.injuryRedistribution || null,
  };
}

function finishBoard(rows, funnelById) {
  const guarded = (rows || []).map((c) => applyAccuracyGuards(c, { teammatesOut: c.teammatesOut || [], pos: c.pos }));
  return attachNbaUsageFunnel(withVerdicts(guarded), funnelById);
}

function attachMeta(rows, metaById, calibration) {
  return (rows || []).map((c) => {
    const meta = c.playerId != null ? metaById[String(c.playerId)] : null;
    const cg = gradeTier({ market: c.market, side: c.side, regime: meta ? meta.regime : c.regime }, calibration, CONFIGS.NBA);
    const engineIsBet = c.isBet != null ? c.isBet : (c.tier && c.tier !== 'PASS' && c.lean && c.lean !== 'pass');
    const displayTier = engineIsBet ? cg.tier : (cg.demoted ? 'PASS' : (c.tier || 'PASS'));
    return {
      ...c,
      ...(meta ? {
        teammatesOut: meta.teammatesOut,
        pos: meta.pos,
        injuryStatus: c.injuryStatus || meta.injuryStatus || null,
        projMinutes: c.projMinutes ?? meta.projMinutes ?? null,
      } : {}),
      engineTier: c.tier,
      tier: displayTier,
      calibration: cg,
      isBet: !!engineIsBet && !cg.demoted,
      projection: c.projection ?? c.proj ?? null,
    };
  });
}

export function scoreInjuryVariant({
  merged,
  ppIndex,
  snapshot,
  funnelById,
  metaById,
  calibration,
  date,
}) {
  const redistributed = applyRedistributionToMerged(merged, snapshot);
  const redistById = {};
  for (const m of redistributed) {
    if (m && m.id != null) redistById[String(m.id)] = m.injuryRedistribution || null;
  }
  const evaluated = evaluateSlate(redistributed, ppIndex, { league: 'NBA' });
  const candidates = toCandidates(evaluated, { date });
  const minutesById = {};
  for (const m of redistributed) {
    if (m && m.id != null) minutesById[String(m.id)] = m.projMinutes ?? null;
  }
  const attached = attachMeta(candidates, metaById, calibration).map((r) => ({
    ...r,
    injuryRedistribution: r.playerId != null ? redistById[String(r.playerId)] : null,
    projMinutes: r.playerId != null && minutesById[String(r.playerId)] != null
      ? minutesById[String(r.playerId)]
      : r.projMinutes,
  }));
  return finishBoard(attached, funnelById);
}

export function buildVariantReads({
  baselineRows,
  merged,
  ppIndex,
  snapshot,
  funnelById,
  metaById,
  calibration,
  date,
  marketCfg = MARKET_CALIBRATION,
} = {}) {
  const variantB = scoreInjuryVariant({
    merged, ppIndex, snapshot, funnelById, metaById, calibration, date,
  });
  const variantC = applyMarketCalibrationToRows(variantB, marketCfg);
  const variantCVerdicts = withVerdicts(variantC.map((r) => applyAccuracyGuards(r, { teammatesOut: r.teammatesOut || [], pos: r.pos })));
  const variantD = applyConfidenceFilterToRows(variantCVerdicts);

  const index = (rows) => {
    const map = {};
    for (const r of rows || []) {
      map[`${r.playerId != null ? r.playerId : r.player}|${r.market}`] = r;
    }
    return map;
  };
  const bBy = index(variantB);
  const cBy = index(variantCVerdicts);
  const dBy = index(variantD);

  return (baselineRows || []).map((row) => {
    const key = `${row.playerId != null ? row.playerId : row.player}|${row.market}`;
    const a = compactRead({ ...row, shadowTags: shadowTagsFor(row) });
    const b = compactRead(bBy[key] || row);
    const c = compactRead(cBy[key] || bBy[key] || row);
    const d = compactRead(dBy[key] || cBy[key] || row);
    return {
      ...row,
      liveVariant: LIVE_VARIANT,
      shadowTags: shadowTagsFor(row),
      variants: { a, b, c, d },
    };
  });
}

export function variantComparisonKey(row) {
  return rowKey(row);
}

export default { buildVariantReads, LIVE_VARIANT, VARIANT_IDS, scoreInjuryVariant };
