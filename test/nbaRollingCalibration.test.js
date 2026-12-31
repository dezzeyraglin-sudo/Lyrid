/**
 * Rolling median calibration, suspicious-edge holds, shadow tracks, and
 * same-prop market-relative evaluation.
 * Run with: node test/nbaRollingCalibration.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fitRollingMedianCalibration,
  applyLiveMarketCalibration,
  rawProjectionOf,
  median,
  lockedGradeOf,
  eligibleCalibrationRow,
} from '../api/_lib/nba/marketCalibration.js';
import { MARKET_CALIBRATION, NBA_LIVE_MARKET_CALIBRATION } from '../api/_lib/nba/nbaMarketCalibration.config.js';
import { stampShadowMarketCalibration } from '../api/_lib/nba/marketCalibration.js';
import {
  fitSuspiciousEdgeThresholds,
  applySuspiciousEdgeCheck,
  SUSPICIOUS_EDGE_REASON,
} from '../api/_lib/nba/suspiciousEdge.js';
import {
  attachAvoidBoardShadowTags,
  highEdgeOverShadowTags,
} from '../api/_lib/nba/avoidBoardShadow.js';
import {
  forecastAccuracy,
  comparePairedStrategies,
  compareHighEdgeOvers,
  last10Median,
} from '../api/_lib/nba/marketRelativeEval.js';
import { nukeBlockReason } from '../api/_lib/nba/nukeTier.js';
import { LIVE_VARIANT } from '../api/_lib/nba/variantReads.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

function histRow(o) {
  return {
    date: o.date,
    game_id: o.game_id || o.date,
    player_id: o.player_id || '1',
    market: o.market || 'points',
    projection: o.projection,
    actual: o.actual,
    line: o.line ?? 20.5,
    locked_line: o.line ?? 20.5,
    result: 'win',
    locked_result: 'win',
    ...o,
  };
}

function biasedHistory() {
  const rows = [];
  // 50 prior points props: actual is ~85% of projection, so raw is high-biased.
  for (let i = 0; i < 50; i++) {
    const proj = 20 + (i % 5);
    rows.push(histRow({
      date: i < 25 ? '2026-12-20' : '2026-12-21',
      game_id: `g${i}`,
      player_id: String(i),
      market: 'points',
      projection: proj,
      actual: +(proj * 0.85).toFixed(2),
      line: 18.5,
    }));
  }
  for (let i = 0; i < 50; i++) {
    const proj = 8 + (i % 3);
    rows.push(histRow({
      date: i < 25 ? '2026-12-20' : '2026-12-21',
      game_id: `r${i}`,
      player_id: String(100 + i),
      market: 'rebounds',
      projection: proj,
      actual: +(proj * 0.80).toFixed(2),
      line: 7.5,
    }));
  }
  return rows;
}

await test('rolling median fit uses only dates strictly before the slate', () => {
  const history = [
    ...biasedHistory(),
    histRow({ date: '2026-12-22', player_id: '999', projection: 10, actual: 10, market: 'points' }),
  ];
  const fitted = fitRollingMedianCalibration(history, { beforeDate: '2026-12-22' });
  assert.equal(fitted.version, '2026-12-31.2');
  assert.ok(fitted.fittedThrough < '2026-12-22');
  assert.equal(fitted.markets.points.source, 'market');
  assert.ok(Math.abs(fitted.markets.points.factor - 0.85) < 0.02);
  assert.ok(Math.abs(fitted.markets.rebounds.factor - 0.80) < 0.03);
  const leaked = fitRollingMedianCalibration(history, { beforeDate: '2026-12-23' });
  assert.ok(leaked.trainN > fitted.trainN);
});

await test('thin markets fall back to the pooled median, then seed factors', () => {
  const thin = [
    histRow({ date: '2026-12-20', market: 'assists', projection: 6, actual: 5, player_id: 'a1' }),
  ];
  const pooledHist = biasedHistory();
  const pooled = fitRollingMedianCalibration([...pooledHist, ...thin], { beforeDate: '2026-12-22' });
  assert.equal(pooled.markets.assists.source, 'pooled');
  const seed = fitRollingMedianCalibration(thin, { beforeDate: '2026-12-22' });
  assert.equal(seed.markets.assists.source, 'seed');
  assert.equal(seed.markets.points.source, 'seed');
  assert.equal(MARKET_CALIBRATION.minSample, 40);
});

await test('live calibration is multiplicative and logs the factor plus raw projection', () => {
  const fitted = fitRollingMedianCalibration(biasedHistory(), { beforeDate: '2026-12-22' });
  const [row] = applyLiveMarketCalibration([{
    market: 'points', projection: 20, line: 18.5, side: 'over', lean: 'over',
    edge: 0.16, isBet: true, tier: 'STRONG', floor: 14, ceiling: 26,
  }], fitted);
  assert.equal(row.uncalibratedProjection, 20);
  assert.ok(row.projection < 20);
  assert.equal(row.calibrationApplied, true);
  assert.ok(row.marketCalibration.factor < 1);
  assert.equal(row.marketCalibration.uncalibratedProjection, 20);
  assert.notEqual(20 - row.projection, 5 - applyLiveMarketCalibration([{
    market: 'rebounds', projection: 5, line: 4.5, side: 'over', edge: 0.1,
  }], fitted)[0].projection);
  const logged = P.toLogRow({
    pickId: 'x', date: '2026-12-22', market: 'points', side: row.side, line: 18.5,
    projection: row.projection, calibration: { demoted: false },
    calibrationFactor: row.calibrationFactor, calibrationVersion: row.calibrationVersion,
    marketCalibration: row.marketCalibration, uncalibratedProjection: row.uncalibratedProjection,
    engineSide: 'over',
  });
  assert.equal(logged.analysis_context.calibration.factor, row.calibrationFactor);
  assert.equal(logged.analysis_context.marketCalibration.uncalibratedProjection, 20);
  assert.equal(rawProjectionOf(logged), 20);
});

await test('pick_id keeps the engine side after a calibration flip', () => {
  const picks = P.slateLogPicks([{
    player: 'A', playerId: '9', market: 'points', side: 'under', engineSide: 'over',
    line: 20.5, projection: 19.2,
  }], '2026-12-22');
  assert.equal(picks[0].pickId, '2026-12-22|9|points|over');
  assert.equal(picks[0].side, 'under');
});

await test('live calibration flag defaults off and shadow stamp does not change the published projection', () => {
  assert.equal(NBA_LIVE_MARKET_CALIBRATION, false);
  assert.equal(MARKET_CALIBRATION.live, false);
  const fitted = fitRollingMedianCalibration(biasedHistory(), { beforeDate: '2026-12-22' });
  const [row] = stampShadowMarketCalibration([{
    market: 'points', projection: 20, line: 18.5, side: 'over', verdict: 'TAKE', isBet: true,
  }], fitted);
  assert.equal(row.projection, 20);
  assert.equal(row.side, 'over');
  assert.equal(row.verdict, 'TAKE');
  assert.ok(row.marketCalibration.factor < 1);
  assert.ok(row.marketCalibration.calibratedProjection < 20);
  assert.equal(row.marketCalibration.live, false);
});

await test('suspicious edge drops TAKE and NUKE and records the recheck reason', () => {
  const history = biasedHistory().map((r, i) => ({
    ...r,
    line: 18.5,
    locked_line: 18.5,
    projection: r.projection,
    actual: r.actual,
  }));
  const fitted = fitRollingMedianCalibration(history, { beforeDate: '2026-12-22' });
  const thresholds = fitSuspiciousEdgeThresholds(history, { beforeDate: '2026-12-22', fitted });
  assert.ok(thresholds.markets.points.threshold > 0);
  const flagged = applySuspiciousEdgeCheck({
    market: 'points', projection: 30, line: 18.5, verdict: 'TAKE', isBet: true,
    nuke: true, verdictReason: 'Best bet on the board', shadowTags: [],
  }, { markets: { points: { threshold: 0.20, source: 'market' } }, percentile: 95 });
  assert.equal(flagged.dataQualityFlag, true);
  assert.equal(flagged.verdict, 'AVOID');
  assert.equal(flagged.isBet, false);
  assert.equal(flagged.nuke, false);
  assert.equal(flagged.verdictReason, SUSPICIOUS_EDGE_REASON);
  assert.ok(flagged.shadowTags.includes('suspicious_edge'));
  assert.equal(nukeBlockReason({
    verdict: 'TAKE', isBet: true, dataQualityFlag: true, market: 'points', verdictSide: 'under',
  }), 'suspicious_edge');

  const shadowOnly = applySuspiciousEdgeCheck({
    market: 'points', projection: 20, line: 18.5, verdict: 'TAKE', isBet: true,
    nuke: true, verdictReason: 'Best bet on the board', shadowTags: [],
    marketCalibration: { calibratedProjection: 30 },
  }, { markets: { points: { threshold: 0.20, source: 'market' } }, percentile: 95 }, { demote: false });
  assert.equal(shadowOnly.suspiciousEdge.flagged, true);
  assert.equal(shadowOnly.suspiciousEdge.shadowOnly, true);
  assert.equal(shadowOnly.dataQualityFlag, false);
  assert.equal(shadowOnly.verdict, 'TAKE');
  assert.equal(shadowOnly.isBet, true);
  assert.equal(shadowOnly.nuke, true);
  assert.ok(shadowOnly.shadowTags.includes('suspicious_edge'));
});

await test('shadow tags cover the four AVOID segments and high-edge overs without changing verdicts', () => {
  const low = attachAvoidBoardShadowTags({
    side: 'under', verdictSide: 'under', verdict: 'AVOID', isBet: false,
    usgPct: 12, market: 'points', pos: 'G', projection: 16, line: 18.5, shadowTags: [],
  });
  assert.ok(low.shadowTags.includes('shadow_low_usage_under'));
  assert.equal(low.verdict, 'AVOID');

  const reb = attachAvoidBoardShadowTags({
    side: 'under', verdictSide: 'under', verdict: 'LEAN', market: 'rebounds',
    pos: 'C', projection: 6, line: 7.5, usgPct: 22, shadowTags: [],
  });
  assert.ok(reb.shadowTags.includes('shadow_rebounds_under'));

  const fwd = attachAvoidBoardShadowTags({
    side: 'under', verdictSide: 'under', verdict: 'AVOID', market: 'points',
    pos: 'F', projection: 16, line: 18.5, usgPct: 20, shadowTags: [],
  });
  assert.ok(fwd.shadowTags.includes('shadow_forwards_under'));

  const unflagged = attachAvoidBoardShadowTags({
    side: 'under', verdictSide: 'under', verdict: 'AVOID', market: 'pra',
    pos: 'G', projection: 32, line: 38.5, usgPct: 22, usageFunnel: { funnelActive: false },
    shadowTags: [],
  });
  assert.ok(unflagged.shadowTags.includes('shadow_unflagged_under_15_20'));

  const over = attachAvoidBoardShadowTags({
    side: 'over', verdictSide: 'over', verdict: 'TAKE', isBet: true, nuke: false,
    market: 'points', pos: 'G', projection: 24, line: 20, usgPct: 28, shadowTags: [],
  });
  assert.deepEqual(highEdgeOverShadowTags(over), ['shadow_high_edge_over']);
  assert.ok(over.shadowTags.includes('shadow_high_edge_over'));
  assert.equal(over.verdict, 'TAKE');
  assert.equal(over.isBet, true);
});

await test('headline forecast report scores MAE and median calibration vs the line by market', () => {
  const rows = [
    { market: 'points', game_id: 'g1', actual: 22, line: 20.5, calibratedProjection: 21, rawProjection: 24, l10Median: 21.5 },
    { market: 'points', game_id: 'g1', actual: 18, line: 19.5, calibratedProjection: 19, rawProjection: 22, l10Median: 18 },
    { market: 'rebounds', game_id: 'g2', actual: 8, line: 7.5, calibratedProjection: 7.8, rawProjection: 9, l10Median: 8 },
    { market: 'rebounds', game_id: 'g2', actual: 6, line: 7.5, calibratedProjection: 7.2, rawProjection: 8, l10Median: 6.5 },
  ];
  const report = forecastAccuracy(rows, { draws: 50, seed: 2 });
  assert.equal(report.n, 4);
  assert.ok(report.calibratedLyrid.mae < report.rawLyrid.mae);
  assert.ok(report.markets.points.calibratedLyrid.mae != null);
  assert.ok(report.markets.rebounds.marketLine.mae != null);
  assert.ok(report.calibratedLyrid.pctActualAbove != null);
  assert.ok(report.maeVsLine.diff != null);
});

await test('secondary paired comparison uses identical props and clustered CIs', () => {
  const rows = [];
  for (let g = 0; g < 8; g++) {
    rows.push({
      market: 'points', game_id: `g${g}`, actual: g % 2 === 0 ? 22 : 18,
      line: 20.5, calibratedProjection: g % 2 === 0 ? 23 : 18, rawProjection: 24,
      l10Median: 20,
    });
  }
  const paired = comparePairedStrategies(rows, { draws: 80, seed: 3 });
  assert.equal(paired.n, 8);
  assert.ok(paired.paired.lyridMinusBlindUnder.lo != null);
  assert.ok(paired.strategies.blindUnder.n === paired.strategies.calibratedLyrid.n);
});

await test('high-edge over track is scored against blind under and blind over on the same props', () => {
  const rows = [
    { market: 'points', game_id: 'g1', actual: 24, line: 20, calibratedProjection: 24, rawProjection: 26 },
    { market: 'points', game_id: 'g2', actual: 18, line: 20, calibratedProjection: 24, rawProjection: 26 },
    { market: 'points', game_id: 'g3', actual: 21, line: 20, calibratedProjection: 21, rawProjection: 22 },
  ];
  const track = compareHighEdgeOvers(rows, { draws: 40, seed: 4 });
  assert.equal(track.n, 2);
  assert.equal(track.strategies.highEdgeOver.n, track.strategies.blindUnder.n);
  assert.equal(track.strategies.highEdgeOver.n, track.strategies.blindOver.n);
  assert.ok(track.paired.trackMinusBlindUnder.games >= 1);
  assert.equal(track.paired.trackMinusBlindOver.diff, 0);
});

await test('L10 median ignores the current game and later dates', () => {
  const log = [
    { eventId: 'now', date: '2026-12-22', pts: 40, reb: 1, ast: 1 },
    { eventId: 'a', date: '2026-12-21', pts: 10, reb: 1, ast: 1 },
    { eventId: 'b', date: '2026-12-20', pts: 20, reb: 1, ast: 1 },
    { eventId: 'c', date: '2026-12-19', pts: 30, reb: 1, ast: 1 },
    { eventId: 'later', date: '2026-12-23', pts: 50, reb: 1, ast: 1 },
  ];
  assert.equal(last10Median(log, { gameId: 'now', beforeDate: '2026-12-22', market: 'points' }), 20);
});

await test('analyze, rescan, and report scripts stay wired; reports never select *', () => {
  assert.equal(LIVE_VARIANT, 'a');
  const analyze = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(analyze, /NBA_LIVE_MARKET_CALIBRATION/);
  assert.match(analyze, /fitRollingMedianCalibration/);
  assert.match(analyze, /stampShadowMarketCalibration/);
  assert.match(analyze, /readProjectionCalibrationHistory/);
  assert.match(analyze, /applySuspiciousEdgeCheckToRows/);
  assert.match(analyze, /attachAvoidBoardShadowTagsToRows/);
  const rescan = fs.readFileSync(path.join(__dirname, '../api/cron/nba-rescan.js'), 'utf8');
  assert.match(rescan, /buildServerDigest/);
  for (const f of ['scripts/nba-phase1-report.mjs', 'scripts/nba-market-relative-report.mjs']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.doesNotMatch(src, /nba_prop_log\?select=\*/);
    assert.match(src, /select=/);
    assert.match(src, /locked_line|lockedLineOf/);
  }
  const report = fs.readFileSync(path.join(__dirname, '../scripts/nba-market-relative-report.mjs'), 'utf8');
  assert.match(report, /Headline metric: forecast MAE/);
  assert.match(report, /shadow_high_edge_over/);
  assert.match(report, /blind under/);
});

await test('median helper averages the two central values on even samples', () => {
  assert.equal(median([0.8, 0.9, 1.0, 1.1]), 0.95);
});

await test('locked grading and k_m eligibility use the logged side, not verdict_side', () => {
  const avoidOver = {
    side: 'over',
    line: 20.5,
    locked_line: 20.5,
    verdict: 'AVOID',
    verdict_side: 'under',
    locked_verdict_side: 'under',
    actual: 24,
    projection: 22,
    market: 'points',
    date: '2026-12-30',
    player_id: 'fade',
    game_id: 'g-fade',
  };
  assert.equal(P.lockedGradeSide(avoidOver), 'over');
  assert.equal(P.gradeLoggedPick(avoidOver, 24).locked_result, 'win');
  assert.equal(lockedGradeOf(avoidOver), 'win');
  assert.equal(eligibleCalibrationRow(avoidOver, { beforeDate: '2026-12-31' }), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
