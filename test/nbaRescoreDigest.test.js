// NBA live rescore, TAKE-only digest filtering, Discord in-place correction,
// and the pre-tip nba-rescan cron.
// Run: node --test test/nbaRescoreDigest.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
process.env.CRON_SECRET = 'cron-secret';
process.env.DISCORD_PUBLISH_WEBHOOK = 'https://discord.test/api/webhooks/1/token';

const P = await import('../api/_lib/nba/propLog.js');
const {
  nbaPlaysFromAnalysis, isPublishedNbaTake, isDigestInjuryBlocked, isPublishedDigestPlay,
} = await import('../api/_lib/digest/serverDigest.js');
const { digestEmbed } = await import('../api/cron/post-digest.js');
const { diffDigestPlays, correctionNote, refreshPostedDigest } = await import('../api/_lib/discord/digestRefresh.js');
const rescan = await import('../api/cron/nba-rescan.js');
const freeze = await import('../api/_lib/nba/tipFreeze.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATE = '2026-12-30';

function cand(player, extras = {}) {
  return {
    date: DATE,
    player,
    playerId: extras.playerId || player,
    opponent: extras.opponent || 'GS',
    market: extras.market || 'pts_rebs',
    side: 'under',
    lean: 'under',
    line: extras.line ?? 20.5,
    projection: extras.projection ?? 16,
    edge: extras.edge ?? 0.18,
    tier: extras.tier || 'STRONG',
    engineTier: extras.engineTier || extras.tier || 'STRONG',
    verdict: extras.verdict || 'TAKE',
    isBet: extras.isBet !== false,
    injuryStatus: extras.injuryStatus || null,
    listedOut: !!extras.listedOut,
    listedDoubtful: !!extras.listedDoubtful,
    calibration: { liveRate: 0.60, n: 84 },
    ...extras,
  };
}

test('materialChangeReasons flags a 1-point line move, injury change, and teammate out', () => {
  const existing = {
    line: 28.5, latest_line: 28.5, verdict: 'TAKE', injury_status: 'Available',
    teammates_out: [],
  };
  assert.deepEqual(P.materialChangeReasons(existing, { line: 29.4, verdict: 'TAKE', injuryStatus: 'Available' }), []);
  assert.ok(P.materialChangeReasons(existing, { line: 31.5, verdict: 'TAKE', injuryStatus: 'Available' }).includes('line_move'));
  assert.ok(P.materialChangeReasons(existing, { line: 28.5, verdict: 'TAKE', injuryStatus: 'Out' }).includes('injury_status'));
  assert.ok(P.materialChangeReasons(existing, {
    line: 28.5, verdict: 'AVOID', injuryStatus: 'Available',
    teammatesOut: [{ name: 'Joel Embiid', status: 'Out' }],
  }).includes('teammate_out'));
});

test('digest publishes TAKE/STRONG only and drops LEAN, Questionable, Doubtful, and Out', () => {
  const analysis = {
    date: DATE,
    candidates: [
      cand('Jabari Smith Jr.', { playerId: 'js', line: 20.5, edge: 0.2 }),
      cand('VJ Edgecombe', { playerId: 'vj', line: 19.5, edge: 0.11, tier: 'LEAN', engineTier: 'LEAN', verdict: 'TAKE' }),
      cand('Jaylen Brown', { playerId: 'jb', line: 26.5, edge: 0.19, injuryStatus: 'Questionable' }),
      cand('Joel Embiid', { playerId: 'je', line: 27.5, edge: 0.22, injuryStatus: 'Out', listedOut: true, verdict: 'AVOID', isBet: false }),
      cand('Kevin Durant', { playerId: 'kd', market: 'rebs_asts', line: 8.5, edge: 0.21 }),
    ],
  };
  assert.equal(isPublishedNbaTake(analysis.candidates[0]), true);
  assert.equal(isPublishedNbaTake(analysis.candidates[1]), false);
  assert.equal(isDigestInjuryBlocked(analysis.candidates[2]), true);
  const { plays } = nbaPlaysFromAnalysis(analysis);
  assert.deepEqual(plays.map((p) => p.matchup.split(' vs ')[0]), ['Kevin Durant', 'Jabari Smith Jr.']);
  assert.ok(plays.every((p) => p.tier === 'STRONG'));
  assert.equal(isPublishedDigestPlay({ sport: 'NBA', tier: 'LEAN', matchup: 'VJ Edgecombe vs PHX' }), false);
});

test('digest embed never renders a LEAN NBA row', () => {
  const payload = digestEmbed([
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'Jabari Smith Jr. vs GS', lean: 'UNDER 20.5', tier: 'STRONG', confidence: 60, sample_n: 84 },
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'VJ Edgecombe vs PHX', lean: 'UNDER 19.5', tier: 'LEAN', confidence: 60, sample_n: 84 },
  ], DATE);
  const text = JSON.stringify(payload);
  assert.match(text, /Jabari Smith Jr/);
  assert.doesNotMatch(text, /Edgecombe/);
  assert.equal(payload.embeds[0].footer.text, 'Lyrid • analytics, not advice • full board at lyrid.app');
});

