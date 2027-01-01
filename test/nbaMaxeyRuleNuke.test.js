/**
 * Maxey-rule under blocks and the NUKE tier.
 * Run with: node test/nbaMaxeyRuleNuke.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInjurySnapshot } from '../api/_lib/nba/injurySnapshot.js';
import {
  buildMaxeyTeam,
  evaluateMaxeyRule,
  applyMaxeyRule,
  applyMaxeyRuleToRow,
} from '../api/_lib/nba/maxeyRule.js';
import {
  buildNukeSegments,
  applyNukeTier,
  nukeBlockReason,
} from '../api/_lib/nba/nukeTier.js';
import { applyFunnelPromotions } from '../api/_lib/nba/funnelPromotion.js';
import { buildVerdictBoard } from '../api/_lib/nba/propVerdict.js';
import { isPublishedNbaTake } from '../api/_lib/digest/serverDigest.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

const phiRoster = {
  byId: {
    '1': { id: '1', name: 'Jaylen Brown', team: 'PHI', pos: 'G' },
    '2': { id: '2', name: 'Joel Embiid', team: 'PHI', pos: 'C' },
    '3': { id: '3', name: 'Tyrese Maxey', team: 'PHI', pos: 'G' },
    '4': { id: '4', name: 'LeBron James', team: 'PHI', pos: 'F' },
    '5': { id: '5', name: 'Ariel Hukporti', team: 'PHI', pos: 'C' },
  },
};
const phiAdv = new Map([
  ['jaylen brown', { usgPct: 36.2, gs: 30, g: 30, mp: 28.7 }],
  ['joel embiid', { usgPct: 33.5, gs: 25, g: 25, mp: 32.2 }],
  ['tyrese maxey', { usgPct: 29.4, gs: 30, g: 30, mp: 34.6 }],
  ['lebron james', { usgPct: 27.2, gs: 28, g: 28, mp: 33.2 }],
  ['ariel hukporti', { usgPct: 12, gs: 2, g: 20, mp: 14 }],
]);

function phiTeam(injuryIdx) {
  const snapshot = buildInjurySnapshot({
    date: '2026-12-27',
    rosterIndex: phiRoster,
    injuryIdx,
    schedule: [{ eventId: '401', home: { abbr: 'PHI' }, away: { abbr: 'LAC' } }],
    capturedAt: 't',
  });
  return buildMaxeyTeam({
    teamAbbr: 'PHI',
    rosterIndex: phiRoster,
    snapshot,
    bbrefAdv: phiAdv,
    slatePlayers: [
      { id: '3', name: 'Tyrese Maxey', currentTeam: 'PHI', usgPct: 29.4, seasonMpg: 34.6, projMinutes: 36.1 },
    ],
  });
}

await test('Maxey P+R under is blocked when Embiid is Questionable and LeBron is Out', () => {
  const team = phiTeam({
    '2': { status: 'Questionable', available: true, name: 'Joel Embiid' },
    '4': { status: 'Out', available: false, name: 'LeBron James' },
    '5': { status: 'Out', available: false, name: 'Ariel Hukporti' },
  });
  const row = {
    player: 'Tyrese Maxey', playerId: '3', team: 'PHI', market: 'pts_rebs',
    side: 'under', verdict: 'TAKE', verdictSide: 'under', isBet: true, usgPct: 29.4,
  };
  const ev = evaluateMaxeyRule(row, team);
  assert.equal(ev.block, true);
  assert.equal(ev.code, 'usage_inheritance');
  assert.match(ev.reason, /Embiid|James|Usage spike/);
  const blocked = applyMaxeyRuleToRow(row, team);
  assert.equal(blocked.verdict, 'AVOID');
  assert.equal(blocked.isBet, false);
  assert.match(blocked.verdictReason, /under blocked/);
});

await test('Questionable teammate keeps the block until the status is final', () => {
  const q = phiTeam({ '2': { status: 'Questionable', available: true, name: 'Joel Embiid' } });
  const row = { player: 'Tyrese Maxey', playerId: '3', team: 'PHI', market: 'points', side: 'under', verdictSide: 'under', usgPct: 29.4 };
  assert.equal(evaluateMaxeyRule(row, q).block, true);
  const clear = phiTeam({});
  assert.equal(evaluateMaxeyRule(row, clear).block, false);
});

await test('Reaves under is blocked when Luka is Out even if the TAKE row missed it', () => {
  const roster = {
    byId: {
      '10': { id: '10', name: 'Luka Doncic', team: 'LAL', pos: 'G' },
      '11': { id: '11', name: 'Austin Reaves', team: 'LAL', pos: 'G' },
      '12': { id: '12', name: 'Walker Kessler', team: 'LAL', pos: 'C' },
    },
  };
  const adv = new Map([
    ['luka doncic', { usgPct: 38.1, gs: 20, g: 20, mp: 35 }],
    ['austin reaves', { usgPct: 26.7, gs: 45, g: 51, mp: 35.9 }],
    ['walker kessler', { usgPct: 16.5, gs: 20, g: 20, mp: 32 }],
  ]);
  const snapshot = buildInjurySnapshot({
    date: '2026-12-27', rosterIndex: roster,
    injuryIdx: { '10': { status: 'Out', available: false, name: 'Luka Doncic' } },
    schedule: [{ eventId: '402', home: { abbr: 'LAL' }, away: { abbr: 'MEM' } }],
    capturedAt: 't',
  });
  const team = buildMaxeyTeam({ teamAbbr: 'LAL', rosterIndex: roster, snapshot, bbrefAdv: adv });
  const reaves = evaluateMaxeyRule({
    player: 'Austin Reaves', playerId: '11', team: 'LAL', market: 'pts_rebs',
    side: 'under', verdictSide: 'under', usgPct: 26.7,
  }, team);
  assert.equal(reaves.block, true);
  const kessler = evaluateMaxeyRule({
    player: 'Walker Kessler', playerId: '12', team: 'LAL', market: 'pts_rebs',
    side: 'under', verdictSide: 'under', usgPct: 16.5, projMinutes: 31.1, seasonMpg: 32,
  }, team);
  assert.equal(kessler.block, false, 'low-usage center is not a primary usage under');
});

await test('Pritchard sixth-man under is blocked even on a healthy roster', () => {
  const roster = {
    byId: {
      '20': { id: '20', name: 'Jayson Tatum', team: 'BOS', pos: 'F' },
      '21': { id: '21', name: 'Payton Pritchard', team: 'BOS', pos: 'G' },
    },
  };
  const adv = new Map([
    ['jayson tatum', { usgPct: 30, gs: 30, g: 30, mp: 36.8 }],
    ['payton pritchard', { usgPct: 21.4, gs: 50, g: 79, mp: 29.2 }],
  ]);
  const snapshot = buildInjurySnapshot({
    date: '2026-12-28', rosterIndex: roster, injuryIdx: {},
    schedule: [{ eventId: '403', home: { abbr: 'BOS' }, away: { abbr: 'CLE' } }],
    capturedAt: 't',
  });
  const team = buildMaxeyTeam({
    teamAbbr: 'BOS', rosterIndex: roster, snapshot, bbrefAdv: adv,
    slatePlayers: [{
      id: '21', name: 'Payton Pritchard', currentTeam: 'BOS', usgPct: 21.4,
      seasonMpg: 29.2, projMinutes: 29.2,
      rolePregame: { history: { gsRatio: 0.633, estimatedRole: 'mixed' }, confirmed: { starter: null } },
    }],
  });
  const ev = evaluateMaxeyRule({
    player: 'Payton Pritchard', playerId: '21', team: 'BOS', market: 'pts_rebs',
    side: 'under', verdictSide: 'under', usgPct: 21.4, projMinutes: 29.2, seasonMpg: 29.2,
    rolePregame: { history: { gsRatio: 0.633, estimatedRole: 'mixed' } },
  }, team);
  assert.equal(ev.block, true);
  assert.equal(ev.code, 'sixth_man_minutes');
});

await test('bench player with a 6+ minute bump is blocked when a teammate is out', () => {
  const roster = {
    byId: {
      '30': { id: '30', name: 'Star Guard', team: 'MIA', pos: 'G' },
      '32': { id: '32', name: 'Star Wing', team: 'MIA', pos: 'F' },
      '31': { id: '31', name: 'Bench Guard', team: 'MIA', pos: 'G' },
    },
  };
  const adv = new Map([
    ['star guard', { usgPct: 30, gs: 28, g: 28, mp: 34 }],
    ['star wing', { usgPct: 24, gs: 28, g: 28, mp: 32 }],
    ['bench guard', { usgPct: 18, gs: 2, g: 28, mp: 18 }],
  ]);
  const snapshot = buildInjurySnapshot({
    date: '2026-12-28', rosterIndex: roster,
    injuryIdx: { '30': { status: 'Out', available: false, name: 'Star Guard' } },
    schedule: [{ eventId: '404', home: { abbr: 'MIA' }, away: { abbr: 'NYK' } }],
    capturedAt: 't',
  });
  const team = buildMaxeyTeam({
    teamAbbr: 'MIA', rosterIndex: roster, snapshot, bbrefAdv: adv,
    slatePlayers: [{
      id: '31', name: 'Bench Guard', currentTeam: 'MIA', seasonMpg: 18, projMinutes: 25,
      rolePregame: { history: { gsRatio: 0.07, estimatedRole: 'bench' } },
    }],
  });
  const ev = evaluateMaxeyRule({
    player: 'Bench Guard', playerId: '31', team: 'MIA', market: 'points',
    side: 'under', verdictSide: 'under', usgPct: 18, projMinutes: 25, seasonMpg: 18,
    rolePregame: { history: { gsRatio: 0.07, estimatedRole: 'bench' } },
  }, team);
  assert.equal(ev.block, true);
  assert.equal(ev.code, 'bench_minutes_bump');
});

await test('Maxey rule applies after a funnel promotion and keeps AVOID overs alone', () => {
  const team = phiTeam({ '2': { status: 'Questionable', available: true, name: 'Joel Embiid' } });
  const promoted = applyFunnelPromotions([{
    date: '2026-12-27', player: 'Forward A', playerId: '99', team: 'PHI', market: 'points',
    side: 'under', lean: 'under', line: 18.5, projection: 16, edge: 0.04, verdict: 'AVOID',
    verdictSide: 'under', isBet: false, tier: 'PASS', pos: 'F', injuryStatus: 'Available',
    usageFunnel: { funnelActive: true },
    variants: { b: { projection: 16.2, edge: 0.11, side: 'under', verdict: 'AVOID' } },
  }]);
  assert.equal(promoted[0].verdict, 'TAKE');
  const maxey = {
    player: 'Tyrese Maxey', playerId: '3', team: 'PHI', market: 'pts_rebs',
    side: 'under', verdict: 'TAKE', verdictSide: 'under', isBet: true, usgPct: 29.4, edge: 0.14,
  };
  const over = { ...maxey, side: 'over', verdictSide: 'over', market: 'points' };
  const out = applyMaxeyRule([promoted[0], maxey, over], { PHI: team });
  assert.equal(out.find((r) => r.playerId === '3' && r.side === 'under').verdict, 'AVOID');
  assert.equal(out.find((r) => r.side === 'over').verdict, 'TAKE');
});

await test('nuke requires a TAKE segment at 65% over 40 picks and 15 players', () => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    rows.push({
      market: 'rebs_asts', side: 'under', verdict: 'TAKE',
      player_id: String((i % 16) + 1),
      result: i < 28 ? 'win' : 'loss',
    });
  }
  const segs = buildNukeSegments(rows);
  assert.equal(segs['rebs_asts|under'].eligible, true);
  const thin = buildNukeSegments(rows.slice(0, 20));
  assert.equal(thin['rebs_asts|under'].eligible, false);
});

await test('a qualifying TAKE becomes a nuke and stays a published TAKE', () => {
  const segments = {
    'assists|under': { n: 40, wins: 28, players: 16, rate: 0.7, eligible: true },
  };
  const team = {
    team: 'DEN',
    ranked: [
      { id: '1', name: 'Star', status: 'Available', usgPct: 30 },
      { id: '2', name: 'Two', status: 'Available', usgPct: 24 },
      { id: '3', name: 'Three', status: 'Available', usgPct: 20 },
    ],
  };
  const row = {
    player: 'Role Guy', playerId: '9', team: 'DEN', opponent: 'DEN',
    market: 'assists', side: 'under', verdict: 'TAKE', verdictSide: 'under',
    isBet: true, edge: 0.12, line: 4.5, openingLine: 4.5, injuryStatus: 'Available',
    engineTier: 'STRONG', tier: 'STRONG',
  };
  assert.equal(nukeBlockReason(row, { segments, teamsByAbbr: { DEN: team }, openingLine: 4.5 }), null);
  const [nuked] = applyNukeTier([row], { segments, teamsByAbbr: { DEN: team }, openingLines: { '9|assists': 4.5 } });
  assert.equal(nuked.nuke, true);
  assert.equal(nuked.verdict, 'TAKE');
  assert.ok(nuked.shadowTags.includes('nuke'));
  assert.equal(isPublishedNbaTake(nuked), true);
  const board = buildVerdictBoard([nuked]);
  assert.equal(board.counts.NUKE, 1);
  assert.equal(board.counts.TAKE, 0);
  assert.equal(board.nuke[0].nuke, true);
});

await test('nuke is withheld when a top teammate is Questionable or the line moved against', () => {
  const segments = { 'points|under': { eligible: true, n: 40, players: 15, rate: 0.66 } };
  const team = {
    ranked: [
      { id: '1', name: 'Star', status: 'Questionable', usgPct: 32 },
      { id: '2', name: 'Two', status: 'Available', usgPct: 24 },
    ],
  };
  const row = {
    player: 'Wing', playerId: '8', team: 'BOS', opponent: 'CLE',
    market: 'points', side: 'under', verdict: 'TAKE', verdictSide: 'under',
    isBet: true, edge: 0.14, line: 18.5, injuryStatus: 'Available',
  };
  assert.equal(nukeBlockReason(row, { segments, teamsByAbbr: { BOS: team, CLE: { ranked: [] } } }), 'team_status_unsettled');
  const settled = { ranked: [{ id: '1', name: 'Star', status: 'Available', usgPct: 32 }] };
  assert.equal(nukeBlockReason({ ...row, line: 17.5 }, {
    segments, teamsByAbbr: { BOS: settled, CLE: { ranked: [] } }, openingLine: 18.5,
  }), 'line_moved_against');
});

await test('prop log stores nuke and maxey tags without a new verdict value', () => {
  const row = P.toLogRow({
    pickId: '2026-12-27|3|pts_rebs|under', date: '2026-12-27',
    player: 'Tyrese Maxey', playerId: '3', market: 'pts_rebs', side: 'under',
    line: 28.5, verdict: 'AVOID', verdictSide: 'under',
    shadowTags: ['maxey_rule'],
    maxeyRule: { block: true, code: 'usage_inheritance', reason: 'Usage spike risk' },
  });
  assert.equal(row.verdict, 'AVOID');
  assert.ok(row.shadow_tags.includes('maxey_rule'));
  assert.equal(row.analysis_context.maxeyRule.block, true);

  const nuke = P.toLogRow({
    pickId: '2026-12-29|9|assists|under', date: '2026-12-29',
    player: 'Role Guy', playerId: '9', market: 'assists', side: 'under',
    line: 4.5, verdict: 'TAKE', verdictSide: 'under', nuke: true, shadowTags: [],
  });
  assert.equal(nuke.verdict, 'TAKE');
  assert.ok(nuke.shadow_tags.includes('nuke'));
  assert.equal(nuke.analysis_context.nuke, true);
});

await test('analyze and rescan still share the live board path', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(src, /applyFunnelPromotions/);
  assert.match(src, /applyMaxeyRule/);
  assert.match(src, /applyNukeTier/);
  assert.match(src, /applyScratchRiskCap/);
  const rescan = fs.readFileSync(path.join(__dirname, '../api/cron/nba-rescan.js'), 'utf8');
  assert.match(rescan, /buildServerDigest/);
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  assert.match(html, /NUKE/);
  assert.match(html, /nba-verdict-panel/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
