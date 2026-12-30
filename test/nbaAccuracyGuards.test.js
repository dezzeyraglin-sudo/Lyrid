// Focused tests for the 4-slate NBA audit fixes.
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { applyAccuracyGuards, dedupeBestPerPlayer, teammateOutRiskFor, isExtremeEdge } from '../api/_lib/nba/accuracyGuards.js';
import { assignVerdict, buildVerdictBoard } from '../api/_lib/nba/propVerdict.js';
import { chicagoDateISO } from '../api/_lib/nba/chicagoDate.js';
import { todayISO } from '../api/nba/analyze.js';
import { nbaPlaysFromAnalysis } from '../api/_lib/digest/serverDigest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  PASS  ' + name); }
  catch (e) { fail++; console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); }
}
const verdictOf = (row, ctx) => assignVerdict(applyAccuracyGuards(row, ctx));

// (a) NYK-style teammate-out UNDER guard
const nykOut = [
  { name: 'Jalen Brunson', status: 'Out', pos: 'G' },
  { name: 'Miles McBride', status: 'Out', pos: 'G' },
  { name: 'Landry Shamet', status: 'Out', pos: 'G' },
  { name: 'Jordan Clarkson', status: 'Out', pos: 'G' },
];
await test('Alvarado UNDER R+A with 4 NYK teammates Out cannot be TAKE', () => {
  const row = { player: 'Jose Alvarado', playerId: 1, market: 'rebs_asts', side: 'under', lean: 'under', line: 6.5, projection: 2.3, edge: 0.65, tier: 'STRONG', isBet: true, why: [] };
  const g = applyAccuracyGuards(row, { teammatesOut: nykOut, pos: 'G' });
  assert.strictEqual(g.teammateOutRisk, true);
  assert.strictEqual(g.isBet, false);
  assert.match(g.teammateOutReason, /Teammates OUT \(Brunson, McBride, Shamet \+1\) — minutes\/usage spike risk/);
  const v = assignVerdict(g);
  assert.strictEqual(v.verdict, 'AVOID');
  assert.match(v.verdictReason, /Teammates OUT/);
});
await test('Kolek UNDER P+R with 2+ teammates Out cannot be TAKE', () => {
  const v = verdictOf({ player: 'Tyler Kolek', market: 'pts_rebs', side: 'under', lean: 'under', line: 13.5, projection: 7.1, edge: 0.47, tier: 'STRONG', isBet: true, why: [] }, { teammatesOut: nykOut.slice(0, 2), pos: 'G' });
  assert.notStrictEqual(v.verdict, 'TAKE');
});
await test('one same-position teammate Out flags an UNDER; other position alone does not', () => {
  assert.strictEqual(teammateOutRiskFor('under', [{ name: 'Star Guard', status: 'Out', pos: 'PG' }], 'SG').risk, true);
  assert.strictEqual(teammateOutRiskFor('under', [{ name: 'Star Center', status: 'Out', pos: 'C' }], 'SG').risk, false);
  assert.strictEqual(teammateOutRiskFor('over', nykOut, 'G').risk, false);
  assert.strictEqual(teammateOutRiskFor('under', [{ name: 'Q', status: 'Doubtful', pos: 'G' }, { name: 'R', status: 'Doubtful', pos: 'G' }], 'F').risk, false);
});
await test('healthy-team UNDER TAKE is unchanged', () => {
  const v = verdictOf({ market: 'assists', side: 'under', lean: 'under', line: 6.5, projection: 5.4, edge: 0.16, tier: 'STRONG', isBet: true, why: [] }, { teammatesOut: [], pos: 'G' });
  assert.strictEqual(v.verdict, 'TAKE');
});

// (b) 30%+ extreme-edge cap
await test('30%+ gap vs market cannot be TAKE and tier is capped at LEAN', () => {
  assert.strictEqual(isExtremeEdge(2.3, 6.5), true);
  assert.strictEqual(isExtremeEdge(20, 26), false);
  const g = applyAccuracyGuards({ market: 'points', side: 'under', lean: 'under', line: 20.5, projection: 13.5, edge: 0.35, tier: 'ELITE', isBet: true, why: [] }, { teammatesOut: [] });
  assert.strictEqual(g.extremeEdgeWarning, true);
  assert.strictEqual(g.tier, 'LEAN');
  const v = assignVerdict(g);
  assert.strictEqual(v.verdict, 'LEAN');
  assert.match(v.verdictReason, /30%\+ gap vs market — verify minutes\/role/);
});
await test('exactly 30% gap is flagged; just under is not', () => {
  assert.strictEqual(isExtremeEdge(13, 10), true);
  assert.strictEqual(isExtremeEdge(12.9, 10), false);
});

