// api/_lib/nba/propVerdict.js
//
// One plain-language verdict per analyzed prop so the board always says what to do:
//   TAKE  — the engine's bet recommendation (row.isBet after the calibration gate).
//   LEAN  — the engine sees a real but sub-bet-bar edge with no data red flags.
//   AVOID — no edge / fair line, or the data is too risky (injury, minutes, role,
//           stacked risk factors, a market cohort that has been demoted).
// This layer NEVER changes isBet / tier — betting thresholds stay where they are.
// Reasons are user-facing copy: describe the outcome, never the model internals.

export const LEAN_MIN_EDGE = 0.05;   // below the 0.06–0.08 per-market bet bars
export const FAIR_EDGE = 0.03;       // under this the line is effectively fair
export const VERDICT_ORDER = { TAKE: 0, LEAN: 1, AVOID: 2 };

const MKT = { points: 'PTS', rebounds: 'REB', assists: 'AST', pra: 'PRA', pts_rebs: 'P+R', pts_asts: 'P+A', rebs_asts: 'R+A', threes: '3PT' };

function whyList(r) {
  if (Array.isArray(r.why)) return r.why.map(String);
  if (typeof r.why === 'string' && r.why) return r.why.split(/\s*·\s*/);
  return [];
}

function fmt(n) { return Number.isInteger(n) ? String(n) : Number(n).toFixed(1); }

// Risk read from fields the engine already returns.
export function riskOf(r) {
  const why = whyList(r).join(' | ').toLowerCase();
  const f = r.schemeFlags || r.flags || {};
  const desigMatch = why.match(/injury designation: ([a-z-]+)/);
  const designation = desigMatch ? desigMatch[1] : (r.designation && r.designation !== 'available' ? String(r.designation).toLowerCase() : null);
  // Out / Doubtful rows are blocked from TAKE (Out wins if both).
  const out = designation === 'out' || r.listedOut === true
    || /^out$/i.test(String(r.injuryStatus || '').trim())
    || /\bout\b/.test(String(r.injuryFlag || '').toLowerCase());
  return {
    out,
    doubtful: !out && (designation === 'doubtful' || r.listedDoubtful === true
      || /^doubtful$/i.test(String(r.injuryStatus || '').trim())
      || /\bdoubtful\b/.test(String(r.injuryFlag || '').toLowerCase())),
    designation,
    injuryUncertain: !!designation && designation !== 'out' && designation !== 'doubtful' && designation !== 'available' && designation !== 'probable',
    // Display read: prefer the card's display-only minutes-risk assessment
    // (cardInfo.minutesRisk) over the engine's broad schemeFlags.minutesRisk,
    // which fires on every back-to-back / bench role / team change.
    minutes: (r.cardInfo && r.cardInfo.minutesRisk && typeof r.cardInfo.minutesRisk.flag === 'boolean')
      ? r.cardInfo.minutesRisk.flag
      : !!(f.minutesRisk || f.foulTrouble || /minutes cut|minutes floor low|starter-pull|garbage-time/.test(why)),
    b2b: /back-to-back/.test(why),
    role: !!(f.returnRisk || /role uncertain|return/.test(why)),
    forcedPass: !!f.forcedPass,
    demoted: !!(r.calibration && r.calibration.demoted),
  };
}

function gapPhrase(side, proj, line) {
  if (proj == null || line == null) return null;
  const gap = proj - line;
  const big = Math.abs(gap) >= Math.max(2, Math.abs(line) * 0.12);
  if (gap > 0) return (big ? 'Projection well above line' : 'Projection above line') + ' (' + fmt(proj) + ' vs ' + fmt(line) + ')';
  if (gap < 0) return (big ? 'Projection well below line' : 'Projection below line') + ' (' + fmt(proj) + ' vs ' + fmt(line) + ')';
  return 'Projection right on the line';
}

function contextPhrase(r, side) {
  const why = whyList(r).join(' | ').toLowerCase();
  if (side === 'over' && /soft matchup/.test(why)) return 'Soft matchup';
  if (side === 'under' && /tough matchup|rim-protecting|ball-pressure/.test(why)) return 'Tough matchup';
  if (side === 'under' && /back-to-back/.test(why)) return 'Back-to-back';
  if (side === 'under' && /minutes cut|minutes floor low/.test(why)
      && !(r.cardInfo && r.cardInfo.minutesRisk && r.cardInfo.minutesRisk.flag === false)) return 'Minutes may be limited';
  return null;
}

