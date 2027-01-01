/**
 * Shadow NBA absence redistribution: leakage guards, minute/opportunity
 * conservation, multiple absences, replacement starters, and prop-log fields.
 * Live projections and verdicts stay unchanged.
 * Run with: node test/nbaAbsenceRedistribution.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  vacatedFromLog,
  withWithoutSplit,
  redistributeTeam,
  detectReplacementStarter,
  projectAbsenceRedistribution,
  attachAbsenceRedistributionToSlate,
  compactAbsenceRedistribution,
  playedPriorGames,
  TEAM_MINUTES,
  ABSENCE_REDIST_VERSION,
  ABSENCE_SHADOW_TAG,
} from '../api/_lib/nba/absenceRedistribution.js';
import { projectShadowMinutes, attachShadowMinutesToSlate } from '../api/_lib/nba/shadowMinutesModel.js';
import { attachShadowPerMinuteToSlate } from '../api/_lib/nba/shadowPerMinuteModel.js';
import { NBA_LIVE_MARKET_CALIBRATION } from '../api/_lib/nba/nbaMarketCalibration.config.js';
import { buildInjurySnapshot } from '../api/_lib/nba/injurySnapshot.js';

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

function game(i, extras = {}) {
  const t0 = Date.parse('2026-12-25T00:00:00Z');
  return {
    eventId: extras.eventId || `g${i}`,
    date: extras.date || new Date(t0 - i * 2 * 86400000).toISOString(),
    min: extras.min ?? 30,
    pts: extras.pts ?? 18,
    reb: extras.reb ?? 6,
    ast: extras.ast ?? 4,
    fga: extras.fga ?? 14,
    fg3a: extras.fg3a ?? 5,
    fta: extras.fta ?? 4,
    fgm: extras.fgm ?? 7,
    tov: extras.tov ?? 2,
    starter: extras.starter !== false,
    pos: extras.pos || 'G',
  };
}

function logFrom(n, extras = {}) {
  return Array.from({ length: n }, (_, i) => game(i, extras));
}

function teamGame(eventId, date, rows) {
  return { eventId, date, players: rows };
}

await test('vacated totals ignore tonight and later games', () => {
  const leak = [
    { eventId: 'tonight', date: '2026-12-26T23:00:00Z', min: 38, pts: 40, reb: 12, ast: 11, fga: 28, fg3a: 10, fta: 12, starter: true },
    { eventId: 'later', date: '2026-12-27T23:00:00Z', min: 36, pts: 36, reb: 11, ast: 10, fga: 26, fg3a: 9, fta: 10, starter: true },
    ...logFrom(8, { min: 32, fga: 16, fg3a: 6, fta: 5 }),
  ];
  const prior = playedPriorGames(leak, { tipoff, slateDate: '2026-12-26', gameId: 'tonight' });
  assert.equal(prior.length, 8);
  assert.ok(prior.every((g) => g.min === 32));
  const vacated = vacatedFromLog(leak, { tipoff, slateDate: '2026-12-26', gameId: 'tonight' });
  assert.ok(vacated.minutes < 34, `leaked minutes inflated vacated total: ${vacated.minutes}`);
  assert.ok(vacated.lastGameDate < '2026-12-26');
});

await test('with/without splits ignore tonight and later team games', () => {
  const games = [
    teamGame('tonight', '2026-12-26T23:00:00Z', [
      { id: '1', min: 40, fga: 22, starter: true },
      { id: '2', min: 0, fga: 0 },
    ]),
    teamGame('later', '2026-12-27T23:00:00Z', [
      { id: '1', min: 41, fga: 24, starter: true },
    ]),
    ...Array.from({ length: 6 }, (_, i) => teamGame(`w${i}`, `2026-12-${String(20 - i).padStart(2, '0')}T00:00:00Z`, [
      { id: '1', min: 28, fga: 12, fg3a: 4, fta: 3, reb: 4, ast: 5, tov: 2, starter: true },
      { id: '2', min: 32, fga: 16, fg3a: 5, fta: 4, reb: 5, ast: 6, tov: 2, starter: true },
    ])),
    ...Array.from({ length: 3 }, (_, i) => teamGame(`o${i}`, `2026-12-${String(10 - i).padStart(2, '0')}T00:00:00Z`, [
      { id: '1', min: 34, fga: 18, fg3a: 6, fta: 5, reb: 5, ast: 7, tov: 2, starter: true },
    ])),
  ];
  const split = withWithoutSplit({
    playerId: '1', absentIds: ['2'], teamGames: games, tipoff, slateDate: '2026-12-26', gameId: 'tonight',
  });
  assert.equal(split.withN, 6);
  assert.equal(split.withoutN, 3);
  assert.ok(split.delta.minutes > 4, `expected a without-bump, got ${split.delta.minutes}`);
  assert.ok(split.with.minutes < 30);
});

await test('minute and opportunity allocations stay inside the vacated pool and 240 team minutes', () => {
  const players = [
    { id: '1', pos: 'G', baselineMinutes: 32, role: 'starter', confirmedStarter: true, withMinutes: 32 },
    { id: '3', pos: 'G', baselineMinutes: 28, role: 'starter', confirmedStarter: true, withMinutes: 28 },
    { id: '4', pos: 'F', baselineMinutes: 30, role: 'starter', confirmedStarter: true, withMinutes: 30 },
    { id: '5', pos: 'C', baselineMinutes: 26, role: 'starter', confirmedStarter: true, withMinutes: 26 },
    { id: '6', pos: 'F', baselineMinutes: 24, role: 'starter', confirmedStarter: true, withMinutes: 24 },
    { id: '7', pos: 'G', baselineMinutes: 18, role: 'bench', confirmedStarter: false, withMinutes: 18 },
    { id: '8', pos: 'F', baselineMinutes: 16, role: 'bench', confirmedStarter: false, withMinutes: 16 },
    { id: '9', pos: 'C', baselineMinutes: 14, role: 'bench', confirmedStarter: false, withMinutes: 14 },
  ];
  const absent = [{
    id: '2', name: 'Out Guard', pos: 'G', status: 'Out', startRate: 0.9,
    vacated: { minutes: 34, fga: 18, fg3a: 7, fta: 6, tsa: 20.6, rebChances: 52.7, astOpp: 28 },
  }];
  const plan = redistributeTeam({
    team: 'LAL', players, absent, teamGames: [], tipoff, slateDate: '2026-12-26',
    capturedAt: '2026-12-26T18:00:00.000Z', absenceSource: 'injury_snapshot',
  });
  assert.equal(plan.applied, true);
  const minuteAdd = Object.values(plan.allocations).reduce((s, a) => s + Math.max(0, a.minutes), 0);
  assert.ok(minuteAdd <= plan.vacated.minutes + 0.2, `allocated ${minuteAdd} > vacated ${plan.vacated.minutes}`);
  const fgaAdd = Object.values(plan.allocations).reduce((s, a) => s + Math.max(0, a.fga), 0);
  assert.ok(fgaAdd <= plan.vacated.fga + 0.2, `allocated FGA ${fgaAdd} > vacated ${plan.vacated.fga}`);
  const teamMin = Object.values(plan.allocations).reduce((s, a) => s + a.projMinutes, 0);
  assert.ok(teamMin <= TEAM_MINUTES + 0.2, `team minutes ${teamMin} exceeded 240`);
  const baseMin = players.reduce((s, p) => s + p.baselineMinutes, 0);
  assert.ok(teamMin + 0.2 >= Math.min(TEAM_MINUTES, baseMin), `team minutes ${teamMin} fell below the with-baseline`);
  for (const a of Object.values(plan.allocations)) {
    assert.ok(a.projMinutes <= 42.01, `player minutes ${a.projMinutes} above cap`);
  }
});

await test('multiple absences do not double-count vacated minutes', () => {
  const players = [
    { id: '1', pos: 'G', baselineMinutes: 30, role: 'starter', confirmedStarter: true },
    { id: '4', pos: 'F', baselineMinutes: 28, role: 'starter', confirmedStarter: true },
    { id: '5', pos: 'C', baselineMinutes: 26, role: 'starter', confirmedStarter: true },
    { id: '6', pos: 'G', baselineMinutes: 18, role: 'bench', confirmedStarter: false },
    { id: '7', pos: 'F', baselineMinutes: 16, role: 'bench', confirmedStarter: false },
    { id: '8', pos: 'C', baselineMinutes: 14, role: 'bench', confirmedStarter: false },
  ];
  const games = [];
  for (let i = 0; i < 5; i++) {
    games.push(teamGame(`both${i}`, `2026-12-${String(20 - i).padStart(2, '0')}T00:00:00Z`, [
      { id: '1', min: 36, fga: 18, fg3a: 6, fta: 5, reb: 4, ast: 7, tov: 2, starter: true },
      { id: '4', min: 30, fga: 12, starter: true },
      { id: '5', min: 28, fga: 10, starter: true },
      { id: '6', min: 16, fga: 6, starter: false },
      { id: '2', min: 32, fga: 16, starter: true },
      { id: '3', min: 30, fga: 14, starter: true },
    ]));
  }
  for (let i = 0; i < 3; i++) {
    games.push(teamGame(`one${i}`, `2026-12-${String(12 - i).padStart(2, '0')}T00:00:00Z`, [
      { id: '1', min: 38, fga: 20, fg3a: 7, fta: 6, reb: 5, ast: 8, tov: 2, starter: true },
      { id: '4', min: 31, fga: 13, starter: true },
      { id: '5', min: 29, fga: 11, starter: true },
      { id: '6', min: 20, fga: 8, starter: false },
      { id: '2', min: 33, fga: 17, starter: true },
    ]));
  }
  const absent = [
    { id: '2', pos: 'G', startRate: 0.9, vacated: { minutes: 32, fga: 16, fg3a: 6, fta: 5, tsa: 18.2, rebChances: 49.6, astOpp: 26 } },
    { id: '3', pos: 'G', startRate: 0.85, vacated: { minutes: 30, fga: 14, fg3a: 5, fta: 4, tsa: 15.8, rebChances: 46.5, astOpp: 22 } },
  ];
  const plan = redistributeTeam({
    team: 'NYK', players, absent, teamGames: games, tipoff, slateDate: '2026-12-26',
    absenceSource: 'injury_snapshot',
  });
  const minuteAdd = Object.values(plan.allocations).reduce((s, a) => s + Math.max(0, a.minutes || 0), 0);
  assert.ok(minuteAdd <= 62.2, `two absences allocated ${minuteAdd} minutes, vacated pool is 62`);
  assert.equal(plan.vacated.minutes, 62);
  const split = withWithoutSplit({
    playerId: '1', absentIds: ['2', '3'], teamGames: games, tipoff, slateDate: '2026-12-26',
  });
  assert.ok(split.exactWithoutN === 0 || split.source !== 'partial_absence' || split.withoutN <= 5);
});

await test('replacement starter is detected when a usual starter is Out', () => {
  const bench = {
    id: '7', pos: 'C', role: 'bench', confirmedStarter: true, baselineMinutes: 18, benchRank: 1, nextMan: true,
  };
  const absent = [{ id: '5', pos: 'C', startRate: 0.92, vacated: { minutes: 30 } }];
  const hit = detectReplacementStarter({
    player: bench,
    absent,
    split: { withoutN: 3, without: { minutes: 29 } },
  });
  assert.equal(hit.replacement, true);

  const players = [
    { id: '1', pos: 'G', baselineMinutes: 32, role: 'starter', confirmedStarter: true },
    { id: '3', pos: 'G', baselineMinutes: 28, role: 'starter', confirmedStarter: true },
    { id: '4', pos: 'F', baselineMinutes: 30, role: 'starter', confirmedStarter: true },
    { id: '6', pos: 'F', baselineMinutes: 26, role: 'starter', confirmedStarter: true },
    { id: '7', pos: 'C', baselineMinutes: 18, role: 'bench', confirmedStarter: true },
    { id: '8', pos: 'C', baselineMinutes: 12, role: 'bench', confirmedStarter: false },
    { id: '9', pos: 'G', baselineMinutes: 16, role: 'bench', confirmedStarter: false },
  ];
  const plan = redistributeTeam({
    team: 'DEN',
    players,
    absent: [{
      id: '5', pos: 'C', startRate: 0.95,
      vacated: { minutes: 32, fga: 12, fg3a: 1, fta: 5, tsa: 14.2, rebChances: 49.6, astOpp: 16 },
    }],
    teamGames: [],
    absenceSource: 'injury_snapshot',
  });
  assert.equal(plan.allocations['7'].replacementStarter, true);
  assert.ok(plan.allocations['7'].minutes > plan.allocations['8'].minutes, 'replacement center should absorb more minutes than the deeper bench big');
});

await test('redistribution forecast uses adjusted minutes and stays off the live board', () => {
  const gameLog = logFrom(10);
  const minutesShadow = projectShadowMinutes({
    playerId: '1', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26', spread: -4, confirmedStarter: true,
  });
  const plan = {
    applied: true,
    confidence: 'medium',
    splitSource: 'heuristic_prior',
    vacated: { minutes: 32, fga: 16, tsa: 18, rebChances: 50, astOpp: 24 },
    allocations: {
      1: {
        minutes: 3.2, fga: 2.1, tsa: 2.4, rebChances: 4, astOpp: 3.1,
        projMinutes: (minutesShadow.baseline || 30) + 3.2,
        splitSource: 'heuristic_prior', replacementStarter: false,
      },
    },
    absent: [{ id: '2', name: 'Star', pos: 'G' }],
    teamMinutes: 240,
  };
  const pred = projectAbsenceRedistribution({
    playerId: '1', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26',
    minutesShadow, teamPlan: plan, isHome: true, matchup: { pace: 99.5, defRtg: 114 },
    lines: { points: 19.5 },
    absenceList: { capturedAt: '2026-12-26T18:00:00.000Z', source: 'injury_snapshot', players: [{ id: '2' }] },
  });
  assert.equal(pred.ok, true);
  assert.equal(pred.shadow, true);
  assert.equal(pred.version, ABSENCE_REDIST_VERSION);
  assert.equal(pred.applied, true);
  assert.ok(pred.markets.points.projection != null);
  assert.ok(pred.markets.points.median != null);
  assert.ok(pred.markets.points.pOver != null);
  assert.ok(pred.markets.pra.projection != null);
  const composed = pred.projMinutes * pred.components.points.opportunity * pred.components.points.conversion;
  assert.ok(Math.abs(pred.markets.points.projection - composed) < 0.08);

  const analyze = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(analyze, /attachAbsenceRedistributionToSlate/);
  assert.match(analyze, /Live projections and verdicts stay unchanged/);
  assert.doesNotMatch(analyze, /c\.projection = .*absence/);
  assert.equal(NBA_LIVE_MARKET_CALIBRATION, false);
});

await test('slate attach logs absence shadow without changing live minutes', () => {
  const snapshot = buildInjurySnapshot({
    date: '2026-12-26',
    capturedAt: '2026-12-26T18:00:00.000Z',
    rosterIndex: {
      byId: {
        1: { id: '1', name: 'Starter Guard', team: 'LAL', pos: 'G' },
        2: { id: '2', name: 'Out Guard', team: 'LAL', pos: 'G' },
      },
    },
    injuryIdx: { 2: { status: 'Out', available: false, name: 'Out Guard', team: 'LAL' } },
    schedule: [{ eventId: '401', date: tipoff, home: { abbr: 'LAL' }, away: { abbr: 'BOS' } }],
  });
  const merged = [{
    id: '1', name: 'Starter Guard', pos: 'G', currentTeam: 'LAL', date: '2026-12-26',
    tipoff, gameId: '401', spread: -6.5, projMinutes: 31.2, isHome: true,
    gameLog: logFrom(10),
    matchup: { pace: 101, defRtg: 112 },
    rolePregame: { history: { gsRatio: 0.9, estimatedRole: 'starter' }, confirmed: { starter: true } },
  }];
  attachShadowMinutesToSlate(merged, { snapshot, capturedAt: '2026-12-26T18:00:00.000Z' });
  attachShadowPerMinuteToSlate(merged, { snapshot, capturedAt: '2026-12-26T18:00:00.000Z' });
  attachAbsenceRedistributionToSlate(merged, {
    snapshot,
    logsById: { 1: logFrom(10), 2: logFrom(10, { min: 34, fga: 18, starter: true }) },
    capturedAt: '2026-12-26T18:00:00.000Z',
  });
  assert.equal(merged[0].projMinutes, 31.2);
  assert.equal(merged[0].absenceShadow.ok, true);
  assert.equal(merged[0].absenceShadow.absenceList.capturedAt, '2026-12-26T18:00:00.000Z');
  assert.ok(merged[0].absenceShadow.absenceList.players.some((p) => String(p.id) === '2'));
});

await test('prop log stores absenceShadow, variant_reads.absenceRedistribution, and the shadow tag', () => {
  const gameLog = logFrom(10);
  const minutesShadow = projectShadowMinutes({
    playerId: '101', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26', spread: -6.5, confirmedStarter: true,
    capturedAt: '2026-12-26T17:00:00.000Z',
  });
  const pred = projectAbsenceRedistribution({
    playerId: '101', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26',
    minutesShadow, isHome: false, lines: { points: 19.5 },
    capturedAt: '2026-12-26T17:00:00.000Z',
    teamPlan: { applied: false, allocations: {}, absent: [], confidence: null },
    absenceList: { capturedAt: '2026-12-26T17:00:00.000Z', source: 'injury_snapshot', players: [] },
  });
  const compact = compactAbsenceRedistribution(pred, { market: 'points', line: 19.5 });
  const [pick] = P.slateLogPicks([{
    player: 'Starter Guard', playerId: '101', market: 'points', side: 'over', line: 19.5,
    projection: 21.1, verdict: 'TAKE', verdictSide: 'over', projMinutes: 31.2,
    minutesShadow, absenceShadow: pred, shadowAbsence: compact,
    variants: { a: { projection: 21.1 }, absenceRedistribution: compact },
    shadowTags: [ABSENCE_SHADOW_TAG], liveVariant: 'a',
  }], '2026-12-26');
  const row = P.toLogRow(pick);
  assert.equal(row.projection, 21.1);
  assert.equal(row.live_variant, 'a');
  assert.equal(row.analysis_context.absenceShadow.shadow, true);
  assert.ok(row.analysis_context.absenceShadow.markets.points.projection != null);
  assert.equal(row.variant_reads.absenceRedistribution.shadow, true);
  assert.equal(row.variant_reads.a.projection, 21.1);
  assert.ok(row.shadow_tags.includes(ABSENCE_SHADOW_TAG));
  assert.ok(compact.pOver != null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
