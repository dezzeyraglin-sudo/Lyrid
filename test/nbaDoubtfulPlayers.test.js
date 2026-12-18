/**
 * Doubtful players must never be NBA TAKE / isBet (same block PR #13 added for Out).
 * A Doubtful player gets a 50% minutes haircut, so a normal book line can show a
 * giant fake Under edge. Run with: node test/nbaDoubtfulPlayers.test.js
 */
import assert from 'assert';
import { evaluateSlate, rankBestBets, toCandidates, isListedOut, isListedDoubtful } from '../api/_lib/nba/nbaBestBets.js';
import { assignVerdict, withVerdicts, buildVerdictBoard, riskOf } from '../api/_lib/nba/propVerdict.js';
import { projectMinutes } from '../api/_lib/nba/minutesModel.js';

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
const slateRows = (mp) => toCandidates(evaluateSlate([mp], null, { league: 'NBA' }), { date: mp.date });
const rowsFor = (mp) => withVerdicts(slateRows(mp));

await test('isListedDoubtful catches every Doubtful shape', () => {
  assert.strictEqual(isListedDoubtful({ minutes: { flags: { designation: 'doubtful' } } }), true, 'designation');
  assert.strictEqual(isListedDoubtful({ minutes: { flags: { designation: 'Doubtful' } } }), true, 'designation case');
  assert.strictEqual(isListedDoubtful({ injuryStatus: 'Doubtful' }), true, 'injuryStatus');
  assert.strictEqual(isListedDoubtful({ injuryStatus: ' doubtful ' }), true, 'injuryStatus trimmed');
  assert.strictEqual(isListedDoubtful({ availability: { status: 'Doubtful' } }), true, 'availability.status');
  assert.strictEqual(isListedDoubtful({ availability: { status: null, available: false, raw: 'Doubtful' } }), true, 'availability.raw');
  assert.strictEqual(isListedDoubtful(player('Reed', 'Doubtful', 'Doubtful')), true, 'full merged player');
});

await test('isListedDoubtful does NOT catch Out, Questionable, GTD, Day-To-Day, Probable, Available', () => {
  for (const [d, s] of [['Out', 'Out'], ['Questionable', 'Questionable'], ['GTD', 'Questionable'], ['Day-To-Day', 'Questionable'], ['Probable', null], [null, null]]) {
    assert.strictEqual(isListedDoubtful(player('P ' + d, d, s)), false, String(d));
  }
  assert.strictEqual(isListedDoubtful({ injuryStatus: 'Out', availability: { status: 'Out', available: false, raw: 'Out' } }), false);
  assert.strictEqual(isListedDoubtful({}), false);
  assert.strictEqual(isListedDoubtful(null), false);
  // isListedOut behavior unchanged
  assert.strictEqual(isListedOut(player('Out Guy', 'Out', 'Out')), true);
  assert.strictEqual(isListedOut(player('D', 'Doubtful', 'Doubtful')), false);
});

await test('Doubtful player with 50% minutes haircut and giant Under edge: isBet false, listedDoubtful true, AVOID "Listed doubtful"', () => {
  const mp = player('Doubtful Guy', 'Doubtful', 'Doubtful');
  assert.strictEqual(mp.minutes.flags.designationHaircut, 0.5);
  const rows = rowsFor(mp);
  assert.ok(rows.length >= 1);
  for (const r of rows) {
    assert.strictEqual(r.side, 'under');
    assert.ok(r.edge >= 0.15, 'fixture should carry a big fake edge, got ' + r.edge);
    assert.strictEqual(r.tier, 'STRONG');
    assert.strictEqual(r.isBet, false);
    assert.strictEqual(r.listedDoubtful, true);
    assert.strictEqual(r.listedOut, false);
    assert.strictEqual(r.designation, 'doubtful');
    assert.strictEqual(r.verdict, 'AVOID');
    assert.strictEqual(r.verdictReason, 'Listed doubtful');
  }
  assert.strictEqual(buildVerdictBoard(rows).counts.TAKE, 0);
});

