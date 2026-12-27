// NBA prop grader cron: 2:00 AM CT schedule, Chicago slate targeting, and
// unfinished-game safety (live / OT games stay pending until a later run).
// Run: node --test test/nbaGradeCron.test.js
// Nothing here talks to ESPN or Supabase.

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chicagoDateISO } from '../api/_lib/nba/chicagoDate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
delete process.env.CRON_SECRET;
delete process.env.NBA_GRADE_BACKFILL_DAYS;

const { default: gradeHandler } = await import('../api/cron/nba-grade.js');

const RealDate = Date;
const realFetch = globalThis.fetch;

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function freezeAt(iso) {
  const fixed = new RealDate(iso).getTime();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(fixed);
      else super(...args);
    }
    static now() { return fixed; }
  }
  globalThis.Date = FakeDate;
}

function restoreClock() {
  globalThis.Date = RealDate;
}

function mockRes() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

function espnEvent(id, statusName, detail) {
  return {
    id,
    date: '2026-12-26T03:30:00Z',
    competitions: [{
      status: { type: { name: statusName, detail } },
      competitors: [
        { homeAway: 'home', team: { id: '1', abbreviation: 'LAL' }, score: '100' },
        { homeAway: 'away', team: { id: '2', abbreviation: 'GS' }, score: '98' },
      ],
    }],
  };
}

function espnSummary(playerId, name, pts) {
  return {
    header: { competitions: [{ status: { type: { name: 'STATUS_FINAL' } } }] },
    boxscore: {
      players: [{
        team: { abbreviation: 'LAL' },
        statistics: [{
          keys: ['minutes', 'points', 'rebounds', 'assists'],
          athletes: [{
            athlete: { id: String(playerId), displayName: name },
            starter: true,
            didNotPlay: false,
            stats: ['34', String(pts), '5', '4'],
          }],
        }],
      }],
    },
  };
}

const FINAL_EVENT = '401900001';
const LIVE_EVENT = '401900002';

let picks;
let freeRows;
let patches;
let liveGameFinal;
let summaryCalls;

function installFetch() {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();

    if (u.includes('/rest/v1/nba_prop_log') && method === 'GET') {
      return jsonRes(picks.filter((p) => p.result == null).map((p) => ({
        pick_id: p.pick_id, date: p.date, player_id: p.player_id,
        market: p.market, side: p.side, line: p.line,
        analysis_context: p.analysis_context ?? null,
      })));
    }
    if (u.includes('/rest/v1/nba_prop_log') && method === 'PATCH') {
      const id = decodeURIComponent((u.match(/pick_id=eq\.([^&]+)/) || [])[1] || '');
      const body = JSON.parse(init.body || '{}');
      patches.push({ pick_id: id, ...body });
      const row = picks.find((p) => p.pick_id === id);
      if (row && row.result == null && body.result) {
        row.result = body.result;
        row.actual = body.actual;
      }
      if (row && body.analysis_context) row.analysis_context = body.analysis_context;
      return jsonRes({}, 204);
    }
    if (u.includes('/rest/v1/free_sample_log') && method === 'GET') {
      return jsonRes(freeRows.filter((r) => r.result == null));
    }
    if (u.includes('/rest/v1/free_sample_log') && method === 'PATCH') {
      const body = JSON.parse(init.body || '{}');
      const rank = Number((u.match(/rank=eq\.([^&]+)/) || [])[1]);
      const date = decodeURIComponent((u.match(/date=eq\.([^&]+)/) || [])[1] || '');
      patches.push({ table: 'free_sample_log', date, rank, ...body });
      const row = freeRows.find((r) => r.date === date && r.rank === rank);
      if (row && row.result == null) {
        row.result = body.result;
        row.actual = body.actual;
      }
      return jsonRes({}, 204);
    }
    if (u.includes('/scoreboard?dates=20261225')) {
      return jsonRes({
        events: [
          espnEvent(FINAL_EVENT, 'STATUS_FINAL', 'Final'),
          espnEvent(LIVE_EVENT, liveGameFinal ? 'STATUS_FINAL' : 'STATUS_IN_PROGRESS', liveGameFinal ? 'Final/OT' : 'OT'),
        ],
      });
    }
    if (u.includes('/scoreboard?dates=20261226')) {
      return jsonRes({ events: [espnEvent('401900099', 'STATUS_SCHEDULED', 'Scheduled')] });
    }
    if (u.includes(`/summary?event=${FINAL_EVENT}`)) {
      summaryCalls.push(FINAL_EVENT);
      return jsonRes(espnSummary('101', 'Final Guard', 22));
    }
    if (u.includes(`/summary?event=${LIVE_EVENT}`)) {
      summaryCalls.push(LIVE_EVENT);
      if (!liveGameFinal) {
        throw new Error('grader fetched a live/OT box score');
      }
      return jsonRes(espnSummary('202', 'Late Wing', 18));
    }
    throw new Error('unexpected fetch ' + method + ' ' + u);
  };
}

