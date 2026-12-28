/**
 * NBA starter / bench / minutes shadow logging.
 * Pregame snapshots stay distinct from postgame box facts. Unknown is never
 * defaulted to bench. Verdicts, minutes, and the usage-funnel detector stay unchanged.
 * Run with: node test/nbaRoleShadowLog.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  knownStarter,
  priorGameLog,
  recentMinutesFromLog,
  startingHistoryOf,
  estimatedRoleFromHistory,
  pregameRoleSnapshot,
  postgameRoleFacts,
  mergeRolePostgame,
  confirmedLineupFromEntries,
  isPregameStatus,
  fetchConfirmedStarters,
} from '../api/_lib/nba/roleLog.js';
import { evaluateSlate, toCandidates } from '../api/_lib/nba/nbaBestBets.js';
import { applyAccuracyGuards } from '../api/_lib/nba/accuracyGuards.js';
import { withVerdicts } from '../api/_lib/nba/propVerdict.js';
import { projectMinutes } from '../api/_lib/nba/minutesModel.js';
import { attachNbaUsageFunnel, detectNbaUsageFunnel, buildNbaFunnelTeam } from '../api/_lib/nba/usageFunnel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

function mockFetch(handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const c = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    calls.push(c);
    const r = await handler(c);
    return new Response(r.body == null ? '' : (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)), { status: r.status || 200 });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

const tipoff = '2026-12-26T23:00:00Z';
const gameLog = [
  { date: '2026-12-26T23:00:00Z', min: 8 },   // tonight — must be excluded
  { date: '2026-12-25T00:00:00Z', min: 31 },
  { date: '2026-12-23T00:00:00Z', min: 29 },
  { date: '2026-12-21T00:00:00Z', min: 33 },
  { date: '2026-12-19T00:00:00Z', min: 30 },
  { date: '2026-12-17T00:00:00Z', min: 28 },
];

await test('unknown starter stays unknown rather than defaulting to bench', () => {
  assert.equal(knownStarter(undefined), null);
  assert.equal(knownStarter(null), null);
  assert.equal(knownStarter('false'), null);
  assert.equal(knownStarter(0), null);
  const snap = pregameRoleSnapshot({ projMinutes: 24 });
  assert.equal(snap.confirmed.starter, null);
  assert.equal(snap.confirmed.role, null);
  assert.equal(snap.history.estimatedRole, null);
  const post = postgameRoleFacts({ min: 18, dnp: false }, 24);
  assert.equal(post.started, null);
  assert.equal(post.role, null);
  assert.equal(post.minutes, 18);
});

await test('pregame history uses only games before tip-off', () => {
  const prior = priorGameLog(gameLog, { tipoff, slateDate: '2026-12-26' });
  assert.deepEqual(prior.map((g) => g.min), [31, 29, 33, 30, 28]);
  const recent = recentMinutesFromLog(gameLog, { tipoff, slateDate: '2026-12-26' });
  assert.equal(recent.minL5, 30.2);
  assert.equal(recent.games, 5);
  assert.equal(recent.lastGameDate, '2026-12-25T00:00:00Z');
});

await test('season start rate is an estimate, not a confirmed role', () => {
  const hist = startingHistoryOf({ gs: 18, g: 20 });
  assert.equal(hist.gsRatio, 0.9);
  assert.equal(estimatedRoleFromHistory(hist.gsRatio), 'starter');
  assert.equal(estimatedRoleFromHistory(0.2), 'bench');
  assert.equal(estimatedRoleFromHistory(0.5), 'mixed');
  assert.equal(estimatedRoleFromHistory(null), null);
  const snap = pregameRoleSnapshot({
    gameLog, tipoff, slateDate: '2026-12-26', gs: 2, g: 20, seasonMpg: 14.2, projMinutes: 16.5,
  });
  assert.equal(snap.confirmed.starter, null);
  assert.equal(snap.history.estimatedRole, 'bench');
  assert.equal(snap.history.estimatedRoleSource, 'season_gs_ratio');
  assert.equal(snap.recentMinutes.minL5, 30.2);
  assert.equal(snap.projMinutes, 16.5);
});

await test('confirmed starter/bench is stored only when the flag is boolean', () => {
  const starter = pregameRoleSnapshot({ confirmedStarter: true, confirmedSource: 'espn_lineup', projMinutes: 32 });
  assert.equal(starter.confirmed.starter, true);
  assert.equal(starter.confirmed.role, 'starter');
  const bench = pregameRoleSnapshot({ confirmedStarter: false, confirmedSource: 'espn_lineup', projMinutes: 14 });
  assert.equal(bench.confirmed.starter, false);
  assert.equal(bench.confirmed.role, 'bench');
});

await test('ESPN pregame roster with every starter flag false is not a confirmed bench', () => {
  const unconfirmed = Array.from({ length: 12 }, (_, i) => ({ playerId: i + 1, starter: false, didNotPlay: true }));
  assert.equal(confirmedLineupFromEntries(unconfirmed), null);
  const confirmed = [
    { playerId: 1, starter: true }, { playerId: 2, starter: true }, { playerId: 3, starter: true },
    { playerId: 4, starter: true }, { playerId: 5, starter: true }, { playerId: 6, starter: false },
  ];
  assert.deepEqual(confirmedLineupFromEntries(confirmed), {
    1: true, 2: true, 3: true, 4: true, 5: true, 6: false,
  });
});

await test('confirmed lineups are fetched only for games that have not tipped', async () => {
  assert.equal(isPregameStatus('STATUS_SCHEDULED'), true);
  assert.equal(isPregameStatus('STATUS_IN_PROGRESS'), false);
  assert.equal(isPregameStatus('STATUS_FINAL'), false);
  const m = mockFetch(async (c) => {
    if (c.url.includes('/competitors/10/roster')) {
      return { status: 200, body: { entries: [
        { playerId: 101, starter: true }, { playerId: 102, starter: true }, { playerId: 103, starter: true },
        { playerId: 104, starter: true }, { playerId: 105, starter: true }, { playerId: 106, starter: false },
      ] } };
    }
    if (c.url.includes('/competitors/20/roster')) {
      return { status: 200, body: { entries: Array.from({ length: 8 }, (_, i) => ({ playerId: 200 + i, starter: false })) } };
    }
    throw new Error('unexpected ' + c.url);
  });
  try {
    const got = await fetchConfirmedStarters([
      { eventId: 'g-pre', status: 'STATUS_SCHEDULED', home: { id: 10 }, away: { id: 20 } },
      { eventId: 'g-live', status: 'STATUS_IN_PROGRESS', home: { id: 30 }, away: { id: 40 } },
    ]);
    assert.equal(got['101'], true);
    assert.equal(got['106'], false);
    assert.equal(got['200'], undefined);
    assert.ok(!m.calls.some((c) => c.url.includes('g-live')));
  } finally { m.restore(); }
});

await test('toLogRow stores the pregame role snapshot on analysis_context for TAKE and AVOID rows', () => {
  const snap = pregameRoleSnapshot({
    gameLog, tipoff, slateDate: '2026-12-26', gs: 18, g: 20, seasonMpg: 30.4, projMinutes: 31.2,
    confirmedStarter: true, confirmedSource: 'espn_lineup',
  });
  const [take] = P.slateLogPicks([{
    player: 'Starter Guard', playerId: '101', market: 'points', side: 'over', line: 19.5,
    projection: 21.1, verdict: 'TAKE', verdictSide: 'over', projMinutes: 31.2, rolePregame: snap,
  }], '2026-12-26');
  const [avoid] = P.slateLogPicks([{
    player: 'Bench Wing', playerId: '202', market: 'points', side: 'under', line: 8.5,
    projection: 7.1, verdict: 'AVOID', verdictSide: 'under', projMinutes: 14.0,
    rolePregame: pregameRoleSnapshot({ gs: 1, g: 18, projMinutes: 14, confirmedStarter: null }),
  }], '2026-12-26');
  const takeRow = P.toLogRow(take);
  const avoidRow = P.toLogRow(avoid);
  assert.equal(takeRow.verdict, 'TAKE');
  assert.equal(avoidRow.verdict, 'AVOID');
  assert.equal(takeRow.analysis_context.role.pregame.confirmed.starter, true);
  assert.equal(takeRow.analysis_context.role.postgame, null);
  assert.equal(takeRow.analysis_context.projMinutes, 31.2);
  assert.equal(avoidRow.analysis_context.role.pregame.confirmed.starter, null);
  assert.equal(avoidRow.analysis_context.role.pregame.history.estimatedRole, 'bench');
  assert.equal(avoidRow.usage_funnel, null);
});

await test('unknown logged role stays null on analysis_context', () => {
  const row = P.toLogRow({
    pickId: 'x', date: '2026-12-26', market: 'points', side: 'over', line: 20.5, verdict: 'LEAN',
  });
  assert.equal(row.analysis_context.role.pregame, null);
  assert.equal(row.analysis_context.role.postgame, null);
});

await test('postgame facts record starter, minutes, and delta without rewriting pregame', () => {
  const pregame = pregameRoleSnapshot({
    gs: 18, g: 20, projMinutes: 31.2, confirmedStarter: null,
  });
  const ctx = { projMinutes: 31.2, role: { pregame, postgame: null }, injury: { status: 'Available' } };
  const post = postgameRoleFacts({ starter: false, min: 18, dnp: false }, 31.2);
  assert.equal(post.started, false);
  assert.equal(post.role, 'bench');
  assert.equal(post.minutes, 18);
  assert.equal(post.minutesDelta, -13.2);
  const merged = mergeRolePostgame(ctx, post);
  assert.equal(merged.role.pregame.confirmed.starter, null);
  assert.equal(merged.role.pregame.history.estimatedRole, 'starter');
  assert.equal(merged.role.pregame.projMinutes, 31.2);
  assert.equal(merged.injury.status, 'Available');
  assert.equal(merged.role.postgame.started, false);
  assert.equal(merged.role.postgame.minutesDelta, -13.2);
});

await test('gradeRoleContext patches analysis_context and leaves result fields alone', async () => {
  const pregame = pregameRoleSnapshot({ projMinutes: 30, confirmedStarter: null });
  const m = mockFetch(async (c) => {
    if (c.method === 'PATCH') return { status: 200, body: '' };
    return { status: 200, body: [] };
  });
  try {
    const ok = await P.gradeRoleContext('2026-12-26|101|points|over', {
      projMinutes: 30, role: { pregame, postgame: null },
    }, { starter: true, min: 22, dnp: false });
    assert.equal(ok, true);
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0].method, 'PATCH');
    assert.deepEqual(Object.keys(m.calls[0].body), ['analysis_context']);
    assert.equal(m.calls[0].body.analysis_context.role.pregame.projMinutes, 30);
    assert.equal(m.calls[0].body.analysis_context.role.postgame.started, true);
    assert.equal(m.calls[0].body.analysis_context.role.postgame.minutes, 22);
    assert.equal(m.calls[0].body.analysis_context.role.postgame.minutesDelta, -8);
  } finally { m.restore(); }
});

await test('gradeRoleContext swallows write failures', async () => {
  const m = mockFetch(async () => ({ status: 500, body: 'fetch failed' }));
  const warns = [];
  const ow = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    assert.equal(await P.gradeRoleContext('p1', { projMinutes: 20 }, { starter: true, min: 12 }), false);
    assert.ok(warns.some((w) => /role postgame write failed/.test(w)));
  } finally { m.restore(); console.warn = ow; }
});

await test('role snapshot does not change minutes, verdict, or usage-funnel shadow behavior', () => {
  const log = Array.from({ length: 10 }, (_, i) => ({ date: `2026-12-${String(14 - i).padStart(2, '0')}`, min: 31, pts: 18, reb: 4, ast: 6 }));
  const mm = projectMinutes({ gameLog: log, teammatesOut: 1, usgPct: 21.5 }, 'NBA');
  const mp = {
    id: '2', name: 'Next Guard', currentTeam: 'NYK', opponent: 'BOS', date: '2026-12-22', pos: 'G',
    injuryStatus: null, availability: { status: null, available: true, raw: null },
    shotProfile: { twoPaPerMin: 0.28, twoPct: 0.48, threePaPerMin: 0.18, threePct: 0.36, ftaPerMin: 0.07, ftPct: 0.82, minutes: { mean: 31, cv: 0.14 } },
    form: { ptsL5: 18, minL5: 31 },
    projMinutes: mm.projMinutes, minutesCV: mm.cv, minutes: { flags: mm.flags },
    drivers: { usgPct: 21.5, astPct: 22.0, trbPct: 7.2, fg3aRate: 0.38, ftr: 0.24 },
    flags: { roleUncertain: false },
    line: { market: 'points', line: 18.5 },
  };
  const teammatesOut = [{ name: 'Star Guard', status: 'Out', pos: 'G' }];
  const base = withVerdicts(toCandidates(evaluateSlate([mp], null, { league: 'NBA' }), { date: mp.date }).map((r) => (
    applyAccuracyGuards({ ...r, teammatesOut, pos: mp.pos, drivers: mp.drivers, injuryAvailable: true }, { teammatesOut, pos: mp.pos })
  )));
  const snap = pregameRoleSnapshot({ gameLog: log, slateDate: '2026-12-22', gs: 16, g: 20, projMinutes: mm.projMinutes });
  const withRole = base.map((r) => ({ ...r, rolePregame: snap }));
  assert.ok(base.length > 0);
  for (let i = 0; i < base.length; i++) {
    assert.equal(withRole[i].verdict, base[i].verdict);
    assert.equal(withRole[i].projection, base[i].projection);
    assert.equal(withRole[i].projMinutes, base[i].projMinutes);
    assert.equal(P.toLogRow(P.slateLogPicks([withRole[i]], mp.date)[0]).verdict, base[i].verdict);
  }
  assert.equal(mm.projMinutes, projectMinutes({ gameLog: log, teammatesOut: 1, usgPct: 21.5 }, 'NBA').projMinutes);

  const rosterIndex = { byId: { '1': { id: '1', name: 'Star Guard', nameKey: 'star guard', team: 'NYK', pos: 'G' }, '2': { id: '2', name: 'Next Guard', nameKey: 'next guard', team: 'NYK', pos: 'G' } } };
  const teamCtx = buildNbaFunnelTeam({
    teamAbbr: 'NYK', rosterIndex, injuryIdx: { '1': { status: 'Out', available: false } },
    bbrefAdv: new Map([['star guard', { usgPct: 29.4, mp: 34.2, g: 20, pos: 'G' }], ['next guard', { usgPct: 21.5, mp: 26.0, g: 20, pos: 'G' }]]),
  });
  const funnel = detectNbaUsageFunnel({ id: '2', pos: 'G', usgPct: 21.5, seasonMpg: 26 }, teamCtx);
  const shadowed = attachNbaUsageFunnel(withRole, { '2': funnel });
  assert.equal(shadowed[0].usageFunnel.shadow, true);
  assert.equal(shadowed[0].verdict, base[0].verdict);
});

await test('analyze logs role snapshots and the grader writes postgame facts without changing the 2 AM CT cron', () => {
  const analyze = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(analyze, /pregameRoleSnapshot/);
  assert.match(analyze, /fetchConfirmedStarters/);
  assert.match(analyze, /rolePregame: m\.rolePregame/);
  assert.match(analyze, /attachNbaUsageFunnel\(withVerdicts/);
  assert.doesNotMatch(analyze, /projectMinutes\(\{[^}]*rolePregame/);
  const grade = fs.readFileSync(path.join(__dirname, '../api/cron/nba-grade.js'), 'utf8');
  assert.match(grade, /gradeSettled\(/);
  assert.match(grade, /GRADE_CONCURRENCY/);
  assert.doesNotMatch(grade, /gradeRoleContext/);
  const propLog = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/propLog.js'), 'utf8');
  assert.match(propLog, /role postgame write failed/);
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
  const cron = vercel.crons.find((c) => c.path === '/api/cron/nba-grade');
  assert.equal(cron.schedule, '0 8 * * *');
  const minutes = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/minutesModel.js'), 'utf8');
  assert.doesNotMatch(minutes, /rolePregame|confirmedStarter/);
  const funnel = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/usageFunnel.js'), 'utf8');
  assert.match(funnel, /SHADOW detector/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
