/**
 * Shadow-mode NBA minutes model: baseline, rotation, game script, leakage
 * guards, and prop-log fields. Live minutes and verdicts stay unchanged.
 * Run with: node test/nbaShadowMinutes.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  minutesBaseline,
  rotationAdjustment,
  gameScriptDistribution,
  blowoutProbability,
  projectShadowMinutes,
  attachShadowMinutesToSlate,
  compactMinutesShadow,
  perMinuteRate,
  playedPriorGames,
  SHADOW_MINUTES_VERSION,
} from '../api/_lib/nba/shadowMinutesModel.js';
import { projectMinutes } from '../api/_lib/nba/minutesModel.js';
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

function logFrom(mins, { starter = null, start = '2026-12-25T00:00:00Z' } = {}) {
  const t0 = Date.parse(start);
  return mins.map((min, i) => ({
    eventId: `g${i}`,
    date: new Date(t0 - i * 2 * 86400000).toISOString(),
    min,
    pts: min * 0.6,
    reb: min * 0.2,
    ast: min * 0.15,
    starter: starter == null ? null : starter,
  }));
}

await test('baseline ignores tonight and later games', () => {
  const gameLog = [
    { date: '2026-12-26T23:00:00Z', min: 8, eventId: 'tonight' },
    { date: '2026-12-27T23:00:00Z', min: 40, eventId: 'later' },
    ...logFrom([31, 29, 33, 30, 28, 32, 30, 31, 29, 30]),
  ];
  const prior = playedPriorGames(gameLog, { tipoff, slateDate: '2026-12-26' });
  assert.deepEqual(prior.map((g) => g.min), [31, 29, 33, 30, 28, 32, 30, 31, 29, 30]);
  const base = minutesBaseline({ gameLog, tipoff, slateDate: '2026-12-26', gameId: 'tonight' });
  assert.equal(base.ok, true);
  assert.ok(base.minL10 > 28 && base.minL10 < 32);
  assert.ok(base.baseline < 36, 'tonight/later minutes must not inflate the baseline');
});

await test('median robustness keeps one outlier from dominating last-10', () => {
  const steady = minutesBaseline({ gameLog: logFrom([30, 31, 29, 30, 32, 30, 31, 29, 30, 31]), tipoff, slateDate: '2026-12-26' });
  const outlier = minutesBaseline({ gameLog: logFrom([8, 31, 29, 30, 32, 30, 31, 29, 30, 31]), tipoff, slateDate: '2026-12-26' });
  assert.ok(steady.baseline - outlier.baseline < 4, `outlier pulled baseline too far: ${steady.baseline} vs ${outlier.baseline}`);
  assert.ok(outlier.minL10Median >= 29);
});

await test('confirmed bench role pulls a starter-looking recent mean down', () => {
  const games = [
    ...logFrom([18, 16, 17, 19, 18], { starter: false, start: '2026-12-25T00:00:00Z' }),
    ...logFrom([32, 31, 33, 30, 32], { starter: true, start: '2026-12-15T00:00:00Z' }),
  ];
  const asBench = minutesBaseline({
    gameLog: games, tipoff, slateDate: '2026-12-26', confirmedStarter: false,
  });
  const asStarter = minutesBaseline({
    gameLog: games, tipoff, slateDate: '2026-12-26', confirmedStarter: true,
  });
  assert.equal(asBench.role, 'bench');
  assert.equal(asStarter.role, 'starter');
  assert.ok(asBench.baseline < asStarter.baseline, `${asBench.baseline} should be below ${asStarter.baseline}`);
});

await test('rotation bump shrinks when the team-pattern sample is empty', () => {
  const teammates = [
    { id: '2', pos: 'G', unavailable: true, mpg: 32, gsRatio: 0.9 },
    { id: '3', pos: 'F', unavailable: false, mpg: 24 },
    { id: '1', pos: 'G', unavailable: false, mpg: 22 },
  ];
  const rot = rotationAdjustment({
    playerId: '1', pos: 'G', baseline: 22, role: 'bench', confirmedStarter: true,
    teammates, teamGames: [], slateDate: '2026-12-26', tipoff,
  });
  assert.equal(rot.teammatesOut, 1);
  assert.ok(rot.heuristic > 0);
  assert.ok(rot.adj < rot.heuristic, 'no history should shrink the heuristic toward zero');
  assert.ok(rot.adj <= 3.5);
});

await test('team absence pattern uses only prior games and shrinks small samples', () => {
  const teamGames = [
    { date: '2026-12-26T23:00:00Z', players: [{ id: '1', min: 40 }, { id: '2', min: 0 }] }, // tonight — leak
    { date: '2026-12-24T00:00:00Z', players: [{ id: '1', min: 28 }, { id: '2', min: 0 }] },
    { date: '2026-12-22T00:00:00Z', players: [{ id: '1', min: 22 }, { id: '2', min: 34 }] },
  ];
  const rot = rotationAdjustment({
    playerId: '1', pos: 'G', baseline: 22, role: 'starter', confirmedStarter: true,
    teammates: [
      { id: '2', pos: 'G', unavailable: true, mpg: 32, gsRatio: 1 },
      { id: '1', pos: 'G', unavailable: false, mpg: 22 },
    ],
    teamGames, slateDate: '2026-12-26', tipoff,
  });
  assert.equal(rot.patternN, 1);
  assert.ok(rot.patternDelta > 0);
  assert.ok(Math.abs(rot.patternShrunk) < Math.abs(rot.patternDelta));
});

await test('game script is a spread-based mixture, and bench minutes can rise', () => {
  const close = blowoutProbability(-3);
  const blow = blowoutProbability(-14);
  assert.ok(blow.blowoutProb > close.blowoutProb);
  const starter = gameScriptDistribution({ closeMinutes: 34, sd: 3, spread: -14, role: 'starter', baseline: 34 });
  const bench = gameScriptDistribution({ closeMinutes: 14, sd: 4, spread: -14, role: 'bench', baseline: 14 });
  assert.ok(starter.expected < 34, 'starters lose minutes as blowout risk rises');
  assert.ok(bench.expected > 14, 'deep bench can gain garbage-time minutes');
  assert.ok(starter.quantiles.p10 < starter.quantiles.p50 && starter.quantiles.p50 < starter.quantiles.p90);
  const missing = gameScriptDistribution({ closeMinutes: 30, sd: 3, spread: null, role: 'starter', baseline: 30 });
  assert.equal(missing.blowoutProb, 0);
  assert.equal(missing.expected, 30);
});

await test('shadow projection uses prior per-minute rate times predicted minutes', () => {
  const gameLog = logFrom([30, 30, 30, 30, 30, 30, 30, 30, 30, 30]);
  const rate = perMinuteRate(gameLog, 'points', { tipoff, slateDate: '2026-12-26' });
  assert.ok(Math.abs(rate.rate - 0.6) < 1e-9);
  const pred = projectShadowMinutes({
    playerId: '1', pos: 'G', gameLog, tipoff, slateDate: '2026-12-26',
    spread: -4, confirmedStarter: true, capturedAt: '2026-12-26T18:00:00.000Z',
  });
  assert.equal(pred.ok, true);
  assert.equal(pred.shadow, true);
  assert.equal(pred.version, SHADOW_MINUTES_VERSION);
  assert.ok(pred.stats.points != null);
  assert.ok(Math.abs(pred.stats.points - pred.projMinutes * 0.6) < 0.05);
  assert.equal(pred.inputs.spread, -4);
  assert.equal(pred.inputs.spreadCapturedAt, '2026-12-26T18:00:00.000Z');
  assert.equal(pred.inputs.confirmedStarter, true);
});

await test('live projectMinutes is independent of the shadow model', () => {
  const gameLog = logFrom([32, 31, 33, 30, 32, 31, 30, 33, 31, 32]);
  const live = projectMinutes({ gameLog, gameDate: tipoff, spread: -12, gsRatio: 0.9 }, 'NBA');
  const shadow = projectShadowMinutes({
    playerId: '1', gameLog, tipoff, slateDate: '2026-12-26', spread: -12, confirmedStarter: true, gsRatio: 0.9,
  });
  assert.equal(live.ok, true);
  assert.equal(shadow.ok, true);
  assert.notEqual(live.projMinutes, undefined);
  const analyze = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(analyze, /projectMinutes\(/);
  assert.match(analyze, /attachShadowMinutesToSlate/);
  assert.match(analyze, /Live projMinutes, projections, and verdicts stay on/);
  assert.doesNotMatch(analyze, /m\.projMinutes = m\.minutesShadow/);
});

await test('slate attach logs spread, lineup, and injury timestamps without changing live minutes', () => {
  const snapshot = buildInjurySnapshot({
    date: '2026-12-26',
    capturedAt: '2026-12-26T18:05:00.000Z',
    rosterIndex: {
      byId: {
        '1': { id: '1', name: 'Bench Guard', team: 'LAL', pos: 'G' },
        '2': { id: '2', name: 'Star Guard', team: 'LAL', pos: 'G' },
      },
    },
    injuryIdx: { '2': { status: 'Out', available: false, name: 'Star Guard' } },
    schedule: [{ eventId: '401', date: tipoff, home: { abbr: 'LAL' }, away: { abbr: 'BOS' } }],
  });
  const merged = [{
    id: '1', name: 'Bench Guard', pos: 'G', currentTeam: 'LAL', date: '2026-12-26',
    tipoff, gameId: '401', spread: -11.5, projMinutes: 24.5,
    gameLog: logFrom([18, 17, 19, 16, 18, 20, 17, 18, 19, 16]),
    rolePregame: { history: { gsRatio: 0.2, estimatedRole: 'bench' } },
  }];
  attachShadowMinutesToSlate(merged, {
    snapshot,
    confirmedStarters: { '1': true },
    rosterIndex: { byId: { '1': { id: '1', name: 'Bench Guard', team: 'LAL', pos: 'G' }, '2': { id: '2', name: 'Star Guard', team: 'LAL', pos: 'G' } } },
    capturedAt: '2026-12-26T18:05:00.000Z',
  });
  assert.equal(merged[0].projMinutes, 24.5);
  assert.equal(merged[0].minutesShadow.ok, true);
  assert.equal(merged[0].minutesShadow.inputs.spread, -11.5);
  assert.equal(merged[0].minutesShadow.inputs.confirmedStarter, true);
  assert.equal(merged[0].minutesShadow.inputs.injurySnapshotId, snapshot.id);
  assert.ok(merged[0].minutesShadow.rotation.teammatesOut >= 1);
});

await test('prop log stores shadow minutes, spread timestamp, and variant minutes without a new column', () => {
  const pred = projectShadowMinutes({
    playerId: '101', pos: 'G',
    gameLog: logFrom([30, 31, 29, 30, 32, 30, 31, 29, 30, 31]),
    tipoff, slateDate: '2026-12-26', spread: -6.5,
    confirmedStarter: true, capturedAt: '2026-12-26T17:00:00.000Z',
  });
  const compact = compactMinutesShadow(pred, { market: 'points' });
  const [pick] = P.slateLogPicks([{
    player: 'Starter Guard', playerId: '101', market: 'points', side: 'over', line: 19.5,
    projection: 21.1, verdict: 'TAKE', verdictSide: 'over', projMinutes: 31.2,
    minutesShadow: pred, shadowMinutes: compact, shadowStatProjection: compact.projection,
    spread: -6.5, variants: { a: { projection: 21.1 }, minutes: compact },
    shadowTags: ['minutes_shadow'], liveVariant: 'cal',
  }], '2026-12-26');
  const row = P.toLogRow(pick);
  assert.equal(row.projection, 21.1);
  assert.equal(row.live_variant, 'cal');
  assert.equal(row.analysis_context.minutesShadow.shadow, true);
  assert.equal(row.analysis_context.spread, -6.5);
  assert.equal(row.analysis_context.spreadCapturedAt, '2026-12-26T17:00:00.000Z');
  assert.equal(row.analysis_context.minutesShadow.inputs.confirmedStarter, true);
  assert.ok(row.shadow_tags.includes('minutes_shadow'));
  assert.equal(row.variant_reads.minutes.shadow, true);
  assert.equal(row.variant_reads.a.projection, 21.1);
  assert.ok(row.analysis_context.shadowStatProjection != null);
});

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

function shadowPick(extras = {}) {
  const pred = extras.minutesShadow || projectShadowMinutes({
    playerId: '101', pos: 'G',
    gameLog: logFrom([30, 31, 29, 30, 32, 30, 31, 29, 30, 31]),
    tipoff, slateDate: '2026-12-26', spread: extras.spread ?? -8.5,
    confirmedStarter: extras.confirmedStarter ?? true,
    capturedAt: extras.capturedAt || '2026-12-26T17:30:00.000Z',
  });
  const compact = compactMinutesShadow(pred, { market: 'points' });
  return {
    pickId: '2026-12-26|101|points|over',
    date: '2026-12-26',
    gameId: '401',
    player: 'Starter Guard',
    playerId: '101',
    market: 'points',
    side: 'over',
    line: 19.5,
    projection: 21.1,
    verdict: 'TAKE',
    verdictSide: 'over',
    injuryStatus: 'Available',
    teammatesOut: [],
    projMinutes: 31.2,
    confirmedStarter: extras.confirmedStarter ?? true,
    confirmedSource: 'espn_lineup',
    minutesShadow: pred,
    shadowMinutes: compact,
    shadowStatProjection: compact.projection,
    spread: extras.spread ?? -8.5,
    variants: { a: { projection: 21.1 }, minutes: compact },
    shadowTags: ['minutes_shadow'],
    liveVariant: 'a',
    tipoff,
    gameStatus: extras.gameStatus || 'STATUS_SCHEDULED',
    rolePregame: {
      shadow: true,
      confirmed: { starter: extras.confirmedStarter ?? true, role: (extras.confirmedStarter ?? true) ? 'starter' : 'bench', source: 'espn_lineup' },
      projMinutes: 31.2,
    },
    ...extras,
    minutesShadow: pred,
    shadowMinutes: compact,
  };
}

await test('liveFieldsDiffer skip is real: unchanged live reads still refresh shadow minutes pre-tip', async () => {
  const existingPred = projectShadowMinutes({
    playerId: '101', pos: 'G',
    gameLog: logFrom([30, 31, 29, 30, 32, 30, 31, 29, 30, 31]),
    tipoff, slateDate: '2026-12-26', spread: -3,
    confirmedStarter: null, capturedAt: '2026-12-26T16:00:00.000Z',
  });
  const existingCompact = compactMinutesShadow(existingPred, { market: 'points' });
  const existing = {
    pick_id: '2026-12-26|101|points|over',
    date: '2026-12-26',
    game_id: '401',
    line: 19.5,
    latest_line: 19.5,
    verdict: 'TAKE',
    verdict_side: 'over',
    projection: 21.1,
    side: 'over',
    injury_status: 'Available',
    teammates_out: [],
    result: null,
    locked_at: null,
    analysis_context: {
      projMinutes: 31.2,
      minutesShadow: existingPred,
      spread: -3,
      spreadCapturedAt: '2026-12-26T16:00:00.000Z',
      role: { pregame: { shadow: true, projMinutes: 31.2, confirmed: { starter: null, role: null, source: null } }, postgame: null },
    },
    variant_reads: { a: { projection: 21.1 }, minutes: existingCompact },
    shadow_tags: ['minutes_shadow'],
  };
  const pick = shadowPick({ spread: -8.5, confirmedStarter: true, capturedAt: '2026-12-26T17:30:00.000Z' });
  assert.equal(P.shadowFieldsDiffer(existing, pick), true);
  const m = mockFetch(async (c) => {
    if (c.method === 'POST') return { status: 201 };
    if (c.method === 'PATCH') return { status: 200, body: '' };
    if (c.url.includes('date=eq.')) return { status: 200, body: [existing] };
    if (c.url.includes('pick_id=in.')) return { status: 200, body: [existing] };
    return { status: 200, body: [] };
  });
  try {
    const out = await P.refreshLoggedPicks([pick], {
      schedule: [{ eventId: '401', date: tipoff, status: 'STATUS_SCHEDULED', home: { abbr: 'LAL' }, away: { abbr: 'BOS' } }],
      now: new Date('2026-12-26T17:30:00Z'),
    });
    assert.equal(out.shadowUpdated, 1);
    assert.equal(out.rescored, 0);
    assert.deepEqual(out.material, []);
    const patch = m.calls.find((c) => c.method === 'PATCH' && c.body && c.body.analysis_context);
    assert.ok(patch, 'shadow-only refresh should patch analysis_context');
    assert.equal(patch.body.analysis_context.spread, -8.5);
    assert.equal(patch.body.analysis_context.spreadCapturedAt, '2026-12-26T17:30:00.000Z');
    assert.equal(patch.body.analysis_context.minutesShadow.inputs.confirmedStarter, true);
    assert.equal(patch.body.analysis_context.role.pregame.confirmed.starter, true);
    assert.equal(patch.body.analysis_context.role.pregame.projMinutes, 31.2);
    assert.equal(patch.body.analysis_context.projMinutes, 31.2);
    assert.equal(patch.body.variant_reads.minutes.shadow, true);
    assert.equal(patch.body.variant_reads.a.projection, 21.1);
    assert.ok(patch.body.shadow_tags.includes('minutes_shadow'));
    assert.equal(patch.body.verdict, undefined);
    assert.equal(patch.body.projection, undefined);
    assert.equal(patch.body.latest_line, undefined);
    assert.equal(patch.body.rescored_at, undefined);
    assert.equal(m.calls.some((c) => c.method === 'POST' && c.url.includes('nba_prop_log_history')), false);
  } finally {
    m.restore();
  }
});

await test('shadow refresh never rewrites frozen or locked rows', async () => {
  const pick = shadowPick({ spread: -11.5, confirmedStarter: false, capturedAt: '2026-12-26T23:30:00.000Z' });
  const frozen = {
    pick_id: pick.pickId, date: pick.date, game_id: '401', line: 19.5, latest_line: 19.5,
    verdict: 'TAKE', projection: 21.1, side: 'over', injury_status: 'Available', teammates_out: [],
    result: null, locked_at: null,
    analysis_context: { minutesShadow: { inputs: { spread: -3 } }, spread: -3 },
    variant_reads: { a: { projection: 21.1 } }, shadow_tags: [],
  };
  const locked = { ...frozen, locked_at: tipoff };
  for (const row of [frozen, locked]) {
    const started = row === frozen;
    const m = mockFetch(async (c) => {
      if (c.method === 'POST') return { status: 201 };
      if (c.method === 'PATCH') return { status: 200, body: '' };
      if (c.url.includes('date=eq.')) return { status: 200, body: [row] };
      if (c.url.includes('pick_id=in.')) return { status: 200, body: [row] };
      return { status: 200, body: [] };
    });
    try {
      await P.refreshLoggedPicks([pick], {
        schedule: [{
          eventId: '401', date: tipoff,
          status: started ? 'STATUS_IN_PROGRESS' : 'STATUS_SCHEDULED',
          home: { abbr: 'LAL' }, away: { abbr: 'BOS' },
        }],
        now: started ? new Date('2026-12-26T23:30:00Z') : new Date('2026-12-26T17:30:00Z'),
      });
      const shadowPatch = m.calls.find((c) => c.method === 'PATCH' && c.body && c.body.analysis_context);
      assert.equal(shadowPatch, undefined, started ? 'post-tip rows stay frozen' : 'locked rows stay untouched');
    } finally {
      m.restore();
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
