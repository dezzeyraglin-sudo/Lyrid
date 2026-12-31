// Tip-off freeze: post-tip / final games must not rescore nba_prop_log, the
// digest must not edit started-game signals, and grading must use the last
// pre-tip read. Replays the 2026-12-31 05:00 UTC Dec 30 rescan.
// Run: node --test test/nbaPretipFreeze.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';

const P = await import('../api/_lib/nba/propLog.js');
const F = await import('../api/_lib/nba/tipFreeze.js');
const { freezeDigestPlays, applyPretipRead, gameHasStarted } = F;
const { refreshPostedDigest } = await import('../api/_lib/discord/digestRefresh.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATE = '2026-12-30';
const TIP_NO_DET = '2026-12-31T00:00:00Z';
const RESCAN_0500 = new Date('2026-12-31T05:00:35Z');

const SCHEDULE_DEC30 = [
  { eventId: '401910220', date: TIP_NO_DET, status: 'STATUS_FINAL', home: { abbr: 'DET' }, away: { abbr: 'NO' } },
  { eventId: '401910225', date: '2026-12-31T03:00:00Z', status: 'STATUS_FINAL', home: { abbr: 'GS' }, away: { abbr: 'HOU' } },
];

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

test('gameHasStarted is true for ESPN non-pre status or a passed tip time', () => {
  assert.equal(gameHasStarted({ status: 'STATUS_SCHEDULED', date: '2026-12-31T03:00:00Z' }, new Date('2026-12-31T02:59:00Z')), false);
  assert.equal(gameHasStarted({ status: 'STATUS_SCHEDULED', date: '2026-12-31T03:00:00Z' }, new Date('2026-12-31T03:00:00Z')), true);
  assert.equal(gameHasStarted({ status: 'STATUS_IN_PROGRESS', date: '2026-12-31T03:00:00Z' }, new Date('2026-12-31T02:00:00Z')), true);
  assert.equal(gameHasStarted({ status: 'STATUS_FINAL', date: TIP_NO_DET }, RESCAN_0500), true);
});

test('05:00 UTC Dec 30 rescan does not rewrite Zion after NO@DET is final', async () => {
  F._test.fetchSchedule = async () => SCHEDULE_DEC30;
  const existing = {
    pick_id: '2026-12-30|4395628|rebs_asts|under',
    date: DATE,
    game_id: '401910220',
    line: 8.5,
    latest_line: 8.5,
    verdict: 'AVOID',
    verdict_side: 'under',
    projection: 8.1,
    side: 'under',
    injury_status: 'Available',
    teammates_out: [],
    result: null,
    opening_verdict: 'AVOID',
    opening_projection: 7.8,
    rescored_at: '2026-12-30T22:30:21.866Z',
    locked_at: null,
  };
  const m = mockFetch(async (c) => {
    if (c.method === 'POST' && c.url.includes('nba_prop_log_history')) return { status: 201 };
    if (c.method === 'POST') return { status: 201 };
    if (c.method === 'PATCH') return { status: 200, body: '' };
    if (c.url.includes('nba_prop_log_history')) return { status: 200, body: [] };
    if (c.url.includes('date=eq.')) return { status: 200, body: [existing] };
    if (c.url.includes('pick_id=in.')) return { status: 200, body: [existing] };
    return { status: 200, body: [] };
  });
  try {
    await P.logPicks([{
      pickId: existing.pick_id,
      date: DATE,
      gameId: '401910220',
      player: 'Zion Williamson',
      playerId: '4395628',
      market: 'rebs_asts',
      side: 'under',
      line: 8.5,
      projection: 6.3,
      verdict: 'TAKE',
      verdictSide: 'under',
      tipoff: TIP_NO_DET,
      gameStatus: 'STATUS_FINAL',
    }], { schedule: SCHEDULE_DEC30, now: RESCAN_0500 });
    const livePatch = m.calls.find((c) => c.method === 'PATCH' && c.body && (c.body.verdict === 'TAKE' || c.body.projection === 6.3 || c.body.latest_line === 8.5 && c.body.rescored_at));
    assert.equal(livePatch, undefined, 'final-game rescan must not rewrite the live read');
    const lockPatch = m.calls.find((c) => c.method === 'PATCH' && c.body && c.body.locked_verdict === 'AVOID');
    assert.ok(lockPatch, 'first post-tip observation should stamp the pre-tip lock');
    assert.equal(lockPatch.body.locked_projection, 8.1);
  } finally {
    m.restore();
    F._test.fetchSchedule = null;
  }
});

test('missing_from_slate does not AVOID a prop whose game already tipped', async () => {
  const existing = {
    pick_id: '2026-12-30|4871144|rebs_asts|over',
    date: DATE,
    game_id: '401910225',
    player: 'Alperen Sengun',
    market: 'rebs_asts',
    side: 'over',
    line: 16.5,
    latest_line: 16.5,
    verdict: 'LEAN',
    projection: 17.8,
    result: null,
    locked_at: null,
    rescored_at: '2026-12-30T23:00:00Z',
  };
  const m = mockFetch(async (c) => {
    if (c.method === 'POST') return { status: 201 };
    if (c.method === 'PATCH') return { status: 200, body: '' };
    if (c.url.includes('date=eq.')) return { status: 200, body: [existing] };
    if (c.url.includes('pick_id=in.')) return { status: 200, body: [] };
    return { status: 200, body: [] };
  });
  try {
    const out = await P.refreshLoggedPicks([{
      pickId: '2026-12-30|other|points|under',
      date: DATE,
      gameId: '401910225',
      market: 'points',
      side: 'under',
      line: 20.5,
      verdict: 'LEAN',
    }], { schedule: SCHEDULE_DEC30, now: RESCAN_0500 });
    assert.equal(out.superseded, 0);
    const avoid = m.calls.find((c) => c.method === 'PATCH' && c.body && c.body.rescore_reason === 'missing_from_slate');
    assert.equal(avoid, undefined);
  } finally {
    m.restore();
  }
});

test('pre-tip rescan still rewrites a live verdict', async () => {
  const existing = {
    pick_id: '2026-12-30|1|points|under',
    date: DATE,
    game_id: '401910225',
    line: 20.5,
    latest_line: 20.5,
    verdict: 'TAKE',
    projection: 16,
    side: 'under',
    result: null,
  };
  const m = mockFetch(async (c) => {
    if (c.method === 'POST') return { status: 201 };
    if (c.method === 'PATCH') return { status: 200, body: '' };
    if (c.url.includes('date=eq.')) return { status: 200, body: [] };
    if (c.url.includes('pick_id=in.')) return { status: 200, body: [existing] };
    return { status: 200, body: [] };
  });
  try {
    await P.refreshLoggedPicks([{
      pickId: existing.pick_id,
      date: DATE,
      gameId: '401910225',
      player: 'A',
      market: 'points',
      side: 'under',
      line: 20.5,
      projection: 18.2,
      verdict: 'LEAN',
      tipoff: '2026-12-31T03:00:00Z',
      gameStatus: 'STATUS_SCHEDULED',
    }], {
      schedule: [{ eventId: '401910225', date: '2026-12-31T03:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'GS' }, away: { abbr: 'HOU' } }],
      now: new Date('2026-12-30T22:00:00Z'),
    });
    const patch = m.calls.find((c) => c.method === 'PATCH' && c.body && c.body.verdict === 'LEAN');
    assert.ok(patch, 'pre-tip injury/line rescoring still runs');
  } finally {
    m.restore();
  }
});

test('applyPretipRead restores the last history snapshot before tip', () => {
  const row = {
    pick_id: '2026-12-30|4395628|pts_rebs|under',
    verdict: 'LEAN',
    projection: 24,
    line: 27.5,
    latest_line: 25.5,
    opening_verdict: 'TAKE',
    opening_projection: 25.6,
    rescored_at: '2026-12-31T05:00:35.038Z',
  };
  const history = [
    { captured_at: '2026-12-30T21:30:22.118Z', verdict: 'AVOID', projection: 27.1, latest_line: 28.5, line: 28.5 },
    { captured_at: '2026-12-30T22:30:21.866Z', verdict: 'AVOID', projection: 28.2, latest_line: 28.5, line: 28.5 },
    { captured_at: '2026-12-31T05:00:35.855Z', verdict: 'LEAN', projection: 24, latest_line: 25.5, line: 25.5 },
  ];
  const out = applyPretipRead(row, { historyRows: history, tipAt: TIP_NO_DET });
  assert.equal(out.verdict, 'AVOID');
  assert.equal(out.projection, 28.2);
  assert.equal(out.latest_line, 28.5);
  assert.equal(out.pretip_source, 'history');
});

test('locked_at wins even if a post-tip row slipped in', () => {
  const out = applyPretipRead({
    verdict: 'TAKE',
    projection: 6.3,
    latest_line: 8.5,
    locked_at: TIP_NO_DET,
    locked_verdict: 'AVOID',
    locked_projection: 8.1,
    locked_line: 8.5,
    rescored_at: '2026-12-31T05:00:35Z',
  }, { tipAt: TIP_NO_DET });
  assert.equal(out.verdict, 'AVOID');
  assert.equal(out.projection, 8.1);
  assert.equal(out.pretip_source, 'locked');
});

test('digest freeze keeps started-game posts and drops post-tip adds', () => {
  const prev = [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Jabari Smith Jr. vs GS', lean: 'UNDER 20.5', tier: 'STRONG' }];
  const next = [{ sport: 'NBA', market: 'Reb+Ast', matchup: 'Zion Williamson vs DET', lean: 'UNDER 8.5', tier: 'STRONG' }];
  const frozen = freezeDigestPlays(prev, next, SCHEDULE_DEC30, RESCAN_0500);
  assert.deepEqual(frozen.map((p) => p.matchup), ['Jabari Smith Jr. vs GS']);
});

test('digest freeze fails closed when the schedule is missing or a play cannot be matched', () => {
  const prev = [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Jabari Smith Jr. vs GS', lean: 'UNDER 20.5', tier: 'STRONG' }];
  const next = [{ sport: 'NBA', market: 'Reb+Ast', matchup: 'Zion Williamson vs DET', lean: 'UNDER 8.5', tier: 'STRONG' }];
  assert.deepEqual(freezeDigestPlays(prev, next, [], RESCAN_0500).map((p) => p.matchup), ['Jabari Smith Jr. vs GS']);
  assert.deepEqual(freezeDigestPlays(prev, next, null, RESCAN_0500).map((p) => p.matchup), ['Jabari Smith Jr. vs GS']);
  const unmatched = freezeDigestPlays(prev, [{ sport: 'NBA', market: 'Points', matchup: 'Unknown Player', lean: 'UNDER 10.5', tier: 'STRONG' }], SCHEDULE_DEC30, RESCAN_0500);
  assert.deepEqual(unmatched.map((p) => p.matchup), ['Jabari Smith Jr. vs GS']);
});

test('refreshPostedDigest does not add a TAKE from a final game', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('discord_digest_posts') && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify([{
        date: DATE, source: 'generated', message_id: 'msg-1',
        plays: [],
        original_plays: [], corrections: [],
      }]), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    const out = await refreshPostedDigest({
      date: DATE,
      plays: [{ sport: 'NBA', market: 'Reb+Ast', matchup: 'Zion Williamson vs DET', lean: 'UNDER 8.5', tier: 'STRONG' }],
      schedule: SCHEDULE_DEC30,
      now: RESCAN_0500,
    });
    assert.equal(out.skipped, 'unchanged');
    assert.equal(calls.some((c) => c.method === 'PATCH' && c.url.includes('/messages/')), false);
  } finally {
    globalThis.fetch = orig;
  }
});

test('repair script restores from pre-tip history and does not commit by default', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../scripts/repair-nba-pretip-reads-2026-12-30.sql'), 'utf8');
  assert.match(sql, /nba_prop_log_history/);
  assert.match(sql, /401910220/);
  assert.match(sql, /ROLLBACK/);
  assert.doesNotMatch(sql, /select \*/i);
  const lock = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261231_nba_prop_log_pretip_lock.sql'), 'utf8');
  assert.match(lock, /locked_verdict/);
});
