/**
 * Out players must never be NBA TAKE / isBet; ESPN "Out" rows whose own note says
 * questionable / probable / doubtful are reconciled to that game status.
 * Run with: node test/nbaOutPlayers.test.js
 */
import assert from 'assert';
import { evaluateSlate, rankBestBets, toCandidates, isListedOut } from '../api/_lib/nba/nbaBestBets.js';
import { assignVerdict, withVerdicts, buildVerdictBoard } from '../api/_lib/nba/propVerdict.js';
import { projectMinutes } from '../api/_lib/nba/minutesModel.js';
import { reconcileInjuryStatus } from '../api/_lib/nba/espnClient.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

const log = Array.from({ length: 10 }, (_, i) => ({ date: `2026-12-${String(14 - i).padStart(2, '0')}`, min: 31, pts: 15, reb: 3, ast: 5 }));
function player(name, designation, injuryStatus, line = 14.5) {
  const mm = projectMinutes({ gameLog: log, designation }, 'NBA');
  return {
    id: name, name, currentTeam: 'BOS', opponent: 'UTA', date: '2026-12-18',
    injuryStatus,
    availability: { status: injuryStatus, available: injuryStatus !== 'Out', raw: designation },
    shotProfile: { twoPaPerMin: 0.25, twoPct: 0.5, threePaPerMin: 0.22, threePct: 0.38, ftaPerMin: 0.08, ftPct: 0.85, minutes: { mean: 31, cv: 0.15 } },
    form: { ptsL5: 15, minL5: 31 },
    projMinutes: mm.ok ? mm.projMinutes : undefined, minutesCV: mm.ok ? mm.cv : undefined,
    minutes: mm.ok ? { flags: mm.flags } : undefined,
    line: { market: 'points', line },
  };
}
const rowsFor = (mp) => withVerdicts(toCandidates(evaluateSlate([mp], null, { league: 'NBA' }), { date: mp.date }));

await test('Out player with a giant fake under edge: isBet false, AVOID "Listed out", never TAKE', () => {
  const rows = rowsFor(player('Out Guy', 'Out', 'Out'));
  assert.ok(rows.length >= 1);
  for (const r of rows) {
    assert.ok(r.edge >= 0.15, 'fixture should carry a big edge, got ' + r.edge);
    assert.strictEqual(r.isBet, false);
    assert.strictEqual(r.listedOut, true);
    assert.strictEqual(r.verdict, 'AVOID');
    assert.strictEqual(r.verdictReason, 'Listed out');
  }
  const board = buildVerdictBoard(rows);
  assert.strictEqual(board.counts.TAKE, 0);
  // candidates (logged best bets) exclude him
  assert.strictEqual(evaluateSlate([player('Out Guy', 'Out', 'Out')], null, {}).filter((r) => r.isBet).length, 0);
});

await test('Out detected from injuryStatus even when the minutes model did not run', () => {
  const mp = player('Out NoMinutes', 'Out', 'Out');
  delete mp.minutes;
  assert.strictEqual(isListedOut(mp), true);
  for (const r of rowsFor(mp)) { assert.strictEqual(r.isBet, false); assert.strictEqual(r.verdict, 'AVOID'); }
});

await test('stale row with isBet true but listed out -> AVOID "Listed out"', () => {
  const base = { player: 'Stale', market: 'points', line: 14.5, side: 'under', lean: 'under', isBet: true, edge: 0.5, projection: 2.4 };
  for (const extra of [{ why: ['injury designation: out'] }, { listedOut: true }, { injuryStatus: 'Out' }, { designation: 'out' }]) {
    const v = assignVerdict({ ...base, ...extra });
    assert.deepStrictEqual([v.verdict, v.verdictReason], ['AVOID', 'Listed out'], JSON.stringify(extra));
  }
});

await test('healthy player with real edge is unchanged: isBet true, TAKE', () => {
  const rows = rowsFor(player('Healthy', null, null));
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].isBet, true);
  assert.strictEqual(rows[0].listedOut, false);
  assert.strictEqual(rows[0].verdict, 'TAKE');
  assert.strictEqual(isListedOut(player('Healthy', null, null)), false);
});

