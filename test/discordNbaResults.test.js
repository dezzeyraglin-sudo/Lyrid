// test/discordNbaResults.test.js
//
// Morning Discord NBA results wrap-up: embed formatting, W-L-P/void math,
// truncation, copy compliance, Chicago/DST window, no-picks skip, ?dry=1,
// ?force=1, ?date=, auth and dedup.
// Run: node --test test/discordNbaResults.test.js
// Nothing here talks to Discord or Supabase: a local HTTP stand-in serves
// nba_prop_log + published_insights and records Discord webhook posts.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  tally, formatRecord, winPct, pickLine, buildResultsEmbed, bannedCopyHits, payloadText,
  chicagoNow, inPostWindow, resultDate, shiftDate, isValidDate, FOOTER_TEXT, DISCORD_DESC_LIMIT,
} from '../api/_lib/discord/nbaResults.js';

const row = (player, market, side, line, result, actual, date = '2026-12-17') =>
  ({ pick_id: date + '|' + player + '|' + market + '|' + side, date, player, market, side, line, result, actual });

const DAY = [
  row('Andrew Nembhard', 'points', 'under', 14.5, 'win', 9),
  row('Morez Johnson Jr.', 'rebounds', 'over', 6.5, 'loss', 5),
  row('Naji Marshall', 'rebs_asts', 'under', 6.5, 'win', 4),
  row('Payton Pritchard', 'points', 'under', 13.5, 'void', null),
  row('Jalen Brunson', 'assists', 'over', 7, 'push', 7),
  row('Pending Guy', 'threes', 'over', 2.5, null, null),
];

// ---------------- math ----------------
test('tally: W-L-P counted, void/DNP excluded, pending separate', () => {
  const t = tally(DAY);
  assert.equal(t.wins, 2);
  assert.equal(t.losses, 1);
  assert.equal(t.pushes, 1);
  assert.equal(t.voids, 1);
  assert.equal(t.pending, 1);
  assert.equal(t.decided, 4);
  assert.equal(t.record, '2-1-1');
  assert.equal(t.winPct, 66.7); // pushes excluded: 2 / 3
});

test('tally: record omits pushes when none; pct null with no decisions', () => {
  assert.equal(tally([row('A', 'points', 'over', 1, 'win', 2), row('B', 'points', 'over', 1, 'loss', 0)]).record, '1-1');
  const onlyVoid = tally([row('A', 'points', 'over', 1, 'void', null)]);
  assert.equal(onlyVoid.decided, 0);
  assert.equal(winPct(onlyVoid), null);
  const onlyPush = tally([row('A', 'points', 'over', 1, 'push', 1)]);
  assert.equal(onlyPush.decided, 1);
  assert.equal(onlyPush.winPct, null);
  assert.equal(formatRecord({ wins: 3, losses: 0, pushes: 0 }), '3-0');
  assert.equal(tally(null).decided, 0);
});

test('pick line shows player, side + line, market, actual and result', () => {
  assert.equal(pickLine(DAY[0]), 'W · Andrew Nembhard UNDER 14.5 PTS → 9');
  assert.equal(pickLine(DAY[1]), 'L · Morez Johnson Jr. OVER 6.5 REB → 5');
  assert.equal(pickLine(DAY[4]), 'Push · Jalen Brunson OVER 7 AST → 7');
  assert.equal(pickLine(row('X', 'pra', 'under', 30.5, 'win', null)), 'W · X UNDER 30.5 PRA → —');
});

