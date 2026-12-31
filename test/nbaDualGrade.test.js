// Dual NBA prop grades: opening line/side vs locked pre-tip line/side.
// Covers the 2026-12-30 Lendeborg / Hart rebound cases.
// Run: node --test test/nbaDualGrade.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';

const P = await import('../api/_lib/nba/propLog.js');
const { applyPretipRead } = await import('../api/_lib/nba/tipFreeze.js');
const { tally, publicResult, pickLine } = await import('../api/_lib/discord/nbaResults.js');
const { gradeSignal } = await import('../api/_lib/discord/topSignals.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LENDEBORG = {
  pick_id: '2026-12-30|lendeborg|rebounds|over',
  date: '2026-12-30',
  player: 'Yaxel Lendeborg',
  market: 'rebounds',
  side: 'over',
  line: 7,
  latest_line: 6.5,
  locked_at: '2026-12-31T00:00:00Z',
  locked_line: 6.5,
  locked_verdict: 'TAKE',
  locked_verdict_side: 'over',
  opening_verdict: 'TAKE',
  verdict: 'TAKE',
  verdict_side: 'over',
  actual: 7,
};

const HART = {
  pick_id: '2026-12-30|hart|rebounds|over',
  date: '2026-12-30',
  player: 'Josh Hart',
  market: 'rebounds',
  side: 'over',
  line: 7,
  latest_line: 7,
  locked_at: '2026-12-31T00:30:00Z',
  locked_line: 7,
  locked_verdict: 'TAKE',
  locked_verdict_side: 'over',
  opening_verdict: 'TAKE',
  verdict: 'TAKE',
  verdict_side: 'over',
  actual: 7,
};

test('Lendeborg opening over 7 / actual 7 is a push; locked over 6.5 is a win', () => {
  const grades = P.gradeLoggedPick(LENDEBORG, 7);
  assert.equal(grades.opening_result, 'push');
  assert.equal(grades.locked_result, 'win');
  assert.equal(grades.result, 'win');
  assert.equal(P.gradeOpening(LENDEBORG, 7), 'push');
  assert.equal(P.gradeLocked(LENDEBORG, 7), 'win');
});

test('Hart opening and locked over 7 / actual 7 are both pushes', () => {
  const grades = P.gradeLoggedPick(HART, 7);
  assert.equal(grades.opening_result, 'push');
  assert.equal(grades.locked_result, 'push');
  assert.equal(grades.result, 'push');
});

test('AVOID rows grade the logged side even when verdict_side names the fade', () => {
  const avoidOver = {
    pick_id: '2026-12-30|fade|points|over',
    side: 'over',
    line: 20.5,
    locked_line: 20.5,
    verdict: 'AVOID',
    verdict_side: 'under',
    locked_verdict: 'AVOID',
    locked_verdict_side: 'under',
  };
  // actual 24 beats the logged over; flipping to verdict_side under would call it a loss.
  const grades = P.gradeLoggedPick(avoidOver, 24);
  assert.equal(P.lockedGradeSide(avoidOver), 'over');
  assert.equal(grades.opening_result, 'win');
  assert.equal(grades.locked_result, 'win');
  assert.equal(grades.result, 'win');
});

test('locked grade falls back to the last pre-tip history snapshot, then opening', () => {
  const rewritten = {
    ...LENDEBORG,
    locked_at: null,
    locked_line: null,
    locked_verdict_side: null,
    latest_line: 5.5,
    rescored_at: '2026-12-31T05:00:35Z',
  };
  const fromHistory = applyPretipRead(rewritten, {
    tipAt: '2026-12-31T00:00:00Z',
    historyRows: [
      { captured_at: '2026-12-30T22:00:00Z', verdict: 'TAKE', verdict_side: 'over', latest_line: 6.5, line: 7 },
      { captured_at: '2026-12-31T05:00:35Z', verdict: 'LEAN', verdict_side: 'over', latest_line: 5.5, line: 5.5 },
    ],
  });
  assert.equal(fromHistory.pretip_source, 'history');
  assert.equal(P.gradeLoggedPick(fromHistory, 7).opening_result, 'push');
  assert.equal(P.gradeLoggedPick(fromHistory, 7).locked_result, 'win');

  const fromOpening = applyPretipRead(rewritten, {
    tipAt: '2026-12-31T00:00:00Z',
    historyRows: [],
  });
  assert.equal(fromOpening.pretip_source, 'opening');
  assert.equal(P.gradeLoggedPick(fromOpening, 7).locked_result, 'push');
});

