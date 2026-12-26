// test/discordTopSignalsWrapup.test.js
//
// Morning Discord wrap-up limited to yesterday's top signals:
// top-signals-only formatting (W / L / Push / DNP / pending, honest record),
// exact posted-digest filtering, pre-migration / unrecorded fallback, and
// full-board audit stats left untouched in the JSON response.
// Run: node --test test/discordTopSignalsWrapup.test.js
// Local HTTP stand-ins serve nba_prop_log, discord_digest_posts and
// published_insights and record Discord posts. No real network.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildTopSignalsEmbed, signalLine, tallySignals, buildResultsEmbed, tally, FOOTER_TEXT,
} from '../api/_lib/discord/nbaResults.js';
// topSignals.js -> propLog.js reads Supabase env at import, so it is imported in before().
let parseDigestPlay, gradeSignal, rankTopSignals, resolveTopSignals, rowsLoggedByDigestTime,
  recordDigestPost, readDigestPost, DIGEST_MAX_PLAYS;

const D = '2026-12-18';
const row = (player, market, side, line, projection, result, actual, extra = {}) => ({
  pick_id: D + '|' + player + '|' + market + '|' + side, date: D, player, market, side, line, projection,
  logged_at: D + 'T12:00:00Z', result, actual, verdict: null, ...extra,
});

// 12 logged props: the board is bigger than the 8 top signals.
const BOARD = [
  row('Alpha One', 'points', 'under', 20.5, 8.0, 'win', 15),        // biggest gap
  row('Bravo Two', 'pra', 'under', 30.5, 14.0, 'loss', 35),
  row('Charlie Three', 'pts_rebs', 'over', 15.5, 27.0, 'win', 29),
  row('Delta Four', 'rebounds', 'over', 5.5, 11.0, 'void', null),
  row('Echo Five', 'assists', 'under', 6.5, 2.5, 'push', 6.5),
  row('Foxtrot Six', 'pts_asts', 'over', 18.5, 27.0, 'loss', 14),
  row('Golf Seven', 'threes', 'over', 1.5, 3.6, 'win', 4),
  row('Hotel Eight', 'rebs_asts', 'under', 9.5, 5.0, 'loss', 12),
  row('India Nine', 'points', 'over', 10.5, 12.0, 'win', 14),       // small gaps: not top 8
  row('Juliet Ten', 'rebounds', 'under', 7.5, 6.8, 'loss', 9),
  row('Kilo Eleven', 'assists', 'over', 3.5, 3.9, 'win', 5),
  row('Late Twelve', 'points', 'under', 25.5, 1.0, 'win', 2, { logged_at: '2026-12-18T23:47:00Z' }), // logged after noon
];

const digestPlay = (player, market, lean, sport = 'NBA') =>
  ({ sport, market, matchup: player + ' vs XYZ', lean, tier: 'STRONG', confidence: '', sample_n: '' });

// ---------------- formatting ----------------
test('signal lines: W, L, Push, DNP and pending, with posted line and actual', () => {
  assert.equal(signalLine({ player: 'A', market: 'points', side: 'under', line: 14.5, actual: 9, result: 'win' }, 0),
    '1. ✅ W · A UNDER 14.5 PTS → 9');
  assert.equal(signalLine({ player: 'B', market: 'pts_rebs', side: 'over', line: 20.5, actual: 17, result: 'loss' }, 1),
    '2. ❌ L · B OVER 20.5 P+R → 17');
  assert.equal(signalLine({ player: 'C', market: 'assists', side: 'over', line: 7, actual: 7, result: 'push' }, 2),
    '3. ➖ Push · C OVER 7 AST → 7');
  assert.equal(signalLine({ player: 'D', market: 'pra', side: 'under', line: 30.5, actual: null, result: 'void' }, 3),
    '4. ⚪ DNP · D UNDER 30.5 PRA → DNP / void (not counted)');
  assert.equal(signalLine({ player: 'E', market: 'threes', side: 'over', line: 2.5, actual: null, result: null }, 4),
    '5. ⏳ Pending · E OVER 2.5 3PT → —');
});