// ---------------- embed ----------------
test('embed: title, record, rolling line, picks, voids, footer', () => {
  const day = tally(DAY);
  const rolling = { ...tally([...DAY, row('Old', 'points', 'over', 10, 'win', 12, '2026-11-01'), row('Old2', 'points', 'over', 10, 'loss', 2, '2026-11-01')]), firstDate: '2026-11-01' };
  const p = buildResultsEmbed({ date: '2026-12-17', day, rolling, now: new Date('2026-12-18T12:30:00Z') });
  const e = p.embeds[0];
  assert.equal(p.username, 'Lyrid Signals');
  assert.equal(e.title, 'Lyrid — NBA Results Wrap-Up (2026-12-17)');
  assert.match(e.description, /^\*\*Yesterday: 2-1-1 \(66\.7%\)\*\*/);
  assert.match(e.description, /Season to date: 3-2-1 \(60\.0%\) since 2026-11-01/);
  assert.match(e.description, /1 void\/DNP \(not counted\) · 1 still pending at post time/);
  assert.match(e.description, /L · Morez Johnson Jr\. OVER 6\.5 REB → 5/);
  assert.match(e.description, /W · Andrew Nembhard UNDER 14\.5 PTS → 9/);
  assert.match(e.description, /Push · Jalen Brunson OVER 7 AST → 7/);
  assert.doesNotMatch(e.description, /Payton Pritchard|Pending Guy/);
  // misses listed first
  assert.ok(e.description.indexOf('L · Morez') < e.description.indexOf('W · Andrew'));
  assert.equal(e.footer.text, FOOTER_TEXT);
  assert.match(e.footer.text, /No locks\. We post the misses too\./);
  assert.match(e.footer.text, /21\+ \| Bet responsibly\./);
  assert.equal(p._shown, 4);
});

test('embed: rolling line omitted when unavailable', () => {
  const p = buildResultsEmbed({ date: '2026-12-17', day: tally(DAY), rolling: null });
  assert.doesNotMatch(p.embeds[0].description, /Season to date/);
});

test('embed: truncates long lists under the 4096 description limit', () => {
  const many = [];
  for (let i = 0; i < 400; i++) many.push(row('Very Long Player Name Number ' + i, 'pts_rebs', i % 2 ? 'over' : 'under', 20.5, i % 3 ? 'win' : 'loss', 22));
  const p = buildResultsEmbed({ date: '2026-12-17', day: tally(many) });
  const d = p.embeds[0].description;
  assert.ok(d.length <= DISCORD_DESC_LIMIT, 'length ' + d.length);
  assert.ok(p._shown > 0 && p._shown < 400);
  assert.match(d, new RegExp('…and ' + (400 - p._shown) + ' more'));
  assert.match(d, /^\*\*Yesterday: 266-134 \(66\.5%\)\*\*/);
  // Discord total embed limit is 6000
  const e = p.embeds[0];
  assert.ok(e.title.length + d.length + e.footer.text.length <= 6000);
});

test('embed: short lists are not truncated', () => {
  const p = buildResultsEmbed({ date: '2026-12-17', day: tally(DAY) });
  assert.doesNotMatch(p.embeds[0].description, /more — full results/);
});

// ---------------- copy compliance ----------------
test('copy compliance: clean payload passes; banned words/strings caught', () => {
  const p = buildResultsEmbed({ date: '2026-12-17', day: tally(DAY), rolling: { ...tally(DAY), firstDate: '2026-12-17' } });
  assert.deepEqual(bannedCopyHits(payloadText(p)), []);
  assert.deepEqual(bannedCopyHits('No locks. We post the misses too.'), []);
  assert.ok(bannedCopyHits('Lock of the day').length);
  assert.ok(bannedCopyHits('No locks. But this LOCK hits').length);
  assert.ok(bannedCopyHits('guaranteed profit').length);
  assert.ok(bannedCopyHits('we went 19-7-1').length);
  assert.ok(bannedCopyHits('16-0 run').length);
  assert.ok(bannedCopyHits('H+R+RBI').length);
  assert.ok(bannedCopyHits('NRFI').length);
  // a banned player name would block the post
  const bad = buildResultsEmbed({ date: '2026-12-17', day: tally([row('Lock Smith', 'points', 'over', 1, 'win', 2)]) });
  assert.ok(bannedCopyHits(payloadText(bad)).length);
});

