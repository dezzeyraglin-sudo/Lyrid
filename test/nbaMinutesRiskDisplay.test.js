/**
 * Display-only minutes-risk read on NBA player cards.
 * Run with: node test/nbaMinutesRiskDisplay.test.js
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildPlayerCardInfo, assessMinutesRiskDisplay } from '../api/_lib/nba/playerCardInfo.js';
import { assignVerdict } from '../api/_lib/nba/propVerdict.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

const DAY = 86400000;
const tip = Date.parse('2026-12-18T00:00:00Z');
// newest-first log; mins[0] is the most recent game; gapDays between consecutive games
function log(mins, gaps) {
  let t = tip - DAY; // last game the night before -> back-to-back-ish, irrelevant here
  return mins.map((min, i) => {
    const row = { date: new Date(t).toISOString(), min, pts: 10, reb: 4, ast: 3, fg3m: 1, opponent: 'XYZ', homeAway: 'home', seasonType: '2026-27 Regular Season' };
    t -= (gaps && gaps[i] != null ? gaps[i] : 2) * DAY;
    return row;
  });
}
const steady = [32, 31, 33, 32, 30, 33, 31, 32, 34, 31];
const swingy = [30, 8, 26, 5, 28, 12, 31, 9, 27, 14];
const game = (spread = 3) => ({ opponent: 'BBB', isHome: true, spread, date: '2026-12-18T00:00Z' });
const mm = (proj, base, flags = {}) => ({ ok: true, projMinutes: proj, baseMean: base, floor: proj - 4, ceiling: proj + 4, cv: 0.15, flags });
const info = (mins, opts = {}, m = {}, model = mm(32, 31.5), g = game()) =>
  buildPlayerCardInfo(m, log(mins, opts.gaps), g, model, { injury: opts.injury || null });

await test('steady starter on a back-to-back is NOT a minutes risk', () => {
  const ci = info(steady, {}, {}, mm(32, 31.5, { b2b: true }));
  assert.strictEqual(ci.minutesRisk.flag, false, JSON.stringify(ci.minutesRisk));
});

await test('bench player whose normal role is ~20 min is NOT a minutes risk', () => {
  const ci = info([20, 19, 21, 20, 18, 22, 19, 20, 21, 19], {}, {}, mm(22, 19.5));
  assert.strictEqual(ci.minutesRisk.flag, false, JSON.stringify(ci.minutesRisk));
});

await test('team change (role uncertain) alone is NOT a minutes risk', () => {
  const ci = info(steady, {}, { flags: { roleUncertain: true } });
  assert.strictEqual(ci.minutesRisk.flag, false);
});

await test('swingy minutes ARE a minutes risk', () => {
  const ci = info(swingy);
  assert.strictEqual(ci.minutesRisk.flag, true);
  assert.ok(ci.minutesRisk.reasons.includes('minutes swing game to game'));
});

await test('falling minutes (last 3 down >= 25%) ARE a minutes risk', () => {
  const ci = info([24, 23, 25, 33, 32, 34, 33, 32, 33, 34]);
  assert.ok(ci.minutesRisk.reasons.includes('minutes falling lately'), JSON.stringify(ci.minutesRisk));
});

await test('questionable / day-to-day injury status IS a minutes risk', () => {
  const ci = info(steady, { injury: { status: 'Day-To-Day', available: true } }, { injuryStatus: 'Questionable' });
  assert.strictEqual(ci.minutesRisk.flag, true);
  assert.ok(ci.minutesRisk.reasons.some(r => /questionable|day-to-day/.test(r)));
});

await test('listed out IS flagged', () => {
  const ci = info(steady, {}, { injuryStatus: 'Out' }, mm(6, 30, { reducedMinutes: true }));
  assert.ok(ci.minutesRisk.reasons.includes('listed out'));
});

await test('projected minutes cut below 75% of baseline IS a minutes risk', () => {
  const ci = info(steady, {}, {}, mm(20, 31, { reducedMinutes: true }));
  assert.ok(ci.minutesRisk.reasons.includes('projected minutes well below normal'));
});

await test('just back from a 10+ day absence IS a minutes risk, settled return is not', () => {
  const fresh = info(steady, { gaps: [12, 2, 2, 2, 2, 2, 2, 2, 2, 2] });
  assert.ok(fresh.minutesRisk.reasons.includes('just back from an absence'), JSON.stringify(fresh.minutesRisk));
  const settled = info(steady, { gaps: [2, 2, 2, 2, 12, 2, 2, 2, 2, 2] });
  assert.ok(!settled.minutesRisk.reasons.includes('just back from an absence'));
});

await test('blowout spread flags a rotation player, not a deep bench player', () => {
  const rot = info(steady, {}, {}, mm(32, 31.5), game(-13.5));
  assert.ok(rot.minutesRisk.reasons.some(r => /blowout/.test(r)));
  const bench = info([14, 15, 13, 14, 16, 14, 15, 13, 14, 15], {}, {}, mm(15, 14.2), game(13.5));
  assert.ok(!bench.minutesRisk.reasons.some(r => /blowout/.test(r)));
});

await test('assessMinutesRiskDisplay handles empty logs', () => {
  const r = assessMinutesRiskDisplay([], { spread: null }, {}, null);
  assert.strictEqual(r.flag, false);
});

// verdict reasons follow the display read
const row = { player: 'A', playerId: '1', market: 'points', line: 20.5, side: 'over', lean: 'over', isBet: false, edge: 0.065, projection: 22.4,
  schemeFlags: { minutesRisk: true }, why: ['back-to-back minutes cut', 'minutes risk (foul / designation / B2B / projected cut)'] };

await test('over with engine minutes flag but no real minutes risk is not AVOID "Minutes risk"', () => {
  const v = assignVerdict({ ...row, cardInfo: { minutesRisk: { flag: false, reasons: [] } } });
  assert.notStrictEqual(v.verdictReason, 'Minutes risk');
  assert.strictEqual(v.verdict, 'LEAN');
});

await test('over with a real minutes risk stays AVOID "Minutes risk"', () => {
  const v = assignVerdict({ ...row, cardInfo: { minutesRisk: { flag: true, reasons: ['minutes swing game to game'] } } });
  assert.strictEqual(v.verdict, 'AVOID');
  assert.strictEqual(v.verdictReason, 'Minutes risk');
});

await test('rows without cardInfo keep the old behaviour', () => {
  const v = assignVerdict({ ...row });
  assert.strictEqual(v.verdictReason, 'Minutes risk');
});

await test('under TAKE drops "Minutes may be limited" when there is no real minutes risk', () => {
  const u = { ...row, side: 'under', lean: 'under', isBet: true, edge: 0.2, projection: 16, why: ['projected minutes floor low (22.9)'] };
  assert.doesNotMatch(assignVerdict({ ...u, cardInfo: { minutesRisk: { flag: false } } }).verdictReason, /Minutes may be limited/);
  assert.match(assignVerdict({ ...u, cardInfo: { minutesRisk: { flag: true } } }).verdictReason, /Minutes may be limited/);
});

await test('frontend card uses the display read for "min risk"', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes("c.cardInfo.minutesRisk) ? !!c.cardInfo.minutesRisk.flag : !!sf.minutesRisk"));
  assert.ok(!/if \(sf\.minutesRisk\) riskBits\.push\('min risk'\)/.test(html));
  assert.strictEqual(html, fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'), 'index.html mirrors public/index.html');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
