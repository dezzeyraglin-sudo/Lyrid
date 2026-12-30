// test/freeSampleRecord.test.js
//
// Free-sample daily snapshot, AVOID leak fix, grading math, graceful fallback
// when public.free_sample_log is not yet migrated, public API endpoint, and
// public/index.html === index.html parity.
// Run: node --test test/freeSampleRecord.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nbaPlaysFromAnalysis, isAvoidCandidate } from '../api/_lib/digest/serverDigest.js';
import {
  HIT_RATE_MIN_DECIDED,
  lockFreeSamples,
  readUngradedFreeSamples,
  gradeFreeSampleRow,
  gradeFreeSamplesForDate,
  summarizeFreeSampleRows,
  readFreeSampleRecord,
} from '../api/_lib/freeSampleLog.js';
import recordHandler from '../api/free-sample-record.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// ---- (a) AVOID leak fix in nbaPlaysFromAnalysis ----

test('nbaPlaysFromAnalysis excludes AVOID verdict/action candidates even when isBet is true', () => {
  const analysis = {
    date: '2026-12-18',
    candidates: [
      {
        date: '2026-12-18', player: 'Injured Star', playerId: '101', team: 'MIA', opponent: 'LAC',
        market: 'points', side: 'over', lean: 'over', line: 24.5, projection: 30.1,
        edge: 0.25, tier: 'STRONG', engineTier: 'STRONG', isBet: true,
        verdict: 'AVOID', verdictReason: 'Listed out',
      },
      {
        date: '2026-12-18', player: 'Doubtful Guard', playerId: '102', team: 'MIA', opponent: 'LAC',
        market: 'assists', side: 'over', lean: 'over', line: 6.5, projection: 9.0,
        edge: 0.22, tier: 'STRONG', engineTier: 'STRONG', isBet: true,
        action: 'AVOID',
      },
      {
        date: '2026-12-18', player: 'Kobe Sanders', playerId: '201', team: 'LAC', opponent: 'MIA',
        market: 'points', side: 'under', lean: 'under', line: 9.5, projection: 6.2,
        edge: 0.18, tier: 'STRONG', engineTier: 'STRONG', isBet: true,
        verdict: 'TAKE',
      },
      {
        date: '2026-12-18', player: 'Dennis Schroder', playerId: '202', team: 'CHA', opponent: 'OKC',
        market: 'pts_asts', side: 'under', lean: 'under', line: 15.5, projection: 11.5,
        edge: 0.15, tier: 'STRONG', engineTier: 'STRONG', isBet: true,
        verdict: 'TAKE',
      },
      {
        date: '2026-12-18', player: 'Third Pick', playerId: '203', team: 'BOS', opponent: 'NYK',
        market: 'rebounds', side: 'under', lean: 'under', line: 7.5, projection: 5.8,
        edge: 0.11, tier: 'STRONG', engineTier: 'STRONG', isBet: true,
        verdict: 'TAKE',
      },
    ],
  };

  assert.equal(isAvoidCandidate(analysis.candidates[0]), true);
  assert.equal(isAvoidCandidate(analysis.candidates[1]), true);
  assert.equal(isAvoidCandidate(analysis.candidates[2]), false);

  const res = nbaPlaysFromAnalysis(analysis);
  assert.equal(res.plays.length, 3);
  assert.deepEqual(
    res.plays.map((p) => p.matchup),
    ['Kobe Sanders vs MIA', 'Dennis Schroder vs OKC', 'Third Pick vs NYK']
  );

  // Free samples capped at 2 with raw grading fields preserved
  assert.equal(res.freeSamples.length, 2);
  assert.equal(res.freeSamples[0].player, 'Kobe Sanders');
  assert.equal(res.freeSamples[0].market, 'points');
  assert.equal(res.freeSamples[0].side, 'under');
  assert.equal(res.freeSamples[0].line, 9.5);
  assert.equal(res.freeSamples[0].pickId, '2026-12-18|201|points|under');
  assert.equal(res.freeSamples[1].player, 'Dennis Schroder');
  assert.equal(res.freeSamples[1].market, 'pts_asts');
  assert.equal(res.freeSamples[1].line, 15.5);
});

// ---- (b) Snapshot locking & grading math ----