test('top-signals embed: honest record incl. misses, DNPs and pending noted, digest order kept', () => {
  const signals = [
    { player: 'Win Guy', market: 'points', side: 'under', line: 14.5, actual: 9, result: 'win' },
    { player: 'Loss Guy', market: 'rebounds', side: 'over', line: 6.5, actual: 5, result: 'loss' },
    { player: 'Push Guy', market: 'assists', side: 'over', line: 7, actual: 7, result: 'push' },
    { player: 'Dnp Guy', market: 'pra', side: 'under', line: 30.5, actual: null, result: 'void' },
    { player: 'Wait Guy', market: 'threes', side: 'over', line: 2.5, actual: null, result: null },
  ];
  const p = buildTopSignalsEmbed({ date: D, signals, mode: 'posted', now: new Date('2026-12-19T12:30:00Z') });
  const e = p.embeds[0];
  assert.equal(e.title, 'Lyrid — NBA Top Signals Wrap-Up (' + D + ')');
  assert.match(e.description, /^\*\*Yesterday's Top Signals: 1-1-1 \(50\.0%\)\*\*/);
  assert.match(e.description, /1 DNP\/void \(not counted\) · 1 not graded yet/);
  for (const n of ['Win Guy', 'Loss Guy', 'Push Guy', 'Dnp Guy', 'Wait Guy']) assert.match(e.description, new RegExp(n));
  assert.ok(e.description.indexOf('Win Guy') < e.description.indexOf('Loss Guy')); // posted order, not result order
  assert.doesNotMatch(e.description, /Recomputed/);
  assert.doesNotMatch(e.description, /Season to date|Yesterday: /);
  assert.equal(e.footer.text, FOOTER_TEXT);
  assert.equal(p._shown, 5);
});

test('top-signals embed: recomputed fallback is labelled; non-NBA digest plays noted', () => {
  const p = buildTopSignalsEmbed({ date: D, signals: [{ player: 'A', market: 'points', side: 'over', line: 1.5, actual: 3, result: 'win' }], mode: 'recomputed' });
  assert.match(p.embeds[0].description, /Recomputed from the logged board/);
  const q = buildTopSignalsEmbed({ date: D, signals: [], mode: 'posted', otherSports: [{ sport: 'NFL' }, { sport: 'NFL' }] });
  assert.match(q.embeds[0].description, /No NBA top signals were posted/);
  assert.match(q.embeds[0].description, /2 non-NBA top signals \(NFL\) not graded here/);
});

test('full-board embed builder is unchanged (still available for audit use)', () => {
  const p = buildResultsEmbed({ date: D, day: tally(BOARD) });
  assert.equal(p.embeds[0].title, 'Lyrid — NBA Results Wrap-Up (' + D + ')');
});

// ---------------- parsing + grading posted plays ----------------
test('parseDigestPlay reads player, market, side and posted line; non-NBA -> null', () => {
  assert.deepEqual(parseDigestPlay(digestPlay('Grant Williams', 'Pts+Reb', 'UNDER 14.5')),
    { player: 'Grant Williams', market: 'pts_rebs', side: 'under', line: 14.5, tier: 'STRONG', sport: 'NBA' });
  assert.equal(parseDigestPlay({ sport: 'NBA', market: 'Points', matchup: 'Anthony Black (ORL)', lean: 'OVER 12' }).player, 'Anthony Black');
  assert.equal(parseDigestPlay(digestPlay('Some WR', 'Receiving Yards', 'OVER 50.5', 'NFL')), null);
  assert.equal(parseDigestPlay(null), null);
});

test('gradeSignal grades the POSTED line/side against the actual stat; void stays DNP', () => {
  const rows = [
    row('Grant Williams', 'pts_rebs', 'under', 13.5, 8.7, 'loss', 14),
    row('Dnp Man', 'points', 'over', 10.5, 15, 'void', null),
    row('Open Man', 'points', 'over', 10.5, 15, null, null),
  ];
  // posted at 14.5: actual 14 -> under wins even though the logged 13.5 row lost
  const g = gradeSignal(parseDigestPlay(digestPlay('Grant Williams', 'Pts+Reb', 'UNDER 14.5')), rows);
  assert.equal(g.result, 'win');
  assert.equal(g.line, 14.5);
  assert.equal(g.actual, 14);
  assert.equal(gradeSignal({ player: 'Dnp Man', market: 'points', side: 'over', line: 10.5 }, rows).result, 'void');
  assert.equal(gradeSignal({ player: 'Open Man', market: 'points', side: 'over', line: 10.5 }, rows).result, null);
  const miss = gradeSignal({ player: 'Nobody', market: 'points', side: 'over', line: 1.5 }, rows);
  assert.equal(miss.matched, false);
  assert.equal(miss.result, null);
});

// ---------------- fallback ranking ----------------
test('fallback ranking: digest rule (STRONG first, edge desc), capped at 8, skips props logged after noon', () => {
  assert.equal(DIGEST_MAX_PLAYS, 8);
  const pool = rowsLoggedByDigestTime(BOARD, D);
  assert.equal(pool.length, 11);
  const top = rankTopSignals(pool);
  assert.equal(top.length, 8);
  assert.ok(!top.some(r => r.player === 'Late Twelve'), 'late-logged huge gap excluded');
  assert.ok(!top.some(r => ['India Nine', 'Juliet Ten', 'Kilo Eleven'].includes(r.player)));
  const withAvoid = rankTopSignals([...pool, row('Avoid Guy', 'points', 'under', 30.5, 1, 'win', 0, { verdict: 'AVOID' })]);
  assert.ok(!withAvoid.some(r => r.player === 'Avoid Guy'));
  const withLean = rankTopSignals([...pool, row('Lean Guy', 'points', 'under', 30.5, 1, 'win', 0, { verdict: 'LEAN' })]);
  assert.ok(!withLean.some(r => r.player === 'Lean Guy'));
});

test('resolveTopSignals: recorded digest -> exact posted plays only', async () => {
  const plays = [
    digestPlay('Juliet Ten', 'Rebounds', 'UNDER 7.5'),
    digestPlay('Alpha One', 'Points', 'UNDER 20.5'),
    digestPlay('NFL Guy', 'Rushing Yards', 'OVER 60.5', 'NFL'),
    digestPlay('WNBA Guard', 'Points', 'OVER 18.5', 'WNBA'),
  ];
  const top = await resolveTopSignals({ date: D, rows: BOARD, readDigest: async () => ({ status: 'recorded', plays }) });
  assert.equal(top.mode, 'posted');
  assert.deepEqual(top.signals.map(s => s.player), ['Juliet Ten', 'Alpha One']);
  assert.deepEqual(top.signals.map(s => s.result), ['loss', 'win']);
  assert.equal(top.otherSports.length, 1);
  assert.equal(top.otherSports[0].sport, 'WNBA');
});

test('resolveTopSignals: no record / table missing -> recomputed, labelled, max 8, never the full board', async () => {
  const none = await resolveTopSignals({ date: D, rows: BOARD, readDigest: async () => ({ status: 'none' }) });
  assert.equal(none.mode, 'recomputed');
  assert.equal(none.reason, 'digest_not_recorded');
  assert.equal(none.signals.length, 8);
  const missing = await resolveTopSignals({ date: D, rows: BOARD, readDigest: async () => ({ status: 'unavailable', missing: true }) });
  assert.equal(missing.reason, 'digest_record_table_missing');
  assert.equal(missing.signals.length, 8);
});

// ---------------- Supabase helpers ----------------
let sb;
let digestPosts, digestTableMissing, writes;
let propLog, published, posts, digestRows, digestMissing;
const realFetch = globalThis.fetch;
before(async () => {
  sb = http.createServer((rq, rs) => {
    let raw = '';
    rq.on('data', c => { raw += c; });
    rq.on('end', () => {
      const u = new URL(rq.url, 'http://x');
      const send = (code, obj) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(obj == null ? '' : JSON.stringify(obj)); };
      if (u.pathname === '/rest/v1/discord_digest_posts') {
        if (digestTableMissing || digestMissing) return send(404, { code: 'PGRST205', message: "Could not find the table 'public.discord_digest_posts' in the schema cache" });
        if (rq.method === 'POST') {
          const rows = JSON.parse(raw); writes.push(...rows);
          for (const r of rows) if (!digestPosts.some(x => x.date === r.date)) digestPosts.push(r);
          return send(201, null);
        }
        const d = (u.searchParams.get('date') || '').replace(/^eq\./, '');
        return send(200, digestPosts.concat(digestRows || []).filter(x => x.date === d));
      }
      if (u.pathname === '/rest/v1/nba_prop_log') {
        const limit = Number(u.searchParams.get('limit') || 1000);
        const offset = Number(u.searchParams.get('offset') || 0);
        let rows = (propLog || []).slice();
        const d = u.searchParams.get('date') || '';
        if (d.startsWith('eq.')) rows = rows.filter(r => r.date === d.slice(3));
        if (d.startsWith('lte.')) rows = rows.filter(r => r.date <= d.slice(4));
        const res = u.searchParams.get('result') || '';
        if (res.startsWith('in.')) { const set = res.slice(4, -1).split(','); rows = rows.filter(r => set.includes(r.result)); }
        return send(200, rows.slice(offset, offset + Math.min(limit, 1000)));
      }
      if (u.pathname === '/rest/v1/published_insights') {
        if (rq.method === 'POST') { const r = JSON.parse(raw); published = published || []; if (published.includes(r.insight_id)) return send(409, { code: '23505' }); published.push(r.insight_id); return send(201, null); }
        return send(200, []);
      }
      return send(404, { message: 'not found' });
    });
  });
  await new Promise(r => sb.listen(0, '127.0.0.1', r));
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + sb.address().port;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
  process.env.SUPABASE_SERVICE_KEY = 'k';
  ({ parseDigestPlay, gradeSignal, rankTopSignals, resolveTopSignals, rowsLoggedByDigestTime,
    recordDigestPost, readDigestPost, DIGEST_MAX_PLAYS } = await import('../api/_lib/discord/topSignals.js'));
  process.env.CRON_SECRET = 'test-cron';
  process.env.DISCORD_PUBLISH_WEBHOOK = 'https://discord.test/hook';
  const mod = await import('../api/cron/post-nba-results.js');
  handler = mod.default;
  hooks = mod._test;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
  process.env.SUPABASE_SERVICE_KEY = 'k';
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.test/')) { posts.push(JSON.parse(opts.body)); return new Response(null, { status: 204 }); }
    if (u.startsWith('https://')) throw new Error('unexpected network ' + u);
    return realFetch(url, opts);
  };
});
after(() => { sb.close(); globalThis.fetch = realFetch; });
beforeEach(() => { digestPosts = []; digestTableMissing = false; writes = []; });