await test('Doubtful players are excluded from candidates (best bets logged to nbaPropHistory / nba_prop_log)', () => {
  const doubtful = player('Doubtful Guy', 'Doubtful', 'Doubtful');
  const healthy = player('Healthy', null, null);
  const all = evaluateSlate([doubtful, healthy], null, {});
  // api/nba/analyze.js builds candidates from allRows.filter(r => r.isBet)
  const ranked = all.filter((r) => r.isBet).sort((a, b) => b.edge - a.edge);
  const candidates = toCandidates(ranked, { date: '2026-12-18' });
  assert.ok(candidates.length >= 1, 'healthy bet still a candidate');
  assert.ok(candidates.every((c) => c.player !== 'Doubtful Guy'));
  assert.strictEqual(all.filter((r) => r.player === 'Doubtful Guy' && r.isBet).length, 0);
  // still on the informational slate, marked AVOID
  const slate = withVerdicts(toCandidates(all, { date: '2026-12-18' })).filter((r) => r.player === 'Doubtful Guy');
  assert.ok(slate.length >= 1);
  for (const r of slate) { assert.strictEqual(r.listedDoubtful, true); assert.strictEqual(r.verdictReason, 'Listed doubtful'); }
});

await test('Doubtful detected from injuryStatus / availability when the minutes model did not run', () => {
  const mp = player('Doubtful NoMinutes', 'Doubtful', 'Doubtful');
  delete mp.minutes;
  assert.strictEqual(isListedDoubtful(mp), true);
  const rows = rowsFor(mp);
  assert.ok(rows.length >= 1);
  for (const r of rows) {
    assert.strictEqual(r.isBet, false);
    assert.strictEqual(r.listedDoubtful, true);
    assert.strictEqual(r.designation, 'doubtful');
    assert.strictEqual(r.verdict, 'AVOID');
    assert.strictEqual(r.verdictReason, 'Listed doubtful');
  }
});

await test('stale row with isBet true but listed doubtful -> AVOID "Listed doubtful"', () => {
  const base = { player: 'Stale', market: 'points', line: 14.5, side: 'under', lean: 'under', isBet: true, edge: 0.4, projection: 7.5 };
  for (const extra of [{ why: ['injury designation: doubtful'] }, { listedDoubtful: true }, { injuryStatus: 'Doubtful' }, { designation: 'doubtful' }, { injuryFlag: 'Doubtful (ankle)' }]) {
    const v = assignVerdict({ ...base, ...extra });
    assert.deepStrictEqual([v.verdict, v.verdictReason], ['AVOID', 'Listed doubtful'], JSON.stringify(extra));
  }
});

await test('Out still returns "Listed out" (wins over doubtful signals)', () => {
  const base = { player: 'Out', market: 'points', line: 14.5, side: 'under', lean: 'under', isBet: true, edge: 0.5, projection: 2.4 };
  for (const extra of [{ why: ['injury designation: out'] }, { listedOut: true }, { injuryStatus: 'Out', listedDoubtful: true }, { designation: 'out' }]) {
    const v = assignVerdict({ ...base, ...extra });
    assert.deepStrictEqual([v.verdict, v.verdictReason], ['AVOID', 'Listed out'], JSON.stringify(extra));
  }
  for (const r of rowsFor(player('Out Guy', 'Out', 'Out'))) {
    assert.strictEqual(r.isBet, false);
    assert.strictEqual(r.listedDoubtful, false);
    assert.strictEqual(r.verdictReason, 'Listed out');
  }
});

await test('healthy player with real edge is unchanged: isBet true, TAKE', () => {
  const rows = rowsFor(player('Healthy', null, null));
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].isBet, true);
  assert.strictEqual(rows[0].listedDoubtful, false);
  assert.strictEqual(rows[0].verdict, 'TAKE');
});

await test('Questionable / Day-To-Day / Probable rows behave as before (no Doubtful block)', () => {
  for (const [d, s] of [['Questionable', 'Questionable'], ['Day-To-Day', 'Questionable'], ['Probable', null]]) {
    const mp = player('GTD ' + d, d, s);
    const raw = evaluateSlate([mp], null, {});
    for (const r of raw) {
      assert.strictEqual(r.listedDoubtful, false, d);
      assert.strictEqual(r.isBet, r.lean !== 'pass' && r.tier !== 'PASS', d + ' isBet follows lean + tier');
      assert.notStrictEqual(r.designation, 'doubtful', d);
    }
    for (const r of rowsFor(mp)) assert.notStrictEqual(r.verdictReason, 'Listed doubtful', d);
  }
  // risk read unchanged for questionable
  const q = riskOf({ why: ['injury designation: questionable'] });
  assert.strictEqual(q.doubtful, false);
  assert.strictEqual(q.injuryUncertain, true);
});

await test('bet cutoffs unchanged: healthy rows keep isBet from lean + provisional tier only', () => {
  const mp = player('Healthy', null, null);
  for (const r of evaluateSlate([mp], null, {})) assert.strictEqual(r.isBet, r.lean !== 'pass' && r.tier !== 'PASS');
  assert.ok(rankBestBets([mp], null, {}).length >= 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