before(() => { installFetch(); });
after(() => {
  globalThis.fetch = realFetch;
  restoreClock();
});

beforeEach(() => {
  picks = [
    { pick_id: 'y-final', date: '2026-12-25', player_id: '101', market: 'points', side: 'over', line: 19.5, result: null,
      analysis_context: { projMinutes: 32, role: { pregame: { shadow: true, projMinutes: 32, confirmed: { starter: null, role: null } }, postgame: null } } },
    { pick_id: 'y-live', date: '2026-12-25', player_id: '202', market: 'points', side: 'under', line: 20.5, result: null,
      analysis_context: { projMinutes: 28, role: { pregame: { shadow: true, projMinutes: 28, confirmed: { starter: null, role: null } }, postgame: null } } },
    { pick_id: 'today', date: '2026-12-26', player_id: '303', market: 'points', side: 'over', line: 10.5, result: null },
  ];
  freeRows = [
    { date: '2026-12-25', sport: 'nba', rank: 1, pick_id: 'free-live', player: 'Late Wing', player_id: '202', market: 'points', side: 'under', line: 20.5, result: null },
  ];
  patches = [];
  summaryCalls = [];
  liveGameFinal = false;
  freezeAt('2026-12-26T08:00:00Z'); // 2:00 AM CST
  installFetch();
});

test('vercel.json runs nba-grade at 08:00 UTC and leaves other crons unchanged', () => {
  const vercel = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'vercel.json'), 'utf8'));
  const byPath = {};
  for (const c of vercel.crons) {
    (byPath[c.path] = byPath[c.path] || []).push(c.schedule);
  }
  assert.deepEqual(byPath['/api/cron/nba-grade'], ['0 8 * * *']);
  assert.deepEqual(byPath['/api/cron/post-nba-results'], ['30 11 * * *', '30 12 * * *']);
  assert.deepEqual(byPath['/api/cron/grade-parlays'], ['0 9 * * *']);
  assert.deepEqual(byPath['/api/cron/post-digest'], ['0 17 * * *', '0 18 * * *']);
});

test('08:00 UTC is 2:00 AM CST / 3:00 AM CDT and is already the next Chicago slate date', () => {
  assert.equal(chicagoDateISO(new RealDate('2026-12-26T08:00:00Z')), '2026-12-26'); // 2:00 AM CST
  assert.equal(chicagoDateISO(new RealDate('2026-12-26T07:59:00Z')), '2026-12-26'); // 1:59 AM CST
  assert.equal(chicagoDateISO(new RealDate('2026-12-26T05:59:00Z')), '2026-12-25'); // 11:59 PM CST
  assert.equal(chicagoDateISO(new RealDate('2026-07-02T08:00:00Z')), '2026-07-02'); // 3:00 AM CDT
  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23',
  });
  assert.equal(Number(hour.format(new RealDate('2026-12-26T08:00:00Z'))), 2);
  assert.equal(Number(hour.format(new RealDate('2026-07-02T08:00:00Z'))), 3);
});