test('diffDigestPlays names pulled signals and why they left', () => {
  const prev = [
    { sport: 'NBA', market: 'Reb+Ast', matchup: 'Kevin Durant vs GS', lean: 'UNDER 8.5', tier: 'STRONG' },
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'Tyrese Maxey vs PHX', lean: 'UNDER 29.5', tier: 'STRONG' },
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'Amen Thompson vs GS', lean: 'UNDER 23.5', tier: 'STRONG' },
  ];
  const next = [
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'Amen Thompson vs GS', lean: 'UNDER 23.5', tier: 'STRONG' },
    { sport: 'NBA', market: 'Points', matchup: 'Kevin Durant vs GS', lean: 'UNDER 25.5', tier: 'STRONG' },
  ];
  const diff = diffDigestPlays(prev, next, {
    'nba|pts+reb|tyrese maxey vs phx|under 29.5': 'line moved and verdict dropped',
  });
  assert.equal(diff.changed, true);
  assert.equal(diff.pulled.length, 2);
  assert.ok(diff.pulled.some((x) => /Maxey/.test(x.play.matchup) && /line moved/.test(x.reason)));
  assert.equal(diff.added.length, 1);
  const note = correctionNote(diff, new Date('2026-12-30T21:00:00Z'));
  assert.match(note, /Pulled:/);
  assert.match(note, /Maxey/);
  assert.match(note, /Added:/);
});