// ---------------- time ----------------
test('Chicago clock and result date across DST', () => {
  // CST (UTC-6): 12:30 UTC = 6:30 AM CT
  let c = chicagoNow(new Date('2026-12-18T12:30:00Z'));
  assert.deepEqual([c.date, c.hour], ['2026-12-18', 6]);
  assert.equal(resultDate(c.date).date, '2026-12-17');
  // CST: 11:30 UTC = 5:30 AM CT -> outside
  c = chicagoNow(new Date('2026-12-18T11:30:00Z'));
  assert.equal(c.hour, 5);
  assert.equal(inPostWindow(c.hour), false);
  // CDT (UTC-5): 11:30 UTC = 6:30 AM CT
  c = chicagoNow(new Date('2026-07-10T11:30:00Z'));
  assert.deepEqual([c.date, c.hour], ['2026-07-10', 6]);
  assert.equal(inPostWindow(c.hour), true);
  // CDT: 12:30 UTC = 7:30 AM CT -> catch-up
  assert.equal(chicagoNow(new Date('2026-07-10T12:30:00Z')).hour, 7);
  // day after DST ends (Nov 1 2026) and month boundary
  assert.equal(resultDate('2026-11-02').date, '2026-11-01');
  assert.equal(shiftDate('2027-01-01', -1), '2026-12-31');
  assert.equal(shiftDate('2028-03-01', -1), '2028-02-29');
  for (const [h, ok] of [[5, false], [6, true], [7, true], [9, true], [10, false], [12, false]]) assert.equal(inPostWindow(h), ok, 'hour ' + h);
});

test('?date override validation', () => {
  assert.deepEqual(resultDate('2026-12-18', '2026-12-10'), { ok: true, date: '2026-12-10', override: true });
  assert.equal(resultDate('2026-12-18', '2026-02-30').ok, false);
  assert.equal(resultDate('2026-12-18', 'yesterday').ok, false);
  assert.equal(isValidDate('2026-12-18'), true);
});

// ---------------- handler ----------------
let sb, handler, hooks;
let propLog, published, dedupBroken, discordPosts, discordStatus, logDown;
const realFetch = globalThis.fetch;

function makeRes() {
  const r = { code: 200, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = () => r;
  return r;
}
const req = (query = {}, auth = 'Bearer test-cron') => ({ method: 'GET', query, headers: auth ? { authorization: auth } : {} });
async function call(query = {}, auth) {
  const r = makeRes();
  await handler(req(query, auth), r);
  return r;
}

before(async () => {
  sb = http.createServer((rq, rs) => {
    let raw = '';
    rq.on('data', c => { raw += c; });
    rq.on('end', () => {
      const u = new URL(rq.url, 'http://x');
      const send = (code, obj) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(obj == null ? '' : JSON.stringify(obj)); };
      if (u.pathname === '/rest/v1/published_insights') {
        if (dedupBroken) return send(404, { code: '42P01', message: 'relation does not exist' });
        if (rq.method === 'POST') {
          const r = JSON.parse(raw);
          if (published.includes(r.insight_id)) return send(409, { code: '23505', message: 'duplicate key value' });
          published.push(r.insight_id);
          return send(201, null);
        }
        if (rq.method === 'DELETE') {
          const id = (u.searchParams.get('insight_id') || '').replace(/^eq\./, '');
          published = published.filter(x => x !== id);
          return send(204, null);
        }
        const id = (u.searchParams.get('insight_id') || '').replace(/^eq\./, '');
        return send(200, published.filter(x => !id || x === id).map(x => ({ insight_id: x })));
      }
      if (u.pathname === '/rest/v1/nba_prop_log') {
        if (logDown) return send(500, { message: 'boom' });
        const limit = Number(u.searchParams.get('limit') || 1000);
        const offset = Number(u.searchParams.get('offset') || 0);
        let rows = propLog.slice();
        const d = u.searchParams.get('date') || '';
        if (d.startsWith('eq.')) rows = rows.filter(r => r.date === d.slice(3));
        if (d.startsWith('lte.')) rows = rows.filter(r => r.date <= d.slice(4));
        const res = u.searchParams.get('result') || '';
        if (res.startsWith('in.')) { const set = res.slice(4, -1).split(','); rows = rows.filter(r => set.includes(r.result)); }
        return send(200, rows.slice(offset, offset + Math.min(limit, 1000)));
      }
      return send(404, { message: 'not found' });
    });
  });
  await new Promise(r => sb.listen(0, '127.0.0.1', r));

  process.env.CRON_SECRET = 'test-cron';
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + sb.address().port;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  process.env.SUPABASE_SERVICE_KEY = 'test-key';
  process.env.DISCORD_PUBLISH_WEBHOOK = 'https://discord.test/api/webhooks/publish';
  delete process.env.DISCORD_RESULTS_WEBHOOK;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://discord.test/')) {
      discordPosts.push({ url: u, body: JSON.parse(opts.body) });
      return new Response(null, { status: discordStatus });
    }
    if (u.startsWith('https://')) throw new Error('unexpected network call ' + u);
    return realFetch(url, opts);
  };

  const mod = await import('../api/cron/post-nba-results.js');
  handler = mod.default;
  hooks = mod._test;
});