// row: an attached analyze row (players[] / candidates[] item).
export function assignVerdict(r) {
  const side = String(r.side || r.lean || '').toLowerCase() === 'over' ? 'over' : 'under';
  const other = side === 'over' ? 'under' : 'over';
  const proj = r.projection != null ? Number(r.projection) : null;
  const line = r.line != null ? Number(r.line) : null;
  const edge = Number(r.edge) || 0;
  const leanSide = String(r.lean || '').toLowerCase();
  const projAgrees = proj == null || line == null || (side === 'over' ? proj > line : proj < line);
  const risk = riskOf(r);

  // Listed out beats everything, even a stale row that still carries isBet: true.
  if (risk.out) {
    return { verdict: 'AVOID', verdictSide: side, verdictReason: 'Listed out' };
  }

  // Listed doubtful likewise beats a stale isBet: true.
  if (risk.doubtful) {
    return { verdict: 'AVOID', verdictSide: side, verdictReason: 'Listed doubtful' };
  }

  // Accuracy guards (accuracyGuards.js): never a TAKE when a guard fired.
  if (r.guardVerdict && r.guardVerdict !== 'TAKE') {
    if (r.guardVerdict === 'AVOID') {
      return { verdict: 'AVOID', verdictSide: side, verdictReason: r.guardReason || 'Situation too risky' };
    }
    const bits = [r.guardReason, gapPhrase(side, proj, line)].filter(Boolean);
    return { verdict: 'LEAN', verdictSide: side, verdictReason: bits.slice(0, 2).join(' · ') };
  }

  if (r.isBet) {
    const bits = [gapPhrase(side, proj, line), contextPhrase(r, side)].filter(Boolean);
    return { verdict: 'TAKE', verdictSide: side, verdictReason: bits.slice(0, 2).join(' · ') || 'Best bet on the board' };
  }

  // Hard data risks -> AVOID the side you'd be tempted to play.
  let riskReason = null;
  if (risk.out) riskReason = 'Listed out';
  else if (risk.doubtful) riskReason = 'Listed doubtful';
  else if (risk.injuryUncertain) riskReason = 'Injury status uncertain (' + risk.designation + ')';
  else if (risk.forcedPass) riskReason = 'Too many risk factors';
  else if (risk.demoted) riskReason = 'This prop type has been hard to beat lately';
  else if (side === 'over' && risk.minutes) riskReason = 'Minutes risk';
  else if (side === 'over' && risk.role) riskReason = 'Role still settling';
  if (riskReason) {
    return { verdict: 'AVOID', verdictSide: side, verdictReason: riskReason };
  }

  const engineLeaned = leanSide === 'over' || leanSide === 'under';
  if ((engineLeaned || edge >= LEAN_MIN_EDGE) && projAgrees && edge >= FAIR_EDGE) {
    const bits = [gapPhrase(side, proj, line), contextPhrase(r, side)].filter(Boolean);
    return { verdict: 'LEAN', verdictSide: side, verdictReason: (bits.slice(0, 2).join(' · ') || 'Slight edge') + ' — below our bet bar' };
  }

  // No usable edge: avoid the side the engine disfavors.
  if (edge < FAIR_EDGE || (proj != null && line != null && Math.abs(proj - line) < 0.5)) {
    return { verdict: 'AVOID', verdictSide: other, verdictReason: 'Line is fair: no edge' };
  }
  const gp = gapPhrase(side, proj, line);
  return { verdict: 'AVOID', verdictSide: other, verdictReason: (projAgrees && gp) ? gp + ' — edge too thin to play the ' + side : 'Edge too thin to play' };
}

// Attach verdict fields in place-safe fashion and return a summary.
export function withVerdicts(rows) {
  return (rows || []).map((r) => ({ ...r, ...assignVerdict(r) }));
}

// Ranked lists for the board: TAKE (by edge), LEAN (by edge), AVOID (risk first, then fair lines).
export function buildVerdictBoard(rows) {
  const items = (rows || []).filter((r) => r && r.verdict).map((r) => ({
    player: r.player, playerId: r.playerId, team: r.team, opponent: r.opponent, gameId: r.gameId || null,
    date: r.date, market: r.market, marketLabel: MKT[r.market] || String(r.market || '').toUpperCase(),
    line: r.line, projection: r.projection, side: r.side, edge: r.edge, tier: r.tier,
    teammatesOut: r.teammatesOut || [], teammateOutRisk: !!r.teammateOutRisk,
    scratchRiskCap: r.scratchRiskCap || null,
    extremeEdgeWarning: !!r.extremeEdgeWarning,
    verdict: r.verdict, verdictSide: r.verdictSide, verdictReason: r.verdictReason,
    nuke: !!r.nuke, maxeyRule: r.maxeyRule || null,
  }));
  const by = (v) => items.filter((x) => x.verdict === v);
  const isRiskAvoid = (x) => !/^Line is fair|edge too thin|Edge too thin/.test(x.verdictReason || '');
  const nuke = items.filter((x) => x.nuke && x.verdict === 'TAKE').sort((a, b) => (b.edge || 0) - (a.edge || 0));
  const take = by('TAKE').filter((x) => !x.nuke).sort((a, b) => (b.edge || 0) - (a.edge || 0));
  const lean = by('LEAN').sort((a, b) => (b.edge || 0) - (a.edge || 0));
  const avoid = by('AVOID').sort((a, b) => (isRiskAvoid(b) - isRiskAvoid(a)) || ((b.edge || 0) - (a.edge || 0)));
  return { nuke, take, lean, avoid, counts: { NUKE: nuke.length, TAKE: take.length, LEAN: lean.length, AVOID: avoid.length } };
}

export default { assignVerdict, withVerdicts, buildVerdictBoard, riskOf, LEAN_MIN_EDGE, FAIR_EDGE };