test('recordDigestPost stores the first 8 plays as shown; first record for a date wins; read back', async () => {
  const plays = Array.from({ length: 10 }, (_, i) => digestPlay('P' + i, 'Points', 'OVER 10.5'));
  const w = await recordDigestPost({ date: D, source: 'generated', plays });
  assert.equal(w.ok, true);
  assert.equal(writes[0].plays.length, 8);
  await recordDigestPost({ date: D, source: 'cached', plays: [] });
  const r = await readDigestPost(D);
  assert.equal(r.status, 'recorded');
  assert.equal(r.plays.length, 8);
  assert.equal(r.source, 'generated');
  assert.equal((await readDigestPost('2026-12-01')).status, 'none');
});

test('recordDigestPost / readDigestPost fail soft when the table is missing (pre-migration)', async () => {
  digestTableMissing = true;
  const w = await recordDigestPost({ date: D, source: 'generated', plays: [digestPlay('A', 'Points', 'OVER 1.5')] });
  assert.equal(w.ok, false);
  assert.equal(w.missing, true);
  const r = await readDigestPost(D);
  assert.equal(r.status, 'unavailable');
  assert.equal(r.missing, true);
});

// ---------------- handler: post-nba-results ----------------
let handler, hooks;


beforeEach(() => {
  propLog = BOARD.map(r => ({ ...r }));
  published = []; posts = []; digestRows = []; digestMissing = false;
  hooks.now = new Date('2026-12-19T12:30:00Z'); // 6:30 AM CST
});

