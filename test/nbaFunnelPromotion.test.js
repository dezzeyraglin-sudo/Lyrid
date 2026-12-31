/**
 * Live usage-funnel TAKE promotions and guard-under suppression.
 * Run with: node test/nbaFunnelPromotion.test.js
 */
import assert from 'node:assert/strict';
import {
  applyFunnelPromotions,
  evaluateDemotion,
  segmentOf,
  promotionBlockReason,
  PROMOTE_CAP,
} from '../api/_lib/nba/funnelPromotion.js';
import { buildInjurySnapshot } from '../api/_lib/nba/injurySnapshot.js';

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

function row(o = {}) {
  return {
    date: '2026-12-27',
    player: o.player || 'Forward A',
    playerId: o.playerId || '1',
    team: 'LAL',
    market: o.market || 'points',
    side: 'under',
    lean: 'under',
    line: o.line ?? 18.5,
    projection: o.projection ?? 16,
    edge: o.edge ?? 0.04,
    verdict: o.verdict || 'AVOID',
    verdictSide: 'under',
    isBet: false,
    tier: 'PASS',
    pos: o.pos || 'F',
    injuryStatus: o.injuryStatus || 'Available',
    usageFunnel: { funnelActive: o.flagged !== false },
    variants: {
      b: {
        projection: o.bProj ?? 16.2,
        edge: o.bEdge ?? 0.11,
        side: 'under',
        verdict: 'AVOID',
      },
    },
    ...o,
  };
}

await test('only flagged forward unders and non-center rebound unders are promotion segments', () => {
  assert.equal(segmentOf(row()), 'funnel_forward_under');
  assert.equal(segmentOf(row({ market: 'rebounds', pos: 'F' })), 'funnel_reb_under');
  assert.equal(segmentOf(row({ market: 'rebounds', pos: 'G' })), null);
  assert.equal(segmentOf(row({ pos: 'C', market: 'rebounds' })), null);
  assert.equal(segmentOf(row({ pos: 'G' })), null);
  assert.equal(segmentOf(row({ flagged: false })), null);
  assert.equal(segmentOf(row({ side: 'over', lean: 'over', verdictSide: 'over' })), null);
});

await test('promotion requires variant b projection under the line, positive edge, and Available', () => {
  assert.equal(promotionBlockReason(row()), null);
  assert.equal(promotionBlockReason(row({ bProj: 19.1 })), 'variant_b_projection_not_under');
  assert.equal(promotionBlockReason(row({ bEdge: 0 })), 'no_positive_edge');
  assert.equal(promotionBlockReason(row({ injuryStatus: 'Questionable' })), 'player_not_available');
  assert.equal(promotionBlockReason(row({ injuryStatus: 'Out' })), 'player_not_available');
});

await test('skip when the line moved a point against the under or a teammate return is uncertain', () => {
  assert.equal(promotionBlockReason(row({ line: 17.5 }), { openingLine: 18.5 }), 'line_moved_against_under');
  assert.equal(promotionBlockReason(row({ line: 18.5 }), { openingLine: 18.5 }), null);
  const snap = buildInjurySnapshot({
    date: '2026-12-27',
    rosterIndex: { byId: {
      '1': { id: '1', name: 'Forward A', team: 'LAL', pos: 'F' },
      '2': { id: '2', name: 'Star', team: 'LAL', pos: 'G' },
    } },
    injuryIdx: { '2': { status: 'Questionable', available: true, name: 'Star' } },
    schedule: [{ eventId: '1', home: { abbr: 'LAL' }, away: { abbr: 'BOS' } }],
    capturedAt: 't',
  });
  assert.equal(promotionBlockReason(row(), { snapshot: snap }), 'teammate_return_uncertain');
});

await test('promotes at most one leg per player and four per slate, ranked by variant b edge', () => {
  const rows = [
    row({ playerId: '1', player: 'A', market: 'points', bEdge: 0.20 }),
    row({ playerId: '1', player: 'A', market: 'pra', bEdge: 0.18 }),
    row({ playerId: '2', player: 'B', bEdge: 0.16 }),
    row({ playerId: '3', player: 'C', bEdge: 0.14 }),
    row({ playerId: '4', player: 'D', bEdge: 0.12 }),
    row({ playerId: '5', player: 'E', bEdge: 0.10 }),
    row({ playerId: '6', player: 'Guard', pos: 'G', verdict: 'LEAN', bEdge: 0.30 }),
    row({ playerId: '7', player: 'Center', pos: 'C', market: 'rebounds', bEdge: 0.28 }),
  ];
  const out = applyFunnelPromotions(rows);
  const takes = out.filter((r) => r.verdict === 'TAKE');
  assert.equal(takes.length, PROMOTE_CAP);
  assert.equal(takes.filter((r) => r.playerId === '1').length, 1);
  assert.equal(takes.find((r) => r.playerId === '1').market, 'points');
  assert.ok(takes.every((r) => r.promotionReason === 'funnel_forward_under' || r.promotionReason === 'funnel_reb_under'));
  assert.equal(takes[0].verdictReason.startsWith('Usage-funnel edge:'), true);
  const guard = out.find((r) => r.playerId === '6');
  assert.equal(guard.verdict, 'AVOID');
  assert.equal(guard.guardUndersSuppressed, true);
  const center = out.find((r) => r.playerId === '7');
  assert.notEqual(center.verdict, 'TAKE');
});

await test('demotes a segment below 58% over the last 40 promoted picks', () => {
  const rows = [];
  for (let i = 0; i < 40; i++) {
    rows.push({
      date: '2026-12-20',
      result: i < 22 ? 'win' : 'loss',
      promotionReason: 'funnel_forward_under',
    });
  }
  const d = evaluateDemotion(rows);
  assert.equal(d.demoted.funnel_forward_under, true);
  assert.equal(d.detail.funnel_forward_under.rateDemote, true);
});

await test('demotes after two straight losing slates with 6+ promoted picks', () => {
  const rows = [];
  for (const date of ['2026-12-27', '2026-12-28']) {
    for (let i = 0; i < 6; i++) {
      rows.push({ date, result: i < 2 ? 'win' : 'loss', promotionReason: 'funnel_reb_under' });
    }
  }
  const d = evaluateDemotion(rows);
  assert.equal(d.demoted.funnel_reb_under, true);
  assert.equal(d.detail.funnel_reb_under.slateDemote, true);
});

await test('a demoted segment stays shadow and is not promoted', () => {
  const out = applyFunnelPromotions([row({ bEdge: 0.22 })], {
    demotion: { demoted: { funnel_forward_under: true } },
  });
  assert.equal(out[0].verdict, 'AVOID');
  assert.equal(out[0].promotionReason, undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