await test('non-Out designations (questionable / day-to-day / doubtful / probable) are not treated as Out', () => {
  for (const [d, s] of [['Questionable', 'Questionable'], ['Day-To-Day', 'Questionable'], ['Doubtful', 'Doubtful'], ['Probable', null]]) {
    const mp = player('GTD ' + d, d, s);
    assert.strictEqual(isListedOut(mp), false, d);
    for (const r of rowsFor(mp)) assert.notStrictEqual(r.verdictReason, 'Listed out', d);
  }
});

await test('bet cutoffs unchanged: healthy rows keep tier/isBet from lean + provisional tier only', () => {
  const mp = player('Healthy', null, null);
  const rows = evaluateSlate([mp], null, {});
  for (const r of rows) assert.strictEqual(r.isBet, r.lean !== 'pass' && r.tier !== 'PASS');
  // rankBestBets still returns the healthy lean
  assert.ok(rankBestBets([mp], null, {}).length >= 1);
});

await test('ESPN reconcile: status Out + note says questionable/GTD (Pritchard) -> Questionable', () => {
  assert.strictEqual(reconcileInjuryStatus('Out', "Pritchard (personal) is listed as questionable ahead of Friday's game against Utah."), 'Questionable');
  assert.strictEqual(reconcileInjuryStatus('Out', 'Murray-Boyles (shin) is questionable for Friday\'s game against the Warriors.'), 'Questionable');
  assert.strictEqual(reconcileInjuryStatus('Out', 'Shannon (wrist) is listed as questionable for Friday\'s game against the Lakers.'), 'Questionable');
});

await test('ESPN reconcile: probable / doubtful notes map to Probable / Doubtful', () => {
  assert.strictEqual(reconcileInjuryStatus('Out', 'Kuzma (groin) is listed as probable for Friday\'s game against the Suns.'), 'Probable');
  assert.strictEqual(reconcileInjuryStatus('Out', 'Wagner (left knee injury management) is probable for Friday\'s game against the Magic.'), 'Probable');
  assert.strictEqual(reconcileInjuryStatus('Out', 'Reed (right ankle sprain) is doubtful for Friday\'s matchup against the Cavaliers, per Hunter Patterson of The Athletic.'), 'Doubtful');
});

await test('ESPN reconcile: genuinely Out notes and non-Out statuses are untouched', () => {
  assert.strictEqual(reconcileInjuryStatus('Out', "De Larrea (knee) has been ruled out for Thursday's game against the 76ers."), 'Out');
  assert.strictEqual(reconcileInjuryStatus('Out', "Holiday (shoulder) is listed as out for Thursday's game versus the Pacers."), 'Out');
  assert.strictEqual(reconcileInjuryStatus('Out', "Hansen (ankle) won't play in Thursday's game against the Pacers."), 'Out');
  assert.strictEqual(reconcileInjuryStatus('Out', 'Player was questionable earlier but has been ruled out for Friday.'), 'Out');
  assert.strictEqual(reconcileInjuryStatus('Out', 'Veesaar was diagnosed with a torn right ACL and is expected to miss the 2026-27 season.'), 'Out');
  assert.strictEqual(reconcileInjuryStatus('Out', null), 'Out');
  assert.strictEqual(reconcileInjuryStatus('Day-To-Day', "Lawal (ankle) has been ruled out for Thursday's game against the 76ers."), 'Day-To-Day');
  assert.strictEqual(reconcileInjuryStatus(null, null), null);
});

await test('reconciled GTD player (Questionable) is not Out and gets the GTD haircut, not 0', () => {
  const status = reconcileInjuryStatus('Out', "Pritchard (personal) is listed as questionable ahead of Friday's game against Utah.");
  const mp = player('Payton Pritchard', status, 'Questionable');
  assert.strictEqual(isListedOut(mp), false);
  assert.ok(mp.projMinutes > 20, 'minutes not zeroed, got ' + mp.projMinutes);
  assert.strictEqual(mp.minutes.flags.designationHaircut, 0.88);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
