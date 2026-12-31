// Noon digest catch-up, early-rescan slot skip, pretip catch-up plays,
// wrap-up noon-list rebuild, fail-closed corrections, and lyrid-digest export.
// Run: node --test test/nbaDigestCatchupWrapup.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
process.env.CRON_SECRET = 'cron-secret';
process.env.DISCORD_PUBLISH_WEBHOOK = 'https://discord.test/api/webhooks/1/token';

const pretip = await import('../api/_lib/digest/pretipDigest.js');
const digest = await import('../api/cron/post-digest.js');
const rescan = await import('../api/cron/nba-rescan.js');
const freeze = await import('../api/_lib/nba/tipFreeze.js');
const { refreshPostedDigest } = await import('../api/_lib/discord/digestRefresh.js');
const lyrid = await import('../api/digest/lyrid-digest.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATE = '2026-12-31';

const SCHEDULE = [
  { eventId: 'noon', date: '2026-12-31T18:00:00Z', status: 'STATUS_IN_PROGRESS', home: { abbr: 'CHA' }, away: { abbr: 'SA' } },
  { eventId: 'night', date: '2027-01-01T01:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'GS' }, away: { abbr: 'HOU' } },
];

function mockRes() {
  return { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

test('early-tip rescan skips the 12:00 CT digest slot in CST and CDT', async () => {
  const noonTipCst = [{ eventId: '1', date: '2026-12-31T18:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'CHA' }, away: { abbr: 'SA' } }];
  const noonTipCdt = [{ eventId: '2', date: '2026-07-02T17:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'CHA' }, away: { abbr: 'SA' } }];
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-12-31T18:00:00Z'), noonTipCst), false);
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-07-02T17:00:00Z'), noonTipCdt), false);
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-12-31T17:00:00Z'), noonTipCst), true);
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-07-02T16:00:00Z'), noonTipCdt), true);

  freeze._test.fetchSchedule = async () => noonTipCst;
  rescan._test.now = new Date('2026-12-31T18:00:00Z');
  rescan._test.buildDigest = async () => { throw new Error('rescan must not run at noon'); };
  const res = mockRes();
  await rescan.default({ headers: { authorization: 'Bearer cron-secret' }, query: {} }, res);
  assert.equal(res.body.skipped, 'outside_rescan_window');
  rescan._test.now = null;
  rescan._test.buildDigest = null;
  freeze._test.fetchSchedule = null;
});

test('catch-up digest uses last pre-tip reads and leaves out started games', () => {
  const rows = [
    {
      pick_id: 'noon-take', date: DATE, game_id: 'noon', player: 'Early Wing', player_id: '1',
      market: 'points', side: 'under', line: 20.5, latest_line: 18.5, projection: 12,
      verdict: 'TAKE', locked_verdict: 'AVOID', locked_line: 20.5, locked_projection: 19.4,
      locked_at: '2026-12-31T18:00:00Z',
    },
    {
      pick_id: 'night-take', date: DATE, game_id: 'night', player: 'Night Guard', player_id: '2',
      market: 'assists', side: 'over', line: 6.5, latest_line: 6.5, projection: 9.2,
      verdict: 'TAKE',
    },
    {
      pick_id: 'night-live-posttip', date: DATE, game_id: 'noon', player: 'Post Tip Star', player_id: '3',
      market: 'rebounds', side: 'under', line: 8.5, latest_line: 8.5, projection: 4,
      verdict: 'TAKE', locked_verdict: 'LEAN', locked_at: '2026-12-31T18:00:00Z',
    },
  ];
  const built = pretip.buildDigestPlaysFromPretipRows(rows, {
    schedule: SCHEDULE,
    now: new Date('2026-12-31T18:20:00Z'),
    excludeStarted: true,
  });
  assert.deepEqual(built.plays.map((p) => p.matchup.split(' vs ')[0]), ['Night Guard']);
  assert.equal(built.plays[0].lean, 'OVER 6.5');
  assert.ok(!built.plays.some((p) => /Early Wing|Post Tip Star/.test(p.matchup)));
});

test('catch-up ranking prefers locked pre-tip projection over a live post-tip rewrite', () => {
  const rows = [{
    pick_id: 'x', date: DATE, game_id: 'night', player: 'Night Guard', player_id: '2',
    market: 'points', side: 'under', line: 22.5, latest_line: 16.5, projection: 8,
    verdict: 'TAKE', locked_verdict: 'TAKE', locked_line: 22.5, locked_projection: 18.1,
    locked_at: '2026-12-31T20:00:00Z',
  }];
  const built = pretip.buildDigestPlaysFromPretipRows(rows, {
    schedule: [{ eventId: 'night', date: '2027-01-01T01:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'GS' }, away: { abbr: 'HOU' } }],
    now: new Date('2026-12-31T18:20:00Z'),
    excludeStarted: true,
  });
  assert.equal(built.plays[0].lean, 'UNDER 22.5');
});

test('post-digest catch-up dry run builds from pretip rows and does not call live analyze', async () => {
  digest._test.now = new Date('2026-12-31T18:15:00Z'); // 12:15 PM CST
  digest._test.loadSchedule = async () => ([
    { eventId: 'night', date: '2027-01-01T01:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'GS' }, away: { abbr: 'HOU' } },
  ]);
  digest._test.readRows = async () => ({
    ok: true,
    rows: [{
      pick_id: 'n', date: DATE, game_id: 'night', player: 'Night Guard', player_id: '2',
      market: 'points', side: 'under', line: 22.5, latest_line: 22.5, projection: 16,
      verdict: 'TAKE',
    }],
  });
  digest._test.buildDigest = async () => { throw new Error('catch-up must not run live analyze'); };
  const res = mockRes();
  await digest.default({
    headers: { authorization: 'Bearer cron-secret' },
    query: { dry: '1' },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.catch_up, true);
  assert.equal(res.body.source, 'pretip_catchup');
  assert.equal(res.body.plays, 1);
  assert.match(JSON.stringify(res.body.payload), /Night Guard/);
  digest._test.now = null;
  digest._test.loadSchedule = null;
  digest._test.readRows = null;
  digest._test.buildDigest = null;
});

test('refreshPostedDigest does not add or remove plays when the schedule is missing', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('discord_digest_posts') && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify([{
        date: '2026-12-30', source: 'generated', message_id: 'msg-1',
        plays: [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Jabari Smith Jr. vs GS', lean: 'UNDER 20.5', tier: 'STRONG' }],
        original_plays: [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Jabari Smith Jr. vs GS', lean: 'UNDER 20.5', tier: 'STRONG' }],
        corrections: [],
      }]), { status: 200 });
    }
    throw new Error('discord must not be called when freeze fails closed: ' + u);
  };
  try {
    const out = await refreshPostedDigest({
      date: '2026-12-30',
      plays: [{ sport: 'NBA', market: 'Reb+Ast', matchup: 'Zion Williamson vs DET', lean: 'UNDER 8.5', tier: 'STRONG' }],
      schedule: [],
      now: new Date('2026-12-31T05:00:00Z'),
    });
    assert.equal(out.skipped, 'freeze_schedule_unavailable');
  } finally {
    globalThis.fetch = orig;
  }
});

test('refreshPostedDigest edits by message_id when the original id was stored', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    if (u.includes('discord_digest_posts') && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify([{
        date: '2026-12-30', message_id: 'msg-keep',
        plays: [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Tyrese Maxey vs PHX', lean: 'UNDER 29.5', tier: 'STRONG' }],
        original_plays: [], corrections: [],
      }]), { status: 200 });
    }
    if (u.includes('/messages/msg-keep') && init.method === 'PATCH') {
      return new Response(JSON.stringify({ id: 'msg-keep' }), { status: 200 });
    }
    if (u.includes('discord_digest_posts') && init.method === 'PATCH') {
      return new Response('', { status: 204 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    const out = await refreshPostedDigest({
      date: '2026-12-30',
      plays: [],
      schedule: [{ eventId: '1', date: '2026-12-31T02:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'PHX' }, away: { abbr: 'PHI' } }],
      now: new Date('2026-12-30T21:00:00Z'),
    });
    assert.equal(out.edited, true);
    assert.equal(calls.some((c) => c.method === 'POST' && c.url.includes('discord.test')), false);
  } finally {
    globalThis.fetch = orig;
  }
});

test('/api/digest/lyrid-digest exports a handler', async () => {
  assert.equal(typeof lyrid.default, 'function');
  assert.equal(typeof lyrid.lyridBuildDigest, 'function');
  const res = mockRes();
  lyrid.default({ method: 'GET' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.client_only, true);
  const src = fs.readFileSync(path.join(__dirname, '../api/digest/lyrid-digest.js'), 'utf8');
  assert.match(src, /export default function handler/);
});

test('cron catch-up slots cover CST and CDT without sharing the :00/:30 rescan minute', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, '../vercel.json'), 'utf8'));
  const digestSlots = vercel.crons.filter((c) => c.path === '/api/cron/post-digest').map((c) => c.schedule);
  for (const need of ['15 17 * * *', '45 17 * * *', '15 18 * * *', '45 18 * * *', '0 19 * * *', '0 20 * * *', '0 21 * * *']) {
    assert.ok(digestSlots.includes(need), need);
  }
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hourCycle: 'h23',
  });
  assert.equal(hour.format(new Date('2026-12-31T18:15:00Z')), '12:15'); // CST catch-up
  assert.equal(hour.format(new Date('2026-07-02T17:15:00Z')), '12:15'); // CDT catch-up
  assert.equal(hour.format(new Date('2026-12-31T19:00:00Z')), '13:00');
  assert.equal(hour.format(new Date('2026-07-02T18:00:00Z')), '13:00');
  const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261231_digest_noon_snapshot.sql'), 'utf8');
  assert.match(migration, /original_plays/);
  assert.match(migration, /message_id/);
  const backfill = fs.readFileSync(path.join(__dirname, '../scripts/backfill-digest-original-plays-2026-12-30.sql'), 'utf8');
  assert.match(backfill, /ROLLBACK/);
  assert.match(backfill, /2026-12-30/);
});

test('corrections history can rebuild the noon list', () => {
  const current = [{ sport: 'NBA', market: 'Assists', matchup: 'Night Guard vs GS', lean: 'OVER 6.5', tier: 'STRONG' }];
  const corrections = [{
    added: [{ market: 'Assists', matchup: 'Night Guard vs GS', lean: 'OVER 6.5' }],
    pulled: [{ market: 'Points', matchup: 'Alpha One vs XYZ', lean: 'UNDER 20.5' }],
  }];
  const noon = pretip.reconstructNoonPlaysFromCorrections(current, corrections);
  assert.deepEqual(noon.map((p) => p.matchup), ['Alpha One vs XYZ']);
});
