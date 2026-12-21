// api/_lib/nba/accuracyGuards.js
//
// Guards from the 4-slate NBA audit (Dec 17-20, 2026):
//   1. Teammate-out UNDER guard: backups' UNDERs collapse when 2+ teammates (or a
//      same-position teammate) are OUT and their minutes/usage spike.
//   2. Extreme-edge cap: 30%+ gaps vs the market hit 43-44%, so they are treated as a
//      role/minutes warning, never a top-tier TAKE.
//   3. OVER bar: OVERs hit 40.7% with a -5.43 projection bias, so OVER TAKEs need a
//      bigger edge and a non-provisional tier.
//   4. One best market per player on ranked lists (Top Signals / teaser / verdict board).
// Guards only downgrade; they never create or upgrade a bet.

export const EXTREME_EDGE_GAP = 0.30;
export const EXTREME_EDGE_REASON = '30%+ gap vs market — verify minutes/role';
export const OVER_TAKE_MIN_EDGE = 0.12;
export const TEAMMATE_OUT_MIN = 2;

const sideOf = (r) => String((r && (r.lean && r.lean !== 'pass' ? r.lean : r.side)) || '').toLowerCase();

function posGroup(pos) {
  const s = String(pos || '').toUpperCase();
  if (!s) return null;
  if (s.includes('C')) return 'C';
  if (s.includes('G')) return 'G';
  if (s.includes('F')) return 'F';
  return s;
}

const lastName = (n) => { const p = String(n || '').trim().split(/\s+/); return p[p.length - 1]; };

// teammatesOut: [{ name, status, pos }] — Out / Doubtful teammates, player excluded.
// Returns { risk, reason, outCount, samePositionOut: [names] }.
export function teammateOutRiskFor(side, teammatesOut, playerPos) {
  const list = Array.isArray(teammatesOut) ? teammatesOut.filter(Boolean) : [];
  const outs = list.filter((t) => /out/i.test(String(t.status || 'Out')) && !/doubt/i.test(String(t.status || '')));
  const pg = posGroup(playerPos);
  const samePos = pg ? outs.filter((t) => posGroup(t.pos) === pg) : [];
  const risk = side === 'under' && (outs.length >= TEAMMATE_OUT_MIN || samePos.length >= 1);
  if (!risk) return { risk: false, reason: null, outCount: outs.length, samePositionOut: samePos.map((t) => t.name) };
  const names = outs.map((t) => lastName(t.name)).filter(Boolean);
  const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
  const reason = 'Teammates OUT (' + shown + ') — minutes/usage spike risk';
  return { risk: true, reason, outCount: outs.length, samePositionOut: samePos.map((t) => t.name) };
}

export function isExtremeEdge(projection, line) {
  const p = Number(projection), l = Number(line);
  if (projection == null || line == null || !Number.isFinite(p) || !Number.isFinite(l) || !(l > 0)) return false;
  return Math.abs(p - l) / l >= EXTREME_EDGE_GAP - 1e-9;
}

// Apply guards to one output row (mutates a copy). `ctx` = { teammatesOut, pos }.
export function applyAccuracyGuards(row, ctx = {}) {
  if (!row) return row;
  const side = sideOf(row);
  const teammatesOut = ctx.teammatesOut != null ? ctx.teammatesOut : (row.teammatesOut || []);
  const r = { ...row, teammatesOut };
  const to = teammateOutRiskFor(side, teammatesOut, ctx.pos != null ? ctx.pos : row.pos);
  r.teammateOutRisk = to.risk;
  if (to.risk) r.teammateOutReason = to.reason;
  r.extremeEdgeWarning = isExtremeEdge(row.projection != null ? row.projection : row.proj, row.line);
  if (r.extremeEdgeWarning) r.extremeEdgeReason = EXTREME_EDGE_REASON;

  const tier = String(row.tier || '').toUpperCase();
  const provisional = tier === 'PROVISIONAL' || !!(row.calibration && row.calibration.provisional);
  const edge = Number(row.edge) || 0;
  r.overGuard = false;
  if (side === 'over' && row.isBet && (edge < OVER_TAKE_MIN_EDGE || provisional)) {
    r.overGuard = true;
    r.overGuardReason = provisional
      ? 'Over held back — provisional tier (Overs need a proven live rate)'
      : 'Over held back — needs a ' + Math.round(OVER_TAKE_MIN_EDGE * 100) + '%+ edge';
  }

  if (to.risk && side === 'under') {
    r.isBet = false;
    r.tier = 'PASS';
    r.guardVerdict = 'AVOID';
    r.guardReason = to.reason;
  } else if (r.extremeEdgeWarning && (row.isBet || tier === 'STRONG' || tier === 'ELITE')) {
    if (row.isBet) r.isBet = false;
    if (tier === 'STRONG' || tier === 'ELITE') r.tier = 'LEAN';
    r.guardVerdict = 'LEAN';
    r.guardReason = EXTREME_EDGE_REASON;
  } else if (r.overGuard) {
    r.isBet = false;
    if (tier === 'STRONG' || tier === 'ELITE') r.tier = 'LEAN';
    r.guardVerdict = 'LEAN';
    r.guardReason = r.overGuardReason;
  }
  if (r.extremeEdgeWarning && (String(r.tier).toUpperCase() === 'STRONG' || String(r.tier).toUpperCase() === 'ELITE')) r.tier = 'LEAN';
  return r;
}

const VERDICT_RANK = { TAKE: 0, LEAN: 1, AVOID: 2 };
const TIER_RANK = { ELITE: 0, STRONG: 1, LEAN: 2, PROVISIONAL: 3 };

export function convictionOf(r) {
  const v = VERDICT_RANK[String(r.verdict || '').toUpperCase()] ?? 1.5;
  const t = TIER_RANK[String(r.tier || '').toUpperCase()] ?? 4;
  return { v, t, edge: Number(r.edge) || 0 };
}

function better(a, b) {
  const x = convictionOf(a), y = convictionOf(b);
  if (x.v !== y.v) return x.v < y.v;
  if (x.t !== y.t) return x.t < y.t;
  return x.edge > y.edge;
}

export const playerKeyOf = (r) => String(r && r.playerId != null ? 'id:' + r.playerId : 'nm:' + String((r && r.player) || '').toLowerCase().trim());

// Keep each player's single highest-conviction market, preserving list order.
export function dedupeBestPerPlayer(rows) {
  const best = new Map();
  for (const r of rows || []) {
    if (!r) continue;
    const k = playerKeyOf(r);
    if (!best.has(k) || better(r, best.get(k))) best.set(k, r);
  }
  const keep = new Set(best.values());
  return (rows || []).filter((r) => keep.has(r));
}

export default { applyAccuracyGuards, teammateOutRiskFor, isExtremeEdge, dedupeBestPerPlayer, playerKeyOf };