test('openingGrade recomputes Lendeborg push from stored actual before backfill', () => {
  assert.equal(P.openingGrade({ ...LENDEBORG, result: 'win', opening_result: null }), 'push');
  assert.equal(P.publicGrade({ ...LENDEBORG, result: 'win', locked_result: null }), 'win');
});

test('public tally uses locked_result and keeps opening_result for audit', () => {
  const rows = [
    { ...LENDEBORG, result: 'win', opening_result: 'push', locked_result: 'win' },
    { ...HART, result: 'push', opening_result: 'push', locked_result: 'push' },
  ];
  const locked = tally(rows);
  assert.equal(locked.record, '1-0-1');
  assert.equal(publicResult(rows[0]), 'win');
  const opening = tally(rows.map((r) => ({ ...r, locked_result: null, result: r.opening_result })));
  assert.equal(opening.record, '0-0-2');
  assert.equal(pickLine(rows[0]), 'W · Yaxel Lendeborg OVER 6.5 REB → 7');
  assert.equal(pickLine({
    player: 'Fade Guy', market: 'points', side: 'over', line: 20.5, locked_line: 20.5,
    verdict_side: 'under', locked_verdict_side: 'under', actual: 24,
    result: 'win', locked_result: 'win',
  }), 'W · Fade Guy OVER 20.5 PTS → 24');
});

test('digest fallback prefers locked_result when actual is missing', () => {
  const graded = gradeSignal(
    { player: 'Yaxel Lendeborg', market: 'rebounds', side: 'over', line: 6.5 },
    [{ ...LENDEBORG, actual: null, result: 'win', locked_result: 'win', opening_result: 'push' }],
  );
  assert.equal(graded.result, 'win');
});

test('gradeSettled writes opening_result, locked_result, and result together', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
  };
  try {
    const grades = P.gradeLoggedPick(LENDEBORG, 7);
    const ok = await P.gradeSettled(LENDEBORG.pick_id, grades, 7, { projMinutes: 28 }, { starter: true, min: 30, dnp: false });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opening_result, 'push');
    assert.equal(calls[0].locked_result, 'win');
    assert.equal(calls[0].result, 'win');
    assert.equal(calls[0].actual, 7);
  } finally {
    globalThis.fetch = orig;
  }
});

test('gradeSettled falls back to result when dual-grade columns are missing', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.opening_result) {
      return {
        ok: false,
        status: 400,
        json: async () => ({}),
        text: async () => JSON.stringify({ code: 'PGRST204', message: "Could not find the 'opening_result' column of 'nba_prop_log' in the schema cache" }),
      };
    }
    return { ok: true, status: 204, json: async () => ({}), text: async () => '' };
  };
  try {
    const ok = await P.gradeSettled(HART.pick_id, P.gradeLoggedPick(HART, 7), 7, null, null);
    assert.equal(ok, true);
    assert.ok(calls[0].opening_result);
    assert.equal(calls.at(-1).result, 'push');
    assert.equal(calls.at(-1).opening_result, undefined);
  } finally {
    globalThis.fetch = orig;
  }
});

test('migration adds dual-grade columns and documents result as the locked alias', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261231_nba_prop_log_dual_grades.sql'), 'utf8');
  assert.match(sql, /opening_result/);
  assert.match(sql, /locked_result/);
  assert.match(sql, /Alias of locked_result/);
  assert.doesNotMatch(sql, /select \*/i);
});

