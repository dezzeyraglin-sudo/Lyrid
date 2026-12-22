/**
 * NBA usage-funnel shadow detector + prop-log fields.
 * Confirms shadow logging does not change TAKE / LEAN / AVOID.
 * Run with: node test/nbaUsageFunnelShadow.test.js
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildNbaFunnelTeam,
  detectNbaUsageFunnel,
  attachNbaUsageFunnel,
} from '../api/_lib/nba/usageFunnel.js';
import { evaluateSlate, toCandidates } from '../api/_lib/nba/nbaBestBets.js';
import { applyAccuracyGuards } from '../api/_lib/nba/accuracyGuards.js';
import { withVerdicts } from '../api/_lib/nba/propVerdict.js';
import { projectMinutes } from '../api/_lib/nba/minutesModel.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}

process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_KEY = 'test-key';
const P = await import('../api/_lib/nba/propLog.js');

const rosterIndex = {
  byId: {
    '1': { id: '1', name: 'Star Guard', nameKey: 'star guard', team: 'NYK', pos: 'G' },
    '2': { id: '2', name: 'Next Guard', nameKey: 'next guard', team: 'NYK', pos: 'G' },
    '3': { id: '3', name: 'Wing', nameKey: 'wing', team: 'NYK', pos: 'F' },
    '4': { id: '4', name: 'Bench Guard', nameKey: 'bench guard', team: 'NYK', pos: 'G' },
    '5': { id: '5', name: 'High Usage Guard', nameKey: 'high usage guard', team: 'NYK', pos: 'G' },
    '6': { id: '6', name: 'Deep Bench', nameKey: 'deep bench', team: 'NYK', pos: 'F' },
  },
};

const injuryIdx = {
  '1': { status: 'Out', available: false },
  '6': { status: 'Out', available: false },
};

const bbrefAdv = new Map([
  ['star guard', { usgPct: 29.4, mp: 34.2, g: 20, pos: 'G' }],
  ['next guard', { usgPct: 21.5, mp: 26.0, g: 20, pos: 'G' }],
  ['wing', { usgPct: 18.0, mp: 28.4, g: 20, pos: 'F' }],
  ['bench guard', { usgPct: 14.2, mp: 14.0, g: 20, pos: 'G' }],
  ['high usage guard', { usgPct: 30.1, mp: 33.0, g: 20, pos: 'G' }],
  ['deep bench', { usgPct: 12.0, mp: 8.1, g: 12, pos: 'F' }],
]);

function teamCtx() {
  return buildNbaFunnelTeam({
    teamAbbr: 'NYK', rosterIndex, injuryIdx, bbrefAdv, slatePlayers: [],
  });
}

await test('deep-bench OUT and missing rates are not funnel sources', () => {
  const ctx = teamCtx();
  assert.deepStrictEqual(ctx.sources.map((s) => s.name), ['Star Guard']);
  assert.equal(ctx.missingMinutes, 34.2);
  assert.equal(ctx.missingUsage, 29.4);
});

await test('same-position rotation guard is an active beneficiary; next man is the highest remaining mpg', () => {
  const snap = detectNbaUsageFunnel({ id: '2', pos: 'G', usgPct: 21.5, seasonMpg: 26 }, teamCtx());
  assert.equal(snap.shadow, true);
  assert.equal(snap.funnelActive, true);
  assert.equal(snap.nextMan, false);
  assert.equal(snap.samePositionSource, true);
  assert.equal(snap.role, 'both');
  assert.equal(snap.minutesBump, 1.5);
  assert.equal(snap.usageBump, 1.0);
  assert.equal(snap.funnelSources[0].name, 'Star Guard');
});

await test('other-position teammate and 30+ mpg remaining star are not beneficiaries', () => {
  const wing = detectNbaUsageFunnel({ id: '3', pos: 'F', usgPct: 18, seasonMpg: 28.4 }, teamCtx());
  assert.equal(wing.samePositionSource, false);
  assert.equal(wing.funnelActive, false);
  assert.equal(wing.role, 'none');
  assert.equal(wing.minutesBump, 0);

  const star = detectNbaUsageFunnel({ id: '5', pos: 'G', usgPct: 30.1, seasonMpg: 33 }, teamCtx());
  assert.equal(star.nextMan, true);
  assert.equal(star.funnelActive, false);
  assert.equal(star.role, 'none');
});

await test('questionable status is not a funnel source', () => {
  const ctx = buildNbaFunnelTeam({
    teamAbbr: 'NYK',
    rosterIndex,
    injuryIdx: { '1': { status: 'Questionable', available: true } },
    bbrefAdv,
  });
  assert.equal(ctx.sources.length, 0);
  const snap = detectNbaUsageFunnel({ id: '2', pos: 'G', usgPct: 21.5, seasonMpg: 26 }, ctx);
  assert.equal(snap.funnelActive, false);
});

await test('shadow log writes detector fields and sets usage_funnel only for a source-beneficiary pair', () => {
  const active = detectNbaUsageFunnel({ id: '2', pos: 'G', usgPct: 21.5, seasonMpg: 26 }, teamCtx());
  const inactive = detectNbaUsageFunnel({ id: '3', pos: 'F', usgPct: 18, seasonMpg: 28.4 }, teamCtx());
  const [activePick] = P.slateLogPicks([{
    player: 'Next Guard', playerId: '2', market: 'points', side: 'under', line: 14.5,
    projection: 13.1, verdict: 'LEAN', verdictSide: 'under', verdictReason: 'Under lean',
    teammatesOut: [{ name: 'Star Guard', status: 'Out', pos: 'G' }],
    minutesFlags: { teammatesOut: 1 },
    why: ['teammate out — usage funnel'],
    drivers: { usgPct: 21.5 },
    usageFunnel: active,
  }], '2026-12-22');
  const activeRow = P.toLogRow(activePick);
  assert.equal(activeRow.usage_funnel, true);
  assert.equal(activeRow.usage_shift.detector.funnelActive, true);
  assert.equal(activeRow.usage_shift.detector.role, 'both');
  assert.equal(activeRow.usage_shift.detector.nextMan, false);
  assert.equal(activeRow.usage_shift.detector.minutesBump, 1.5);
  assert.equal(activeRow.usage_shift.detector.usageBump, 1.0);
  assert.equal(activeRow.usage_shift.detector.missingMinutes, 34.2);
  assert.equal(activeRow.analysis_context.usageFunnel.funnelActive, true);
  assert.ok(activeRow.signals.includes('usage_funnel'));
  assert.equal(activeRow.verdict, 'LEAN');

  const [inactivePick] = P.slateLogPicks([{
    player: 'Wing', playerId: '3', market: 'points', side: 'under', line: 12.5,
    projection: 11.2, verdict: 'TAKE', verdictSide: 'under', verdictReason: 'Under',
    teammatesOut: [{ name: 'Star Guard', status: 'Out', pos: 'G' }],
    minutesFlags: { teammatesOut: 1 },
    why: ['teammate out — usage funnel'],
    drivers: { usgPct: 18 },
    usageFunnel: inactive,
  }], '2026-12-22');
  const inactiveRow = P.toLogRow(inactivePick);
  assert.equal(inactiveRow.usage_funnel, false);
  assert.equal(inactiveRow.usage_shift.detector.funnelActive, false);
  assert.equal(inactiveRow.usage_shift.detector.role, 'none');
  assert.ok(!inactiveRow.signals.includes('usage_funnel'));
  assert.equal(inactiveRow.verdict, 'TAKE');
});

await test('attaching the shadow snapshot does not change verdict, tier, projection, or isBet', () => {
  const log = Array.from({ length: 10 }, (_, i) => ({ date: `2026-12-${String(14 - i).padStart(2, '0')}`, min: 31, pts: 18, reb: 4, ast: 6 }));
  const mm = projectMinutes({ gameLog: log, teammatesOut: 1, usgPct: 21.5 }, 'NBA');
  const mp = {
    id: '2', name: 'Next Guard', currentTeam: 'NYK', opponent: 'BOS', date: '2026-12-22', pos: 'G',
    injuryStatus: null, availability: { status: null, available: true, raw: null },
    shotProfile: { twoPaPerMin: 0.28, twoPct: 0.48, threePaPerMin: 0.18, threePct: 0.36, ftaPerMin: 0.07, ftPct: 0.82, minutes: { mean: 31, cv: 0.14 } },
    form: { ptsL5: 18, minL5: 31 },
    projMinutes: mm.projMinutes, minutesCV: mm.cv, minutes: { flags: mm.flags },
    drivers: { usgPct: 21.5, astPct: 22.0, trbPct: 7.2, fg3aRate: 0.38, ftr: 0.24 },
    flags: { roleUncertain: false },
    line: { market: 'points', line: 18.5 },
  };
  const teammatesOut = [{ name: 'Star Guard', status: 'Out', pos: 'G' }];
  const base = withVerdicts(toCandidates(evaluateSlate([mp], null, { league: 'NBA' }), { date: mp.date }).map((r) => (
    applyAccuracyGuards({ ...r, teammatesOut, pos: mp.pos, drivers: mp.drivers, injuryAvailable: true }, { teammatesOut, pos: mp.pos })
  )));
  const snap = detectNbaUsageFunnel({ id: '2', pos: 'G', usgPct: 21.5, seasonMpg: 26 }, teamCtx());
  const shadowed = attachNbaUsageFunnel(base, { '2': snap });
  assert.ok(base.length > 0);
  for (let i = 0; i < base.length; i++) {
    assert.equal(shadowed[i].verdict, base[i].verdict);
    assert.equal(shadowed[i].verdictSide, base[i].verdictSide);
    assert.equal(shadowed[i].verdictReason, base[i].verdictReason);
    assert.equal(shadowed[i].tier, base[i].tier);
    assert.equal(shadowed[i].isBet, base[i].isBet);
    assert.equal(shadowed[i].projection, base[i].projection);
    assert.equal(shadowed[i].lean, base[i].lean);
    assert.equal(shadowed[i].side, base[i].side);
    assert.equal(shadowed[i].usageFunnel.funnelActive, true);
  }
  assert.equal(mm.projMinutes, projectMinutes({ gameLog: log, teammatesOut: 1, usgPct: 21.5 }, 'NBA').projMinutes);
});

await test('analyze.js attaches the NBA shadow detector after verdicts and leaves live minutes unchanged', () => {
  const src = fs.readFileSync(path.join(__dirname, '../api/nba/analyze.js'), 'utf8');
  assert.match(src, /from '\.\.\/_lib\/nba\/usageFunnel\.js'/);
  assert.match(src, /attachNbaUsageFunnel\(withVerdicts/);
  assert.match(src, /teammatesOut: teammatesOutFor/);
  assert.doesNotMatch(src, /minutesBump/);
  assert.doesNotMatch(src, /from ['"].*basketball\/usageFunnel/);
  const minutes = fs.readFileSync(path.join(__dirname, '../api/_lib/nba/minutesModel.js'), 'utf8');
  assert.match(minutes, /teammateOutBump/);
  const shared = fs.readFileSync(path.join(__dirname, '../api/_lib/basketball/usageFunnel.js'), 'utf8');
  assert.match(shared, /export function detectUsageFunnel/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
