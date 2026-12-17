// test/xBackupPost.test.js
//
// Backup automatic X post: text formatting, banned words, OAuth 1.0a signing,
// and the skip logic (disabled, already posted, too few picks, check failure).
// Run: node --test test/xBackupPost.test.js
// Nothing here talks to X or Supabase: fetch is stubbed and Supabase is a tiny
// local stand-in.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildPostText, composePost, headline, hasBannedWords, xLength, oauthSignature,
  selectFromVerdictBoard, selectFromPropLog, chicagoMidnightUtc, inPostWindow, chicagoNow,
} from '../api/_lib/x/backupPost.js';

const P = (player, market, side, line, extra = {}) => ({ player, market, side, verdictSide: side, line, verdict: 'TAKE', ...extra });
const THREE = [
  P('Andrew Nembhard', 'points', 'under', 14.5),
  P('Morez Johnson Jr.', 'points', 'under', 10.5),
  P('Naji Marshall', 'rebs_asts', 'under', 6.5),
];
const EXPECTED = '3 unders we like tonight 🏀\n\nAndrew Nembhard UNDER 14.5 PTS\nMorez Johnson Jr. UNDER 10.5 PTS\nNaji Marshall UNDER 6.5 R+A\n\nNo locks. We post the misses too.\nFull NBA board + Discord: lyrid.app\n\n21+ | Bet responsibly.';

// ---------------- formatting ----------------
test('formats exactly like the morning picks post', () => {
  assert.equal(buildPostText(THREE), EXPECTED);
  const c = composePost(THREE);
  assert.equal(c.text, EXPECTED);
  assert.ok(c.length <= 280);
});

test('headline adapts', () => {
  assert.equal(headline(THREE), '3 unders we like tonight 🏀');
  assert.equal(headline(THREE.slice(0, 2)), '2 unders we like tonight 🏀');
  assert.equal(headline([THREE[0], P('A B', 'points', 'over', 10.5)]), '2 plays we like tonight 🏀');
  assert.equal(headline([THREE[0], THREE[1], P('A B', 'points', 'over', 10.5)]), "Tonight's top NBA plays 🏀");
  assert.equal(headline([P('A', 'points', 'over', 1), P('B', 'points', 'over', 1), P('C', 'points', 'over', 1)]), "Tonight's top NBA plays 🏀");
});

test('whole-number lines print without .0', () => {
  assert.match(buildPostText([P('A B', 'rebounds', 'under', 10), THREE[0]]), /A B UNDER 10 REB/);
});

test('length: trims to 2 picks when 3 exceed 280, refuses if still too long', () => {
  const long = 'Verylongfirstname Verylonglastname Junior';
  const picks = [P(long, 'points', 'under', 14.5), P(long + 'x', 'points', 'under', 10.5), P(long + 'y', 'rebs_asts', 'under', 6.5)];
  const three = buildPostText(picks);
  assert.ok(xLength(three) > 280, 'fixture should be over 280 with 3 picks: ' + xLength(three));
  const c = composePost(picks);
  assert.equal(c.picks.length, 2);
  assert.ok(c.length <= 280);
  const huge = 'X'.repeat(200);
  assert.equal(composePost([P(huge, 'points', 'under', 1), P(huge, 'points', 'under', 2)]), null);
});

test('x length counts emoji as 2 and lyrid.app as a 23-char link', () => {
  assert.equal(xLength('🏀'), 2);
  assert.equal(xLength('lyrid.app'), 23);
  assert.equal(xLength('abc'), 3);
});

// ---------------- banned words ----------------
test('banned-word check allows "No locks." but blocks lock/guarantee', () => {
  assert.equal(hasBannedWords(EXPECTED), false);
  assert.equal(hasBannedWords('No locks. We post the misses too.'), false);
  assert.equal(hasBannedWords('This is a lock'), true);
  assert.equal(hasBannedWords('LOCKS tonight'), true);
  assert.equal(hasBannedWords('No locks tonight'), true); // not the exact phrase
  assert.equal(hasBannedWords('guaranteed win'), true);
  assert.equal(hasBannedWords('We guarantee it'), true);
  assert.equal(hasBannedWords('clocks and gridlock'), false);
});

test('composePost blocks a pick whose text has a banned word', () => {
  assert.equal(composePost([P('Lock Smith', 'points', 'under', 10.5), THREE[0]]), null);
});

// ---------------- OAuth ----------------
test('OAuth 1.0a signature matches the published Twitter example', () => {
  const sig = oauthSignature({
    method: 'POST',
    url: 'https://api.twitter.com/1.1/statuses/update.json',
    params: {
      status: 'Hello Ladies + Gentlemen, a signed OAuth request!',
      include_entities: 'true',
      oauth_consumer_key: 'xvz1evFS4wEEPTGEFPHBog',
      oauth_nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: '1318622958',
      oauth_token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
      oauth_version: '1.0',
    },
    consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
    tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
  });
  assert.equal(sig, 'hCtSmYh+iHYCEqBWrE7C7hYmtUk=');
});