test('backfill recomputes both grades from stored actuals and ends in ROLLBACK', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../scripts/backfill-nba-dual-grades.sql'), 'utf8');
  assert.match(sql, /opening_result/);
  assert.match(sql, /locked_result/);
  assert.match(sql, /Lendeborg/);
  assert.match(sql, /Hart/);
  assert.match(sql, /nba_prop_log_history/);
  assert.match(sql, /ROLLBACK/);
  assert.match(sql, /before_record/);
  assert.match(sql, /after_record/);
  assert.match(sql, /p\.side = 'over'/);
  assert.doesNotMatch(sql, /coalesce\(p\.locked_verdict_side, p\.verdict_side, p\.side\) as locked_side/);
  assert.doesNotMatch(sql, /select \*/i);
});

test('nightly grader writes both Lendeborg and Hart grades from the box score', async () => {
  delete process.env.CRON_SECRET;
  const { default: gradeHandler } = await import('../api/cron/nba-grade.js');
  const picks = [
    { ...LENDEBORG, player_id: '101', game_id: '401910230', result: null, analysis_context: null },
    { ...HART, player_id: '102', game_id: '401910230', result: null, analysis_context: null },
  ];
  const patches = [];
  const orig = globalThis.fetch;
  const jsonRes = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u.includes('/rest/v1/nba_prop_log') && method === 'GET') {
      return jsonRes(picks.filter((p) => p.result == null));
    }
    if (u.includes('/rest/v1/nba_prop_log') && method === 'PATCH') {
      const id = decodeURIComponent((u.match(/pick_id=eq\.([^&]+)/) || [])[1] || '');
      const body = JSON.parse(init.body || '{}');
      patches.push({ pick_id: id, ...body });
      const row = picks.find((p) => p.pick_id === id);
      if (row) Object.assign(row, body);
      return jsonRes({}, 204);
    }
    if (u.includes('/rest/v1/free_sample_log')) return jsonRes([]);
    if (u.includes('/scoreboard?dates=20261230')) {
      return jsonRes({
        events: [{
          id: '401910230',
          date: '2026-12-31T00:00:00Z',
          competitions: [{
            status: { type: { name: 'STATUS_FINAL', detail: 'Final' } },
            competitors: [
              { homeAway: 'home', team: { id: '1', abbreviation: 'NY' }, score: '110' },
              { homeAway: 'away', team: { id: '2', abbreviation: 'BOS' }, score: '104' },
            ],
          }],
        }],
      });
    }
    if (u.includes('/summary?event=401910230')) {
      return jsonRes({
        header: { competitions: [{ status: { type: { name: 'STATUS_FINAL' } } }] },
        boxscore: {
          players: [{
            team: { abbreviation: 'NY' },
            statistics: [{
              keys: ['minutes', 'points', 'rebounds', 'assists'],
              athletes: [
                { athlete: { id: '101', displayName: 'Yaxel Lendeborg' }, starter: true, didNotPlay: false, stats: ['28', '12', '7', '2'] },
                { athlete: { id: '102', displayName: 'Josh Hart' }, starter: true, didNotPlay: false, stats: ['34', '10', '7', '4'] },
              ],
            }],
          }],
        },
      });
    }
    throw new Error('unexpected fetch ' + method + ' ' + u);
  };
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  try {
    await gradeHandler({ headers: {}, query: {} }, res);
    assert.equal(res.statusCode, 200);
    const lend = patches.find((p) => p.pick_id === LENDEBORG.pick_id);
    const hart = patches.find((p) => p.pick_id === HART.pick_id);
    assert.ok(lend && hart);
    assert.equal(lend.opening_result, 'push');
    assert.equal(lend.locked_result, 'win');
    assert.equal(lend.result, 'win');
    assert.equal(lend.actual, 7);
    assert.equal(hart.opening_result, 'push');
    assert.equal(hart.locked_result, 'push');
    assert.equal(hart.result, 'push');
    assert.equal(hart.actual, 7);
  } finally {
    globalThis.fetch = orig;
  }
});
