// Line-movement / CLV tracking in api/_lib/nba/propLog.js (non-breaking).
import assert from 'assert';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('  PASS  ' + name); }
  catch (e) { fail++; console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); }
}
const pick = (o = {}) => ({ pickId: 'p1', date: '2026-12-21', player: 'A', playerId: 1, market: 'points', side: 'under', line: 20.5, projection: 17, verdict: 'TAKE', ...o });
function mockFetch(handler) {
  const calls = []; const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const c = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null };
    calls.push(c);
    const r = handler(c) || { status: 200, body: [] };
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? ''), { status: r.status });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}
const MISSING_CLV = { status: 400, body: { code: 'PGRST204', message: "Could not find the 'latest_line' column of 'nba_prop_log' in the schema cache" } };

await test('first capture stores opening line and latest_line when CLV columns exist', async () => {
  const m = mockFetch((c) => (c.method === 'POST' ? { status: 201 } : { status: 200, body: [{ pick_id: 'p1', line: 20.5, latest_line: 20.5, verdict: 'TAKE', projection: 17, injury_status: null, teammates_out: null }] }));
  try {
    await P.logPicks([pick()]);
    const post = m.calls.find((c) => c.method === 'POST');
    assert.strictEqual(post.body[0].line, 20.5);
    assert.strictEqual(post.body[0].latest_line, 20.5);
    assert.strictEqual(post.body[0].opening_verdict, 'TAKE');
    assert.ok(!m.calls.some((c) => c.method === 'PATCH'));
  } finally { m.restore(); }
});
await test('a moved line updates latest_line and live verdict fields, never the opening line', async () => {
  const m = mockFetch((c) => (c.method === 'POST' ? { status: 201 } : c.method === 'PATCH' ? { status: 200, body: '' } : { status: 200, body: [{ pick_id: 'p1', date: '2026-12-21', line: 20.5, latest_line: 20.5, verdict: 'TAKE', projection: 17, side: 'under' }] }));
  try {
    await P.logPicks([pick({ line: 18.5, verdict: 'LEAN', projection: 17.4 })]);
    const patch = m.calls.find((c) => c.method === 'PATCH' && c.body && c.body.latest_line === 18.5);
    assert.ok(patch, 'expected PATCH');
    assert.strictEqual(patch.body.latest_line, 18.5);
    assert.strictEqual(patch.body.verdict, 'LEAN');
    assert.strictEqual(patch.body.projection, 17.4);
    assert.ok(!('line' in patch.body));
    assert.ok(!('side' in patch.body));
    assert.ok(patch.body.line_updated_at);
  } finally { m.restore(); }
});
await test('re-analysis backfills latest_line when the column is still null and the line has not moved', async () => {
  const m = mockFetch((c) => (c.method === 'POST' ? { status: 201 } : c.method === 'PATCH' ? { status: 200, body: '' } : { status: 200, body: [{ pick_id: 'p1', date: '2026-12-21', line: 20.5, latest_line: null, verdict: 'TAKE', projection: 17 }] }));
  try {
    await P.logPicks([pick({ line: 20.5 })]);
    const patch = m.calls.find((c) => c.method === 'PATCH');
    assert.ok(patch, 'expected latest_line backfill PATCH');
    assert.strictEqual(patch.body.latest_line, 20.5);
    assert.ok(!('line' in patch.body));
  } finally { m.restore(); }
});
await test('falls back to insert-only when CLV columns are missing', async () => {
  const m = mockFetch((c) => (c.method === 'POST' && 'latest_line' in c.body[0] ? MISSING_CLV : { status: 201 }));
  try {
    const n = await P.logPicks([pick()]);
    assert.strictEqual(n, 1);
    const posts = m.calls.filter((c) => c.method === 'POST');
    assert.strictEqual(posts.length, 2);
    assert.ok(!('latest_line' in posts[1].body[0]));
    assert.strictEqual(posts[1].body[0].verdict, 'TAKE');
    assert.ok(!m.calls.some((c) => c.method === 'PATCH'));
  } finally { m.restore(); }
});
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
