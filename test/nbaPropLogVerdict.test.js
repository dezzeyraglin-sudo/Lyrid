/**
 * nba_prop_log verdict logging — TAKE / LEAN / AVOID normalization, payload
 * shaping, and the graceful fallback when the `verdict` column is not migrated.
 * Run with: node test/nbaPropLogVerdict.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assignVerdict } from '../api/_lib/nba/propVerdict.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

const pick = (o = {}) => ({
  pickId: '2026-12-19|1|points|under', date: '2026-12-19', gameId: 'g1', player: 'A Player', playerId: 1,
  market: 'points', side: 'under', line: 20.5, projection: 17.2, tier: 'PROVISIONAL', regime: 'settled',
  signalsFired: [], engineVersion: 'nba-v4', verdict: 'TAKE', ...o,
});

// mock fetch: scripted responses per call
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
const MISSING = { status: 400, body: { code: 'PGRST204', message: "Could not find the 'verdict' column of 'nba_prop_log' in the schema cache" } };

// ---------- normalization ----------
await test('normalizeVerdict accepts TAKE / LEAN / AVOID case-insensitively', () => {
  assert.strictEqual(P.normalizeVerdict('take'), 'TAKE');
  assert.strictEqual(P.normalizeVerdict(' Lean '), 'LEAN');
  assert.strictEqual(P.normalizeVerdict('AVOID'), 'AVOID');
});
await test('normalizeVerdict returns null for missing / unknown values (never guesses)', () => {
  for (const v of [null, undefined, '', 'PROVISIONAL', 'PASS', 'STRONG', 3]) assert.strictEqual(P.normalizeVerdict(v), null);
});
await test('board verdicts from assignVerdict round-trip through normalization', () => {
  const base = { player: 'A', market: 'points', line: 20.5 };
  const take = assignVerdict({ ...base, side: 'under', lean: 'under', isBet: true, edge: 0.2, projection: 16.1, why: [] });
  const lean = assignVerdict({ ...base, side: 'over', lean: 'over', isBet: false, edge: 0.065, projection: 22, why: [] });
  const avoid = assignVerdict({ ...base, side: 'over', lean: 'over', isBet: true, edge: 0.2, projection: 24, why: ['Injury designation: out'] });
  assert.deepStrictEqual([take, lean, avoid].map((v) => P.normalizeVerdict(v.verdict)), ['TAKE', 'LEAN', 'AVOID']);
});

// ---------- payload shaping ----------
await test('toLogRow stores the verdict and keeps the legacy columns', () => {
  const row = P.toLogRow(pick({ verdict: 'lean', verdictSide: 'under' }));
  assert.strictEqual(row.verdict, 'LEAN');
  assert.strictEqual(row.pick_id, '2026-12-19|1|points|under');
  assert.strictEqual(row.date, '2026-12-19');
  assert.strictEqual(row.game_id, 'g1');
  assert.strictEqual(row.player, 'A Player');
  assert.strictEqual(row.player_id, '1');
  assert.strictEqual(row.market, 'points');
  assert.strictEqual(row.side, 'under');
  assert.strictEqual(row.line, 20.5);
  assert.strictEqual(row.projection, 17.2);
  assert.strictEqual(row.tier, 'PROVISIONAL');
  assert.strictEqual(row.regime, 'settled');
  assert.deepStrictEqual(row.signals, []);
  assert.strictEqual(row.engine_version, 'nba-v4');
  assert.strictEqual(row.verdict_side, 'under');
});
await test('toLogRow writes verdict null when unknown, and omits the key in fallback mode', () => {
  assert.strictEqual(P.toLogRow(pick({ verdict: undefined })).verdict, null);
  assert.ok(!('verdict' in P.toLogRow(pick(), { withVerdict: false })));
  assert.ok(!('verdict_side' in P.toLogRow(pick(), { withVerdictSide: false })));
  assert.ok(!('analysis_context' in P.toLogRow(pick(), { withContext: false })));
});
await test('analyze.js logs the full slate with TAKE / LEAN / AVOID verdicts', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(src, /slateLogPicks\(out\.players \|\| \[\], date\)/);
  const picks = P.slateLogPicks([
    { player: 'A', playerId: 1, market: 'points', side: 'under', line: 20.5, verdict: 'TAKE', verdictSide: 'under' },
    { player: 'B', playerId: 2, market: 'pra', side: 'over', line: 30.5, verdict: 'LEAN', verdictSide: 'over' },
    { player: 'C', playerId: 3, market: 'rebounds', side: 'over', line: 8.5, verdict: 'AVOID', verdictSide: 'under' },
  ], '2026-12-22');
  assert.deepStrictEqual(picks.map((p) => p.verdict), ['TAKE', 'LEAN', 'AVOID']);
  assert.strictEqual(picks[2].verdictSide, 'under');
  assert.strictEqual(picks[2].pickId, '2026-12-22|3|rebounds|over');
});
await test('calibration rows are TAKE plus legacy bets, not LEAN or AVOID', () => {
  assert.strictEqual(P.isBetLogRow({ verdict: 'TAKE' }), true);
  assert.strictEqual(P.isBetLogRow({ verdict: null }), true);
  assert.strictEqual(P.isBetLogRow({ verdict: 'LEAN' }), false);
  assert.strictEqual(P.isBetLogRow({ verdict: 'AVOID' }), false);
});

// ---------- writes ----------
await test('logPicks writes verdict on every row of the batch', async () => {
  const m = mockFetch([{ status: 201 }]);
  try {
    const n = await P.logPicks([pick(), pick({ pickId: 'b', verdict: null })]);
    assert.strictEqual(n, 2);
    assert.strictEqual(m.calls.filter((c) => c.method === "POST").length, 1);
    assert.deepStrictEqual(m.calls[0].body.map((r) => r.verdict), ['TAKE', null]);
  } finally { m.restore(); }
});
await test('logPicks writes LEAN and AVOID verdicts, not only TAKE', async () => {
  const m = mockFetch([{ status: 201 }, { status: 200, body: [] }]);
  try {
    const n = await P.logPicks([pick({ verdict: 'LEAN' }), pick({ pickId: 'b', verdict: 'AVOID', verdictSide: 'over' })]);
    assert.strictEqual(n, 2);
    assert.deepStrictEqual(m.calls[0].body.map((r) => r.verdict), ['LEAN', 'AVOID']);
    assert.strictEqual(m.calls[0].body[1].verdict_side, 'over');
  } finally { m.restore(); }
});
await test('logPicks falls back to writing without verdict_side when that column is missing', async () => {
  const missingSide = { status: 400, body: { code: 'PGRST204', message: "Could not find the 'verdict_side' column of 'nba_prop_log' in the schema cache" } };
  const m = mockFetch([missingSide, { status: 201 }, { status: 200, body: [] }]);
  const ow = console.warn; console.warn = () => {};
  try {
    assert.strictEqual(await P.logPicks([pick()]), 1);
    const posts = m.calls.filter((c) => c.method === 'POST');
    assert.ok('verdict_side' in posts[0].body[0]);
    assert.ok(!('verdict_side' in posts[1].body[0]));
    assert.strictEqual(posts[1].body[0].verdict, 'TAKE');
  } finally { m.restore(); console.warn = ow; }
});
await test('logPicks falls back to writing without verdict when the column is missing (PGRST204)', async () => {
  const m = mockFetch([MISSING, { status: 201 }]);
  const warns = []; const ow = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  try {
    const n = await P.logPicks([pick()]);
    assert.strictEqual(n, 1);
    assert.strictEqual(m.calls.filter((c) => c.method === "POST").length, 2);
    assert.ok('verdict' in m.calls[0].body[0]);
    assert.ok(!('verdict' in m.calls[1].body[0]));
    assert.ok(warns.some((w) => /verdict column missing/.test(w)));
  } finally { m.restore(); console.warn = ow; }
});
await test('logPicks falls back on Postgres 42703 undefined column', async () => {
  const m = mockFetch([{ status: 400, body: { code: '42703', message: 'column "verdict" of relation "nba_prop_log" does not exist' } }, { status: 201 }]);
  const ow = console.warn; console.warn = () => {};
  try {
    assert.strictEqual(await P.logPicks([pick()]), 1);
    assert.strictEqual(m.calls.filter((c) => c.method === "POST").length, 2);
  } finally { m.restore(); console.warn = ow; }
});
await test('logPicks does not retry (and still throws) on unrelated write errors', async () => {
  const m = mockFetch([{ status: 409, body: { code: '23505', message: 'duplicate' } }]);
  try {
    await assert.rejects(P.logPicks([pick()]), /prop-log write 409/);
    assert.strictEqual(m.calls.length, 1);
  } finally { m.restore(); }
});
await test('logPicks surfaces a failure of the fallback write', async () => {
  const m = mockFetch([MISSING, { status: 500, body: 'boom' }]);
  const ow = console.warn; console.warn = () => {};
  try {
    await assert.rejects(P.logPicks([pick()]), /prop-log write 500/);
  } finally { m.restore(); console.warn = ow; }
});

// ---------- reads / audit split ----------
await test('readRowsForDate selects verdict', async () => {
  const m = mockFetch([{ status: 200, body: [{ pick_id: 'a', verdict: 'TAKE', result: 'win' }] }]);
  try {
    const r = await P.readRowsForDate('2026-12-19');
    assert.ok(r.ok && r.verdictAvailable);
    assert.match(m.calls[0].url, /select=[^&]*verdict/);
    assert.strictEqual(r.rows[0].verdict, 'TAKE');
  } finally { m.restore(); }
});
await test('readRowsForDate falls back to verdict-only columns when verdict_side is missing', async () => {
  const missingSide = { code: 'PGRST204', message: "Could not find the 'verdict_side' column of 'nba_prop_log' in the schema cache" };
  const m = mockFetch([
    { status: 400, body: missingSide },
    { status: 400, body: missingSide },
    { status: 400, body: missingSide },
    { status: 200, body: [{ pick_id: 'a', verdict: 'TAKE', result: 'win' }] },
  ]);
  try {
    const r = await P.readRowsForDate('2026-12-19');
    assert.ok(r.ok && r.verdictAvailable);
    assert.strictEqual(m.calls.length, 4);
    assert.match(m.calls[0].url, /verdict_side/);
    assert.doesNotMatch(m.calls[3].url, /verdict_side/);
    assert.strictEqual(r.rows[0].verdict, 'TAKE');
  } finally { m.restore(); }
});
await test('readRowsForDate falls back to legacy columns when verdict is missing', async () => {
  const m = mockFetch([
    { status: 400, body: MISSING.body },
    { status: 400, body: MISSING.body },
    { status: 400, body: MISSING.body },
    { status: 400, body: MISSING.body },
    { status: 200, body: [{ pick_id: 'a', result: 'win' }] },
  ]);
  try {
    const r = await P.readRowsForDate('2026-12-19');
    assert.ok(r.ok);
    assert.strictEqual(r.verdictAvailable, false);
    assert.strictEqual(m.calls.length, 5);
    assert.doesNotMatch(m.calls[4].url, /verdict/);
    assert.strictEqual(r.rows[0].verdict, null);
  } finally { m.restore(); }
});
await test('readRowsForDate still reports a real read failure', async () => {
  const m = mockFetch([{ status: 500, body: 'x' }]);
  try {
    const r = await P.readRowsForDate('2026-12-19');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(m.calls.length, 1);
  } finally { m.restore(); }
});
await test('tallyByVerdict splits the record by TAKE / LEAN / AVOID, legacy rows UNKNOWN', () => {
  const t = P.tallyByVerdict([
    { verdict: 'TAKE', result: 'win' }, { verdict: 'TAKE', result: 'loss' }, { verdict: 'TAKE', result: 'push' },
    { verdict: 'AVOID', result: 'void' }, { verdict: 'LEAN', result: null }, { verdict: null, result: 'win' },
  ]);
  assert.strictEqual(t.TAKE.record, '1-1-1');
  assert.strictEqual(t.AVOID.voids, 1);
  assert.strictEqual(t.LEAN.pending, 1);
  assert.strictEqual(t.UNKNOWN.wins, 1);
});

// ---------- migration ----------
await test('migration adds verdict idempotently with a TAKE/LEAN/AVOID check', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261219_nba_prop_log_verdict.sql'), 'utf8');
  assert.match(sql, /add column if not exists verdict text/i);
  assert.match(sql, /verdict in \('TAKE', 'LEAN', 'AVOID'\)/);
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /\b(drop|delete|truncate)\b/i);
});
await test('migration adds verdict_side idempotently with an over/under check', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261222_nba_prop_log_verdict_side.sql'), 'utf8');
  assert.match(sql, /add column if not exists verdict_side text/i);
  assert.match(sql, /verdict_side in \('over', 'under'\)/);
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /\b(drop|delete|truncate)\b/i);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