after(() => { globalThis.fetch = realFetch; sb.close(); });

beforeEach(() => {
  propLog = [...DAY, row('Old', 'points', 'over', 10, 'win', 12, '2026-12-10'), row('Future', 'points', 'over', 10, 'loss', 2, '2026-12-18')];
  published = []; dedupBroken = false; discordPosts = []; discordStatus = 204; logDown = false;
  hooks.now = new Date('2026-12-18T12:30:00Z'); // 6:30 AM CST
});

test('posts yesterday\'s wrap-up at 6:30 AM CST and claims dedup', async () => {
  const r = await call();
  assert.equal(r.body.posted, true, JSON.stringify(r.body));
  assert.equal(r.body.date, '2026-12-17');
  assert.equal(r.body.record, '2-1-1');
  assert.equal(discordPosts.length, 1);
  assert.match(discordPosts[0].url, /\/publish$/);
  const e = discordPosts[0].body.embeds[0];
  assert.equal(e.title, 'Lyrid — NBA Top Signals Wrap-Up (2026-12-17)');
  assert.equal(r.body.rolling_record, '3-1-1'); // full-board audit stat kept in JSON: Dec 10 win included, Dec 18 excluded
  assert.doesNotMatch(e.description, /Season to date/);
  assert.equal(discordPosts[0].body._shown, undefined);
  assert.deepEqual(published, ['nba-results-2026-12-17']);
});

test('CST 5:30 AM run (11:30 UTC) is outside the window; CDT 6:30 AM run posts', async () => {
  hooks.now = new Date('2026-12-18T11:30:00Z');
  let r = await call();
  assert.equal(r.body.skipped, 'outside_post_window');
  assert.equal(discordPosts.length, 0);
  hooks.now = new Date('2026-07-10T11:30:00Z');
  propLog = [row('Summer', 'points', 'over', 10, 'win', 12, '2026-07-09')];
  r = await call();
  assert.equal(r.body.posted, true, JSON.stringify(r.body));
  assert.equal(r.body.date, '2026-07-09');
});

test('catch-up through 9 AM CT, not after; ?force=1 ignores window but respects dedup', async () => {
  hooks.now = new Date('2026-12-18T15:45:00Z'); // 9:45 AM CST
  let r = await call();
  assert.equal(r.body.posted, true);
  assert.equal(r.body.catch_up, true);
  published = []; discordPosts = [];
  hooks.now = new Date('2026-12-18T16:05:00Z'); // 10:05 AM CST
  r = await call();
  assert.equal(r.body.skipped, 'outside_post_window');
  r = await call({ force: '1' });
  assert.equal(r.body.posted, true);
  r = await call({ force: '1' });
  assert.equal(r.body.skipped, 'already_posted');
  assert.equal(discordPosts.length, 1);
});

