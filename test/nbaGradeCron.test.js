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

const { default: gradeHandler, GRADE_CONCURRENCY } = await import('../api/cron/nba-grade.js');
const { readUngraded, gradeSettled } = await import('../api/_lib/nba/propLog.js');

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

function espnAthlete(playerId, name, minutes, pts, reb, ast, { starter = true, didNotPlay = false } = {}) {
  return {
    athlete: { id: String(playerId), displayName: name },
    starter,
    didNotPlay,
    stats: [String(minutes), String(pts), String(reb), String(ast)],
  };
}

function espnSummary(playerId, name, pts, extras = []) {
  return {
    header: { competitions: [{ status: { type: { name: 'STATUS_FINAL' } } }] },
    boxscore: {
      players: [{
        team: { abbreviation: 'LAL' },
        statistics: [{
          keys: ['minutes', 'points', 'rebounds', 'assists'],
          athletes: [espnAthlete(playerId, name, 34, pts, 5, 4), ...extras],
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
      const parsed = new URL(u);
      const cols = (parsed.searchParams.get('select') || '').split(',').map((c) => c.trim()).filter(Boolean);
      const offset = Number(parsed.searchParams.get('offset') || 0);
      const limit = Number(parsed.searchParams.get('limit') || 1000);
      const page = picks.filter((p) => p.result == null).slice(offset, offset + limit).map((p) => {
        if (!cols.length) return { ...p };
        const out = {};
        for (const c of cols) out[c] = p[c] ?? null;
        return out;
      });
      return jsonRes(page);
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
  assert.deepEqual(byPath['/api/cron/post-digest'], [
    '0 17 * * *', '15 17 * * *', '45 17 * * *',
    '0 18 * * *', '15 18 * * *', '45 18 * * *',
    '0 19 * * *', '0 20 * * *', '0 21 * * *',
  ]);
  assert.deepEqual(byPath['/api/cron/nba-rescan'], ['*/30 15-17 * * *', '*/30 18-23 * * *', '*/30 0-5 * * *']);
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

  const finalPatches = patches.filter((p) => p.pick_id === 'y-final');
  assert.equal(finalPatches.length, 1, 'result and postgame role share one PATCH');
  assert.equal(finalPatches[0].result, 'win');
  assert.equal(finalPatches[0].actual, 22);
  assert.ok(finalPatches[0].graded_at);
  assert.equal(finalPatches[0].analysis_context.role.pregame.projMinutes, 32);
  assert.equal(finalPatches[0].analysis_context.role.pregame.confirmed.starter, null);
  assert.equal(finalPatches[0].analysis_context.role.postgame.started, true);
  assert.equal(finalPatches[0].analysis_context.role.postgame.minutes, 34);
  assert.equal(finalPatches[0].analysis_context.role.postgame.minutesDelta, 2);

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
  const livePatches = patches.filter((p) => p.pick_id === 'y-live');
  assert.equal(livePatches.length, 1, 'the retry also writes result and role together');
  assert.equal(livePatches[0].result, 'win');
  assert.equal(livePatches[0].actual, 18);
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
    assert.equal(picks.find((p) => p.pick_id === 'y-final').analysis_context.role.postgame, null);
    const landed = patches.filter((p) => p.pick_id === 'y-final');
    assert.equal(landed.length, 1);
    assert.equal(landed[0].result, 'win');
    assert.equal(landed[0].analysis_context, undefined);
    assert.ok(warns.some((w) => /role postgame write failed/.test(w)));
  } finally {
    globalThis.fetch = orig;
    console.warn = ow;
  }
});

test('a missing player_id still grades from the player name in one PATCH', async () => {
  picks.push({
    pick_id: 'jaylen-pr',
    date: '2026-12-25',
    player_id: null,
    player: 'Jaylen Brown',
    market: 'pts_rebs',
    side: 'under',
    line: 25.5,
    result: null,
    analysis_context: {
      projMinutes: 33,
      role: { pregame: { shadow: true, projMinutes: 33, confirmed: { starter: true, role: 'starter' } }, postgame: null },
    },
  });
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes(`/summary?event=${FINAL_EVENT}`)) {
      summaryCalls.push(FINAL_EVENT);
      return jsonRes(espnSummary('101', 'Final Guard', 22, [
        espnAthlete('999', 'Jaylen Brown', 36, 14, 8, 3),
      ]));
    }
    return orig(url, init);
  };
  try {
    const res = mockRes();
    await gradeHandler({ headers: {}, query: {} }, res);
    assert.equal(res.statusCode, 200);
    const landed = patches.filter((p) => p.pick_id === 'jaylen-pr');
    assert.equal(landed.length, 1);
    assert.equal(landed[0].result, 'win');
    assert.equal(landed[0].actual, 22);
    assert.equal(landed[0].analysis_context.role.pregame.confirmed.starter, true);
    assert.equal(landed[0].analysis_context.role.postgame.started, true);
    assert.equal(landed[0].analysis_context.role.postgame.minutes, 36);
    assert.equal(landed[0].analysis_context.role.postgame.minutesDelta, 3);
  } finally {
    globalThis.fetch = orig;
  }
});

test('a 1,200-row slate writes one PATCH per row and stays within the concurrency cap', async () => {
  const n = 1200;
  picks = Array.from({ length: n }, (_, i) => ({
    pick_id: `row-${String(i).padStart(4, '0')}`,
    date: '2026-12-25',
    player: 'Final Guard',
    player_id: '101',
    market: 'points',
    side: 'over',
    line: 19.5,
    result: null,
    analysis_context: { projMinutes: 32, role: { pregame: { projMinutes: 32 }, postgame: null } },
  }));
  freeRows = [];
  let inflight = 0;
  let maxInflight = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = String(init?.method || 'GET').toUpperCase();
    const isGradePatch = u.includes('/rest/v1/nba_prop_log') && method === 'PATCH';
    if (isGradePatch) {
      inflight += 1;
      if (inflight > maxInflight) maxInflight = inflight;
      await Promise.resolve();
    }
    try {
      return await orig(url, init);
    } finally {
      if (isGradePatch) inflight -= 1;
    }
  };
  try {
    const res = mockRes();
    await gradeHandler({ headers: {}, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.graded, n);
    assert.equal(res.body.pending, 0);
    assert.equal(res.body.voided, 0);
    const gradePatches = patches.filter((p) => p.pick_id && p.pick_id.startsWith('row-'));
    assert.equal(gradePatches.length, n);
    assert.equal(new Set(gradePatches.map((p) => p.pick_id)).size, n);
    for (const p of gradePatches) {
      assert.equal(p.result, 'win');
      assert.equal(p.actual, 22);
      assert.ok(p.graded_at);
      assert.equal(p.analysis_context.role.postgame.minutes, 34);
      assert.equal(Object.keys(p).filter((k) => k !== 'pick_id').sort().join(','), 'actual,analysis_context,graded_at,locked_result,opening_result,result');
    }
    assert.equal(maxInflight, GRADE_CONCURRENCY);
    assert.equal(inflight, 0);
  } finally {
    globalThis.fetch = orig;
  }
});

test('readUngraded selects player, orders by pick_id, and pages past 1000 rows', async () => {
  const urls = [];
  const all = Array.from({ length: 1001 }, (_, i) => ({
    pick_id: `p${String(i).padStart(4, '0')}`,
    date: '2026-12-27',
    player: i === 1000 ? 'Jaylen Brown' : `Player ${i}`,
    player_id: String(1000 + i),
    market: 'pts_rebs',
    side: 'under',
    line: 25.5,
    analysis_context: null,
  }));
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    const parsed = new URL(u);
    const select = parsed.searchParams.get('select') || '';
    assert.match(select, /(^|,)player(,|$)/);
    assert.equal(parsed.searchParams.get('order'), 'pick_id.asc');
    const offset = Number(parsed.searchParams.get('offset') || 0);
    const limit = Number(parsed.searchParams.get('limit') || 0);
    assert.equal(limit, 1000);
    return jsonRes(all.slice(offset, offset + limit));
  };
  try {
    const rows = await readUngraded();
    assert.equal(rows.length, 1001);
    assert.equal(new Set(rows.map((r) => r.pick_id)).size, 1001);
    assert.equal(rows.find((r) => r.player === 'Jaylen Brown').market, 'pts_rebs');
    assert.equal(urls.length, 2);
    assert.match(urls[0], /offset=0/);
    assert.match(urls[1], /offset=1000/);
  } finally {
    installFetch();
  }
});

test('readUngraded keeps player and order when analysis_context is unavailable', async () => {
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.includes('analysis_context')) {
      return jsonRes({ code: 'PGRST204', message: "Could not find the 'analysis_context' column of 'nba_prop_log' in the schema cache" }, 400);
    }
    const parsed = new URL(u);
    assert.match(parsed.searchParams.get('select') || '', /(^|,)player(,|$)/);
    assert.equal(parsed.searchParams.get('order'), 'pick_id.asc');
    assert.doesNotMatch(parsed.searchParams.get('select') || '', /analysis_context/);
    return jsonRes([{
      pick_id: 'jaylen-pr', date: '2026-12-27', player: 'Jaylen Brown', player_id: '7',
      market: 'pts_rebs', side: 'under', line: 25.5,
    }]);
  };
  try {
    const rows = await readUngraded();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].player, 'Jaylen Brown');
    assert.equal(urls.length, 2);
    assert.match(urls[0], /analysis_context/);
    assert.doesNotMatch(urls[1], /analysis_context/);
  } finally {
    installFetch();
  }
});