// ---------------- selection + clock ----------------
test('board selection: TAKE only, one per player, top 3 in board order', () => {
  const board = { take: [
    P('A', 'points', 'under', 10, { playerId: 1 }),
    P('A', 'pra', 'under', 20, { playerId: 1 }),
    P('B', 'points', 'over', 10, { playerId: 2, verdict: 'LEAN' }),
    P('C', 'rebounds', 'under', 5, { playerId: 3 }),
    P('D', 'assists', 'over', 5, { playerId: 4 }),
    P('E', 'assists', 'over', 5, { playerId: 5 }),
  ] };
  assert.deepEqual(selectFromVerdictBoard(board).map(p => p.player), ['A', 'C', 'D']);
});

test('prop log fallback: one per player, strongest relative gap first', () => {
  const rows = [
    { player: 'A', player_id: '1', market: 'points', side: 'under', line: 20, projection: 19 },
    { player: 'B', player_id: '2', market: 'points', side: 'under', line: 10, projection: 6 },
    { player: 'B', player_id: '2', market: 'pra', side: 'under', line: 30, projection: 20 },
    { player: 'C', player_id: '3', market: 'rebounds', side: 'over', line: 5, projection: 6.5 },
  ];
  const out = selectFromPropLog(rows);
  assert.deepEqual(out.map(p => p.player), ['B', 'C', 'A']);
  assert.equal(out[0].market, 'points');
});

test('Chicago window and midnight', () => {
  assert.equal(inPostWindow(11, 29), false);
  assert.equal(inPostWindow(11, 30), true);
  assert.equal(inPostWindow(13, 59), true);
  assert.equal(inPostWindow(14, 0), false);
  assert.equal(chicagoMidnightUtc('2026-12-17').toISOString(), '2026-12-17T06:00:00.000Z');
  assert.equal(chicagoMidnightUtc('2026-07-01').toISOString(), '2026-07-01T05:00:00.000Z');
  assert.deepEqual(chicagoNow(new Date('2026-12-17T17:30:00Z')), { date: '2026-12-17', hour: 11, minute: 30 });
  assert.deepEqual(chicagoNow(new Date('2026-07-01T17:30:00Z')), { date: '2026-07-01', hour: 12, minute: 30 });
});

// ---------------- handler skip logic ----------------
let handler, hooks;
let sb;            // fake supabase server
let published;     // rows in published_insights
let propLog;
let calls;         // recorded X calls
let timeline;      // how the fake X timeline responds
let postStatus;
const realFetch = globalThis.fetch;

function makeRes() {
  const r = { code: 200, body: null };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = () => r;
  return r;
}
const req = (query = {}, auth = 'Bearer test-cron') => ({ method: 'GET', query, headers: auth ? { authorization: auth } : {} });

before(async () => {
  sb = http.createServer((rq, rs) => {
    let raw = '';
    rq.on('data', c => { raw += c; });
    rq.on('end', () => {
      const u = new URL(rq.url, 'http://x');
      const send = (code, obj) => { rs.writeHead(code, { 'Content-Type': 'application/json' }); rs.end(obj == null ? '' : JSON.stringify(obj)); };
      if (u.pathname === '/rest/v1/published_insights') {
        if (rq.method === 'POST') {
          const row = JSON.parse(raw);
          if (published.includes(row.insight_id)) return send(409, { code: '23505', message: 'duplicate key value' });
          published.push(row.insight_id);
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
      if (u.pathname === '/rest/v1/nba_prop_log') return send(200, propLog);
      return send(404, { message: 'not found' });
    });
  });
  await new Promise(r => sb.listen(0, '127.0.0.1', r));

  process.env.CRON_SECRET = 'test-cron';
  process.env.SUPABASE_URL = 'http://127.0.0.1:' + sb.address().port;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
  process.env.X_API_KEY = 'k'; process.env.X_API_SECRET = 's';
  process.env.X_ACCESS_TOKEN = 't'; process.env.X_ACCESS_TOKEN_SECRET = 'ts';
  process.env.X_AUTOPOST_ENABLED = 'true';

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.x.com/')) {
      calls.push({ url: u, method: opts.method || 'GET', auth: opts.headers && opts.headers.Authorization, body: opts.body });
      if (u.includes('/tweets') && u.includes('/users/')) return timeline();
      if (u.endsWith('/2/tweets') && opts.method === 'POST') {
        return new Response(JSON.stringify(postStatus === 201 ? { data: { id: '999', text: 'x' } } : { errors: [{}] }), { status: postStatus });
      }
    }
    if (u.startsWith('https://')) throw new Error('unexpected network call ' + u);
    return realFetch(url, opts);
  };

  const mod = await import('../api/cron/x-backup-post.js');
  handler = mod.default;
  hooks = mod._test;
});

after(() => { globalThis.fetch = realFetch; sb.close(); });

