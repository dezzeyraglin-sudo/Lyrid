/**
 * nba_prop_log analysis-context logging — archetype, injury, teammate-out,
 * usage-shift, verdict reasons, and the graceful fallback when the new
 * columns are not migrated.
 * Run with: node test/nbaPropLogContext.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateSlate, toCandidates } from '../api/_lib/nba/nbaBestBets.js';
import { applyAccuracyGuards } from '../api/_lib/nba/accuracyGuards.js';
import { withVerdicts } from '../api/_lib/nba/propVerdict.js';
import { assignArchetype } from '../api/_lib/nba/nbaArchetype.js';
import { projectMinutes } from '../api/_lib/nba/minutesModel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

const nykOut = [
  { name: 'Jalen Brunson', status: 'Out', pos: 'G' },
  { name: 'Miles McBride', status: 'Out', pos: 'G' },
];

const analyzed = (o = {}) => ({
  player: 'Jose Alvarado', playerId: 1, market: 'rebs_asts', side: 'under', line: 6.5,
  projection: 2.3, tier: 'PASS', regime: 'settled', verdict: 'AVOID', verdictSide: 'under',
  verdictReason: 'Teammates OUT (Brunson, McBride) — minutes/usage spike risk',
  why: ['teammate out — usage funnel', 'projected minutes cut (under zone)'],
  archetype: { archetype: 'Playmaking Guard', key: 'PLAYMAKER', signalHint: 'assist-market focus', confidence: 0.7, traits: ['USG 22.0%'], usedShotZone: false },
  injuryStatus: 'Questionable', designation: 'questionable', listedOut: false, listedDoubtful: false,
  injuryFlag: null, pos: 'G', teammatesOut: nykOut, teammateOutRisk: true,
  teammateOutReason: 'Teammates OUT (Brunson, McBride) — minutes/usage spike risk',
  minutesFlags: { teammatesOut: 2, reducedMinutes: true, designation: 'questionable' },
  projMinutes: 18.4, drivers: { usgPct: 18.2, astPct: 31.4, trbPct: 8.1, fg3aRate: 0.41, ftr: 0.22 },
  roleUncertain: false, schemeFlags: { minutesRisk: true }, schemeScore: 41, schemeUnderFactors: 2,
  riskExplanation: 'minutes risk', extremeEdgeWarning: true, extremeEdgeReason: '30%+ gap vs market — verify minutes/role',
  overGuard: false, guardVerdict: 'AVOID', guardReason: 'Teammates OUT (Brunson, McBride) — minutes/usage spike risk',
  lean: 'under', isBet: false, edge: 0.65, engineTier: 'STRONG',
  calibration: { demoted: false, provisional: true, liveRate: null, n: 0 },
  ...o,
});

function mockFetch(responses) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(r.body == null ? '' : (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)), { status: r.status });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

const MISSING_CONTEXT = { status: 400, body: { code: 'PGRST204', message: "Could not find the 'analysis_context' column of 'nba_prop_log' in the schema cache" } };
const MISSING_ARCHETYPE = { status: 400, body: { code: '42703', message: 'column "archetype" of relation "nba_prop_log" does not exist' } };

await test('slateLogPicks carries archetype, injury, teammates, usage and verdict reason', () => {
  const [pick] = P.slateLogPicks([analyzed()], '2026-12-22');
  assert.strictEqual(pick.archetype.archetype, 'Playmaking Guard');
  assert.strictEqual(pick.injuryStatus, 'Questionable');
  assert.strictEqual(pick.teammateOutRisk, true);
  assert.deepStrictEqual(pick.teammatesOut.map((t) => t.name), ['Jalen Brunson', 'Miles McBride']);
  assert.strictEqual(pick.verdictReason, analyzed().verdictReason);
  assert.ok(pick.signalsFired.includes('teammate_out_under_guard'));
  assert.ok(pick.signalsFired.includes('teammate_out'));
  assert.ok(pick.signalsFired.includes('reduced_minutes'));
});

await test('toLogRow writes queryable context columns and a detailed analysis_context snapshot', () => {
  const [pick] = P.slateLogPicks([analyzed({ gameId: 'g1' })], '2026-12-22');
  const row = P.toLogRow(pick);
  assert.strictEqual(row.archetype, 'Playmaking Guard');
  assert.strictEqual(row.archetype_key, 'PLAYMAKER');
  assert.strictEqual(row.injury_status, 'Questionable');
  assert.strictEqual(row.designation, 'questionable');
  assert.strictEqual(row.player_pos, 'G');
  assert.strictEqual(row.teammate_out_risk, true);
  assert.match(row.teammate_out_reason, /Teammates OUT/);
  assert.deepStrictEqual(row.teammates_out, nykOut);
  assert.strictEqual(row.usage_shift.teammatesOutCount, 2);
  assert.strictEqual(row.usage_shift.usageFunnelWhy, true);
  assert.strictEqual(row.usage_shift.usgPct, 18.2);
  assert.strictEqual(row.usage_shift.detector, null);
  assert.strictEqual(row.teammates_out_count, 2);
  assert.strictEqual(row.usage_funnel, false);
  assert.strictEqual(row.usg_pct, 18.2);
  assert.strictEqual(row.verdict_reason, analyzed().verdictReason);
  assert.deepStrictEqual(row.why_reasons, analyzed().why);
  assert.ok(row.signals.includes('teammate_out_under_guard'));
  assert.strictEqual(row.analysis_context.archetype.key, 'PLAYMAKER');
  assert.strictEqual(row.analysis_context.injury.status, 'Questionable');
  assert.strictEqual(row.analysis_context.guards.extremeEdgeWarning, true);
  assert.strictEqual(row.verdict, 'AVOID');
  assert.strictEqual(row.verdict_side, 'under');
});

await test('unknown context stays null rather than invented', () => {
  const row = P.toLogRow({
    pickId: 'x', date: '2026-12-22', market: 'points', side: 'over', line: 20.5, verdict: 'LEAN',
  });
  assert.strictEqual(row.archetype, null);
  assert.strictEqual(row.archetype_key, null);
  assert.strictEqual(row.injury_status, null);
  assert.strictEqual(row.designation, null);
  assert.strictEqual(row.player_pos, null);
  assert.strictEqual(row.teammates_out, null);
  assert.strictEqual(row.teammates_out_count, null);
  assert.strictEqual(row.teammate_out_risk, null);
  assert.strictEqual(row.usage_shift, null);
  assert.strictEqual(row.usage_funnel, null);
  assert.strictEqual(row.usg_pct, null);
  assert.strictEqual(row.verdict_reason, null);
  assert.strictEqual(row.why_reasons, null);
  assert.deepStrictEqual(row.signals, []);
});

await test('toLogRow omits context columns in fallback mode', () => {
  const row = P.toLogRow(P.slateLogPicks([analyzed()], '2026-12-22')[0], { withContext: false });
  for (const col of P.CONTEXT_COLUMNS) assert.ok(!(col in row), col);
  assert.strictEqual(row.verdict, 'AVOID');
});

await test('analyze.js still logs the full slate and now attaches injury / minutes / usage context', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(src, /slateLogPicks\(out\.players \|\| \[\], date\)/);
  assert.match(src, /injuryStatus: m\.injuryStatus/);
  assert.match(src, /minutesFlags: \(m\.minutes && m\.minutes\.flags\)/);
  assert.match(src, /drivers: m\.drivers/);
  assert.match(src, /attachNbaUsageFunnel/);
  assert.match(src, /detectNbaUsageFunnel/);
  assert.doesNotMatch(src, /from ['"].*basketball\/usageFunnel/);
});

await test('evaluate rows keep injury and minutes context for logging without changing isBet fields', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/nbaBestBets.js'), 'utf8');
  assert.match(src, /injuryStatus: mp\.injuryStatus/);
  assert.match(src, /minutesFlags: \(mp\.minutes && mp\.minutes\.flags\)/);
  assert.match(src, /injuryStatus: r\.injuryStatus \|\| null/);
});

await test('logPicks writes the new context fields on every row', async () => {
  const m = mockFetch([{ status: 201 }, { status: 200, body: [] }]);
  try {
    const picks = P.slateLogPicks([analyzed(), analyzed({ player: 'B', playerId: 2, verdict: 'TAKE', teammateOutRisk: false, teammateOutReason: null })], '2026-12-22');
    const n = await P.logPicks(picks);
    assert.strictEqual(n, 2);
    const post = m.calls.find((c) => c.method === 'POST');
    assert.strictEqual(post.body[0].archetype, 'Playmaking Guard');
    assert.strictEqual(post.body[0].injury_status, 'Questionable');
    assert.strictEqual(post.body[0].teammate_out_risk, true);
    assert.strictEqual(post.body[0].usage_shift.usageFunnelWhy, true);
    assert.strictEqual(post.body[0].usage_funnel, false);
    assert.strictEqual(post.body[0].teammates_out_count, 2);
    assert.strictEqual(post.body[0].usg_pct, 18.2);
    assert.strictEqual(post.body[0].verdict_reason, analyzed().verdictReason);
    for (const col of P.CONTEXT_COLUMNS) assert.ok(col in post.body[0], col);
    assert.ok(post.body[0].analysis_context);
    assert.deepStrictEqual(post.body.map((r) => r.verdict), ['AVOID', 'TAKE']);
  } finally { m.restore(); }
});

await test('logPicks falls back when analysis_context is missing (PGRST204)', async () => {
  const m = mockFetch([MISSING_CONTEXT, { status: 201 }, { status: 200, body: [] }]);
  const warns = []; const ow = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  try {
    const n = await P.logPicks(P.slateLogPicks([analyzed()], '2026-12-22'));
    assert.strictEqual(n, 1);
    const posts = m.calls.filter((c) => c.method === 'POST');
    assert.strictEqual(posts.length, 2);
    assert.ok('analysis_context' in posts[0].body[0]);
    for (const col of P.CONTEXT_COLUMNS) assert.ok(!(col in posts[1].body[0]), col);
    assert.strictEqual(posts[1].body[0].verdict, 'AVOID');
    assert.ok(warns.some((w) => /analysis context columns missing/.test(w)));
  } finally { m.restore(); console.warn = ow; }
});

await test('logPicks falls back on Postgres 42703 for a context column', async () => {
  const m = mockFetch([MISSING_ARCHETYPE, { status: 201 }, { status: 200, body: [] }]);
  const ow = console.warn; console.warn = () => {};
  try {
    assert.strictEqual(await P.logPicks(P.slateLogPicks([analyzed()], '2026-12-22')), 1);
    const posts = m.calls.filter((c) => c.method === 'POST');
    assert.strictEqual(posts.length, 2);
    assert.ok(!('archetype' in posts[1].body[0]));
  } finally { m.restore(); console.warn = ow; }
});

await test('grading still patches only result fields', async () => {
  const m = mockFetch([{ status: 200, body: '' }]);
  try {
    assert.strictEqual(await P.gradeOne('2026-12-22|1|rebs_asts|under', 'loss', 8), true);
    assert.strictEqual(m.calls[0].method, 'PATCH');
    assert.deepStrictEqual(Object.keys(m.calls[0].body).sort(), ['actual', 'graded_at', 'locked_result', 'opening_result', 'result']);
  } finally { m.restore(); }
});

await test('every analyzed slate row writes groupable archetype, injury, usage and verdict-reason fields', () => {
  const log = Array.from({ length: 10 }, (_, i) => ({ date: `2026-12-${String(14 - i).padStart(2, '0')}`, min: 31, pts: 18, reb: 4, ast: 6 }));
  const mm = projectMinutes({ gameLog: log, teammatesOut: 2, usgPct: 24 }, 'NBA');
  const mp = {
    id: '99', name: 'Usage Guard', currentTeam: 'NYK', opponent: 'BOS', date: '2026-12-22', pos: 'G',
    injuryStatus: null, availability: { status: null, available: true, raw: null },
    shotProfile: { twoPaPerMin: 0.28, twoPct: 0.48, threePaPerMin: 0.18, threePct: 0.36, ftaPerMin: 0.07, ftPct: 0.82, minutes: { mean: 31, cv: 0.14 } },
    form: { ptsL5: 18, minL5: 31 },
    projMinutes: mm.projMinutes, minutesCV: mm.cv, minutes: { flags: mm.flags },
    drivers: { usgPct: 24.1, astPct: 29.5, trbPct: 7.2, fg3aRate: 0.38, ftr: 0.24 },
    flags: { roleUncertain: false },
    line: { market: 'points', line: 18.5 },
  };
  const teammatesOut = [{ name: 'Star Guard', status: 'Out', pos: 'G' }, { name: 'Wing', status: 'Out', pos: 'F' }];
  const archetype = assignArchetype(mp.drivers);
  const analyzedRows = withVerdicts(toCandidates(evaluateSlate([mp], null, { league: 'NBA' }), { date: mp.date }).map((r) => (
    applyAccuracyGuards({ ...r, teammatesOut, pos: mp.pos, archetype, drivers: mp.drivers, injuryAvailable: true }, { teammatesOut, pos: mp.pos })
  )));
  assert.ok(analyzedRows.length > 0);
  const picks = P.slateLogPicks(analyzedRows, mp.date);
  assert.strictEqual(picks.length, analyzedRows.length);
  for (const pick of picks) {
    const row = P.toLogRow(pick);
    for (const col of ['archetype', 'archetype_key', 'injury_status', 'teammates_out', 'teammates_out_count', 'teammate_out_risk', 'usage_funnel', 'usg_pct', 'verdict_reason', 'analysis_context']) {
      assert.ok(col in row, col);
    }
    assert.ok(row.archetype, 'archetype label required');
    assert.ok(row.archetype_key, 'archetype key required');
    assert.strictEqual(row.injury_status, 'Available');
    assert.strictEqual(row.teammates_out_count, 2);
    assert.strictEqual(row.usage_funnel, false);
    assert.strictEqual(row.usg_pct, 24.1);
    assert.ok(row.verdict_reason, 'verdict reason required');
    assert.strictEqual(row.analysis_context.injury.status, 'Available');
  }
  const under = picks.find((p) => p.side === 'under');
  if (under) assert.strictEqual(P.toLogRow(under).teammate_out_risk, true);
});

await test('graded rows can be grouped by archetype, injury, usage funnel and verdict reason', () => {
  const grouped = P.groupGradedByContext([
    { archetype: 'Playmaking Guard', archetype_key: 'PLAYMAKER', injury_status: 'Available', usage_funnel: true, teammate_out_risk: true, verdict_reason: 'Teammates OUT', market: 'points', result: 'loss' },
    { archetype: 'Playmaking Guard', archetype_key: 'PLAYMAKER', injury_status: 'Available', usage_funnel: true, teammate_out_risk: true, verdict_reason: 'Teammates OUT', market: 'points', result: 'win' },
    { archetype: 'Stretch Big', archetype_key: 'STRETCH_BIG', injury_status: 'Questionable', usage_funnel: false, teammate_out_risk: false, verdict_reason: 'Minutes risk', market: 'rebounds', result: 'loss' },
  ]);
  assert.strictEqual(grouped.archetype['Playmaking Guard'].losses, 1);
  assert.strictEqual(grouped.injury_status.Questionable.losses, 1);
  assert.strictEqual(grouped.usage_funnel.true.total, 2);
  assert.strictEqual(grouped.verdict_reason['Minutes risk'].losses, 1);
});

await test('migration adds analysis-context columns idempotently and does not drop data', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261222_nba_prop_log_analysis_context.sql'), 'utf8');
  for (const col of P.CONTEXT_COLUMNS) {
    assert.match(sql, new RegExp('add column if not exists ' + col + '\\b', 'i'));
  }
  assert.match(sql, /NOT YET APPLIED/);
  assert.match(sql, /Do not apply this from CI or from an agent against production/);
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /\b(drop|delete|truncate)\b/i);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