test('2 AM CT grades yesterday\'s final games and leaves live/OT picks pending', async () => {
  const res = mockRes();
  await gradeHandler({ headers: {}, query: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.dates, ['2026-12-25']);
  assert.equal(res.body.graded, 1);
  assert.equal(res.body.pending, 1);
  assert.equal(res.body.voided, 0);
  assert.equal(res.body.freeSamples.pending, 1);
  assert.equal(res.body.freeSamples.graded, 0);

  const graded = patches.filter((p) => p.pick_id === 'y-final' && p.result);
  assert.equal(graded.length, 1);
  assert.equal(graded[0].result, 'win');
  assert.equal(graded[0].actual, 22);

  const rolePatch = patches.find((p) => p.pick_id === 'y-final' && p.analysis_context);
  assert.ok(rolePatch, 'grader writes postgame role facts');
  assert.equal(rolePatch.analysis_context.role.pregame.projMinutes, 32);
  assert.equal(rolePatch.analysis_context.role.pregame.confirmed.starter, null);
  assert.equal(rolePatch.analysis_context.role.postgame.started, true);
  assert.equal(rolePatch.analysis_context.role.postgame.minutes, 34);
  assert.equal(rolePatch.analysis_context.role.postgame.minutesDelta, 2);

  assert.equal(picks.find((p) => p.pick_id === 'y-live').result, null);
  assert.equal(picks.find((p) => p.pick_id === 'today').result, null);
  assert.equal(freeRows[0].result, null);
  assert.deepEqual(summaryCalls, [FINAL_EVENT]);
  assert.ok(!patches.some((p) => p.pick_id === 'y-live' || p.pick_id === 'today'));
  assert.ok(!patches.some((p) => p.table === 'free_sample_log'));
});

test('unfinished games are graded cleanly on the next run once they are final', async () => {
  const first = mockRes();
  await gradeHandler({ headers: {}, query: {} }, first);
  assert.equal(first.body.pending, 1);
  assert.equal(picks.find((p) => p.pick_id === 'y-live').result, null);

  liveGameFinal = true;
  freezeAt('2026-12-27T08:00:00Z'); // next 2:00 AM CST run
  patches = [];
  summaryCalls = [];

  const second = mockRes();
  await gradeHandler({ headers: {}, query: {} }, second);
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.body.dates, ['2026-12-25', '2026-12-26']);
  assert.equal(second.body.graded, 1);
  assert.equal(second.body.voided, 0);
  assert.equal(picks.find((p) => p.pick_id === 'y-live').result, 'win');
  assert.equal(picks.find((p) => p.pick_id === 'y-live').actual, 18);
  assert.equal(picks.find((p) => p.pick_id === 'y-live').analysis_context.role.pregame.projMinutes, 28);
  assert.equal(picks.find((p) => p.pick_id === 'y-live').analysis_context.role.postgame.minutes, 34);
  assert.equal(freeRows[0].result, 'win');
  assert.ok(summaryCalls.includes(LIVE_EVENT));
  // Dec 26 is now yesterday, but that slate is still scheduled, so the pick
  // stays pending instead of being voided.
  assert.equal(picks.find((p) => p.pick_id === 'today').result, null);
  assert.ok(second.body.pending >= 1);
});

test('role logging failure does not block result grading', async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u.includes('/rest/v1/nba_prop_log') && method === 'PATCH') {
      const body = JSON.parse(init.body || '{}');
      if (body.analysis_context) return jsonRes({ error: 'fetch failed' }, 500);
    }
    return orig(url, init);
  };
  const warns = [];
  const ow = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const res = mockRes();
    await gradeHandler({ headers: {}, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.graded, 1);
    assert.equal(picks.find((p) => p.pick_id === 'y-final').result, 'win');
    assert.equal(picks.find((p) => p.pick_id === 'y-final').actual, 22);
    assert.ok(warns.some((w) => /role postgame write failed/.test(w)));
  } finally {
    globalThis.fetch = orig;
    console.warn = ow;
  }
});