beforeEach(() => {
  published = []; propLog = []; calls = []; postStatus = 201;
  timeline = () => new Response(JSON.stringify({ meta: { result_count: 0 } }), { status: 200 });
  process.env.X_AUTOPOST_ENABLED = 'true';
  hooks.now = new Date('2026-12-17T17:30:00Z'); // 11:30 AM CST
  hooks.loadVerdictBoard = async () => ({ take: THREE.map((p, i) => ({ ...p, playerId: i + 1 })) });
});

const posts = () => calls.filter(c => c.method === 'POST');

test('posts when enabled, in window, nothing posted today', async () => {
  const r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.posted, true, JSON.stringify(r.body));
  assert.equal(posts().length, 1);
  assert.equal(JSON.parse(posts()[0].body).text, EXPECTED);
  assert.match(posts()[0].auth, /^OAuth /);
  assert.deepEqual(published, ['x-backup-2026-12-17']);
  const tl = calls.find(c => c.url.includes('/users/'));
  assert.match(decodeURIComponent(tl.url), /start_time=2026-12-17T06:00:00Z/);
  assert.match(tl.url, /exclude=replies%2Cretweets/);
});

test('requires CRON_SECRET bearer', async () => {
  const r = makeRes();
  await handler(req({}, 'Bearer wrong'), r);
  assert.equal(r.code, 401);
  assert.equal(calls.length, 0);
});

test('disabled by default: no X calls, no writes', async () => {
  delete process.env.X_AUTOPOST_ENABLED;
  let r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.skipped, 'disabled');
  process.env.X_AUTOPOST_ENABLED = 'TRUE';
  r = makeRes();
  await handler(req({ force: '1' }), r);
  assert.equal(r.body.skipped, 'disabled');
  assert.equal(calls.length, 0);
  assert.equal(published.length, 0);
});

test('outside the Chicago 11:30-13:59 window it skips unless forced', async () => {
  hooks.now = new Date('2026-12-17T17:00:00Z'); // 11:00 AM CST
  let r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.skipped, 'outside_post_window');
  hooks.now = new Date('2026-12-17T18:30:00Z'); // 12:30 PM CST, retry run
  r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.posted, true);
});

test('owner already posted today: skip', async () => {
  timeline = () => new Response(JSON.stringify({ data: [{ id: '1', text: 'picks' }], meta: { result_count: 1 } }), { status: 200 });
  const r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.skipped, 'owner_already_posted');
  assert.equal(posts().length, 0);
  assert.equal(published.length, 0);
});

test('already-posted check fails (429 / 403 / error body): fail safe, no post', async () => {
  for (const tl of [
    () => new Response('rate limited', { status: 429 }),
    () => new Response('forbidden', { status: 403 }),
    () => new Response(JSON.stringify({ errors: [{ detail: 'nope' }] }), { status: 200 }),
    () => { throw new Error('network down'); },
  ]) {
    timeline = tl;
    const r = makeRes();
    await handler(req(), r);
    assert.equal(r.body.skipped, 'already_posted_check_failed', JSON.stringify(r.body));
  }
  assert.equal(posts().length, 0);
  assert.equal(published.length, 0);
});

test('fewer than 2 TAKE picks: skip', async () => {
  hooks.loadVerdictBoard = async () => ({ take: [THREE[0]] });
  const r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.skipped, 'too_few_take_picks');
  assert.equal(posts().length, 0);
});

test('falls back to nba_prop_log when the board fails', async () => {
  hooks.loadVerdictBoard = async () => { throw new Error('board down'); };
  propLog = [
    { player: 'A B', player_id: '1', market: 'points', side: 'under', line: 10.5, projection: 7 },
    { player: 'C D', player_id: '2', market: 'rebounds', side: 'under', line: 5.5, projection: 4 },
  ];
  const r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.posted, true, JSON.stringify(r.body));
  assert.equal(r.body.source, 'nba_prop_log');
});

test('once a day: second run skips', async () => {
  let r = makeRes();
  await handler(req(), r);
  r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.skipped, 'already_posted');
  assert.equal(posts().length, 1);
});

test('failed post releases the dedup row so a retry can post', async () => {
  postStatus = 500;
  let r = makeRes();
  await handler(req(), r);
  assert.equal(r.code, 502);
  assert.equal(published.length, 0);
  postStatus = 201;
  r = makeRes();
  await handler(req(), r);
  assert.equal(r.body.posted, true);
});

test('dry run builds text and checks timeline but never posts or writes', async () => {
  delete process.env.X_AUTOPOST_ENABLED;
  const r = makeRes();
  await handler(req({ dry: '1' }), r);
  assert.equal(r.body.dry_run, true);
  assert.equal(r.body.text, EXPECTED);
  assert.equal(r.body.enabled, false);
  assert.equal(r.body.would_skip, null);
  assert.equal(posts().length, 0);
  assert.equal(published.length, 0);
});