// (c) OVER bar
await test('OVER TAKE needs 12%+ edge and a non-provisional tier', () => {
  const low = verdictOf({ market: 'points', side: 'over', lean: 'over', line: 20.5, projection: 22, edge: 0.09, tier: 'LEAN', isBet: true, why: [] });
  assert.strictEqual(low.verdict, 'LEAN');
  const prov = verdictOf({ market: 'points', side: 'over', lean: 'over', line: 20.5, projection: 22.5, edge: 0.16, tier: 'PROVISIONAL', isBet: true, why: [] });
  assert.strictEqual(prov.verdict, 'LEAN');
  const ok = verdictOf({ market: 'points', side: 'over', lean: 'over', line: 20.5, projection: 22.5, edge: 0.16, tier: 'LEAN', isBet: true, why: [] });
  assert.strictEqual(ok.verdict, 'TAKE');
  const under = verdictOf({ market: 'points', side: 'under', lean: 'under', line: 20.5, projection: 18.5, edge: 0.09, tier: 'PROVISIONAL', isBet: true, why: [] });
  assert.strictEqual(under.verdict, 'TAKE');
});

// (d) one best market per player
await test('dedupeBestPerPlayer keeps each player highest-conviction market', () => {
  const rows = [
    { player: 'Jose Alvarado', playerId: 1, market: 'rebs_asts', verdict: 'LEAN', edge: 0.6 },
    { player: 'Dillon Brooks', playerId: 2, market: 'points', verdict: 'TAKE', edge: 0.12 },
    { player: 'Jose Alvarado', playerId: 1, market: 'assists', verdict: 'TAKE', edge: 0.2 },
    { player: 'Dillon Brooks', playerId: 2, market: 'pra', verdict: 'TAKE', edge: 0.2 },
  ];
  const out = dedupeBestPerPlayer(rows);
  assert.deepStrictEqual(out.map((r) => r.player + '|' + r.market), ['Jose Alvarado|assists', 'Dillon Brooks|pra']);
});
await test('verdict board TAKE list: dedupe keeps one row per player', () => {
  const rows = [
    { player: 'A', playerId: 1, market: 'points', verdict: 'TAKE', edge: 0.3 },
    { player: 'A', playerId: 1, market: 'pra', verdict: 'TAKE', edge: 0.2 },
    { player: 'B', playerId: 2, market: 'assists', verdict: 'TAKE', edge: 0.1 },
  ];
  const vb = buildVerdictBoard(rows);
  assert.strictEqual(dedupeBestPerPlayer(vb.take).length, 2);
});
await test('free teaser / Top Signals plays show each player once', () => {
  const c = (playerId, market, edge) => ({ player: 'P' + playerId, playerId, market, side: 'under', lean: 'under', line: 10.5, edge, tier: 'STRONG', engineTier: 'STRONG', isBet: true, verdict: 'TAKE', date: '2026-12-21' });
  const { plays, freeSamples } = nbaPlaysFromAnalysis({ date: '2026-12-21', candidates: [c(1, 'pra', 0.3), c(1, 'pts_rebs', 0.25), c(1, 'points', 0.2), c(2, 'assists', 0.15)] });
  assert.strictEqual(plays.length, 2);
  assert.strictEqual(new Set(freeSamples.map((s) => s.playerId)).size, freeSamples.length);
});

// (e) Chicago date after 6 PM CT
await test('Chicago date helper stays on today after 6 PM CT (UTC already tomorrow)', () => {
  const t = new Date('2026-12-22T01:30:00Z'); // 7:30 PM CT Dec 21
  assert.strictEqual(t.toISOString().slice(0, 10), '2026-12-22');
  assert.strictEqual(chicagoDateISO(t), '2026-12-21');
  assert.strictEqual(todayISO(t), '2026-12-21');
  assert.strictEqual(chicagoDateISO(new Date('2026-12-22T05:59:00Z')), '2026-12-21'); // 11:59 PM CT
  assert.strictEqual(chicagoDateISO(new Date('2026-12-22T06:00:00Z')), '2026-12-22'); // midnight CT
  assert.strictEqual(chicagoDateISO(new Date('2026-07-02T04:30:00Z')), '2026-07-01'); // 11:30 PM CDT
});
await test('NBA date sources use America/Chicago, not UTC', () => {
  for (const f of ['api/nba/analyze.js', 'api/nba/slate.js', 'api/cron/nba-grade.js', 'api/cron/grade-parlays.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(!/const today = new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(src), f);
    assert.match(src, /chicagoDateISO/, f);
  }
  for (const f of ['index.html', 'public/index.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(!src.includes("state.currentDate) || new Date().toISOString().slice(0,10)"), f);
    assert.match(src, /function nbaChicagoToday/);
    assert.match(src, /nba-teammates-out-warn/);
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
