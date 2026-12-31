#!/usr/bin/env node
// Backtest: the 2026-12-31 05:00 UTC nba-rescan must not change Dec 30 rows
// after tip. Uses the same freeze helpers as production. No network, no DB.
//
//   node scripts/nba-pretip-freeze-backtest.mjs

import { gameHasStarted, pickHasStarted, applyPretipRead, freezeDigestPlays } from '../api/_lib/nba/tipFreeze.js';

const NOW = new Date('2026-12-31T05:00:35Z');
const schedule = [
  { eventId: '401910220', date: '2026-12-31T00:00:00Z', status: 'STATUS_FINAL', home: { abbr: 'DET' }, away: { abbr: 'NO' } },
  { eventId: '401910225', date: '2026-12-31T03:00:00Z', status: 'STATUS_IN_PROGRESS', home: { abbr: 'GS' }, away: { abbr: 'HOU' } },
];
const byId = Object.fromEntries(schedule.map((g) => [g.eventId, g]));

const cases = [
  {
    name: 'Zion rebs_asts under 8.5 FINAL NO@DET AVOID 8.1 -> TAKE 6.3',
    pick: { gameId: '401910220', gameStatus: 'STATUS_FINAL', tipoff: '2026-12-31T00:00:00Z' },
    before: { verdict: 'AVOID', projection: 8.1, latest_line: 8.5, rescored_at: '2026-12-31T05:00:35Z' },
    history: [{ captured_at: '2026-12-30T22:30:21Z', verdict: 'AVOID', projection: 8.1, latest_line: 8.5 }],
    tipAt: '2026-12-31T00:00:00Z',
  },
  {
    name: 'Zion pts_rebs under latest_line 28.5 -> 25.5 after final',
    pick: { gameId: '401910220', gameStatus: 'STATUS_FINAL', tipoff: '2026-12-31T00:00:00Z' },
    before: { verdict: 'LEAN', projection: 24, latest_line: 25.5, line: 27.5, rescored_at: '2026-12-31T05:00:35Z' },
    history: [{ captured_at: '2026-12-30T22:30:21Z', verdict: 'AVOID', projection: 28.2, latest_line: 28.5 }],
    tipAt: '2026-12-31T00:00:00Z',
  },
  {
    name: 'HOU@GS missing_from_slate LEAN -> AVOID mid/post game',
    pick: { game_id: '401910225', gameStatus: 'STATUS_IN_PROGRESS', tipoff: '2026-12-31T03:00:00Z' },
    before: { verdict: 'AVOID', projection: 17.8, latest_line: 16.5, rescored_at: '2026-12-31T05:00:35Z', superseded: true },
    history: [{ captured_at: '2026-12-30T23:30:00Z', verdict: 'LEAN', projection: 17.8, latest_line: 16.5 }],
    tipAt: '2026-12-31T03:00:00Z',
  },
];

let failed = 0;
for (const g of schedule) {
  const started = gameHasStarted(g, NOW);
  console.log(`${started ? 'FREEZE' : 'OPEN '} ${g.eventId} ${g.away.abbr}@${g.home.abbr} ${g.status}`);
  if (!started) failed++;
}

for (const c of cases) {
  const frozen = pickHasStarted(c.pick, byId, NOW);
  const restored = applyPretipRead(c.before, { historyRows: c.history, tipAt: c.tipAt });
  const ok = frozen && restored.verdict === c.history[0].verdict;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${c.name} freeze=${frozen} pretip=${restored.verdict}/${restored.projection}/${restored.latest_line}`);
  if (!ok) failed++;
}

const digest = freezeDigestPlays(
  [],
  [{ sport: 'NBA', market: 'Reb+Ast', matchup: 'Zion Williamson vs DET', lean: 'UNDER 8.5', tier: 'STRONG' }],
  schedule,
  NOW,
);
const digestOk = digest.length === 0;
console.log(`${digestOk ? 'PASS' : 'FAIL'} 05:00 digest must not add Zion UNDER 8.5 after NO@DET final`);
if (!digestOk) failed++;

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\n05:00 UTC Dec 30 scenario would no longer change started-game rows.');