test('lockFreeSamples sends ignore-duplicates on (date,sport,rank) and caps at 2', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 201, text: async () => '' };
  };
  const env = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc-key' };
  const n = await lockFreeSamples({
    date: '2026-12-18',
    sport: 'nba',
    picks: [
      { pickId: 'p1', player: 'Kobe Sanders', playerId: '201', market: 'points', side: 'under', line: 9.5, projection: 6.2, tier: 'STRONG' },
      { pickId: 'p2', player: 'Dennis Schroder', playerId: '202', market: 'pts_asts', side: 'under', line: 15.5, projection: 11.5, tier: 'STRONG' },
      { pickId: 'p3', player: 'Third Pick', playerId: '203', market: 'rebounds', side: 'under', line: 7.5, projection: 5.8, tier: 'LEAN' },
    ],
    env,
    fetchImpl: fakeFetch,
  });

  assert.equal(n, 2);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /free_sample_log\?on_conflict=date,sport,rank$/);
  assert.equal(calls[0].init.headers.Prefer, 'resolution=ignore-duplicates,return=minimal');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.length, 2);
  assert.deepEqual(body.map((r) => r.rank), [1, 2]);
  assert.equal(body[0].line, 9.5);
  assert.equal(body[1].line, 15.5);
});

test('gradeFreeSampleRow handles WIN, LOSS, PUSH, VOID (DNP & missing-after-final), and pending', () => {
  const boxById = {
    '201': { id: '201', name: 'Kobe Sanders', pts: 6, reb: 2, ast: 1, fg3m: 1, dnp: false },
    '202': { id: '202', name: 'Dennis Schroder', pts: 12, reb: 3, ast: 5, fg3m: 2, dnp: false },
    '203': { id: '203', name: 'Push Guy', pts: 10, reb: 0, ast: 0, fg3m: 0, dnp: false },
    '204': { id: '204', name: 'DNP Guy', pts: 0, reb: 0, ast: 0, fg3m: 0, dnp: true },
  };
  const boxByName = {
    'kobe sanders': boxById['201'],
    'dennis schroder': boxById['202'],
    'push guy': boxById['203'],
    'dnp guy': boxById['204'],
  };

  // WIN: U9.5 PTS, actual 6
  assert.deepEqual(
    gradeFreeSampleRow({ player: 'Kobe Sanders', player_id: '201', market: 'points', side: 'under', line: 9.5 }, { boxById, boxByName, allFinal: true }),
    { status: 'grade', result: 'win', actual: 6 }
  );

  // LOSS: U15.5 P+A, actual 17
  assert.deepEqual(
    gradeFreeSampleRow({ player: 'Dennis Schroder', player_id: '202', market: 'pts_asts', side: 'under', line: 15.5 }, { boxById, boxByName, allFinal: true }),
    { status: 'grade', result: 'loss', actual: 17 }
  );

  // PUSH: O10 PTS, actual 10
  assert.deepEqual(
    gradeFreeSampleRow({ player: 'Push Guy', player_id: '203', market: 'points', side: 'over', line: 10 }, { boxById, boxByName, allFinal: true }),
    { status: 'grade', result: 'push', actual: 10 }
  );

  // VOID: DNP
  assert.deepEqual(
    gradeFreeSampleRow({ player: 'DNP Guy', player_id: '204', market: 'points', side: 'under', line: 12.5 }, { boxById, boxByName, allFinal: true }),
    { status: 'grade', result: 'void', actual: 0 }
  );

  // VOID: missing when all games are final
  assert.deepEqual(
    gradeFreeSampleRow({ player: 'Never Played', player_id: '999', market: 'points', side: 'under', line: 8.5 }, { boxById, boxByName, allFinal: true }),
    { status: 'grade', result: 'void', actual: null }
  );

  // Pending: missing while games still in progress
  assert.deepEqual(
    gradeFreeSampleRow({ player: 'Still Playing', player_id: '888', market: 'points', side: 'under', line: 8.5 }, { boxById, boxByName, allFinal: false }),
    { status: 'pending' }
  );
});

test('gradeFreeSamplesForDate patches only ungraded rows and tallies graded/voided/pending', async () => {
  const patches = [];
  const fakeFetch = async (url, init) => {
    patches.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 204 };
  };
  const env = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'svc' };
  const boxById = {
    '1': { id: '1', name: 'Winner', pts: 6, reb: 1, ast: 1, fg3m: 0, dnp: false },
    '2': { id: '2', name: 'DNP', pts: 0, reb: 0, ast: 0, fg3m: 0, dnp: true },
  };
  const res = await gradeFreeSamplesForDate({
    date: '2026-12-18',
    sport: 'nba',
    rows: [
      { date: '2026-12-18', sport: 'nba', rank: 1, player: 'Winner', player_id: '1', market: 'points', side: 'under', line: 9.5 },
      { date: '2026-12-18', sport: 'nba', rank: 2, player: 'DNP', player_id: '2', market: 'points', side: 'under', line: 10.5 },
    ],
    boxById,
    boxByName: {},
    allFinal: true,
    env,
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(res, { graded: 1, voided: 1, pending: 0 });
  assert.equal(patches.length, 2);
  assert.match(patches[0].url, /result=is\.null/);
  assert.equal(patches[0].body.result, 'win');
  assert.equal(patches[0].body.actual, 6);
  assert.equal(patches[1].body.result, 'void');
});

