/**
 * NBA phase-1 engine: injury snapshot consistency, usage redistribution,
 * per-market calibration, variant reads, and the provisional confidence filter.
 * Run with: node test/nbaPhase1Engine.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInjurySnapshot, teammatesOutFromSnapshot, teammatesOutCountFromSnapshot } from '../api/_lib/nba/injurySnapshot.js';
import { redistributePlayer, applyRedistributionToMerged } from '../api/_lib/nba/usageRedistribution.js';
import { applyMarketCalibration, marketFactor, repriceCalibratedRow } from '../api/_lib/nba/marketCalibration.js';
import { MARKET_CALIBRATION, PHASE1_MARKET_CALIBRATION } from '../api/_lib/nba/nbaMarketCalibration.config.js';
import { measureProjectionAccuracy } from '../api/_lib/nba/projectionAccuracy.js';
import { applyConfidenceFilter, shadowTagsFor } from '../api/_lib/nba/confidenceFilter.js';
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

const rosterIndex = {
  byId: {
    '1': { id: '1', name: 'Austin Reaves', team: 'LAL', pos: 'G' },
    '2': { id: '2', name: 'Luka Doncic', team: 'LAL', pos: 'G' },
    '3': { id: '3', name: 'Cameron Carr', team: 'LAL', pos: 'F' },
    '4': { id: '4', name: 'LeBron James', team: 'LAL', pos: 'F' },
    '5': { id: '5', name: 'Opponent Star', team: 'BOS', pos: 'G' },
  },
};

const injuryIdx = {
  '2': { status: 'Out', available: false, name: 'Luka Doncic' },
  '3': { status: 'Out', available: false, name: 'Cameron Carr' },
};

const schedule = [{ eventId: '401', date: '2026-12-27T00:00:00Z', home: { abbr: 'LAL' }, away: { abbr: 'BOS' } }];

await test('one snapshot gives every LAL market the same teammate-out list', () => {
  const snap = buildInjurySnapshot({
    date: '2026-12-27', injuryIdx, rosterIndex, schedule, capturedAt: '2026-12-27T20:00:00.000Z',
  });
  assert.equal(snap.games['401'].unavailable.length, 2);
  const pts = teammatesOutFromSnapshot(snap, 'LAL', '1');
  const pra = teammatesOutFromSnapshot(snap, 'LAL', '1');
  assert.deepEqual(pts, pra);
  assert.deepEqual(pts.map((t) => t.name).sort(), ['Cameron Carr', 'Luka Doncic']);
  assert.equal(teammatesOutCountFromSnapshot(snap, 'LAL'), 2);
  assert.ok(snap.id.startsWith('nba-inj-2026-12-27-'));
  assert.equal(snap.capturedAt, '2026-12-27T20:00:00.000Z');
});

await test('snapshot id is stable for the same unavailable set', () => {
  const a = buildInjurySnapshot({ date: '2026-12-27', injuryIdx, rosterIndex, schedule, capturedAt: 't1' });
  const b = buildInjurySnapshot({ date: '2026-12-27', injuryIdx, rosterIndex, schedule, capturedAt: 't2' });
  assert.equal(a.id, b.id);
});

await test('redistribution raises minutes, usage, shots, assists, and rebounds when teammates sit', () => {
  const snap = buildInjurySnapshot({
    date: '2026-12-27', injuryIdx, rosterIndex, schedule, capturedAt: '2026-12-27T20:00:00.000Z',
  });
  const reaves = {
    id: '1', name: 'Austin Reaves', currentTeam: 'LAL', pos: 'G',
    seasonMpg: 32, usgPct: 24, projMinutes: 33.1,
    drivers: { usgPct: 24, astPct: 22, trbPct: 6 },
    shotProfile: {
      twoPaPerMin: 0.30, threePaPerMin: 0.18, ftaPerMin: 0.12,
      rebPerMin: 0.12, astPerMin: 0.16, insufficient: false,
    },
  };
  const luka = { id: '2', currentTeam: 'LAL', pos: 'G', seasonMpg: 35, usgPct: 34, drivers: { astPct: 38, trbPct: 11 } };
  const carr = { id: '3', currentTeam: 'LAL', pos: 'F', seasonMpg: 18, usgPct: 14, drivers: { astPct: 8, trbPct: 10 } };
  const redist = redistributePlayer(reaves, snap, { slatePlayers: [reaves, luka, carr] });
  assert.equal(redist.applied, true);
  assert.ok(redist.minutesBump > 0 && redist.minutesBump <= 3.5);
  assert.ok(redist.usageBump > 0 && redist.usageBump <= 3.0);
  assert.ok(redist.projMinutes > reaves.projMinutes);
  assert.ok(redist.shotScale > 1 && redist.shotScale <= 1.12);
  assert.ok(redist.astScale >= redist.shotScale);
  assert.ok(redist.shotProfile.twoPaPerMin > reaves.shotProfile.twoPaPerMin);
  assert.ok(redist.shotProfile.astPerMin > reaves.shotProfile.astPerMin);
});

await test('high-usage starters still inherit usage; the 28% funnel ceiling is not reused', () => {
  const snap = buildInjurySnapshot({
    date: '2026-12-27',
    injuryIdx: { '10': { status: 'Out', available: false, name: 'Joel Embiid' } },
    rosterIndex: {
      byId: {
        '9': { id: '9', name: 'Tyrese Maxey', team: 'PHI', pos: 'G' },
        '10': { id: '10', name: 'Joel Embiid', team: 'PHI', pos: 'C' },
      },
    },
    schedule: [{ eventId: '402', home: { abbr: 'PHI' }, away: { abbr: 'NYK' } }],
    capturedAt: '2026-12-27T21:00:00.000Z',
  });
  const maxey = {
    id: '9', currentTeam: 'PHI', pos: 'G', seasonMpg: 37, usgPct: 29.4, projMinutes: 37,
    drivers: { usgPct: 29.4, astPct: 30, trbPct: 5 },
    shotProfile: { twoPaPerMin: 0.4, threePaPerMin: 0.2, ftaPerMin: 0.15, rebPerMin: 0.1, astPerMin: 0.18, insufficient: false },
  };
  const embiid = { id: '10', currentTeam: 'PHI', pos: 'C', seasonMpg: 33, usgPct: 32, drivers: { astPct: 18, trbPct: 16 } };
  const redist = redistributePlayer(maxey, snap, { slatePlayers: [maxey, embiid] });
  assert.equal(redist.applied, true);
  assert.ok(redist.usageBump > 0);
});

await test('calibration is per market and multiplicative, not a flat subtraction', () => {
  assert.equal(marketFactor('assists', PHASE1_MARKET_CALIBRATION), 0.9543);
  assert.equal(marketFactor('points', PHASE1_MARKET_CALIBRATION), 0.92);
  assert.notEqual(marketFactor('assists'), marketFactor('points'));
  assert.equal(applyMarketCalibration(20, 'points', PHASE1_MARKET_CALIBRATION), 18.4);
  assert.equal(applyMarketCalibration(5, 'assists', PHASE1_MARKET_CALIBRATION), 4.77);
  assert.notEqual(20 - applyMarketCalibration(20, 'points'), 5 - applyMarketCalibration(5, 'assists'));
  assert.equal(MARKET_CALIBRATION.version, '2026-12-31.2');
  assert.equal(PHASE1_MARKET_CALIBRATION.version, '2026-12-31.1');
});

await test('calibrated row never becomes a TAKE and can flip off a crossed line', () => {
  const row = repriceCalibratedRow({
    market: 'points', projection: 22, line: 20.5, side: 'over', lean: 'over',
    edge: 0.16, isBet: true, tier: 'STRONG', verdict: 'TAKE',
  });
  assert.ok(row.projection < 22);
  assert.equal(row.calibrationApplied, true);
  const flipped = repriceCalibratedRow({
    market: 'points', projection: 21.0, line: 20.5, side: 'over', lean: 'over',
    edge: 0.12, isBet: true, tier: 'STRONG', verdict: 'TAKE',
  });
  assert.equal(flipped.side, 'under');
  assert.equal(flipped.isBet, false);
});

await test('projection accuracy reports % above, signed error, MAE, and unique players/games', () => {
  const report = measureProjectionAccuracy([
    { market: 'points', side: 'over', projection: 20, actual: 18, result: 'win', player_id: '1', game_id: 'g1' },
    { market: 'points', side: 'under', projection: 16, actual: 19, result: 'loss', player_id: '1', game_id: 'g1' },
    { market: 'rebounds', side: 'under', projection: 8, actual: 7, result: 'win', player_id: '2', game_id: 'g2' },
  ]);
  assert.equal(report.overall.n, 3);
  assert.equal(report.overall.players, 2);
  assert.equal(report.overall.games, 2);
  assert.equal(report.markets.points.overall.pctActualAbove, 50);
  assert.ok(report.markets.points.overall.mae > 0);
});

await test('confidence filter suppresses flagged guard unders and never promotes to TAKE', () => {
  const filtered = applyConfidenceFilter({
    pos: 'G', side: 'under', verdictSide: 'under', verdict: 'LEAN', isBet: false, tier: 'LEAN',
    usageFunnel: { funnelActive: true }, market: 'pts_rebs', edge: 0.1,
  });
  assert.equal(filtered.verdict, 'AVOID');
  assert.equal(filtered.confidenceFilter.reason, 'flagged_guard_under');

  const forward = applyConfidenceFilter({
    pos: 'F', side: 'under', verdictSide: 'under', verdict: 'AVOID', isBet: false,
    usageFunnel: { funnelActive: true }, market: 'points', edge: 0.1,
  });
  assert.equal(forward.verdict, 'AVOID');
  assert.ok(forward.shadowTags.includes('shadow_forward_under'));

  const promoted = applyConfidenceFilter({
    pos: 'C', side: 'over', verdict: 'LEAN', isBet: false,
    usageFunnel: { funnelActive: true }, market: 'rebounds', edge: 0.12,
  });
  assert.notEqual(promoted.verdict, 'TAKE');
  assert.ok(shadowTagsFor(promoted).includes('shadow_center'));
  assert.ok(shadowTagsFor({
    pos: 'G', side: 'over', usageFunnel: { funnelActive: true }, edge: 0.12, market: 'points',
  }).includes('shadow_moderate_edge_flagged_over'));
});

await test('prop log stores snapshot id and variant reads, including AVOID rows', () => {
  const row = P.toLogRow({
    pickId: '2026-12-27|1|pts_rebs|under', date: '2026-12-27', gameId: '401',
    player: 'Austin Reaves', playerId: 1, market: 'pts_rebs', side: 'under',
    line: 32.5, projection: 30.7, verdict: 'AVOID', verdictSide: 'under',
    injurySnapshotId: 'nba-inj-2026-12-27-abc', injurySnapshotAt: '2026-12-27T20:00:00.000Z',
    liveVariant: 'a',
    variants: {
      a: { verdict: 'TAKE', projection: 30.7 },
      b: { verdict: 'AVOID', projection: 33.1 },
      c: { verdict: 'AVOID', projection: 30.6 },
      d: { verdict: 'AVOID', projection: 30.6 },
    },
    shadowTags: [],
  });
  assert.equal(row.injury_snapshot_id, 'nba-inj-2026-12-27-abc');
  assert.equal(row.variant_reads.b.verdict, 'AVOID');
  assert.equal(row.analysis_context.injurySnapshot.id, 'nba-inj-2026-12-27-abc');
  assert.equal(row.analysis_context.variants.a.verdict, 'TAKE');
  assert.equal(row.live_variant, 'a');
});

await test('live board default is uncalibrated variant a and analyze.js still uses one slate injury snapshot', () => {
  assert.equal(LIVE_VARIANT, 'a');
  const src = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(src, /buildInjurySnapshot/);
  assert.match(src, /buildVariantReads/);
  assert.match(src, /applyLiveMarketCalibration/);
  assert.match(src, /applySuspiciousEdgeCheckToRows/);
  assert.match(src, /applyMaxeyRule/);
  assert.match(src, /applyNukeTier/);
  assert.match(src, /applyFunnelPromotions/);
  assert.match(src, /applyScratchRiskCap/);
  assert.match(src, /teammatesOut: teammatesOutFor/);
  assert.match(src, /injurySnapshot/);
  const rescan = fs.readFileSync(path.join(__dirname, '../api/cron/nba-rescan.js'), 'utf8');
  assert.match(rescan, /buildServerDigest/);
  const grade = fs.readFileSync(path.join(__dirname, '../api/cron/nba-grade.js'), 'utf8');
  assert.match(grade, /gradeSettled/);
});

await test('applyRedistributionToMerged leaves uninvolved players unchanged', () => {
  const snap = buildInjurySnapshot({
    date: '2026-12-27', injuryIdx: {}, rosterIndex, schedule, capturedAt: 't',
  });
  const merged = applyRedistributionToMerged([{
    id: '1', currentTeam: 'LAL', pos: 'G', projMinutes: 33, seasonMpg: 32, usgPct: 24,
    shotProfile: { twoPaPerMin: 0.3, threePaPerMin: 0.2, ftaPerMin: 0.1, rebPerMin: 0.1, astPerMin: 0.15, insufficient: false },
  }], snap);
  assert.equal(merged[0].projMinutes, 33);
  assert.equal(merged[0].injuryRedistribution.applied, false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
