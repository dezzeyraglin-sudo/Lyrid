/**
 * Shadow-mode NBA per-minute production model: shrinkage, leakage guards,
 * minutes × opportunity × conversion composition, combo convolution, and
 * prop-log fields. Live projections and verdicts stay unchanged.
 * Run with: node test/nbaShadowPerMinute.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  shrinkRate,
  componentRates,
  playedPriorGames,
  projectShadowPerMinute,
  attachShadowPerMinuteToSlate,
  compactPerMinuteShadow,
  forecastCombo,
  forecastComponent,
  SHADOW_PER_MINUTE_VERSION,
} from '../api/_lib/nba/shadowPerMinuteModel.js';
import { projectShadowMinutes, attachShadowMinutesToSlate } from '../api/_lib/nba/shadowMinutesModel.js';
import { NBA_LIVE_MARKET_CALIBRATION } from '../api/_lib/nba/nbaMarketCalibration.config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

const tipoff = '2026-12-26T23:00:00Z';

function logFrom(n, extras = {}) {
  const t0 = Date.parse('2026-12-25T00:00:00Z');
  return Array.from({ length: n }, (_, i) => ({
    eventId: `g${i}`,
    date: new Date(t0 - i * 2 * 86400000).toISOString(),
    min: extras.min ?? 30,
    pts: extras.pts ?? 18,
    reb: extras.reb ?? 6,
    ast: extras.ast ?? 4,
    fga: extras.fga ?? 14,
    fg3a: extras.fg3a ?? 5,
    fta: extras.fta ?? 4,
    fgm: extras.fgm ?? 7,
    tov: extras.tov ?? 2,
    oreb: extras.oreb ?? 1,
    dreb: extras.dreb ?? 5,
    starter: true,
  }));
}

await test('empirical-Bayes shrinkage pulls small samples toward the prior', () => {
  const prior = 0.50;
  const observed = 0.80;
  const small = shrinkRate(observed, 16, prior, 96);
  const large = shrinkRate(observed, 480, prior, 96);
  assert.ok(Math.abs(small - prior) < Math.abs(large - prior), 'small sample should stay closer to the prior');
  assert.ok(large > small, 'large sample should move toward the observed rate');
  assert.ok(Math.abs(shrinkRate(observed, 1e9, prior, 96) - observed) < 1e-6);
});

await test('component rates ignore tonight and later games', () => {
  const leak = [
    { eventId: 'tonight', date: '2026-12-26T23:00:00Z', min: 36, pts: 40, reb: 15, ast: 12, fga: 28, fta: 10, fgm: 16, tov: 1 },
    { eventId: 'later', date: '2026-12-27T23:00:00Z', min: 38, pts: 44, reb: 16, ast: 13, fga: 30, fta: 12, fgm: 17, tov: 1 },
    ...logFrom(10),
  ];
  const prior = playedPriorGames(leak, { tipoff, slateDate: '2026-12-26', gameId: 'tonight' });
  assert.equal(prior.length, 10);
  assert.ok(prior.every((g) => g.pts === 18));
  const rates = componentRates({
    gameLog: leak, tipoff, slateDate: '2026-12-26', gameId: 'tonight', pos: 'G', role: 'starter', component: 'points',
  });
  assert.ok(rates.production < 0.8, `leaked scoring inflated the rate: ${rates.production}`);
  assert.ok(rates.lastGameDate < '2026-12-26');
});

await test('forecast is shadow minutes times opportunity times conversion', () => {
  const gameLog = logFrom(10);
  const minutesShadow = projectShadowMinutes({
    playerId: '1', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26', spread: -4, confirmedStarter: true,
  });
  const pred = projectShadowPerMinute({
    playerId: '1', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26',
    minutesShadow, isHome: true, matchup: { pace: 99.5, defRtg: 114 },
  });
  assert.equal(pred.ok, true);
  assert.equal(pred.shadow, true);
  assert.equal(pred.version, SHADOW_PER_MINUTE_VERSION);
  const pts = pred.components.points;
  assert.ok(pts.opportunity > 0 && pts.conversion > 0);
  const composed = minutesShadow.projMinutes * pts.opportunity * pts.conversion;
  assert.ok(Math.abs(pred.markets.points.projection - composed) < 0.05, `${pred.markets.points.projection} vs ${composed}`);
  const reb = pred.components.rebounds;
  const ast = pred.components.assists;
  const pra = minutesShadow.projMinutes * (pts.opportunity * pts.conversion + reb.opportunity * reb.conversion + ast.opportunity * ast.conversion);
  assert.ok(Math.abs(pred.markets.pra.projection - pra) < 0.08, 'PRA is the sum of component forecasts');
  assert.ok(pred.markets.points.median != null);
  assert.ok(pred.components.rebounds.proxy === true);
  assert.ok(pred.components.assists.proxy === true);
});

await test('combo P(over) uses component distributions and falls as the line rises', () => {
  const minutesShadow = { ok: true, projMinutes: 32, sd: 3, quantiles: { p10: 26, p25: 29, p50: 32, p75: 35, p90: 37 } };
  const rates = { points: 0.60, rebounds: 0.20, assists: 0.15 };
  const low = forecastCombo({ minutesShadow, rates, market: 'pra', line: 24.5 });
  const high = forecastCombo({ minutesShadow, rates, market: 'pra', line: 36.5 });
  assert.equal(low.ok, true);
  assert.ok(low.pOver > high.pOver, `${low.pOver} should exceed ${high.pOver}`);
  assert.ok(low.corrInflation > 1);
  const pts = forecastComponent({ minutesShadow, rate: 0.60, component: 'points', line: 18.5 });
  assert.ok(pts.pOver > 0.3 && pts.pOver < 0.8);
});

await test('live board path stays independent of the shadow per-minute model', () => {
  const analyze = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(analyze, /attachShadowPerMinuteToSlate/);
  assert.match(analyze, /Live projections and verdicts stay unchanged/);
  assert.doesNotMatch(analyze, /c\.projection = .*perMinute/);
  assert.equal(NBA_LIVE_MARKET_CALIBRATION, false);
});

await test('slate attach logs per-minute shadow without changing live minutes', () => {
  const merged = [{
    id: '1', name: 'Starter Guard', pos: 'G', currentTeam: 'LAL', date: '2026-12-26',
    tipoff, gameId: '401', spread: -6.5, projMinutes: 31.2, isHome: true,
    gameLog: logFrom(10),
    matchup: { pace: 101, defRtg: 112 },
    rolePregame: { history: { gsRatio: 0.9, estimatedRole: 'starter' } },
  }];
  attachShadowMinutesToSlate(merged, { capturedAt: '2026-12-26T18:00:00.000Z' });
  attachShadowPerMinuteToSlate(merged, { capturedAt: '2026-12-26T18:00:00.000Z' });
  assert.equal(merged[0].projMinutes, 31.2);
  assert.equal(merged[0].perMinuteShadow.ok, true);
  assert.ok(merged[0].perMinuteShadow.markets.points.projection != null);
});

await test('prop log stores perMinuteShadow, variant_reads.perMinute, and per_minute_shadow', () => {
  const gameLog = logFrom(10);
  const minutesShadow = projectShadowMinutes({
    playerId: '101', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26', spread: -6.5, confirmedStarter: true,
    capturedAt: '2026-12-26T17:00:00.000Z',
  });
  const pred = projectShadowPerMinute({
    playerId: '101', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26',
    minutesShadow, isHome: false, lines: { points: 19.5 },
    capturedAt: '2026-12-26T17:00:00.000Z',
  });
  const compact = compactPerMinuteShadow(pred, { market: 'points', line: 19.5 });
  const [pick] = P.slateLogPicks([{
    player: 'Starter Guard', playerId: '101', market: 'points', side: 'over', line: 19.5,
    projection: 21.1, verdict: 'TAKE', verdictSide: 'over', projMinutes: 31.2,
    minutesShadow, perMinuteShadow: pred, shadowPerMinute: compact,
    variants: { a: { projection: 21.1 }, perMinute: compact },
    shadowTags: ['per_minute_shadow'], liveVariant: 'a',
  }], '2026-12-26');
  const row = P.toLogRow(pick);
  assert.equal(row.projection, 21.1);
  assert.equal(row.live_variant, 'a');
  assert.equal(row.analysis_context.perMinuteShadow.shadow, true);
  assert.ok(row.analysis_context.perMinuteShadow.markets.points.projection != null);
  assert.equal(row.variant_reads.perMinute.shadow, true);
  assert.equal(row.variant_reads.a.projection, 21.1);
  assert.ok(row.shadow_tags.includes('per_minute_shadow'));
  assert.ok(compact.pOver != null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