test('summarizeFreeSampleRows enforces showHitRate threshold at 30 decided picks and includes both wins & losses in latestPicks', () => {
  assert.equal(HIT_RATE_MIN_DECIDED, 30);

  // 29 decided (19W-10L) + 2 voids + 1 push -> showHitRate must be false
  const rows29 = [];
  for (let i = 0; i < 19; i++) rows29.push({ date: '2026-12-17', rank: 1, player: 'W' + i, market: 'points', side: 'under', line: 10.5, actual: 8, result: 'win' });
  for (let i = 0; i < 10; i++) rows29.push({ date: '2026-12-17', rank: 2, player: 'L' + i, market: 'points', side: 'under', line: 10.5, actual: 15, result: 'loss' });
  rows29.push({ date: '2026-12-16', rank: 1, player: 'P1', market: 'points', side: 'over', line: 10, actual: 10, result: 'push' });
  rows29.push({ date: '2026-12-16', rank: 2, player: 'V1', market: 'points', side: 'under', line: 10.5, actual: null, result: 'void' });

  const s29 = summarizeFreeSampleRows(rows29);
  assert.equal(s29.wins, 19);
  assert.equal(s29.losses, 10);
  assert.equal(s29.pushes, 1);
  assert.equal(s29.voids, 1);
  assert.equal(s29.decided, 29);
  assert.equal(s29.totalGraded, 30);
  assert.equal(s29.showHitRate, false);

  // Add 1 more decided pick on 2026-12-18 (a win) and a loss on 2026-12-18 -> 31 decided -> showHitRate true
  const rows31 = [
    ...rows29,
    { date: '2026-12-18', rank: 1, player: 'Kobe Sanders', market: 'points', side: 'under', line: 9.5, actual: 6, result: 'win' },
    { date: '2026-12-18', rank: 2, player: 'Miss Player', market: 'pts_asts', side: 'over', line: 18.5, actual: 14, result: 'loss' },
  ];
  const s31 = summarizeFreeSampleRows(rows31);
  assert.equal(s31.decided, 31);
  assert.equal(s31.wins, 20);
  assert.equal(s31.losses, 11);
  assert.equal(s31.showHitRate, true);
  assert.equal(s31.hitRate, +(20 / 31).toFixed(4));
  assert.equal(s31.latestDate, '2026-12-18');
  assert.equal(s31.latestPicks.length, 2);
  assert.deepEqual(s31.latestPicks.map((p) => [p.player, p.result]), [
    ['Kobe Sanders', 'win'],
    ['Miss Player', 'loss'],
  ]);
});

// ---- (c) Graceful fallback when table missing / 404 / unconfigured ----

test('freeSampleLog degrades gracefully on 404 / PGRST205 missing table', async () => {
  const missing404 = async () => ({
    ok: false,
    status: 404,
    text: async () => JSON.stringify({ code: 'PGRST205', message: "Could not find the table 'public.free_sample_log' in the schema cache" }),
  });
  const env = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_KEY: 'svc' };

  const locked = await lockFreeSamples({
    date: '2026-12-18',
    sport: 'nba',
    picks: [{ player: 'Kobe Sanders', market: 'points', side: 'under', line: 9.5 }],
    env,
    fetchImpl: missing404,
  });
  assert.equal(locked, 0);

  const ungraded = await readUngradedFreeSamples({ sport: 'nba', beforeDate: '2026-12-19', env, fetchImpl: missing404 });
  assert.deepEqual(ungraded, []);

  const rec = await readFreeSampleRecord({ sport: 'nba', env, fetchImpl: missing404 });
  assert.equal(rec.ok, true);
  assert.equal(rec.available, false);
  assert.equal(rec.totalGraded, 0);
  assert.deepEqual(rec.latestPicks, []);
});

test('api/free-sample-record returns 200 unavailable cleanly when Supabase is unconfigured', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_KEY;
  const prevRole = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;

  try {
    const out = { status: null, body: null, headers: {} };
    const res = {
      setHeader(k, v) { out.headers[k] = v; return res; },
      status(code) { out.status = code; return res; },
      json(body) { out.body = body; return res; },
    };
    await recordHandler({ method: 'GET', query: { sport: 'nba' } }, res);
    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.equal(out.body.available, false);
    assert.equal(out.body.totalGraded, 0);
    assert.match(out.headers['Cache-Control'], /s-maxage=300/);
  } finally {
    if (prevUrl !== undefined) process.env.SUPABASE_URL = prevUrl;
    if (prevKey !== undefined) process.env.SUPABASE_SERVICE_KEY = prevKey;
    if (prevRole !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevRole;
  }
});

// ---- (d) public/index.html === index.html parity ----

test('public/index.html and root index.html are byte-for-byte identical', () => {
  const pub = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'));
  const root = fs.readFileSync(path.join(REPO_ROOT, 'index.html'));
  assert.equal(Buffer.compare(pub, root), 0);
});
