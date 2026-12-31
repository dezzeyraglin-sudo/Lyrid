/**
 * TAKE / LEAN / AVOID verdicts — server assignment + frontend logging/grading.
 * Run with: node test/nbaVerdicts.test.js
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';
import { assignVerdict, buildVerdictBoard, withVerdicts } from '../api/_lib/nba/propVerdict.js';
import { decide } from '../api/_lib/nba/nbaVerdict.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

const base = { player: 'A Player', playerId: '1', team: 'AAA', opponent: 'BBB', gameId: 'g1', date: '2026-12-17', market: 'points', line: 20.5 };

// ---------- server: verdict assignment ----------
await test('isBet row -> TAKE on the engine side', () => {
  const v = assignVerdict({ ...base, side: 'under', lean: 'under', isBet: true, edge: 0.2, projection: 16.1, why: [] });
  assert.strictEqual(v.verdict, 'TAKE'); assert.strictEqual(v.verdictSide, 'under');
  assert.match(v.verdictReason, /Projection well below line/);
});
await test('engine lean below bet bar -> LEAN', () => {
  const v = assignVerdict({ ...base, side: 'over', lean: 'over', isBet: false, edge: 0.065, projection: 22, why: [] });
  assert.strictEqual(v.verdict, 'LEAN'); assert.match(v.verdictReason, /below our bet bar/);
});
await test('tiny edge -> AVOID "Line is fair" on the disfavored side', () => {
  const v = assignVerdict({ ...base, side: 'over', lean: 'pass', isBet: false, edge: 0.01, projection: 20.7, why: [] });
  assert.strictEqual(v.verdict, 'AVOID'); assert.strictEqual(v.verdictSide, 'under');
  assert.strictEqual(v.verdictReason, 'Line is fair: no edge');
});
await test('minutes risk on an over -> AVOID that over', () => {
  const v = assignVerdict({ ...base, side: 'over', lean: 'over', isBet: false, edge: 0.07, projection: 24, schemeFlags: { minutesRisk: true }, why: [] });
  assert.deepStrictEqual([v.verdict, v.verdictSide, v.verdictReason], ['AVOID', 'over', 'Minutes risk']);
});
await test('injury designation out -> AVOID "Listed out"', () => {
  const v = assignVerdict({ ...base, side: 'under', lean: 'pass', isBet: false, edge: 0.3, projection: 3, why: ['injury designation: out'] });
  assert.strictEqual(v.verdict, 'AVOID'); assert.strictEqual(v.verdictReason, 'Listed out');
});
await test('calibration-demoted row -> AVOID', () => {
  const v = assignVerdict({ ...base, side: 'under', lean: 'under', isBet: false, edge: 0.12, projection: 17, calibration: { demoted: true }, why: [] });
  assert.strictEqual(v.verdict, 'AVOID');
});
await test('copy never says lock/guaranteed', () => {
  const rows = withVerdicts([
    { ...base, side: 'under', lean: 'under', isBet: true, edge: 0.3, projection: 12, why: ['back-to-back minutes cut'] },
    { ...base, market: 'pra', side: 'over', lean: 'over', isBet: false, edge: 0.06, projection: 23, why: ['soft matchup (opponent D)'] },
    { ...base, market: 'rebounds', side: 'over', lean: 'pass', isBet: false, edge: 0.0, projection: 20.5, why: [] },
  ]);
  for (const r of rows) assert.ok(!/lock|guarantee/i.test(r.verdictReason), r.verdictReason);
  const b = buildVerdictBoard(rows);
  assert.deepStrictEqual(b.counts, { NUKE: 0, TAKE: 1, LEAN: 1, AVOID: 1 });
});

// ---------- server: decide() wiring regression (the all-PASS bug) ----------
await test('decide() prices each market against its own line and keeps the engine side', () => {
  // real merged player (fixture) carrying a DIFFERENT market's line, as analyzeSlate does
  const mp = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'nba-merged-player.json'), 'utf8'));
  const low = decide(mp, 'points', 5.5, { league: 'NBA' });
  const high = decide(mp, 'points', 60.5, { league: 'NBA' });
  assert.ok(low.ok && high.ok, 'engine ok');
  assert.strictEqual(low.engine.line, 5.5);
  assert.strictEqual(high.engine.line, 60.5);
  assert.strictEqual(low.side, 'over');
  assert.strictEqual(high.side, 'under');
  assert.notStrictEqual(low.prob, 0.5);
});

// ---------- frontend: logging + grading (functions extracted from public/index.html) ----------
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const block = (html.match(/<script>([\s\S]*?)<\/script>/g) || []).find((b) => b.includes('function logNbaVerdicts'));
assert.ok(block, 'verdict script block found');
function makeCtx(results) {
  const ctx = {
    console, Date, JSON, Math, Object, Array, String, Number, setTimeout, clearTimeout,
    state: { nbaPropHistory: {} }, saveState() {}, showToast() {}, renderHistory() {},
    getTodayStr: () => '2099-01-01',
    document: { getElementById: () => null, querySelector: () => null, readyState: 'complete', addEventListener() {} },
    fetch: async () => ({ json: async () => results }),
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(block.replace(/^<script>|<\/script>$/g, ''), ctx);
  return ctx;
}
const today = new Date().toISOString().slice(0, 10);
const row = (o) => ({ ...base, date: today, ...o });
const out = {
  candidates: [row({ player: 'Take Guy', market: 'points', side: 'under', lean: 'under', line: 14.5, isBet: true, verdict: 'TAKE', verdictSide: 'under' })],
  players: [
    row({ player: 'Take Guy', market: 'points', side: 'under', lean: 'under', line: 14.5, isBet: true, verdict: 'TAKE', verdictSide: 'under' }),
    row({ player: 'Lean Guy', market: 'rebounds', side: 'over', line: 6.5, edge: 0.06, verdict: 'LEAN', verdictSide: 'over', verdictReason: 'x' }),
    row({ player: 'Fade Guy', market: 'points', side: 'over', line: 20.5, edge: 0.07, verdict: 'AVOID', verdictSide: 'over', verdictReason: 'Minutes risk' }),
    row({ player: 'Fade Two', market: 'assists', side: 'under', line: 4.5, edge: 0.01, verdict: 'AVOID', verdictSide: 'over', verdictReason: 'Line is fair: no edge' }),
  ],
};
for (let i = 0; i < 30; i++) out.players.push(row({ player: 'Filler ' + i, market: 'pra', side: 'under', line: 30.5, edge: 0.01, verdict: 'AVOID', verdictSide: 'over', verdictReason: 'Line is fair: no edge' }));

await test('LEAN/AVOID rows are logged with verdict, capped, best bets keep isBestBet', () => {
  const ctx = makeCtx({});
  ctx.logNbaBestBets(out.candidates);
  ctx.logNbaVerdicts(out);
  const rows = Object.values(ctx.state.nbaPropHistory[today]);
  const take = rows.filter((e) => e.isBestBet);
  assert.strictEqual(take.length, 1); assert.strictEqual(take[0].verdict, 'TAKE');
  assert.strictEqual(rows.filter((e) => e.verdict === 'LEAN').length, 1);
  assert.strictEqual(rows.filter((e) => e.verdict === 'AVOID').length, ctx.NBA_VERDICT_CAP.AVOID);
  // risk-based AVOID is kept ahead of fair-line filler under the cap
  assert.ok(rows.some((e) => e.player === 'Fade Guy'));
  assert.ok(rows.filter(ctx.nbaIsTakeRow).length === 1, 'record counts TAKE only');
});

await test('re-analysis never overwrites graded rows, and a verdict flip replaces the ungraded row', () => {
  const ctx = makeCtx({});
  ctx.logNbaVerdicts(out);
  const day = ctx.state.nbaPropHistory[today];
  const leanKey = Object.keys(day).find((k) => day[k].player === 'Lean Guy');
  day[leanKey].graded = true; day[leanKey].result = 'win';
  ctx.logNbaVerdicts(out);
  assert.strictEqual(day[leanKey].result, 'win');
  // Fade Two flips from AVOID over -> AVOID under: old ungraded row removed
  const flipped = { players: out.players.map((r) => r.player === 'Fade Two' ? { ...r, verdictSide: 'under' } : r) };
  ctx.logNbaVerdicts(flipped);
  const fadeTwo = Object.values(day).filter((e) => e.player === 'Fade Two');
  assert.strictEqual(fadeTwo.length, 1); assert.strictEqual(fadeTwo[0].lean, 'under');
  // promotion to TAKE drops the LEAN/AVOID row for that prop
  ctx.logNbaBestBets([{ ...fadeTwo[0], side: 'under', lean: 'under', isBet: true, edge: 0.2 }]);
  const after = Object.values(day).filter((e) => e.player === 'Fade Two');
  assert.strictEqual(after.length, 1); assert.strictEqual(after[0].isBestBet, true);
});

await test('grading: TAKE/LEAN win when side hits; AVOID records a correct fade', async () => {
  const ctx = makeCtx({ ok: true, byPlayer: {
    'take guy': { final: true, didPlay: true, points: 10 },     // under 14.5 hits -> win
    'lean guy': { final: true, didPlay: true, rebounds: 5 },    // over 6.5 misses -> loss
    'fade guy': { final: true, didPlay: true, points: 15 },     // avoided over 20.5 missed -> correct fade
    'fade two': { final: true, didPlay: true, assists: 7 },     // avoided over 4.5 hit -> wrong fade
  } });
  ctx.logNbaBestBets(out.candidates);
  ctx.logNbaVerdicts(out);
  await ctx.gradeNbaProps({ silent: true, date: today });
  const rows = Object.values(ctx.state.nbaPropHistory[today]);
  const by = (p) => rows.find((e) => e.player === p);
  assert.strictEqual(by('Take Guy').result, 'win');
  assert.strictEqual(by('Lean Guy').result, 'loss');
  assert.strictEqual(by('Fade Guy').result, 'win'); assert.strictEqual(by('Fade Guy').fadeCorrect, true);
  assert.strictEqual(by('Fade Two').result, 'loss'); assert.strictEqual(by('Fade Two').fadeCorrect, false);
  const s = ctx.computeNbaVerdictStats(rows);
  assert.strictEqual(s.LEAN.wins, 0); assert.strictEqual(s.LEAN.losses, 1);
  assert.strictEqual(s.AVOID.wins, 1); assert.strictEqual(s.AVOID.losses, 1);
  const takeOnly = rows.filter(ctx.nbaIsTakeRow);
  assert.strictEqual(takeOnly.length, 1);
});

await test('stored LEAN/AVOID rows stay small (backup copy bound)', () => {
  const ctx = makeCtx({});
  ctx.logNbaVerdicts(out);
  const rows = Object.values(ctx.state.nbaPropHistory[today]);
  const bytes = JSON.stringify(rows).length;
  assert.ok(bytes / rows.length < 600, 'avg ' + (bytes / rows.length));
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
