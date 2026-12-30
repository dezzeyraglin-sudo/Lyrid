// NFL must stay off automated published signals while it is still in testing.
// Run: node --test test/publishedNflSignals.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NFL_PUBLISHED_SIGNALS, filterPublishedPlays, isPublishedSport } from '../api/_lib/digest/publishedSports.js';
import { buildServerDigest } from '../api/_lib/digest/serverDigest.js';
import { digestEmbed } from '../api/cron/post-digest.js';

const DATE = '2026-12-26';

function nbaCandidate(player, line, extras = {}) {
  return {
    date: DATE,
    player,
    playerId: extras.playerId || player,
    team: extras.team || 'BKN',
    opponent: extras.opponent || 'BKN',
    market: extras.market || 'pts_rebs',
    side: 'under',
    lean: 'under',
    line,
    projection: line - 3,
    edge: extras.edge ?? 0.12,
    tier: extras.tier || 'STRONG',
    engineTier: extras.tier || 'STRONG',
    verdict: extras.verdict || 'TAKE',
    isBet: true,
    calibration: { liveRate: 0.60, n: 70 },
    ...extras,
  };
}

function nflPick(player, line, opponent) {
  return {
    player,
    opponent,
    propLabel: 'Rushing Yards',
    featured: { ok: true, side: 'under' },
    verdict: { pick: 'lower', line },
  };
}

function fakeNba(candidates) {
  return async () => ({
    default: async (_rq, rs) => rs.status(200).json({ date: DATE, candidates }),
  });
}

function fakeNfl(picks) {
  return async () => ({
    default: async (_rq, rs) => rs.status(200).json({ date: DATE, source: 'test', picks }),
  });
}

const SCREENSHOT_NBA = [
  nbaCandidate('Derik Queen', 17, { playerId: 'dq', edge: 0.11 }),
  nbaCandidate('Jeremiah Fears', 19.5, { playerId: 'jf', edge: 0.10 }),
];

const EXTRA_NBA = [
  nbaCandidate('Alpha Guard', 12.5, { playerId: 'ag', market: 'points', edge: 0.09 }),
  nbaCandidate('Beta Wing', 6.5, { playerId: 'bw', market: 'rebounds', edge: 0.085 }),
];

const SCREENSHOT_NFL = [
  nflPick('Chase Brown', 53.5, 'IND'),
  nflPick('Anthony Richardson Sr.', 51.5, 'CIN'),
];

test('NFL published signals default off; NBA and other sports stay published', () => {
  assert.equal(NFL_PUBLISHED_SIGNALS, false);
  assert.equal(isPublishedSport('NFL'), false);
  assert.equal(isPublishedSport('nba'), true);
  assert.equal(isPublishedSport('WNBA'), true);
  assert.deepEqual(
    filterPublishedPlays([
      { sport: 'NBA', matchup: 'Derik Queen vs BKN' },
      { sport: 'NFL', matchup: 'Chase Brown vs IND' },
      { sport: 'WNBA', matchup: 'A\'ja Wilson vs NYL' },
    ]).map((p) => p.sport),
    ['NBA', 'WNBA'],
  );
});

test('server digest omits NFL proven-edge plays and keeps NBA picks', async () => {
  const out = await buildServerDigest({
    date: DATE,
    loaders: { nba: fakeNba(SCREENSHOT_NBA), nfl: fakeNfl(SCREENSHOT_NFL) },
  });
  assert.equal(out.sports.nfl.skipped, 'unpublished');
  assert.ok(out.plays.length >= 2);
  assert.ok(out.plays.every((p) => p.sport === 'NBA'));
  assert.deepEqual(out.plays.map((p) => p.matchup), [
    'Derik Queen vs BKN',
    'Jeremiah Fears vs BKN',
  ]);
  assert.ok(!out.plays.some((p) => /Chase Brown|Anthony Richardson/i.test(p.matchup)));
});

test('freed digest slots fill with the next eligible NBA picks', async () => {
  const nba = [...SCREENSHOT_NBA, ...EXTRA_NBA];
  const mixedWouldHaveBeen = 4; // 2 NBA + 2 NFL, matching the Dec 26 Discord post
  const out = await buildServerDigest({
    date: DATE,
    loaders: { nba: fakeNba(nba), nfl: fakeNfl(SCREENSHOT_NFL) },
  });
  assert.equal(out.plays.length, 4);
  assert.ok(out.plays.length > mixedWouldHaveBeen - SCREENSHOT_NFL.length);
  assert.ok(out.plays.every((p) => p.sport === 'NBA'));
  assert.deepEqual(out.plays.map((p) => p.matchup.split(' vs ')[0]), [
    'Derik Queen',
    'Jeremiah Fears',
    'Alpha Guard',
    'Beta Wing',
  ]);
});

test('NFL can be mixed back into the digest by flipping the publish flag', async () => {
  const out = await buildServerDigest({
    date: DATE,
    nflPublished: true,
    loaders: { nba: fakeNba(SCREENSHOT_NBA), nfl: fakeNfl(SCREENSHOT_NFL) },
  });
  assert.equal(out.sports.nfl.plays, 2);
  assert.deepEqual(out.plays.map((p) => p.sport), ['NBA', 'NBA', 'NFL', 'NFL']);
  assert.match(out.plays[2].matchup, /Chase Brown/);
  assert.equal(out.plays[2].tier, 'PROVEN EDGE');
});

test('daily Discord digest embed contains NBA picks and no NFL picks', async () => {
  const out = await buildServerDigest({
    date: DATE,
    loaders: {
      nba: fakeNba([...SCREENSHOT_NBA, ...EXTRA_NBA]),
      nfl: fakeNfl(SCREENSHOT_NFL),
    },
  });
  const payload = digestEmbed(out.plays, DATE);
  const fields = payload.embeds[0].fields;
  const text = JSON.stringify(payload);
  assert.equal(payload.embeds[0].title, `Lyrid — Today's Top Signals · ${DATE}`);
  assert.ok(fields.length >= 2);
  assert.ok(fields.every((f) => /^NBA\b/.test(f.name)));
  assert.match(text, /Derik Queen/);
  assert.match(text, /Jeremiah Fears/);
  assert.doesNotMatch(text, /NFL/);
  assert.doesNotMatch(text, /Chase Brown/);
  assert.doesNotMatch(text, /Anthony Richardson/);
  assert.doesNotMatch(text, /PROVEN EDGE/);
});

test('digest embed drops NFL even if a mixed play list is passed in', () => {
  const payload = digestEmbed([
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'Derik Queen vs BKN', lean: 'UNDER 17', tier: 'STRONG', confidence: 60, sample_n: 70 },
    { sport: 'NFL', market: 'Rushing Yards', matchup: 'Chase Brown vs IND', lean: 'UNDER 53.5', tier: 'PROVEN EDGE' },
    { sport: 'NBA', market: 'Pts+Reb', matchup: 'Jeremiah Fears vs BKN', lean: 'UNDER 19.5', tier: 'STRONG', confidence: 60, sample_n: 70 },
  ], DATE);
  const text = JSON.stringify(payload);
  assert.equal(payload.embeds[0].fields.length, 2);
  assert.match(text, /Derik Queen/);
  assert.match(text, /Jeremiah Fears/);
  assert.doesNotMatch(text, /NFL|Chase Brown|PROVEN EDGE/);
});
