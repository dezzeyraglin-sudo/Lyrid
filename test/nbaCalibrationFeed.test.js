// Calibration feed: graded history must carry line/actual so market base rates
// can be computed, and LEAN/AVOID research rows must not move bet-board rates.
import assert from 'assert';
import { buildBaseRateReport, gradeTier } from '../api/_lib/nba/calibration.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIGS } from '../api/_lib/nba/leagueConfig.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  PASS  ' + name); }
  catch (e) { fail++; console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); }
}

function graded(market, side, wins, losses, { line = 20.5, underActual = 18, overActual = 24 } = {}) {
  const rows = [];
  for (let i = 0; i < wins; i++) {
    const actual = side === 'under' ? underActual : overActual;
    rows.push({ market, side, regime: 'settled', result: 'win', line, actual, signalsFired: [] });
  }
  for (let i = 0; i < losses; i++) {
    const actual = side === 'under' ? overActual : underActual;
    rows.push({ market, side, regime: 'settled', result: 'loss', line, actual, signalsFired: [] });
  }
  return rows;
}

await test('base rates stay empty when line/actual are missing from the graded feed', () => {
  const rows = graded('points', 'over', 20, 35).map(({ line, actual, ...rest }) => rest);
  const report = buildBaseRateReport(rows, CONFIGS.NBA);
  assert.deepStrictEqual(report.baseRates, {});
});

await test('base rates compute once line and actual are present', () => {
  const rows = [
    ...graded('points', 'over', 20, 35),
    ...graded('points', 'under', 24, 18),
  ];
  const report = buildBaseRateReport(rows, CONFIGS.NBA);
  assert.ok(report.baseRates.points);
  assert.ok(report.baseRates.points.n >= 20);
  assert.ok(report.baseRates.points.underRate > 0.5);
});

await test('a 20+ sample below 57.7% is demoted without changing the cutoff', () => {
  const history = graded('points', 'over', 20, 35);
  const calibration = {
    cohorts: { 'points|over': { n: 55, rate: 0.364 }, 'points|over|settled': { n: 55, rate: 0.364 } },
    n: 55,
    baseRateReport: buildBaseRateReport(history, CONFIGS.NBA),
  };
  const g = gradeTier({ market: 'points', side: 'over', regime: 'settled' }, calibration, CONFIGS.NBA);
  assert.strictEqual(g.demoted, true);
  assert.strictEqual(g.tier, 'PASS');
  assert.strictEqual(CONFIGS.NBA.calibration.minSample, 20);
  assert.strictEqual(CONFIGS.NBA.calibration.breakeven, 0.577);
});

await test('NBA board lists held-back cohorts and both sides of each market', () => {
  for (const f of ['index.html', 'public/index.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.match(html, /Held back on this board/);
    assert.match(html, /they cannot be TAKE/);
    assert.match(html, /O tool /);
    assert.match(html, /U tool /);
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