test('dedup: second run the same day does not post again', async () => {
  await call();
  const r = await call();
  assert.equal(r.body.skipped, 'already_posted');
  assert.equal(discordPosts.length, 1);
});

test('dedup unavailable: fails safe, posts nothing', async () => {
  dedupBroken = true;
  const r = await call();
  assert.equal(r.body.skipped, 'dedup_unavailable');
  assert.equal(discordPosts.length, 0);
});

test('Discord failure releases the dedup row so a retry can post', async () => {
  discordStatus = 500;
  let r = await call();
  assert.equal(r.code, 502);
  assert.equal(r.body.dedup, 'released_after_failure');
  assert.deepEqual(published, []);
  discordStatus = 204;
  r = await call();
  assert.equal(r.body.posted, true);
});

test('no graded picks yesterday: skips quietly', async () => {
  propLog = [row('A', 'points', 'over', 1, 'void', null), row('B', 'points', 'over', 1, null, null)];
  const r = await call();
  assert.equal(r.code, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.skipped, 'no_graded_picks');
  assert.equal(r.body.date, '2026-12-17');
  assert.equal(discordPosts.length, 0);
  assert.deepEqual(published, []);
});

test('?dry=1 builds payload without posting or writing dedup, any time', async () => {
  hooks.now = new Date('2026-12-18T20:00:00Z'); // 2 PM CST
  const r = await call({ dry: '1' });
  assert.equal(r.body.dry_run, true);
  assert.equal(r.body.record, '2-1-1');
  assert.equal(r.body.payload.embeds[0].title, 'Lyrid — NBA Top Signals Wrap-Up (2026-12-17)');
  assert.equal(r.body.dedup, 'not_claimed');
  assert.equal(r.body.webhook, 'DISCORD_PUBLISH_WEBHOOK');
  assert.equal(discordPosts.length, 0);
  assert.deepEqual(published, []);
});

test('?date= overrides the result date', async () => {
  const r = await call({ dry: '1', date: '2026-12-10' });
  assert.equal(r.body.date, '2026-12-10');
  assert.equal(r.body.record, '1-0');
  const bad = await call({ dry: '1', date: '12/10/2026' });
  assert.equal(bad.code, 400);
});

test('read error is not treated as no picks', async () => {
  logDown = true;
  const r = await call();
  assert.equal(r.code, 502);
  assert.equal(discordPosts.length, 0);
});

test('uses DISCORD_RESULTS_WEBHOOK when set', async () => {
  process.env.DISCORD_RESULTS_WEBHOOK = 'https://discord.test/api/webhooks/results';
  try {
    await call();
    assert.match(discordPosts[0].url, /\/results$/);
  } finally { delete process.env.DISCORD_RESULTS_WEBHOOK; }
});

test('CRON_SECRET bearer required when set', async () => {
  let r = await call({}, 'Bearer wrong');
  assert.equal(r.code, 401);
  r = await call({}, null);
  assert.equal(r.code, 401);
  assert.equal(discordPosts.length, 0);
  delete process.env.CRON_SECRET;
  try {
    r = await call({ dry: '1' }, null);
    assert.equal(r.code, 200);
  } finally { process.env.CRON_SECRET = 'test-cron'; }
});

test('banned copy is never posted', async () => {
  propLog = [row('Lock Smith', 'points', 'over', 1, 'win', 2)];
  const r = await call();
  assert.equal(r.body.skipped, 'banned_copy');
  assert.equal(discordPosts.length, 0);
  assert.deepEqual(published, []);
});