async function call(query = {}) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, setHeader() { return this; } };
  await handler({ method: 'GET', query, headers: { authorization: 'Bearer test-cron' } }, res);
  return res;
}
const fullBoard = tally(BOARD);

test('handler: recorded digest -> Discord post shows exactly the posted top signals', async () => {
  digestRows = [{ date: D, source: 'generated', plays: [
    digestPlay('Kilo Eleven', 'Assists', 'OVER 3.5'),
    digestPlay('Bravo Two', 'Pts+Reb+Ast', 'UNDER 30.5'),
    digestPlay('Delta Four', 'Rebounds', 'OVER 5.5'),
  ] }];
  const r = await call();
  assert.equal(r.body.posted, true, JSON.stringify(r.body));
  const desc = posts[0].embeds[0].description;
  assert.match(desc, /Yesterday's Top Signals: 1-1/);
  assert.match(desc, /Kilo Eleven OVER 3\.5 AST/);
  assert.match(desc, /❌ L · Bravo Two UNDER 30\.5 PRA/);
  assert.match(desc, /DNP · Delta Four/);
  for (const n of ['Alpha One', 'Charlie Three', 'India Nine', 'Late Twelve']) assert.doesNotMatch(desc, new RegExp(n));
  assert.doesNotMatch(desc, /Recomputed/);
  assert.equal(r.body.top_signals.mode, 'posted');
  assert.equal(r.body.top_signals.count, 3);
  // full-board audit stats untouched
  assert.equal(r.body.record, fullBoard.record);
  assert.equal(r.body.wins, fullBoard.wins);
  assert.equal(r.body.losses, fullBoard.losses);
  assert.ok(r.body.by_verdict);
});

test('handler: table missing (pre-migration) -> recomputed top 8, labelled, not the 12-prop board', async () => {
  digestMissing = true;
  const r = await call({ dry: '1' });
  const desc = r.body.payload.embeds[0].description;
  assert.match(desc, /Recomputed from the logged board/);
  assert.equal((desc.match(/^\d+\. /gm) || []).length, 8);
  assert.doesNotMatch(desc, /Late Twelve/);
  assert.equal(r.body.top_signals.mode, 'recomputed');
  assert.equal(r.body.top_signals.reason, 'digest_record_table_missing');
  assert.equal(r.body.record, fullBoard.record);
  assert.equal(r.body.discord_scope, 'top_signals');
  assert.equal(posts.length, 0);
});

test('handler: no recorded row for the date -> recomputed fallback', async () => {
  const r = await call({ dry: '1' });
  assert.equal(r.body.top_signals.mode, 'recomputed');
  assert.equal(r.body.top_signals.reason, 'digest_not_recorded');
  assert.equal(r.body.top_signals.count, 8);
});
