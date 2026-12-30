/**
 * nba_prop_log write reliability — retry transient fetch failures, chunk large
 * slate inserts, keep first-capture ignore-duplicates, and await the write
 * from analyze so a serverless freeze cannot drop the snapshot.
 * Run with: node test/nbaPropLogWrite.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pregameRoleSnapshot } from '../api/_lib/nba/roleLog.js';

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
  pickId: '2026-12-27|1|points|over', date: '2026-12-27', gameId: 'g1',
  player: 'A Player', playerId: 1, market: 'points', side: 'over',
  line: 20.5, projection: 22.1, verdict: 'TAKE', verdictSide: 'over',
  ...o,
});

function mockFetch(handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const c = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    calls.push(c);
    const r = await handler(c, calls.length);
    if (r instanceof Error) throw r;
    return new Response(r.body == null ? '' : (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)), { status: r.status || 200 });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

await test('isTransientWriteFailure recognizes Node fetch failed and stale-socket causes', () => {
  const err = new TypeError('fetch failed');
  err.cause = { code: 'UND_ERR_SOCKET', message: 'other side closed' };
  assert.equal(P.isTransientWriteFailure(err), true);
  assert.equal(P.isTransientWriteFailure(503), true);
  assert.equal(P.isTransientWriteFailure(409), false);
  assert.match(P.writeErrorMessage(err), /fetch failed/);
  assert.match(P.writeErrorMessage(err), /UND_ERR_SOCKET|other side closed/);
});

await test('logPicks retries a transient fetch failed POST and then writes the slate', async () => {
  let posts = 0;
  const m = mockFetch(async (c) => {
    if (c.method === 'POST') {
      posts++;
      if (posts === 1) {
        const err = new TypeError('fetch failed');
        err.cause = { code: 'UND_ERR_SOCKET', message: 'other side closed' };
        return err;
      }
      return { status: 201 };
    }
    return { status: 200, body: [{ pick_id: pick().pickId, date: '2026-12-27', line: 20.5, latest_line: 20.5, verdict: 'TAKE', projection: 22.1, side: 'over' }] };
  });
  try {
    const n = await P.logPicks([pick()]);
    assert.equal(n, 1);
    assert.equal(posts, 2);
    const post = m.calls.find((c) => c.method === 'POST' && c.body);
    assert.match(post.url, /on_conflict=pick_id/);
    assert.equal(post.body[0].verdict, 'TAKE');
  } finally { m.restore(); }
});

await test('logPicks retries a 503 and does not retry a 409 duplicate conflict', async () => {
  let posts = 0;
  const retry = mockFetch(async (c) => {
    if (c.method === 'POST') {
      posts++;
      return posts === 1 ? { status: 503, body: 'unavailable' } : { status: 201 };
    }
    return { status: 200, body: [{ pick_id: pick().pickId, date: '2026-12-27', line: 20.5, latest_line: 20.5, verdict: 'TAKE', projection: 22.1, side: 'over' }] };
  });
  try {
    assert.equal(await P.logPicks([pick()]), 1);
    assert.equal(posts, 2);
  } finally { retry.restore(); }

  const conflict = mockFetch(async () => ({ status: 409, body: { code: '23505', message: 'duplicate' } }));
  try {
    await assert.rejects(P.logPicks([pick()]), /prop-log write 409/);
    assert.equal(conflict.calls.filter((c) => c.method === 'POST').length, 1);
  } finally { conflict.restore(); }
});

await test('logPicks chunks a full slate and still stores shadow role snapshots', async () => {
  const snap = pregameRoleSnapshot({ projMinutes: 31.2, confirmedStarter: true, confirmedSource: 'espn_lineup' });
  const picks = Array.from({ length: P.WRITE_CHUNK + 5 }, (_, i) => pick({
    pickId: `2026-12-27|${i}|points|over`,
    playerId: i,
    verdict: i % 3 === 0 ? 'TAKE' : (i % 3 === 1 ? 'LEAN' : 'AVOID'),
    rolePregame: snap,
  }));
  const m = mockFetch(async (c) => {
    if (c.method === 'POST') return { status: 201 };
    return { status: 200, body: (c.url.includes('pick_id=in.') ? [] : []) };
  });
  try {
    const n = await P.logPicks(picks);
    assert.equal(n, picks.length);
    const posts = m.calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body.length, P.WRITE_CHUNK);
    assert.equal(posts[1].body.length, 5);
    assert.equal(posts[0].body[0].analysis_context.role.pregame.confirmed.starter, true);
    assert.equal(posts[0].body[0].analysis_context.role.pregame.shadow, true);
    assert.deepEqual(
      [...new Set(posts.flatMap((p) => p.body.map((r) => r.verdict)))].sort(),
      ['AVOID', 'LEAN', 'TAKE'],
    );
    assert.ok(posts.every((p) => p.url.includes('on_conflict=pick_id')));
  } finally { m.restore(); }
});

await test('re-analysis ignore-duplicates the opening line/side and rewrites the live verdict', async () => {
  const m = mockFetch(async (c) => {
    if (c.method === 'POST' && String(c.url).includes('nba_prop_log_history')) return { status: 201 };
    if (c.method === 'POST') {
      assert.match(c.url, /on_conflict=pick_id/);
      return { status: 201 };
    }
    if (c.method === 'PATCH') {
      assert.ok(!('line' in c.body));
      assert.ok(!('side' in c.body));
      return { status: 200, body: '' };
    }
    if (String(c.url).includes('date=eq.')) return { status: 200, body: [] };
    return { status: 200, body: [{ pick_id: pick().pickId, date: '2026-12-27', line: 20.5, latest_line: 20.5, verdict: 'TAKE', projection: 22.1, side: 'over' }] };
  });
  try {
    await P.logPicks([pick({ line: 18.5, verdict: 'AVOID', projection: 21.0 })]);
    const post = m.calls.find((c) => c.method === 'POST' && String(c.url).includes('on_conflict=pick_id'));
    assert.equal(post.body[0].line, 18.5);
    const patch = m.calls.find((c) => c.method === 'PATCH');
    assert.ok(patch);
    assert.equal(patch.body.latest_line, 18.5);
    assert.equal(patch.body.verdict, 'AVOID');
    assert.equal(patch.body.projection, 21.0);
    assert.ok(!('line' in patch.body));
    assert.ok('analysis_context' in patch.body);
  } finally { m.restore(); }
});

await test('analyze awaits the prop-log write and still keeps logging from failing the board', () => {
  const analyze = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(analyze, /await logPicks\(picks\)/);
  assert.doesNotMatch(analyze, /logPicks\(picks\)\.catch/);
  assert.match(analyze, /\[nba prop-log\] write failed/);
  assert.match(analyze, /attachNbaUsageFunnel\(withVerdicts/);
  const grade = fs.readFileSync(path.join(__dirname, '../api/cron/nba-grade.js'), 'utf8');
  assert.match(grade, /gradeSettled\(/);
  assert.match(grade, /GRADE_CONCURRENCY/);
  assert.doesNotMatch(grade, /gradeRoleContext/);
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
  const cron = vercel.crons.find((c) => c.path === '/api/cron/nba-grade');
  assert.equal(cron.schedule, '0 8 * * *');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
