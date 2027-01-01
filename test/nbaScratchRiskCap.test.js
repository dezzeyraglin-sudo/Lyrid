/**
 * Late-scratch TAKE cap: unresolved starter / top-usage teammates, and a
 * Questionable / Day-To-Day / GTD player, cannot be rated TAKE.
 * Run with: node test/nbaScratchRiskCap.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInjurySnapshot } from '../api/_lib/nba/injurySnapshot.js';
import { buildMaxeyTeam, applyMaxeyRuleToRow } from '../api/_lib/nba/maxeyRule.js';
import { applyFunnelPromotions } from '../api/_lib/nba/funnelPromotion.js';
import { applyAccuracyGuards } from '../api/_lib/nba/accuracyGuards.js';
import {
  applyScratchRiskCap,
  applyScratchRiskCapToRow,
  evaluateScratchRisk,
  isUnresolvedScratchStatus,
  isQualifyingScratchTeammate,
} from '../api/_lib/nba/scratchRiskCap.js';
import { isPublishedNbaTake, nbaPlaysFromAnalysis } from '../api/_lib/digest/serverDigest.js';
import { selectFromVerdictBoard, selectFromPropLog } from '../api/_lib/x/backupPost.js';
import { buildVerdictBoard } from '../api/_lib/nba/propVerdict.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

const miaRoster = {
  byId: {
    '1': { id: '1', name: 'Giannis Antetokounmpo', team: 'MIA', pos: 'F' },
    '2': { id: '2', name: 'Bam Adebayo', team: 'MIA', pos: 'C' },
    '3': { id: '3', name: 'Tyler Herro', team: 'MIA', pos: 'G' },
    '4': { id: '4', name: 'Tim Hardaway Jr.', team: 'MIA', pos: 'G' },
    '5': { id: '5', name: 'Bench Guard', team: 'MIA', pos: 'G' },
  },
};
const miaAdv = new Map([
  ['giannis antetokounmpo', { usgPct: 37, gs: 31, g: 31, mp: 31.6 }],
  ['bam adebayo', { usgPct: 25, gs: 33, g: 33, mp: 33.2 }],
  ['tyler herro', { usgPct: 24.7, gs: 28, g: 28, mp: 32.3 }],
  ['tim hardaway', { usgPct: 18.2, gs: 22, g: 28, mp: 26.4 }],
  ['bench guard', { usgPct: 12, gs: 1, g: 20, mp: 12 }],
]);

function miaTeam(injuryIdx) {
  const snapshot = buildInjurySnapshot({
    date: '2026-12-31',
    rosterIndex: miaRoster,
    injuryIdx,
    schedule: [{ eventId: '401910233', home: { abbr: 'OKC' }, away: { abbr: 'MIA' } }],
    capturedAt: 't',
  });
  const team = buildMaxeyTeam({
    teamAbbr: 'MIA',
    rosterIndex: miaRoster,
    snapshot,
    bbrefAdv: miaAdv,
    slatePlayers: [
      { id: '1', name: 'Giannis Antetokounmpo', currentTeam: 'MIA', usgPct: 37, seasonMpg: 31.6, projMinutes: 32 },
    ],
  });
  return { team, snapshot };
}

function takeRow(o = {}) {
  return {
    date: '2026-12-31',
    player: 'Giannis Antetokounmpo',
    playerId: '1',
    team: 'MIA',
    opponent: 'OKC',
    market: 'pts_rebs',
    side: 'under',
    lean: 'under',
    line: 38.5,
    projection: 34.2,
    edge: 0.16,
    verdict: 'TAKE',
    verdictSide: 'under',
    isBet: true,
    tier: 'STRONG',
    engineTier: 'STRONG',
    injuryStatus: 'Available',
    pos: 'F',
    usgPct: 37,
    ...o,
  };
}

await test('unresolved statuses include Questionable, Doubtful, Day-To-Day, and GTD', () => {
  for (const s of ['Questionable', 'Doubtful', 'Day-To-Day', 'GTD', 'Game Time Decision']) {
    assert.equal(isUnresolvedScratchStatus(s), true, s);
  }
  for (const s of ['Available', 'Active', 'Probable', 'Out', null, '']) {
    assert.equal(isUnresolvedScratchStatus(s), false, String(s));
  }
});

await test('Questionable teammate caps at LEAN', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Questionable', available: true, name: 'Tim Hardaway Jr.' },
  });
  const out = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  assert.equal(out.verdict, 'LEAN');
  assert.equal(out.isBet, false);
  assert.equal(out.scratchRiskCap.cap, true);
  assert.equal(out.scratchRiskCap.teammates[0].name, 'Tim Hardaway Jr.');
  assert.match(out.scratchRiskCap.teammates[0].status, /Questionable/i);
  assert.ok(out.shadowTags.includes('scratch_risk_cap'));
  assert.match(out.verdictReason, /Scratch risk/);
});

await test('Day-To-Day teammate caps at LEAN', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Day-To-Day', available: true, name: 'Tim Hardaway Jr.' },
  });
  const under = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  const over = applyScratchRiskCapToRow(takeRow({ side: 'over', verdictSide: 'over', market: 'points' }), team, snapshot);
  assert.equal(under.verdict, 'LEAN');
  assert.equal(over.verdict, 'LEAN');
  assert.equal(under.scratchRiskCap.teammates[0].status, 'Day-To-Day');
});

await test('teammate resolved to Active restores TAKE', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Available', available: true, name: 'Tim Hardaway Jr.' },
  });
  const out = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  assert.equal(out.verdict, 'TAKE');
  assert.equal(out.isBet, true);
  assert.equal(out.scratchRiskCap.cap, false);
  assert.equal((out.shadowTags || []).includes('scratch_risk_cap'), false);
});

await test('teammate Out defers to the usage-spike logic', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Out', available: false, name: 'Tim Hardaway Jr.' },
  });
  const capped = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  assert.equal(capped.verdict, 'TAKE');
  assert.equal(capped.scratchRiskCap.cap, false);
  const maxey = applyMaxeyRuleToRow(capped, team);
  assert.equal(maxey.verdict, 'AVOID');
  assert.equal(maxey.maxeyRule.block, true);
  const guarded = applyAccuracyGuards(takeRow({
    teammatesOut: [
      { name: 'Tim Hardaway Jr.', status: 'Out', pos: 'G' },
      { name: 'Bam Adebayo', status: 'Out', pos: 'C' },
    ],
  }), {
    teammatesOut: [
      { name: 'Tim Hardaway Jr.', status: 'Out', pos: 'G' },
      { name: 'Bam Adebayo', status: 'Out', pos: 'C' },
    ],
    pos: 'F',
  });
  assert.equal(guarded.guardVerdict, 'AVOID');
});

await test('the player himself Questionable caps at LEAN', () => {
  const { team, snapshot } = miaTeam({});
  const out = applyScratchRiskCapToRow(takeRow({ injuryStatus: 'Questionable' }), team, snapshot);
  assert.equal(out.verdict, 'LEAN');
  assert.equal(out.isBet, false);
  assert.equal(out.scratchRiskCap.self.status, 'Questionable');
});

await test('Doubtful teammate and a GTD self status also cap TAKE', () => {
  const doubtful = miaTeam({
    '4': { status: 'Doubtful', available: false, name: 'Tim Hardaway Jr.' },
  });
  assert.equal(applyScratchRiskCapToRow(takeRow(), doubtful.team, doubtful.snapshot).verdict, 'LEAN');
  const gtd = miaTeam({});
  assert.equal(applyScratchRiskCapToRow(takeRow({ injuryStatus: 'Day-To-Day', designation: 'day-to-day' }), gtd.team, gtd.snapshot).verdict, 'LEAN');
});

await test('a bench non-top-usage Questionable teammate does not cap TAKE', () => {
  const { team, snapshot } = miaTeam({
    '5': { status: 'Questionable', available: true, name: 'Bench Guard' },
  });
  const risk = evaluateScratchRisk(takeRow(), team, snapshot);
  assert.equal(risk.cap, false);
  assert.equal(applyScratchRiskCapToRow(takeRow(), team, snapshot).verdict, 'TAKE');
});

await test('deep-bench Day-To-Day teammate does not cap TAKE', () => {
  const { team, snapshot } = miaTeam({
    '5': { status: 'Day-To-Day', available: true, name: 'Bench Guard' },
  });
  const bench = (team.roster || []).find((p) => p.id === '5');
  assert.ok(bench && bench.mpg < 15);
  const out = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  assert.equal(out.verdict, 'TAKE');
  assert.equal(out.scratchRiskCap.cap, false);
  assert.equal((out.shadowTags || []).includes('scratch_risk_cap'), false);
});

await test('unknown role does not cap TAKE', () => {
  const snapshot = buildInjurySnapshot({
    date: '2026-12-31',
    rosterIndex: { byId: { '1': { id: '1', name: 'Giannis Antetokounmpo', team: 'MIA', pos: 'F' } } },
    injuryIdx: { '9': { status: 'Day-To-Day', available: true, name: 'Mystery Wing', team: 'MIA' } },
    schedule: [{ eventId: '401910233', home: { abbr: 'OKC' }, away: { abbr: 'MIA' } }],
    capturedAt: 't',
  });
  const team = { team: 'MIA', roster: [{ id: '1', name: 'Giannis Antetokounmpo', team: 'MIA', status: 'Available', usgPct: 37, mpg: 32, gsRatio: 1, games: 31 }], ranked: [], rankById: {} };
  const out = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  assert.equal(out.verdict, 'TAKE');
  assert.equal(out.scratchRiskCap.cap, false);
  assert.ok((out.scratchRiskCap.unknownRole || []).some((p) => p.name === 'Mystery Wing'));
  assert.ok((out.shadowTags || []).includes('scratch_risk_unknown_role'));
  assert.equal((out.shadowTags || []).includes('scratch_risk_cap'), false);
});

await test('starter Day-To-Day teammate caps at LEAN', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Day-To-Day', available: true, name: 'Tim Hardaway Jr.' },
  });
  const starter = (team.roster || []).find((p) => p.id === '4');
  assert.ok(starter && starter.gsRatio >= 0.5 && starter.games >= 10);
  const out = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  assert.equal(out.verdict, 'LEAN');
  assert.equal(out.scratchRiskCap.applied, true);
  assert.ok(out.shadowTags.includes('scratch_risk_cap'));
});

await test('top-3 usage Day-To-Day teammate caps at LEAN', () => {
  const team = {
    team: 'MIA',
    roster: [
      { id: '1', name: 'Giannis Antetokounmpo', team: 'MIA', status: 'Available', usgPct: 28, mpg: 32, minL10: 32, gsRatio: 1, games: 31 },
      { id: '2', name: 'Bam Adebayo', team: 'MIA', status: 'Available', usgPct: 22, mpg: 32, minL10: 32, gsRatio: 1, games: 31 },
      { id: '6', name: 'Usage Wing', team: 'MIA', status: 'Day-To-Day', usgPct: 24, mpg: 20, minL10: 20, gsRatio: 0.2, games: 30 },
      { id: '3', name: 'Tyler Herro', team: 'MIA', status: 'Available', usgPct: 18, mpg: 30, minL10: 30, gsRatio: 1, games: 28 },
    ],
  };
  const out = applyScratchRiskCapToRow(takeRow(), team, null);
  assert.equal(out.verdict, 'LEAN');
  assert.equal(out.scratchRiskCap.teammates[0].name, 'Usage Wing');
});

await test('funnel promotion cannot restore TAKE while a qualifying teammate is unresolved', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Day-To-Day', available: true, name: 'Tim Hardaway Jr.' },
  });
  const promoted = applyFunnelPromotions([{
    date: '2026-12-31', player: 'Forward A', playerId: '99', team: 'MIA', market: 'points',
    side: 'under', lean: 'under', line: 18.5, projection: 16, edge: 0.04, verdict: 'AVOID',
    verdictSide: 'under', isBet: false, tier: 'PASS', pos: 'F', injuryStatus: 'Available',
    usageFunnel: { funnelActive: true },
    variants: { b: { projection: 16.2, edge: 0.11, side: 'under', verdict: 'AVOID' } },
  }]);
  assert.equal(promoted[0].verdict, 'TAKE');
  const capped = applyScratchRiskCap(promoted, { MIA: team }, snapshot);
  assert.equal(capped[0].verdict, 'LEAN');
  assert.equal(capped[0].isBet, false);
});

await test('LEAN and AVOID stay put; only TAKE is capped', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Questionable', available: true, name: 'Tim Hardaway Jr.' },
  });
  assert.equal(applyScratchRiskCapToRow(takeRow({ verdict: 'LEAN', isBet: false, tier: 'LEAN' }), team, snapshot).verdict, 'LEAN');
  const avoid = applyScratchRiskCapToRow(takeRow({ verdict: 'AVOID', isBet: false, tier: 'PASS' }), team, snapshot);
  assert.equal(avoid.verdict, 'AVOID');
  assert.equal(avoid.scratchRiskCap.cap, true);
  assert.equal((avoid.shadowTags || []).includes('scratch_risk_cap'), false);
});

await test('digest, X backup, and daily-slip TAKE paths skip a capped row', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Day-To-Day', available: true, name: 'Tim Hardaway Jr.' },
  });
  const capped = applyScratchRiskCapToRow(takeRow({
    calibration: { liveRate: 0.61, n: 80 },
  }), team, snapshot);
  assert.equal(isPublishedNbaTake(capped), false);
  const digest = nbaPlaysFromAnalysis({ date: '2026-12-31', candidates: [capped] });
  assert.equal(digest.plays.length, 0);
  const board = buildVerdictBoard([capped]);
  assert.equal(board.counts.TAKE, 0);
  assert.equal(selectFromVerdictBoard(board).length, 0);
  const fallback = selectFromPropLog([
    { player: 'Giannis Antetokounmpo', player_id: '1', market: 'pts_rebs', side: 'under', line: 38.5, projection: 34, verdict: 'LEAN', shadow_tags: ['scratch_risk_cap'] },
    { player: 'Other Guy', player_id: '8', market: 'points', side: 'under', line: 12.5, projection: 9, verdict: 'TAKE' },
    { player: 'Third Guy', player_id: '9', market: 'rebounds', side: 'under', line: 6.5, projection: 4, verdict: 'TAKE' },
  ]);
  assert.deepEqual(fallback.map((p) => p.player), ['Third Guy', 'Other Guy']);
  assert.equal(fallback.some((p) => p.player === 'Giannis Antetokounmpo'), false);
});

await test('prop log stores scratch_risk_cap on shadow tags and analysis_context', () => {
  const { team, snapshot } = miaTeam({
    '4': { status: 'Day-To-Day', available: true, name: 'Tim Hardaway Jr.' },
  });
  const capped = applyScratchRiskCapToRow(takeRow(), team, snapshot);
  const row = P.toLogRow({
    pickId: '2026-12-31|1|pts_rebs|under',
    date: '2026-12-31',
    player: capped.player,
    playerId: capped.playerId,
    market: capped.market,
    side: capped.side,
    line: capped.line,
    verdict: capped.verdict,
    verdictSide: capped.verdictSide,
    verdictReason: capped.verdictReason,
    shadowTags: capped.shadowTags,
    scratchRiskCap: capped.scratchRiskCap,
    isBet: capped.isBet,
    team: 'MIA',
  });
  assert.equal(row.verdict, 'LEAN');
  assert.ok(row.shadow_tags.includes('scratch_risk_cap'));
  assert.equal(row.analysis_context.team, 'MIA');
  assert.equal(row.analysis_context.scratchRiskCap.cap, true);
  assert.equal(row.analysis_context.scratchRiskCap.teammates[0].name, 'Tim Hardaway Jr.');
});

await test('analyze applies the cap after promotions, Maxey, and NUKE', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  const promo = src.indexOf('applyFunnelPromotions');
  const maxey = src.indexOf('applyMaxeyRule');
  const nuke = src.indexOf('applyNukeTier');
  const cap = src.lastIndexOf('applyScratchRiskCap');
  assert.ok(promo > 0 && maxey > promo && nuke > maxey && cap > nuke);
  assert.match(src, /NBA_LIVE_MARKET_CALIBRATION/);
  const cfg = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/nbaMarketCalibration.config.js'), 'utf8');
  assert.match(cfg, /export const NBA_LIVE_MARKET_CALIBRATION = false/);
  const variant = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/variantReads.js'), 'utf8');
  assert.match(variant, /LIVE_VARIANT = NBA_LIVE_MARKET_CALIBRATION \? 'cal' : 'a'/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