test('refreshPostedDigest edits the stored Discord message in place', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('discord_digest_posts') && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify([{
        date: DATE, source: 'generated', message_id: 'msg-1',
        plays: [
          { sport: 'NBA', market: 'Pts+Reb', matchup: 'Tyrese Maxey vs PHX', lean: 'UNDER 29.5', tier: 'STRONG' },
          { sport: 'NBA', market: 'Pts+Reb', matchup: 'Amen Thompson vs GS', lean: 'UNDER 23.5', tier: 'STRONG' },
        ],
        original_plays: [], corrections: [],
      }]), { status: 200 });
    }
    if (u.includes('/messages/msg-1') && init.method === 'PATCH') {
      return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
    }
    if (u.includes('discord_digest_posts') && init.method === 'PATCH') {
      return new Response('', { status: 204 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    const out = await refreshPostedDigest({
      date: DATE,
      plays: [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Amen Thompson vs GS', lean: 'UNDER 23.5', tier: 'STRONG' }],
      reasonsByKey: { 'nba|pts+reb|tyrese maxey vs phx|under 29.5': 'Embiid ruled out' },
      schedule: [
        { eventId: '1', date: '2026-12-31T02:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'PHX' }, away: { abbr: 'PHI' } },
        { eventId: '2', date: '2026-12-31T03:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'GS' }, away: { abbr: 'HOU' } },
      ],
      now: new Date('2026-12-30T21:00:00Z'),
    });
    assert.equal(out.ok, true);
    assert.equal(out.edited, true);
    assert.equal(out.pulled, 1);
    const edit = calls.find((c) => c.method === 'PATCH' && c.url.includes('/messages/msg-1'));
    assert.ok(edit);
    assert.match(JSON.stringify(edit.body), /Maxey/);
    assert.match(JSON.stringify(edit.body), /Embiid ruled out/);
    assert.equal(edit.body.embeds[0].footer.text, 'Lyrid • analytics, not advice • full board at lyrid.app');
  } finally {
    globalThis.fetch = orig;
  }
});

test('refreshPostedDigest posts a correction when the original message cannot be edited', async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('discord_digest_posts') && (init.method || 'GET') === 'GET') {
      return new Response(JSON.stringify([{
        date: DATE, plays: [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Jaylen Brown vs PHX', lean: 'UNDER 26.5', tier: 'STRONG' }],
      }]), { status: 200 });
    }
    if (u.includes('discord.test') && (init.method || 'GET') === 'POST') {
      return new Response(JSON.stringify({ id: 'corr-1' }), { status: 200 });
    }
    if (u.includes('discord_digest_posts') && init.method === 'PATCH') {
      return new Response('', { status: 204 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    const out = await refreshPostedDigest({
      date: DATE,
      plays: [],
      schedule: [
        { eventId: '1', date: '2026-12-31T02:00:00Z', status: 'STATUS_SCHEDULED', home: { abbr: 'PHX' }, away: { abbr: 'BOS' } },
      ],
      now: new Date('2026-12-30T21:00:00Z'),
    });
    assert.equal(out.postedCorrection, true);
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('discord.test'));
    assert.ok(post);
    assert.match(post.body.embeds[0].title, /correction/);
    assert.match(post.body.embeds[0].description, /Jaylen Brown/);
  } finally {
    globalThis.fetch = orig;
  }
});

test('nba-rescan cron requires CRON_SECRET and stays inside the post-noon window', async () => {
  const handler = rescan.default;
  const denied = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: {}, query: {} }, denied);
  assert.equal(denied.statusCode, 401);

  freeze._test.fetchSchedule = async () => [];
  rescan._test.now = new Date('2026-12-30T18:00:00Z'); // noon CST
  rescan._test.buildDigest = async () => ({ plays: [], sports: {} });
  const early = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer cron-secret' }, query: {} }, early);
  assert.equal(early.body.skipped, 'outside_rescan_window');

  rescan._test.now = new Date('2026-12-30T21:00:00Z'); // 3 PM CST
  let refreshed = null;
  rescan._test.buildDigest = async () => ({
    plays: [{ sport: 'NBA', market: 'Pts+Reb', matchup: 'Jabari Smith Jr. vs GS', lean: 'UNDER 20.5', tier: 'STRONG' }],
    sports: { nba: { plays: 1 } },
  });
  rescan._test.refreshDigest = async (opts) => { refreshed = opts; return { ok: true, skipped: 'unchanged' }; };
  const ok = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer cron-secret' }, query: {} }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.plays, 1);
  assert.equal(refreshed.date, '2026-12-30');
  rescan._test.now = null;
  rescan._test.buildDigest = null;
  rescan._test.refreshDigest = null;
  freeze._test.fetchSchedule = null;
});

test('early-tip days rescan at least an hour before first tip and never publish Discord', async () => {
  const handler = rescan.default;
  const noonTipCst = [{
    eventId: '401900001', date: '2026-12-31T18:00:00Z', status: 'STATUS_SCHEDULED',
    home: { abbr: 'CHA' }, away: { abbr: 'SA' },
  }];
  freeze._test.fetchSchedule = async () => noonTipCst;
  rescan._test.buildDigest = async () => ({ plays: [{ sport: 'NBA', market: 'Points', matchup: 'X vs CHA', lean: 'UNDER 10.5', tier: 'STRONG' }], sports: {} });
  let discordCalls = 0;
  rescan._test.refreshDigest = async () => { discordCalls++; return { ok: true }; };

  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-12-31T17:00:00Z'), noonTipCst), true); // 11:00 AM CST
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-12-31T17:30:00Z'), noonTipCst), true); // 11:30 AM CST
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-12-31T16:00:00Z'), noonTipCst), false); // 10:00 AM CST
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-12-31T18:00:00Z'), noonTipCst), false); // 12:00 PM CST digest slot
  assert.equal(rescan.inDigestPostSlot(12, 0), true);
  assert.equal(rescan.inRescanWindow(12, 0), false);

  rescan._test.now = new Date('2026-12-31T17:00:00Z');
  const cst = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer cron-secret' }, query: {} }, cst);
  assert.equal(cst.statusCode, 200);
  assert.equal(cst.body.early_rescan, true);
  assert.equal(cst.body.digest_refresh.skipped, 'early_rescan_no_discord');
  assert.equal(discordCalls, 0);

  const noonTipCdt = [{
    eventId: '401900002', date: '2026-07-02T17:00:00Z', status: 'STATUS_SCHEDULED',
    home: { abbr: 'CHA' }, away: { abbr: 'SA' },
  }];
  freeze._test.fetchSchedule = async () => noonTipCdt;
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-07-02T16:00:00Z'), noonTipCdt), true); // 11:00 AM CDT
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-07-02T16:30:00Z'), noonTipCdt), true); // 11:30 AM CDT
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-07-02T15:00:00Z'), noonTipCdt), false); // 10:00 AM CDT
  assert.equal(rescan.inEarlyTipRescanWindow(new Date('2026-07-02T17:00:00Z'), noonTipCdt), false); // 12:00 PM CDT digest slot

  rescan._test.now = new Date('2026-07-02T16:30:00Z');
  const cdt = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer cron-secret' }, query: {} }, cdt);
  assert.equal(cdt.body.early_rescan, true);
  assert.equal(cdt.body.digest_refresh.skipped, 'early_rescan_no_discord');
  assert.equal(discordCalls, 0);

  const evening = [{
    eventId: '401900003', date: '2026-12-31T01:00:00Z', status: 'STATUS_SCHEDULED',
    home: { abbr: 'GS' }, away: { abbr: 'HOU' },
  }];
  freeze._test.fetchSchedule = async () => evening;
  rescan._test.now = new Date('2026-12-30T17:00:00Z'); // 11:00 AM CST, first tip 7:00 PM CST
  const late = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await handler({ headers: { authorization: 'Bearer cron-secret' }, query: {} }, late);
  assert.equal(late.body.skipped, 'outside_rescan_window');
  assert.equal(discordCalls, 0);

  const hour = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hourCycle: 'h23',
  });
  assert.equal(hour.format(new Date('2026-12-31T16:00:00Z')), '10:00'); // CST
  assert.equal(hour.format(new Date('2026-12-31T17:00:00Z')), '11:00');
  assert.equal(hour.format(new Date('2026-12-31T17:30:00Z')), '11:30');
  assert.equal(hour.format(new Date('2026-07-02T16:00:00Z')), '11:00'); // CDT
  assert.equal(hour.format(new Date('2026-07-02T16:30:00Z')), '11:30');
  assert.equal(hour.format(new Date('2026-07-02T17:30:00Z')), '12:30');

  rescan._test.now = null;
  rescan._test.buildDigest = null;
  rescan._test.refreshDigest = null;
  freeze._test.fetchSchedule = null;
});

test('nba-grade writes opening and locked grades and free-sample lock stays noon-only', () => {
  const grade = fs.readFileSync(path.join(__dirname, '../api/cron/nba-grade.js'), 'utf8');
  assert.match(grade, /gradeLoggedPick/);
  assert.match(grade, /voidLoggedPick/);
  const digest = fs.readFileSync(path.join(__dirname, '../api/cron/post-digest.js'), 'utf8');
  assert.match(digest, /lockFreeSamples/);
  const rescanSrc = fs.readFileSync(path.join(__dirname, '../api/cron/nba-rescan.js'), 'utf8');
  assert.doesNotMatch(rescanSrc, /lockFreeSamples/);
  const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20261230_nba_prop_log_rescore.sql'), 'utf8');
  assert.match(migration, /opening_verdict/);
  assert.match(migration, /nba_prop_log_history/);
  assert.match(migration, /message_id/);
});