test('gradeSettled writes result and postgame role in one PATCH', async () => {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ method: String(init.method || 'GET').toUpperCase(), body: JSON.parse(init.body) });
    return jsonRes('', 204);
  };
  try {
    const ok = await gradeSettled('2026-12-27|jaylen|pts_rebs|under', 'win', 22, {
      projMinutes: 33,
      injury: { status: 'Available' },
      role: { pregame: { projMinutes: 33, confirmed: { starter: true, role: 'starter' } }, postgame: null },
    }, { starter: true, min: 36, dnp: false });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'PATCH');
    assert.deepEqual(Object.keys(calls[0].body).sort(), ['actual', 'analysis_context', 'graded_at', 'locked_result', 'opening_result', 'result']);
    assert.equal(calls[0].body.result, 'win');
    assert.equal(calls[0].body.opening_result, 'win');
    assert.equal(calls[0].body.locked_result, 'win');
    assert.equal(calls[0].body.actual, 22);
    assert.equal(calls[0].body.analysis_context.injury.status, 'Available');
    assert.equal(calls[0].body.analysis_context.role.pregame.confirmed.starter, true);
    assert.equal(calls[0].body.analysis_context.role.postgame.started, true);
    assert.equal(calls[0].body.analysis_context.role.postgame.minutes, 36);
    assert.equal(calls[0].body.analysis_context.role.postgame.minutesDelta, 3);
  } finally {
    installFetch();
  }
});

test('gradeSettled falls back to the result columns when analysis_context is missing', async () => {
  const calls = [];
  const warns = [];
  const ow = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.analysis_context) {
      return jsonRes({ code: 'PGRST204', message: "Could not find the 'analysis_context' column of 'nba_prop_log' in the schema cache" }, 400);
    }
    return jsonRes('', 204);
  };
  try {
    const ok = await gradeSettled('p1', 'loss', 30, { projMinutes: 33 }, { starter: false, min: 18, dnp: false });
    assert.equal(ok, true);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].analysis_context);
    assert.deepEqual(Object.keys(calls[1]).sort(), ['actual', 'graded_at', 'locked_result', 'opening_result', 'result']);
    assert.equal(calls[1].result, 'loss');
    assert.equal(calls[1].locked_result, 'loss');
    assert.equal(calls[1].actual, 30);
    assert.equal(calls[0].graded_at, calls[1].graded_at);
    assert.ok(!warns.some((w) => /role postgame write failed/.test(w)));
  } finally {
    console.warn = ow;
    installFetch();
  }
});
