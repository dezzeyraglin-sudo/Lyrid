// api/_lib/nba/propLog.js
// Server-side prop log + grading feed (plan step 4). ADDITIVE to the frontend's manual
// uploads — calibration reads from whichever has data (server preferred once flowing). Every
// analyzed prop is captured once (pick_id dedupe). Opening `line` / `side` stay put.
// A later analyze or pre-tip rescan rewrites the live verdict / projection / injury
// context on ungraded rows so the log matches the board. After tip-off those live
// fields freeze. Graded rows are never rewritten.
//
// Table (run once):
//   create table if not exists nba_prop_log (
//     pick_id text primary key, date text not null, game_id text,
//     player text, player_id text, market text not null, side text not null, line numeric,
//     projection numeric, tier text, regime text, signals jsonb, engine_version text,
//     verdict text,  -- TAKE / LEAN / AVOID at first capture (supabase/migrations/20261219_nba_prop_log_verdict.sql)
//     verdict_side text,  -- side the verdict applies to (supabase/migrations/20261222_nba_prop_log_verdict_side.sql)
//     archetype, injury_status, teammates_out, usage_shift, verdict_reason, analysis_context, ...
//       -- analysis context at first capture (supabase/migrations/20261222_nba_prop_log_analysis_context.sql)
//       -- analysis_context.role.pregame is the shadow starter/minutes snapshot;
//          analysis_context.role.postgame is written by the 2 AM CT grader.
//     result text, actual numeric,
//     logged_at timestamptz default now(), graded_at timestamptz,
//     opening_verdict, opening_projection, rescored_at, rescore_reason, superseded
//       -- live rescore columns (supabase/migrations/20261230_nba_prop_log_rescore.sql)
//     opening_result, locked_result
//       -- dual grades (supabase/migrations/20261231_nba_prop_log_dual_grades.sql)
//       -- opening_result: logged side vs opening line
//       -- locked_result: logged side vs last pre-tip line (locked_line, else history, else opening)
//       -- result: public alias of locked_result (backward compatible)
//       -- verdict_side is AVOID copy ("Avoid Under") and is not the graded side
//     );
//   nba_prop_log_history stores opening + material rescore snapshots.
//   create index if not exists nba_prop_log_grade on nba_prop_log (date, result);
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_KEY (or SUPABASE_SERVICE_ROLE_KEY).

import {
  pregameRoleSnapshot,
  postgameRoleFacts,
  mergeRolePostgame,
  projMinutesFromContext,
} from './roleLog.js';
import {
  applyPretipRead,
  indexSchedule,
  loadSchedulesForDates,
  pickHasStarted,
  tipAtForGame,
  gameForPick,
} from './tipFreeze.js';
import { normalizeNbaTeam } from './teamAbbr.js';

const BASE = process.env.SUPABASE_URL || null;
const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
const TABLE = 'nba_prop_log';
export const VERDICTS = ['TAKE', 'LEAN', 'AVOID'];

// Normalize a board verdict to TAKE / LEAN / AVOID, or null when it is missing or
// not one of the three (never guess a verdict).
export function normalizeVerdict(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return VERDICTS.includes(s) ? s : null;
}

// Shape one logged pick into an nba_prop_log row. With `withVerdict`, every row
// carries `verdict` (TAKE / LEAN / AVOID or null) so a batch never mixes keys
// (PostgREST rejects batches whose objects have different keys). Without it, the
// row is exactly the legacy shape.
export function normalizeSide(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'over' || s === 'under' ? s : null;
}

// TAKE / legacy rows (verdict never stored) are the bet board. LEAN and AVOID are
// research rows: logged for later audits, excluded from calibration and bet records.
export function isBetLogRow(r) {
  const v = normalizeVerdict(r && r.verdict);
  return v == null || v === 'TAKE';
}

export const CONTEXT_COLUMNS = [
  'archetype', 'archetype_key', 'injury_status', 'designation', 'player_pos',
  'teammates_out', 'teammates_out_count', 'teammate_out_risk', 'teammate_out_reason',
  'usage_shift', 'usage_funnel', 'usg_pct',
  'verdict_reason', 'why_reasons', 'analysis_context',
];

export const RESCORE_COLUMNS = [
  'opening_verdict', 'opening_projection', 'rescored_at', 'rescore_reason', 'superseded',
];
export const PHASE1_COLUMNS = [
  'injury_snapshot_id', 'injury_snapshot_at', 'variant_reads', 'shadow_tags', 'live_variant',
  'promotion_reason',
];
export const LOCK_COLUMNS = [
  'locked_at', 'locked_verdict', 'locked_projection', 'locked_line', 'locked_verdict_side',
];
export const GRADE_COLUMNS = ['opening_result', 'locked_result'];
export const LINE_MOVE_POINTS = 1;
const HISTORY_TABLE = 'nba_prop_log_history';
export const RESCORE_CONCURRENCY = 8;

const asArray = (v) => (Array.isArray(v) ? v : null);
const asText = (v) => {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
};
const asNum = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function archetypeOf(p) {
  const a = p && p.archetype;
  if (!a) return { label: asText(p && p.archetypeLabel), key: asText(p && p.archetypeKey), raw: null };
  if (typeof a === 'string') return { label: asText(a), key: asText(p.archetypeKey), raw: { archetype: a } };
  return {
    label: asText(a.archetype || a.label),
    key: asText(a.key || p.archetypeKey),
    raw: a,
  };
}

function injuryStatusOf(p) {
  if (!p) return null;
  const listed = asText(p.injuryStatus)
    || (p.listedOut ? 'Out' : null)
    || (p.listedDoubtful ? 'Doubtful' : null)
    || asText(p.designation);
  if (listed) return listed;
  // Analyzed rows with no injury listing are Available — the engine's own read.
  if (p.listedOut === false && p.listedDoubtful === false) return 'Available';
  if (p.injuryAvailable === true) return 'Available';
  return null;
}

function teammatesOutOf(p) {
  const list = asArray(p && p.teammatesOut);
  if (!list) return null;
  return list.filter(Boolean).map((t) => ({
    name: t.name || null,
    status: t.status || null,
    pos: t.pos || null,
  }));
}

function whyOf(p) {
  if (Array.isArray(p && p.why)) return p.why.map(String);
  if (typeof (p && p.why) === 'string' && p.why) return p.why.split(/\s*·\s*/);
  return null;
}

// Usage-shift context the NBA engine already computed, plus the NBA shadow
// detector snapshot when analyze attached one. The shared basketball
// detectUsageFunnel scorer stays on the WNBA path.
export function usageShiftOf(p) {
  if (!p) return null;
  const flags = p.minutesFlags || null;
  const drivers = p.drivers || null;
  const why = whyOf(p) || [];
  const teammates = teammatesOutOf(p);
  const minutesCount = flags && flags.teammatesOut != null ? Number(flags.teammatesOut) : null;
  const namedCount = teammates ? teammates.length : null;
  const usageFunnelWhy = why.some((w) => /teammate out\s+[—-]\s+usage funnel/i.test(w));
  const detector = detectorOf(p);
  const hasAny = minutesCount != null || namedCount != null || usageFunnelWhy
    || (drivers && (drivers.usgPct != null || drivers.astPct != null || drivers.trbPct != null))
    || p.roleUncertain != null
    || detector != null;
  if (!hasAny) return null;
  return {
    teammatesOutCount: minutesCount != null ? minutesCount : namedCount,
    minutesTeammatesOutFlag: minutesCount,
    namedTeammatesOut: namedCount,
    usageFunnelWhy,
    usgPct: drivers ? asNum(drivers.usgPct) : null,
    astPct: drivers ? asNum(drivers.astPct) : null,
    trbPct: drivers ? asNum(drivers.trbPct) : null,
    fg3aRate: drivers ? asNum(drivers.fg3aRate) : null,
    ftr: drivers ? asNum(drivers.ftr) : null,
    roleUncertain: p.roleUncertain != null ? !!p.roleUncertain : null,
    detector,
  };
}

function detectorOf(p) {
  const d = p && (p.usageFunnel || (p.usageShift && p.usageShift.detector) || p.detector);
  if (!d || typeof d !== 'object') return null;
  return {
    shadow: d.shadow != null ? !!d.shadow : true,
    funnelActive: !!d.funnelActive,
    funnelSources: Array.isArray(d.funnelSources) ? d.funnelSources : [],
    missingMinutes: asNum(d.missingMinutes),
    missingUsage: asNum(d.missingUsage),
    role: asText(d.role) || 'none',
    samePositionSource: d.samePositionSource != null ? !!d.samePositionSource : false,
    nextMan: d.nextMan != null ? !!d.nextMan : false,
    minutesBump: asNum(d.minutesBump),
    usageBump: asNum(d.usageBump),
    playerMpg: asNum(d.playerMpg),
    playerUsgPct: asNum(d.playerUsgPct),
  };
}

// Stable tags for the existing `signals` jsonb array. Calibration gradeTier does
// not gate TAKE / LEAN / AVOID on these; they are stored so misses can be grouped.
export function deriveSignals(p) {
  if (!p) return [];
  const preset = (Array.isArray(p.signalsFired) && p.signalsFired.length)
    ? p.signalsFired.map(String)
    : (Array.isArray(p.signals) && p.signals.length ? p.signals.map(String) : null);
  if (preset) {
    const detector = detectorOf(p);
    if (detector && detector.funnelActive && !preset.includes('usage_funnel')) preset.push('usage_funnel');
    if (p.maxeyRule && p.maxeyRule.block && !preset.includes('maxey_rule')) preset.push('maxey_rule');
    if (p.scratchRiskCap && p.scratchRiskCap.applied && !preset.includes('scratch_risk_cap')) preset.push('scratch_risk_cap');
    if (p.scratchRiskCap && (p.scratchRiskCap.unknownRole || []).length && String(p.verdict || '').toUpperCase() !== 'TAKE' && !preset.includes('scratch_risk_unknown_role') && (p.shadowTags || []).includes('scratch_risk_unknown_role')) preset.push('scratch_risk_unknown_role');
    if (p.nuke && !preset.includes('nuke')) preset.push('nuke');
    return [...new Set(preset)];
  }
  const tags = [];
  const flags = p.minutesFlags || {};
  const scheme = p.schemeFlags || p.flags || {};
  const why = (whyOf(p) || []).join(' | ').toLowerCase();
  if (flags.reducedMinutes || /projected minutes cut/.test(why)) tags.push('reduced_minutes');
  const desig = asText(p.designation) || asText(flags.designation);
  if (desig && desig.toLowerCase() !== 'available') tags.push('designation_' + desig.toLowerCase().replace(/\s+/g, '_'));
  if (flags.b2b || /back-to-back/.test(why)) tags.push('b2b');
  if (flags.blowoutRisk >= 0.5 || /blowout starter-pull/.test(why)) tags.push('blowout_starter_pull');
  if (flags.blowoutGarbageTime || /garbage-time/.test(why)) tags.push('blowout_garbage');
  if (flags.teammatesOut || /teammate out/.test(why) || (teammatesOutOf(p) || []).length) tags.push('teammate_out');
  const detector = detectorOf(p);
  if (detector && detector.funnelActive) tags.push('usage_funnel');
  if (p.roleUncertain || flags.roleUncertain || /role uncertain/.test(why)) tags.push('role_uncertain');
  if (p.listedOut || /^out$/i.test(String(p.injuryStatus || ''))) tags.push('listed_out');
  if (p.listedDoubtful || /^doubtful$/i.test(String(p.injuryStatus || ''))) tags.push('listed_doubtful');
  if (p.teammateOutRisk) tags.push('teammate_out_under_guard');
  if (p.maxeyRule && p.maxeyRule.block) tags.push('maxey_rule');
  if (p.scratchRiskCap && p.scratchRiskCap.applied) tags.push('scratch_risk_cap');
  if (Array.isArray(p.shadowTags) && p.shadowTags.includes('scratch_risk_unknown_role')) tags.push('scratch_risk_unknown_role');
  if (p.nuke) tags.push('nuke');
  if (p.extremeEdgeWarning) tags.push('extreme_edge');
  if (p.dataQualityFlag || (p.suspiciousEdge && p.suspiciousEdge.flagged)) tags.push('suspicious_edge');
  if (p.overGuard) tags.push('over_guard');
  if (p.calibration && p.calibration.demoted) tags.push('calibration_demoted');
  if (scheme.minutesRisk) tags.push('minutes_risk');
  if (scheme.returnRisk) tags.push('return_risk');
  if (scheme.forcedPass) tags.push('forced_pass');
  if (scheme.foulTrouble) tags.push('foul_trouble');
  return [...new Set(tags)];
}

export function analysisContextOf(p) {
  if (!p) return null;
  const arch = archetypeOf(p);
  const teammates = teammatesOutOf(p);
  const usage = usageShiftOf(p);
  const why = whyOf(p);
  const signals = deriveSignals(p);
  const ctx = {
    archetype: arch.raw || (arch.label ? { archetype: arch.label, key: arch.key } : null),
    injury: {
      status: injuryStatusOf(p),
      designation: asText(p.designation),
      listedOut: p.listedOut != null ? !!p.listedOut : null,
      listedDoubtful: p.listedDoubtful != null ? !!p.listedDoubtful : null,
      injuryFlag: p.injuryFlag || null,
    },
    playerPos: asText(p.pos || p.playerPos),
    teammatesOut: teammates,
    teammateOutRisk: p.teammateOutRisk != null ? !!p.teammateOutRisk : null,
    teammateOutReason: asText(p.teammateOutReason),
    usageShift: usage,
    usageFunnel: detectorOf(p),
    why,
    signalsFired: signals,
    schemeFlags: p.schemeFlags || p.flags || null,
    schemeScore: p.schemeScore != null ? p.schemeScore : null,
    schemeUnderFactors: p.schemeUnderFactors != null ? p.schemeUnderFactors : null,
    riskExplanation: asText(p.riskExplanation),
    guards: {
      extremeEdgeWarning: p.extremeEdgeWarning != null ? !!p.extremeEdgeWarning : null,
      extremeEdgeReason: asText(p.extremeEdgeReason),
      overGuard: p.overGuard != null ? !!p.overGuard : null,
      overGuardReason: asText(p.overGuardReason),
      guardVerdict: asText(p.guardVerdict),
      guardReason: asText(p.guardReason),
    },
    verdict: normalizeVerdict(p.verdict),
    verdictSide: normalizeSide(p.verdictSide || p.side),
    verdictReason: asText(p.verdictReason),
    lean: asText(p.lean),
    isBet: p.isBet != null ? !!p.isBet : null,
    edge: asNum(p.edge),
    engineTier: asText(p.engineTier),
    projMinutes: asNum(p.projMinutes),
    minutesFlags: p.minutesFlags || null,
    calibration: (p.calibration || p.marketCalibration) ? {
      demoted: !!(p.calibration && p.calibration.demoted),
      demoteReason: (p.calibration && p.calibration.demoteReason) || null,
      provisional: p.calibration && p.calibration.provisional != null ? !!p.calibration.provisional : null,
      liveRate: p.calibration && p.calibration.liveRate != null ? p.calibration.liveRate : null,
      n: p.calibration && p.calibration.n != null ? p.calibration.n : null,
      factor: p.calibrationFactor != null ? p.calibrationFactor
        : (p.marketCalibration && p.marketCalibration.factor != null ? p.marketCalibration.factor : null),
      version: p.calibrationVersion || (p.marketCalibration && p.marketCalibration.version) || null,
      market: p.marketCalibration || null,
    } : null,
    marketCalibration: p.marketCalibration || null,
    uncalibratedProjection: asNum(p.uncalibratedProjection),
    dataQualityFlag: p.dataQualityFlag != null ? !!p.dataQualityFlag : null,
    dataQualityReason: asText(p.dataQualityReason),
    suspiciousEdge: p.suspiciousEdge || null,
    matchup: p.matchup || null,
    team: normalizeNbaTeam(p.team || p.currentTeam || (p.matchup && (p.matchup.team || p.matchup.abbr))) || p.team || p.currentTeam || null,
    opponent: normalizeNbaTeam(p.opponent) || p.opponent || null,
    recentForm: p.recentForm || null,
    role: {
      pregame: (() => { try { return rolePregameOf(p); } catch (_) { return null; } })(),
      postgame: null,
    },
    minutesShadow: p.minutesShadow || p.shadowMinutes || null,
    perMinuteShadow: p.perMinuteShadow || p.shadowPerMinute || null,
    absenceShadow: p.absenceShadow || p.shadowAbsence || null,
    shadowStatProjection: p.shadowStatProjection ?? (p.shadowMinutes && p.shadowMinutes.projection) ?? null,
    spread: p.spread ?? (p.minutesShadow && p.minutesShadow.inputs ? p.minutesShadow.inputs.spread : null) ?? null,
    spreadCapturedAt: (p.minutesShadow && p.minutesShadow.inputs && p.minutesShadow.inputs.spreadCapturedAt)
      || (p.shadowMinutes && p.shadowMinutes.inputs && p.shadowMinutes.inputs.spreadCapturedAt)
      || null,
    injurySnapshot: (p.injurySnapshotId || p.injurySnapshotAt)
      ? { id: p.injurySnapshotId || null, capturedAt: p.injurySnapshotAt || null }
      : (p.injurySnapshot || null),
    liveVariant: p.liveVariant || 'a',
    variants: p.variants || null,
    shadowTags: Array.isArray(p.shadowTags) ? p.shadowTags : null,
    promotionReason: p.promotionReason || null,
    nuke: p.nuke != null ? !!p.nuke : null,
    nukeBlock: p.nukeBlock || null,
    maxeyRule: p.maxeyRule || null,
    scratchRiskCap: p.scratchRiskCap || null,
  };
  return ctx;
}

// Pregame starter/minutes snapshot. Prefer the analyze-time object; otherwise
// rebuild from whatever history the pick already carries. Never invent bench.
export function rolePregameOf(p) {
  if (!p) return null;
  if (p.rolePregame && typeof p.rolePregame === 'object') return p.rolePregame;
  const hasAny = p.projMinutes != null || p.gs != null || p.g != null
    || p.seasonMpg != null || p.confirmedStarter != null
    || (Array.isArray(p.gameLog) && p.gameLog.length);
  if (!hasAny) return null;
  try {
    return pregameRoleSnapshot({
      gameLog: p.gameLog || [],
      tipoff: p.tipoff || null,
      slateDate: p.date || null,
      gs: p.gs,
      g: p.g,
      seasonMpg: p.seasonMpg,
      projMinutes: p.projMinutes,
      confirmedStarter: p.confirmedStarter,
      confirmedSource: p.confirmedStarter == null ? null : (p.confirmedSource || 'espn_lineup'),
    });
  } catch (_) {
    return null;
  }
}

export function toLogRow(p, { withVerdict = true, withVerdictSide = true, withContext = true, withPhase1 = true } = {}) {
  const signals = deriveSignals(p);
  const row = {
    pick_id: p.pickId, date: p.date, game_id: p.gameId || null,
    player: p.player || null, player_id: p.playerId != null ? String(p.playerId) : null,
    market: p.market, side: p.side, line: p.line != null ? p.line : null,
    projection: p.projection != null ? p.projection : null, tier: p.tier || null, regime: p.regime || null,
    signals, engine_version: p.engineVersion || null,
  };
  if (withVerdict) {
    row.verdict = normalizeVerdict(p.verdict);
    if (withVerdictSide) row.verdict_side = normalizeSide(p.verdictSide || p.side);
  }
  if (withContext) {
    const arch = archetypeOf(p);
    const teammates = teammatesOutOf(p);
    row.archetype = arch.label;
    row.archetype_key = arch.key;
    row.injury_status = injuryStatusOf(p);
    row.designation = asText(p.designation);
    row.player_pos = asText(p.pos || p.playerPos);
    const usage = usageShiftOf(p);
    row.teammates_out = teammates;
    row.teammates_out_count = usage && usage.teammatesOutCount != null
      ? usage.teammatesOutCount
      : (teammates ? teammates.length : null);
    row.teammate_out_risk = p.teammateOutRisk != null ? !!p.teammateOutRisk : null;
    row.teammate_out_reason = asText(p.teammateOutReason);
    row.usage_shift = usage;
    // True only for a real source + beneficiary pair from the NBA shadow detector.
    // A teammate-out count or the old minutes-model why-string is not enough.
    row.usage_funnel = usage && usage.detector ? !!usage.detector.funnelActive : (usage ? false : null);
    row.usg_pct = usage ? usage.usgPct : (p.drivers ? asNum(p.drivers.usgPct) : null);
    row.verdict_reason = asText(p.verdictReason);
    row.why_reasons = whyOf(p);
    row.analysis_context = analysisContextOf(p);
  }
  if (withPhase1) {
    row.injury_snapshot_id = p.injurySnapshotId || (p.injurySnapshot && p.injurySnapshot.id) || null;
    row.injury_snapshot_at = p.injurySnapshotAt || (p.injurySnapshot && p.injurySnapshot.capturedAt) || null;
    row.variant_reads = p.variants || null;
    row.shadow_tags = Array.isArray(p.shadowTags) ? p.shadowTags : null;
    if (p.nuke && !(row.shadow_tags || []).includes('nuke')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'nuke'];
    }
    if (p.maxeyRule && p.maxeyRule.block && !(row.shadow_tags || []).includes('maxey_rule')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'maxey_rule'];
    }
    if (p.scratchRiskCap && p.scratchRiskCap.applied && !(row.shadow_tags || []).includes('scratch_risk_cap')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'scratch_risk_cap'];
    }
    if (Array.isArray(p.shadowTags) && p.shadowTags.includes('scratch_risk_unknown_role')
      && !(row.shadow_tags || []).includes('scratch_risk_unknown_role')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'scratch_risk_unknown_role'];
    }
    if ((p.minutesShadow || p.shadowMinutes) && !(row.shadow_tags || []).includes('minutes_shadow')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'minutes_shadow'];
    }
    if ((p.perMinuteShadow || p.shadowPerMinute) && !(row.shadow_tags || []).includes('per_minute_shadow')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'per_minute_shadow'];
    }
    if ((p.absenceShadow || p.shadowAbsence) && !(row.shadow_tags || []).includes('absence_redistribution_shadow')) {
      row.shadow_tags = [...(row.shadow_tags || []), 'absence_redistribution_shadow'];
    }
    if (row.variant_reads && typeof row.variant_reads === 'object' && !Array.isArray(row.variant_reads)) {
      const minutes = p.shadowMinutes || (p.variants && p.variants.minutes) || null;
      if (minutes && row.variant_reads.minutes == null) {
        row.variant_reads = { ...row.variant_reads, minutes };
      }
      const perMinute = p.shadowPerMinute || (p.variants && p.variants.perMinute) || null;
      if (perMinute && row.variant_reads.perMinute == null) {
        row.variant_reads = { ...row.variant_reads, perMinute };
      }
      const absence = p.shadowAbsence || (p.variants && p.variants.absenceRedistribution) || null;
      if (absence && row.variant_reads.absenceRedistribution == null) {
        row.variant_reads = { ...row.variant_reads, absenceRedistribution: absence };
      }
    }
    row.live_variant = p.liveVariant || 'a';
    row.promotion_reason = p.promotionReason || null;
  }
  return row;
}

// Full analyzed slate -> prop-log picks. pick_id stays date|player|market|engineSide
// so a later LEAN/AVOID capture cannot duplicate or overwrite an existing TAKE row.
export function slateLogPicks(rows, date) {
  const nk = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return (rows || []).filter((c) => c && c.market && c.side && c.line != null).map((c) => ({
    pickId: `${date}|${c.playerId != null ? c.playerId : nk(c.player)}|${c.market}|${c.engineSide || c.side}`,
    date, gameId: c.gameId || null, player: c.player, playerId: c.playerId,
    team: normalizeNbaTeam(c.team || c.currentTeam) || c.team || c.currentTeam || null,
    opponent: normalizeNbaTeam(c.opponent) || c.opponent || null,
    market: c.market, side: c.side, line: c.line, projection: c.projection,
    tier: c.tier, regime: c.regime, signalsFired: (c.signalsFired && c.signalsFired.length) ? c.signalsFired : deriveSignals(c),
    engineVersion: 'nba-v4',
    verdict: c.verdict || null,
    verdictSide: c.verdictSide || c.side || null,
    verdictReason: c.verdictReason || null,
    why: c.why || null,
    archetype: c.archetype || null,
    injuryStatus: c.injuryStatus || null,
    injuryAvailable: c.injuryAvailable != null ? !!c.injuryAvailable : null,
    listedOut: c.listedOut != null ? !!c.listedOut : null,
    listedDoubtful: c.listedDoubtful != null ? !!c.listedDoubtful : null,
    designation: c.designation || null,
    injuryFlag: c.injuryFlag || null,
    pos: c.pos || null,
    teammatesOut: c.teammatesOut != null ? c.teammatesOut : null,
    teammateOutRisk: c.teammateOutRisk != null ? !!c.teammateOutRisk : null,
    teammateOutReason: c.teammateOutReason || null,
    minutesFlags: c.minutesFlags || null,
    projMinutes: c.projMinutes ?? null,
    drivers: c.drivers || null,
    roleUncertain: c.roleUncertain != null ? !!c.roleUncertain : null,
    usageFunnel: c.usageFunnel || null,
    schemeFlags: c.schemeFlags || c.flags || null,
    schemeScore: c.schemeScore != null ? c.schemeScore : null,
    schemeUnderFactors: c.schemeUnderFactors != null ? c.schemeUnderFactors : null,
    riskExplanation: c.riskExplanation || null,
    extremeEdgeWarning: c.extremeEdgeWarning != null ? !!c.extremeEdgeWarning : null,
    extremeEdgeReason: c.extremeEdgeReason || null,
    overGuard: c.overGuard != null ? !!c.overGuard : null,
    overGuardReason: c.overGuardReason || null,
    guardVerdict: c.guardVerdict || null,
    guardReason: c.guardReason || null,
    lean: c.lean || null,
    isBet: c.isBet != null ? !!c.isBet : null,
    edge: c.edge != null ? c.edge : null,
    engineTier: c.engineTier || null,
    calibration: c.calibration || null,
    calibrationFactor: c.calibrationFactor != null ? c.calibrationFactor : null,
    calibrationVersion: c.calibrationVersion || null,
    marketCalibration: c.marketCalibration || null,
    uncalibratedProjection: c.uncalibratedProjection ?? null,
    engineSide: c.engineSide || c.side || null,
    dataQualityFlag: c.dataQualityFlag != null ? !!c.dataQualityFlag : null,
    dataQualityReason: c.dataQualityReason || null,
    suspiciousEdge: c.suspiciousEdge || null,
    matchup: c.matchup || null,
    recentForm: c.recentForm || null,
    rolePregame: c.rolePregame || null,
    minutesShadow: c.minutesShadow || null,
    perMinuteShadow: c.perMinuteShadow || null,
    absenceShadow: c.absenceShadow || null,
    shadowMinutes: c.shadowMinutes || null,
    shadowPerMinute: c.shadowPerMinute || null,
    shadowAbsence: c.shadowAbsence || null,
    shadowStatProjection: c.shadowStatProjection ?? null,
    spread: c.spread ?? null,
    injurySnapshotId: c.injurySnapshotId || (c.injurySnapshot && c.injurySnapshot.id) || null,
    injurySnapshotAt: c.injurySnapshotAt || (c.injurySnapshot && c.injurySnapshot.capturedAt) || null,
    liveVariant: c.liveVariant || 'a',
    variants: c.variants || null,
    shadowTags: c.shadowTags || null,
    promotionReason: c.promotionReason || null,
    nuke: c.nuke != null ? !!c.nuke : null,
    nukeBlock: c.nukeBlock || null,
    maxeyRule: c.maxeyRule || null,
    scratchRiskCap: c.scratchRiskCap || null,
    openingLine: c.openingLine ?? null,
    confirmedStarter: c.confirmedStarter != null ? c.confirmedStarter : null,
    confirmedSource: c.confirmedSource || null,
    gs: c.gs ?? null,
    g: c.g ?? null,
    seasonMpg: c.seasonMpg ?? null,
    tipoff: c.tipoff || null,
    gameStatus: c.gameStatus || c.status || null,
  }));
}

// True when a PostgREST/Postgres error says the `verdict` column is missing
// (migration 20261219_nba_prop_log_verdict.sql not applied yet).
export function isMissingVerdictColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  return (status === 400 || status === 404) && missing && /verdict/i.test(s) && !/verdict_side|verdict_reason/i.test(s);
}

export function isMissingVerdictSideColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  return (status === 400 || status === 404) && missing && /verdict_side/i.test(s);
}

// True when a PostgREST/Postgres error says a CLV column (latest_line /
// line_updated_at) is missing (supabase/migrations/20261221_nba_prop_log_clv.sql
// not applied yet).
export function isMissingClvColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  return (status === 400 || status === 404) && missing && /latest_line|line_updated_at/i.test(s);
}

export function isMissingRescoreColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  if (!((status === 400 || status === 404) && missing)) return false;
  return RESCORE_COLUMNS.some((col) => new RegExp(col, 'i').test(s));
}

export function isMissingHistoryTable(status, body) {
  return (status === 404 || status === 400) && /PGRST205|42P01|nba_prop_log_history|does not exist|schema cache/i.test(String(body || ''));
}

export function isMissingPhase1Column(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  if (!((status === 400 || status === 404) && missing)) return false;
  return PHASE1_COLUMNS.some((col) => new RegExp(col, 'i').test(s));
}

export function isMissingLockColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  if (!((status === 400 || status === 404) && missing)) return false;
  return LOCK_COLUMNS.some((col) => new RegExp(col, 'i').test(s));
}

export function isMissingGradeColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  if (!((status === 400 || status === 404) && missing)) return false;
  return GRADE_COLUMNS.some((col) => new RegExp(col, 'i').test(s));
}

export function teammatesOutKey(list) {
  return (Array.isArray(list) ? list : [])
    .map((t) => String((t && (t.name || t)) || '').trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join('|');
}

// Material change vs the stored live/opening read. Used to decide history
// writes and Discord digest corrections. Live verdicts still refresh on any
// re-analyze so the log matches the board.
export function materialChangeReasons(existing, pick) {
  if (!existing || !pick) return [];
  const reasons = [];
  const prevLine = existing.latest_line != null ? Number(existing.latest_line)
    : (existing.line != null ? Number(existing.line) : null);
  if (prevLine != null && pick.line != null && Math.abs(prevLine - Number(pick.line)) >= LINE_MOVE_POINTS - 1e-9) {
    reasons.push('line_move');
  }
  const prevInj = String(existing.injury_status || '').trim().toLowerCase();
  const nextInj = String(injuryStatusOf(pick) || pick.injuryStatus || '').trim().toLowerCase();
  if (nextInj && prevInj && nextInj !== prevInj) reasons.push('injury_status');
  else if (nextInj && !prevInj && nextInj !== 'available') reasons.push('injury_status');
  const prevMates = teammatesOutKey(existing.teammates_out);
  const nextMates = teammatesOutKey(teammatesOutOf(pick) || pick.teammatesOut);
  if ((prevMates || nextMates) && prevMates !== nextMates) reasons.push('teammate_out');
  const prevVerdict = normalizeVerdict(existing.verdict);
  const nextVerdict = normalizeVerdict(pick.verdict);
  if (prevVerdict && nextVerdict && prevVerdict !== nextVerdict) reasons.push('verdict');
  const prevSide = normalizeSide(existing.verdict_side || existing.side);
  const nextSide = normalizeSide(pick.verdictSide || pick.side);
  if (prevSide && nextSide && prevSide !== nextSide) reasons.push('side');
  return reasons;
}

function liveFieldsDiffer(existing, pick) {
  if (!existing || !pick) return false;
  if (normalizeVerdict(existing.verdict) !== normalizeVerdict(pick.verdict)) return true;
  if (existing.projection != null && pick.projection != null
    && Math.abs(Number(existing.projection) - Number(pick.projection)) >= 0.05) return true;
  if ((existing.projection == null) !== (pick.projection == null)) return true;
  const prevLine = existing.latest_line != null ? Number(existing.latest_line)
    : (existing.line != null ? Number(existing.line) : null);
  if (pick.line != null && (prevLine == null || Math.abs(prevLine - Number(pick.line)) >= 1e-9)) return true;
  if (existing.latest_line == null && pick.line != null) return true;
  const prevInj = String(existing.injury_status || '').trim().toLowerCase();
  const nextInj = String(injuryStatusOf(pick) || '').trim().toLowerCase();
  if (nextInj && prevInj !== nextInj) return true;
  if (teammatesOutKey(existing.teammates_out) !== teammatesOutKey(teammatesOutOf(pick) || pick.teammatesOut)) return true;
  const prevTeam = existing.analysis_context && existing.analysis_context.team;
  const nextTeam = normalizeNbaTeam(pick.team || pick.currentTeam) || pick.team || pick.currentTeam || null;
  if (nextTeam && !prevTeam) return true;
  const prevTags = Array.isArray(existing.shadow_tags) ? existing.shadow_tags : [];
  const nextTags = Array.isArray(pick.shadowTags) ? pick.shadowTags : [];
  if (prevTags.includes('scratch_risk_cap') !== nextTags.includes('scratch_risk_cap')) return true;
  return materialChangeReasons(existing, pick).length > 0;
}

function jsonKey(value) {
  try { return JSON.stringify(value == null ? null : value); } catch (_) { return String(value); }
}

export function pickHasShadowMinutes(pick) {
  return !!(pick && (pick.minutesShadow || pick.shadowMinutes || (pick.variants && pick.variants.minutes)));
}

export function pickHasShadowPerMinute(pick) {
  return !!(pick && (pick.perMinuteShadow || pick.shadowPerMinute || (pick.variants && pick.variants.perMinute)));
}

export function pickHasShadowAbsence(pick) {
  return !!(pick && (pick.absenceShadow || pick.shadowAbsence || (pick.variants && pick.variants.absenceRedistribution)));
}

export function shadowFieldsOf(src) {
  if (!src) return null;
  const ctx = src.analysis_context || src.analysisContext || analysisContextOf(src) || {};
  const minutesShadow = ctx.minutesShadow || src.minutesShadow || src.shadowMinutes || null;
  const perMinuteShadow = ctx.perMinuteShadow || src.perMinuteShadow || src.shadowPerMinute || null;
  const absenceShadow = ctx.absenceShadow || src.absenceShadow || src.shadowAbsence || null;
  const inputs = minutesShadow && minutesShadow.inputs ? minutesShadow.inputs : {};
  const rolePregame = ctx.role && ctx.role.pregame ? ctx.role.pregame : (src.rolePregame || null);
  const confirmed = rolePregame && rolePregame.confirmed ? rolePregame.confirmed : {};
  const variantReads = src.variant_reads || src.variantReads || src.variants || {};
  return {
    minutesShadow,
    perMinuteShadow,
    absenceShadow,
    shadowStatProjection: ctx.shadowStatProjection ?? src.shadowStatProjection ?? null,
    spread: ctx.spread ?? src.spread ?? inputs.spread ?? null,
    spreadCapturedAt: ctx.spreadCapturedAt || src.spreadCapturedAt || inputs.spreadCapturedAt || null,
    confirmedStarter: inputs.confirmedStarter === true || inputs.confirmedStarter === false
      ? inputs.confirmedStarter
      : (confirmed.starter === true || confirmed.starter === false ? confirmed.starter : (src.confirmedStarter ?? null)),
    lineupCapturedAt: inputs.lineupCapturedAt || null,
    injurySnapshotAt: (ctx.injurySnapshot && ctx.injurySnapshot.capturedAt)
      || src.injurySnapshotAt
      || inputs.injuryCapturedAt
      || null,
    variantMinutes: variantReads && variantReads.minutes ? variantReads.minutes : (src.shadowMinutes || null),
    variantPerMinute: variantReads && variantReads.perMinute ? variantReads.perMinute : (src.shadowPerMinute || null),
    variantAbsence: variantReads && variantReads.absenceRedistribution ? variantReads.absenceRedistribution : (src.shadowAbsence || null),
    shadowTags: Array.isArray(src.shadow_tags) ? src.shadow_tags
      : (Array.isArray(src.shadowTags) ? src.shadowTags : null),
  };
}

export function shadowFieldsDiffer(existing, pick) {
  if (!pickHasShadowMinutes(pick) && !pickHasShadowPerMinute(pick) && !pickHasShadowAbsence(pick)) return false;
  const prev = shadowFieldsOf(existing) || {};
  const next = shadowFieldsOf(pick) || {};
  return jsonKey(prev.minutesShadow) !== jsonKey(next.minutesShadow)
    || jsonKey(prev.perMinuteShadow) !== jsonKey(next.perMinuteShadow)
    || jsonKey(prev.absenceShadow) !== jsonKey(next.absenceShadow)
    || jsonKey(prev.shadowStatProjection) !== jsonKey(next.shadowStatProjection)
    || jsonKey(prev.spread) !== jsonKey(next.spread)
    || jsonKey(prev.spreadCapturedAt) !== jsonKey(next.spreadCapturedAt)
    || jsonKey(prev.confirmedStarter) !== jsonKey(next.confirmedStarter)
    || jsonKey(prev.lineupCapturedAt) !== jsonKey(next.lineupCapturedAt)
    || jsonKey(prev.injurySnapshotAt) !== jsonKey(next.injurySnapshotAt)
    || jsonKey(prev.variantMinutes) !== jsonKey(next.variantMinutes)
    || jsonKey(prev.variantPerMinute) !== jsonKey(next.variantPerMinute)
    || jsonKey(prev.variantAbsence) !== jsonKey(next.variantAbsence)
    || (!(prev.shadowTags || []).includes('minutes_shadow') && pickHasShadowMinutes(pick))
    || (!(prev.shadowTags || []).includes('per_minute_shadow') && pickHasShadowPerMinute(pick))
    || (!(prev.shadowTags || []).includes('absence_redistribution_shadow') && pickHasShadowAbsence(pick));
}

function mergeShadowAnalysisContext(existingCtx, nextCtx) {
  const prev = existingCtx && typeof existingCtx === 'object' ? existingCtx : {};
  const next = nextCtx && typeof nextCtx === 'object' ? nextCtx : {};
  const prevRole = prev.role && typeof prev.role === 'object' ? prev.role : {};
  const prevPregame = prevRole.pregame && typeof prevRole.pregame === 'object' ? prevRole.pregame : null;
  const nextPregame = next.role && next.role.pregame && typeof next.role.pregame === 'object' ? next.role.pregame : null;
  let role = prev.role || null;
  if (nextPregame && nextPregame.confirmed) {
    role = {
      ...prevRole,
      pregame: {
        ...(prevPregame || {}),
        confirmed: nextPregame.confirmed,
      },
    };
  }
  return {
    ...prev,
    minutesShadow: next.minutesShadow != null ? next.minutesShadow : prev.minutesShadow,
    perMinuteShadow: next.perMinuteShadow != null ? next.perMinuteShadow : prev.perMinuteShadow,
    absenceShadow: next.absenceShadow != null ? next.absenceShadow : prev.absenceShadow,
    shadowStatProjection: next.shadowStatProjection != null ? next.shadowStatProjection : prev.shadowStatProjection,
    spread: next.spread != null ? next.spread : prev.spread,
    spreadCapturedAt: next.spreadCapturedAt != null ? next.spreadCapturedAt : prev.spreadCapturedAt,
    injurySnapshot: next.injurySnapshot != null ? next.injurySnapshot : prev.injurySnapshot,
    role,
  };
}

export function shadowPatchFromPick(pick, existing, state = {}) {
  const row = toLogRow(pick, { withVerdict: false, withContext: true, withPhase1: true });
  const patch = {};
  if (state.withContext !== false) {
    patch.analysis_context = mergeShadowAnalysisContext(existing && existing.analysis_context, row.analysis_context);
  }
  if (state.withPhase1 !== false) {
    const prevReads = existing && existing.variant_reads && typeof existing.variant_reads === 'object' && !Array.isArray(existing.variant_reads)
      ? existing.variant_reads : {};
    const nextMinutes = (row.variant_reads && row.variant_reads.minutes)
      || pick.shadowMinutes
      || (pick.variants && pick.variants.minutes)
      || null;
    const nextPerMinute = (row.variant_reads && row.variant_reads.perMinute)
      || pick.shadowPerMinute
      || (pick.variants && pick.variants.perMinute)
      || null;
    const nextAbsence = (row.variant_reads && row.variant_reads.absenceRedistribution)
      || pick.shadowAbsence
      || (pick.variants && pick.variants.absenceRedistribution)
      || null;
    if (nextMinutes || nextPerMinute || nextAbsence) {
      patch.variant_reads = {
        ...prevReads,
        ...(nextMinutes ? { minutes: nextMinutes } : {}),
        ...(nextPerMinute ? { perMinute: nextPerMinute } : {}),
        ...(nextAbsence ? { absenceRedistribution: nextAbsence } : {}),
      };
    }
    const tags = Array.isArray(existing && existing.shadow_tags) ? [...existing.shadow_tags] : [];
    if (pickHasShadowMinutes(pick) && !tags.includes('minutes_shadow')) tags.push('minutes_shadow');
    if (pickHasShadowPerMinute(pick) && !tags.includes('per_minute_shadow')) tags.push('per_minute_shadow');
    if (pickHasShadowAbsence(pick) && !tags.includes('absence_redistribution_shadow')) tags.push('absence_redistribution_shadow');
    patch.shadow_tags = tags;
  }
  return patch;
}

// True when a PostgREST/Postgres error says an analysis-context column is missing
// (supabase/migrations/20261222_nba_prop_log_analysis_context.sql not applied yet).
export function isMissingContextColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  if (!((status === 400 || status === 404) && missing)) return false;
  return CONTEXT_COLUMNS.some((col) => new RegExp(col, 'i').test(s));
}

const h = () => ({ apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' });
export function logConfigured() { return !!(BASE && KEY); }

// Full-slate inserts are large (analysis_context on every TAKE / LEAN / AVOID row).
// Chunk so one POST stays well under typical gateway body limits, and retry
// transient transport failures. Production writes were dying with Node's
// "fetch failed" after long analyzes; a retry opens a fresh connection.
export const WRITE_CHUNK = 80;
const WRITE_ATTEMPTS = 3;
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export function writeErrorMessage(err) {
  const msg = String((err && err.message) || err || 'unknown');
  const cause = err && err.cause;
  if (!cause) return msg;
  const causeBits = [cause.code, cause.message].filter(Boolean).join(' ');
  return causeBits && !msg.includes(causeBits) ? `${msg} (${causeBits})` : msg;
}

export function isTransientWriteFailure(errOrStatus) {
  if (typeof errOrStatus === 'number') return TRANSIENT_STATUS.has(errOrStatus);
  const err = errOrStatus;
  const text = [
    err && err.name,
    err && err.message,
    err && err.code,
    err && err.cause && err.cause.name,
    err && err.cause && err.cause.code,
    err && err.cause && err.cause.message,
  ].filter(Boolean).join(' ');
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR|socket|network|other side closed/i.test(text);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

// Retry GET/POST/PATCH when the transport drops or PostgREST returns a transient
// status. Schema / 4xx errors are returned immediately so column fallbacks still work.
async function supabaseFetch(url, init, { attempts = WRITE_ATTEMPTS } = {}) {
  let lastErr = null;
  let lastRes = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok || !TRANSIENT_STATUS.has(res.status) || i === attempts - 1) return res;
      await res.text().catch(() => '');
      lastRes = res;
    } catch (e) {
      lastErr = e;
      if (!isTransientWriteFailure(e) || i === attempts - 1) {
        const wrapped = new Error(writeErrorMessage(e));
        wrapped.cause = e;
        throw wrapped;
      }
    }
    await sleep(80 * (i + 1));
  }
  if (lastRes) return lastRes;
  throw lastErr;
}

// first-capture: insert, IGNORE duplicates so a re-run never overwrites a graded row.
async function postRows(rows) {
  const res = await supabaseFetch(`${BASE}/rest/v1/${TABLE}?on_conflict=pick_id`, {
    method: 'POST', headers: { ...h(), Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows),
  });
  const body = res.ok ? '' : await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, body };
}

async function postRowsChunked(rows) {
  let last = { ok: true, status: 201, body: '' };
  for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
    last = await postRows(rows.slice(i, i + WRITE_CHUNK));
    if (!last.ok) return last;
  }
  return last;
}

// Writes `verdict` when the column exists. If the migration hasn't been applied
// yet, PostgREST rejects the batch for the unknown column; retry once without
// `verdict` so live logging keeps working, and warn so the migration gets run.
const SHADOW_SELECT = ['analysis_context', 'variant_reads', 'shadow_tags'];
const LIVE_SELECT = [
  'pick_id', 'date', 'game_id', 'line', 'latest_line', 'side', 'verdict', 'verdict_side', 'projection',
  'injury_status', 'teammates_out', 'result',
  ...RESCORE_COLUMNS,
  ...LOCK_COLUMNS,
  ...SHADOW_SELECT,
].join(',');
const LIVE_SELECT_NO_LOCK = [
  'pick_id', 'date', 'game_id', 'line', 'latest_line', 'side', 'verdict', 'verdict_side', 'projection',
  'injury_status', 'teammates_out', 'result',
  ...RESCORE_COLUMNS,
  ...SHADOW_SELECT,
].join(',');
const LIVE_SELECT_NO_RESCORE = [
  'pick_id', 'date', 'game_id', 'line', 'latest_line', 'side', 'verdict', 'verdict_side', 'projection',
  'injury_status', 'teammates_out', 'result',
  ...SHADOW_SELECT,
].join(',');
const LIVE_SELECT_CLV = 'pick_id,line,latest_line,verdict,projection,result,side';

async function mapPool(items, limit, fn) {
  const list = items || [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const item = list[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

async function readExistingPicks(ids) {
  const existing = [];
  const chunkSize = 40;
  const trySelect = async (cols) => {
    const rows = [];
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const inList = chunk.map((x) => '"' + String(x).replace(/"/g, '') + '"').join(',');
      const res = await supabaseFetch(`${BASE}/rest/v1/${TABLE}?select=${cols}&pick_id=in.(${encodeURIComponent(inList)})`, { headers: h() });
      if (!res.ok) return { ok: false, status: res.status, body: await res.text().catch(() => '') };
      rows.push(...((await res.json().catch(() => [])) || []));
    }
    return { ok: true, rows };
  };
  let got = await trySelect(LIVE_SELECT);
  if (!got.ok && isMissingLockColumn(got.status, got.body)) got = await trySelect(LIVE_SELECT_NO_LOCK);
  if (!got.ok && isMissingRescoreColumn(got.status, got.body)) got = await trySelect(LIVE_SELECT_NO_RESCORE);
  if (!got.ok && (isMissingClvColumn(got.status, got.body) || isMissingContextColumn(got.status, got.body) || isMissingVerdictSideColumn(got.status, got.body))) {
    got = await trySelect(LIVE_SELECT_CLV);
  }
  if (!got.ok) return got;
  existing.push(...got.rows);
  return { ok: true, rows: existing };
}

async function writeHistory(rows) {
  if (!rows.length) return { ok: true };
  try {
    const res = await supabaseFetch(`${BASE}/rest/v1/${HISTORY_TABLE}`, {
      method: 'POST', headers: { ...h(), Prefer: 'return=minimal' }, body: JSON.stringify(rows),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (!isMissingHistoryTable(res.status, body)) {
        console.warn('[nba prop-log] history write failed:', res.status, body);
      }
      return { ok: false, status: res.status, body };
    }
    return { ok: true };
  } catch (e) {
    console.warn('[nba prop-log] history write error:', writeErrorMessage(e));
    return { ok: false, error: writeErrorMessage(e) };
  }
}

function historyRow(pickId, date, kind, reason, src) {
  return {
    pick_id: pickId,
    date: date || null,
    kind,
    reason: reason || null,
    side: src.side || null,
    line: src.line != null ? Number(src.line) : null,
    latest_line: src.latest_line != null ? Number(src.latest_line) : (src.line != null ? Number(src.line) : null),
    projection: src.projection != null ? Number(src.projection) : null,
    verdict: normalizeVerdict(src.verdict),
    verdict_side: normalizeSide(src.verdict_side || src.verdictSide || src.side),
    injury_status: src.injury_status || src.injuryStatus || null,
    teammates_out: src.teammates_out || src.teammatesOut || null,
    payload: {
      verdict_reason: src.verdict_reason || src.verdictReason || null,
      tier: src.tier || null,
    },
  };
}

function livePatchFromPick(p, existing, now, reasons, state) {
  const row = toLogRow(p, state);
  const patch = {
    verdict: row.verdict,
    projection: row.projection,
    tier: row.tier,
    signals: row.signals,
  };
  if (state.withVerdictSide && row.verdict_side !== undefined) patch.verdict_side = row.verdict_side;
  if (state.withContext) {
    for (const col of CONTEXT_COLUMNS) if (col in row) patch[col] = row[col];
  }
  if (state.withPhase1) {
    for (const col of PHASE1_COLUMNS) if (col in row) patch[col] = row[col];
  }
  if (state.withClv && p.line != null) {
    patch.latest_line = Number(p.line);
    patch.line_updated_at = now;
  }
  if (state.withRescore) {
    if (existing.opening_verdict == null && existing.verdict) patch.opening_verdict = existing.verdict;
    if (existing.opening_projection == null && existing.projection != null) patch.opening_projection = existing.projection;
    patch.rescored_at = now;
    patch.rescore_reason = reasons.length ? reasons.join(',') : 'refresh';
    patch.superseded = false;
  }
  return patch;
}

async function patchPickLive(pickId, patch, state) {
  const attempt = async (body) => {
    const pr = await supabaseFetch(`${BASE}/rest/v1/${TABLE}?pick_id=eq.${encodeURIComponent(pickId)}`, {
      method: 'PATCH', headers: { ...h(), Prefer: 'return=minimal' },
      body: JSON.stringify(body),
    });
    return { ok: pr.ok, status: pr.status, body: pr.ok ? '' : await pr.text().catch(() => '') };
  };
  let body = { ...patch };
  for (let i = 0; i < 8; i++) {
    const r = await attempt(body);
    if (r.ok) return r;
    if (state.withRescore && isMissingRescoreColumn(r.status, r.body)) {
      state.withRescore = false;
      for (const col of RESCORE_COLUMNS) delete body[col];
      continue;
    }
    if (state.withPhase1 && isMissingPhase1Column(r.status, r.body)) {
      state.withPhase1 = false;
      for (const col of PHASE1_COLUMNS) delete body[col];
      continue;
    }
    if (state.withLock && isMissingLockColumn(r.status, r.body)) {
      state.withLock = false;
      for (const col of LOCK_COLUMNS) delete body[col];
      continue;
    }
    if (state.withContext && isMissingContextColumn(r.status, r.body)) {
      state.withContext = false;
      for (const col of CONTEXT_COLUMNS) delete body[col];
      continue;
    }
    if (state.withClv && isMissingClvColumn(r.status, r.body)) {
      state.withClv = false;
      delete body.latest_line;
      delete body.line_updated_at;
      continue;
    }
    if (state.withVerdictSide && isMissingVerdictSideColumn(r.status, r.body)) {
      state.withVerdictSide = false;
      delete body.verdict_side;
      continue;
    }
    return r;
  }
  return { ok: false, status: 500, body: 'rescore patch retries exhausted' };
}

function lockPatchFromRow(row, tipAt) {
  return {
    locked_at: tipAt || new Date().toISOString(),
    locked_verdict: normalizeVerdict(row.verdict),
    locked_projection: row.projection != null ? Number(row.projection) : null,
    locked_line: row.latest_line != null ? Number(row.latest_line) : (row.line != null ? Number(row.line) : null),
    locked_verdict_side: normalizeSide(row.verdict_side || row.side),
  };
}

function rowAlreadyPostTip(row, tipAt) {
  if (!row || !row.rescored_at || !tipAt) return false;
  const rescored = Date.parse(row.rescored_at);
  const tip = Date.parse(tipAt);
  return Number.isFinite(rescored) && Number.isFinite(tip) && rescored >= tip;
}

async function resolveScheduleIndex(dates, schedule) {
  // An explicit schedule (including []) skips the ESPN round-trip. Callers that
  // omit schedule still load it so missing_from_slate can freeze started games.
  if (Array.isArray(schedule)) return indexSchedule(schedule);
  const byDate = await loadSchedulesForDates(dates);
  const merged = [];
  for (const date of Object.keys(byDate)) merged.push(...(byDate[date] || []));
  return indexSchedule(merged);
}

// First capture keeps the OPENING line in `line` (ignore-duplicates never overwrites it).
// Re-analyses rewrite the live verdict / projection / injury context on ungraded rows
// so the log matches the board, while `line` and `side` stay the opening values the
// nightly grader settles. Material changes are also written to nba_prop_log_history.
// After tip-off the live read is frozen: no verdict / projection / latest_line /
// superseded / missing_from_slate rewrite.
export async function refreshLoggedPicks(picks, { withClv = true, withContext = true, withVerdict = true, withVerdictSide = true, withRescore = true, withPhase1 = true, withLock = true, schedule = undefined, now: nowOpt = null } = {}) {
  const ids = (picks || []).map((p) => p.pickId).filter(Boolean);
  if (!ids.length) return { ok: true, updated: 0, rescored: 0, shadowUpdated: 0, material: [], frozen: 0 };
  const got = await readExistingPicks(ids);
  if (!got.ok) return got;
  const byId = {};
  for (const e of got.rows) byId[e.pick_id] = e;
  const clock = nowOpt || new Date();
  const now = clock.toISOString();
  const dates = [...new Set((picks || []).map((p) => p.date).filter(Boolean))];
  const scheduleById = await resolveScheduleIndex(dates, schedule);
  const state = { withClv, withContext, withVerdict, withVerdictSide, withRescore, withPhase1, withLock };
  const pending = [];
  const shadowPending = [];
  const history = [];
  const material = [];
  const toLock = [];
  let frozen = 0;
  for (const p of picks) {
    const e = byId[p.pickId];
    if (!e) continue;
    if (e.result) continue;
    const started = pickHasStarted({ ...e, ...p, gameId: p.gameId || e.game_id, game_id: e.game_id || p.gameId }, scheduleById, clock);
    if (e.locked_at) {
      if (started) frozen++;
      continue;
    }
    if (started) {
      frozen++;
      const game = gameForPick({ ...e, ...p, gameId: p.gameId || e.game_id }, scheduleById);
      const tipAt = tipAtForGame(game) || p.tipoff || null;
      if (state.withLock && !e.locked_at && !rowAlreadyPostTip(e, tipAt)) {
        toLock.push({ pickId: p.pickId, row: e, tipAt });
      }
      continue;
    }
    const reasons = materialChangeReasons(e, p);
    const latestMissing = state.withClv && e.latest_line == null && p.line != null;
    if (!liveFieldsDiffer(e, p) && !latestMissing) {
      const shadowLoaded = e.analysis_context !== undefined || e.variant_reads !== undefined || e.shadow_tags !== undefined;
      if (shadowLoaded && shadowFieldsDiffer(e, p)) shadowPending.push({ p, e });
      continue;
    }
    pending.push({ p, e, reasons });
    if (reasons.length) {
      material.push({ pickId: p.pickId, reasons, player: p.player, market: p.market, side: p.side });
      history.push(historyRow(p.pickId, p.date || e.date, 'rescore', reasons.join(','), {
        ...p, latest_line: p.line, injury_status: injuryStatusOf(p), teammates_out: teammatesOutOf(p),
      }));
    }
  }
  let updated = 0;
  let shadowUpdated = 0;
  let failed = null;
  await mapPool(pending, RESCORE_CONCURRENCY, async ({ p, e, reasons }) => {
    if (failed) return;
    const patch = livePatchFromPick(p, e, now, reasons, state);
    if (!state.withVerdict) delete patch.verdict;
    const r = await patchPickLive(p.pickId, patch, state);
    if (!r.ok) failed = r;
    else updated++;
  });
  if (!failed) {
    await mapPool(shadowPending, RESCORE_CONCURRENCY, async ({ p, e }) => {
      if (failed) return;
      const patch = shadowPatchFromPick(p, e, state);
      if (!Object.keys(patch).length) return;
      const r = await patchPickLive(p.pickId, patch, state);
      if (!r.ok) failed = r;
      else { updated++; shadowUpdated++; }
    });
  }
  if (failed) return { ok: false, status: failed.status, body: failed.body, updated };
  if (history.length) await writeHistory(history);
  if (toLock.length) {
    await mapPool(toLock, RESCORE_CONCURRENCY, async ({ pickId, row, tipAt }) => {
      if (!state.withLock) return;
      await patchPickLive(pickId, lockPatchFromRow(row, tipAt), state);
    });
  }

  // Picks that disappeared from the slate (side flip, line pulled, player dropped)
  // stay on the opening line/side for grading, but the live verdict is pulled.
  // Started games are excluded: live/final slates drop props for reasons that
  // are not a pre-tip scratch.
  let superseded = 0;
  for (const date of dates) {
    const liveIds = new Set(picks.filter((p) => p.date === date).map((p) => p.pickId));
    const q = await readAll(`select=pick_id,date,game_id,player,market,side,line,latest_line,verdict,verdict_side,projection,result,injury_status,teammates_out,rescored_at,locked_at&date=eq.${encodeURIComponent(date)}&result=is.null&order=pick_id.asc`);
    let rows = q.ok ? q.rows : [];
    if (!q.ok) {
      const fallback = await readAll(`select=pick_id,date,game_id,player,market,side,line,latest_line,verdict,projection,result,injury_status,teammates_out&date=eq.${encodeURIComponent(date)}&result=is.null&order=pick_id.asc`);
      if (!fallback.ok) continue;
      rows = fallback.rows;
    }
    const missing = rows.filter((r) => {
      if (!r || !r.pick_id || liveIds.has(r.pick_id) || normalizeVerdict(r.verdict) === 'AVOID') return false;
      if (pickHasStarted(r, scheduleById, clock)) {
        frozen++;
        const game = gameForPick(r, scheduleById);
        const tipAt = tipAtForGame(game);
        if (state.withLock && !r.locked_at && !rowAlreadyPostTip(r, tipAt)) {
          toLock.push({ pickId: r.pick_id, row: r, tipAt });
        }
        return false;
      }
      return true;
    });
    await mapPool(missing, RESCORE_CONCURRENCY, async (r) => {
      const patch = {
        verdict: 'AVOID',
        verdict_reason: 'No longer on the live slate',
      };
      if (state.withRescore) {
        patch.rescored_at = now;
        patch.rescore_reason = 'missing_from_slate';
        patch.superseded = true;
        if (r.verdict && r.opening_verdict == null) patch.opening_verdict = r.verdict;
        if (r.projection != null && r.opening_projection == null) patch.opening_projection = r.projection;
      }
      const pr = await patchPickLive(r.pick_id, patch, state);
      if (pr.ok) superseded++;
    });
    if (missing.length) {
      await writeHistory(missing.map((r) => historyRow(r.pick_id, date, 'rescore', 'missing_from_slate', { ...r, verdict: 'AVOID' })));
      material.push(...missing.map((r) => ({ pickId: r.pick_id, reasons: ['missing_from_slate'], player: r.player, market: r.market, side: r.side })));
    }
  }
  if (toLock.length) {
    const seen = new Set();
    await mapPool(toLock, RESCORE_CONCURRENCY, async ({ pickId, row, tipAt }) => {
      if (!state.withLock || seen.has(pickId)) return;
      seen.add(pickId);
      await patchPickLive(pickId, lockPatchFromRow(row, tipAt), state);
    });
  }
  return { ok: true, updated, rescored: pending.length, shadowUpdated, superseded, material, frozen };
}

// Back-compat name used by older comments / tests that only cared about CLV.
async function updateLatestLines(picks) {
  return refreshLoggedPicks(picks);
}

export async function logPicks(picks, { schedule = undefined, now = null } = {}) {
  if (!logConfigured() || !picks || !picks.length) return 0;
  const clock = now || new Date();
  const dates = [...new Set((picks || []).map((p) => p.date).filter(Boolean))];
  const scheduleById = await resolveScheduleIndex(dates, schedule);
  // Do not first-capture a prop after its game has tipped. Existing pre-tip rows
  // stay frozen by refreshLoggedPicks below.
  const allPicks = picks;
  const openPicks = (picks || []).filter((p) => !pickHasStarted(p, scheduleById, clock));
  if (!openPicks.length) {
    try {
      await refreshLoggedPicks(allPicks, { schedule, now: clock });
    } catch (e) { console.warn('[nba prop-log] live rescore error:', writeErrorMessage(e)); }
    return 0;
  }
  picks = openPicks;
  const nowIso = clock.toISOString();
  const state = { withContext: true, withClv: true, withVerdict: true, withVerdictSide: true, withRescore: true, withPhase1: true, withLock: true };
  const build = () => {
    let rows = picks.map((p) => toLogRow(p, state));
    if (state.withClv) {
      rows = rows.map((row, i) => ({ ...row, latest_line: picks[i].line != null ? picks[i].line : null, line_updated_at: nowIso }));
    }
    if (state.withRescore) {
      rows = rows.map((row) => ({
        ...row,
        opening_verdict: row.verdict != null ? row.verdict : null,
        opening_projection: row.projection != null ? row.projection : null,
        superseded: false,
      }));
    }
    return rows;
  };
  let rows = build();
  let r = await postRowsChunked(rows);
  // Retry by dropping only the missing column group so live logging and grading
  // keep working before each optional migration is applied.
  for (let i = 0; i < 8 && !r.ok; i++) {
    if (state.withContext && isMissingContextColumn(r.status, r.body)) {
      console.warn('[nba prop-log] analysis context columns missing on nba_prop_log; writing without them. '
        + 'Apply supabase/migrations/20261222_nba_prop_log_analysis_context.sql to start saving archetype, injury, usage-shift and verdict context.');
      state.withContext = false;
    } else if (state.withClv && isMissingClvColumn(r.status, r.body)) {
      state.withClv = false;
    } else if (state.withRescore && isMissingRescoreColumn(r.status, r.body)) {
      state.withRescore = false;
    } else if (state.withPhase1 && isMissingPhase1Column(r.status, r.body)) {
      console.warn('[nba prop-log] phase-1 snapshot/variant columns missing on nba_prop_log; writing without them. '
        + 'Apply supabase/migrations/20261231_nba_phase1_variants.sql to save injury snapshot ids and side-by-side variant reads.');
      state.withPhase1 = false;
    } else if (state.withVerdict && state.withVerdictSide && rows.some((x) => 'verdict_side' in x) && isMissingVerdictSideColumn(r.status, r.body)) {
      console.warn('[nba prop-log] verdict_side column missing on nba_prop_log; writing verdict without verdict_side. '
        + 'Apply supabase/migrations/20261222_nba_prop_log_verdict_side.sql to save the side each verdict applies to.');
      state.withVerdictSide = false;
    } else if (state.withVerdict && rows.some((x) => 'verdict' in x) && isMissingVerdictColumn(r.status, r.body)) {
      console.warn('[nba prop-log] verdict column missing on nba_prop_log; writing without verdict. '
        + 'Apply supabase/migrations/20261219_nba_prop_log_verdict.sql to start saving TAKE / LEAN / AVOID.');
      state.withVerdict = false;
      state.withVerdictSide = false;
    } else {
      break;
    }
    rows = build();
    r = await postRowsChunked(rows);
  }
  if (!r.ok) throw new Error(`prop-log write ${r.status}: ${r.body}`);
  try {
    const u = await refreshLoggedPicks(allPicks, { ...state, schedule, now: clock });
    if (!u.ok && !isMissingClvColumn(u.status, u.body) && !isMissingRescoreColumn(u.status, u.body)) {
      console.warn('[nba prop-log] live rescore failed:', u.status, u.body);
    }
  } catch (e) { console.warn('[nba prop-log] live rescore error:', writeErrorMessage(e)); }
  return rows.length;
}

// graded rows -> calibration cohort observations
export async function readGradedHistory({ sinceDays = 150, limit = 8000 } = {}) {
  if (!logConfigured()) return [];
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10);
  const q = (cols) => `${BASE}/rest/v1/${TABLE}?select=${cols}&result=in.(win,loss)&date=gte.${since}`;
  // line + actual are required for market base rates. verdict lets calibration
  // ignore LEAN / AVOID research rows once the full slate is logged.
  const readCols = async (cols) => {
    const rows = [];
    const page = 1000;
    for (let offset = 0; offset < limit; offset += page) {
      const res = await fetch(`${q(cols)}&limit=${Math.min(page, limit - offset)}&offset=${offset}`, { headers: h() });
      if (!res.ok) return { ok: false, status: res.status, body: await res.text().catch(() => ''), rows: [] };
      const batch = await res.json().catch(() => []);
      if (!Array.isArray(batch)) return { ok: false, status: 500, body: 'bad json', rows: [] };
      rows.push(...batch);
      if (batch.length < page) break;
    }
    return { ok: true, rows };
  };
  let got = await readCols('pick_id,date,game_id,market,side,regime,signals,result,opening_result,locked_result,line,latest_line,actual,verdict,verdict_side,projection,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line,locked_verdict_side');
  if (!got.ok && isMissingGradeColumn(got.status, got.body)) {
    got = await readCols('pick_id,date,game_id,market,side,regime,signals,result,line,latest_line,actual,verdict,verdict_side,projection,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line,locked_verdict_side');
  }
  if (!got.ok && (isMissingLockColumn(got.status, got.body) || isMissingGradeColumn(got.status, got.body))) {
    got = await readCols('pick_id,date,game_id,market,side,regime,signals,result,line,latest_line,actual,verdict,projection,opening_verdict,opening_projection,rescored_at');
  }
  if (!got.ok && isMissingVerdictColumn(got.status, got.body)) {
    got = await readCols('market,side,regime,signals,result,line,actual');
  }
  if (!got.ok) return [];
  const overlaid = await overlayPretipReads(got.rows);
  // Calibration / public bet-board feed uses the locked pre-tip grade and line.
  return overlaid.filter(isBetLogRow).map((r) => ({
    market: r.market,
    side: r.side,
    regime: r.regime || 'settled',
    signalsFired: r.signals || [],
    result: publicGrade(r),
    opening_result: r.opening_result || null,
    locked_result: r.locked_result || publicGrade(r),
    line: pretipGradeLine(r),
    actual: r.actual != null ? Number(r.actual) : null,
    verdict: normalizeVerdict(r.verdict),
  }));
}

// Full graded slate for rolling median calibration and suspicious-edge
// thresholds. Unlike readGradedHistory, this keeps LEAN / AVOID rows and
// the projection / analysis_context needed to recover the raw forecast.
// Uses locked pre-tip grade, line, and projection (PR #43 / #44).
export async function readProjectionCalibrationHistory({ beforeDate = null, limit = 12000 } = {}) {
  if (!logConfigured()) return [];
  const cols = [
    'pick_id', 'date', 'game_id', 'player', 'player_id', 'market', 'side',
    'line', 'latest_line', 'projection', 'opening_projection', 'actual',
    'result', 'locked_result', 'locked_projection', 'locked_line',
    'locked_verdict_side', 'verdict_side', 'analysis_context', 'superseded',
  ].join(',');
  const fallback = [
    'pick_id', 'date', 'game_id', 'player', 'player_id', 'market', 'side',
    'line', 'latest_line', 'projection', 'opening_projection', 'actual',
    'result', 'locked_projection', 'locked_line', 'analysis_context',
  ].join(',');
  const legacy = 'pick_id,date,game_id,player,player_id,market,side,line,latest_line,projection,opening_projection,actual,result';
  let dateFilter = '';
  if (beforeDate) dateFilter = `&date=lt.${encodeURIComponent(beforeDate)}`;
  const readCols = async (select) => {
    const rows = [];
    const page = 1000;
    for (let offset = 0; offset < limit; offset += page) {
      const url = `${BASE}/rest/v1/${TABLE}?select=${select}&result=in.(win,loss,push)${dateFilter}&order=pick_id.asc&limit=${Math.min(page, limit - offset)}&offset=${offset}`;
      const res = await fetch(url, { headers: h() });
      if (!res.ok) return { ok: false, status: res.status, body: await res.text().catch(() => ''), rows: [] };
      const batch = await res.json().catch(() => []);
      if (!Array.isArray(batch)) return { ok: false, status: 500, body: 'bad json', rows: [] };
      rows.push(...batch);
      if (batch.length < page) break;
    }
    return { ok: true, rows };
  };
  let got = await readCols(cols);
  if (!got.ok) got = await readCols(fallback);
  if (!got.ok) got = await readCols(legacy);
  if (!got.ok) return [];
  const overlaid = await overlayPretipReads(got.rows);
  return overlaid.filter((r) => r && r.superseded !== true).map((r) => ({
    ...r,
    result: publicGrade(r),
    locked_result: r.locked_result || publicGrade(r),
    line: pretipGradeLine(r),
    locked_line: r.locked_line != null ? Number(r.locked_line) : pretipGradeLine(r),
    projection: r.locked_projection != null ? Number(r.locked_projection) : (r.projection != null ? Number(r.projection) : null),
    actual: r.actual != null ? Number(r.actual) : null,
  }));
}

// Columns the nightly grader needs. `player` is the name fallback when player_id
// misses the box (readUngraded used to omit it, so that fallback never ran).
const UNGRADED_COLUMNS = 'pick_id,date,game_id,player,player_id,market,side,line,latest_line,verdict,verdict_side,projection,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line,locked_verdict_side,analysis_context';
const UNGRADED_COLUMNS_NO_CONTEXT = 'pick_id,date,game_id,player,player_id,market,side,line,latest_line,verdict,projection,opening_verdict,opening_projection,rescored_at,locked_at,locked_line';
// pick_id is the primary key. Offset pages are not stable without this order:
// PostgREST's default 1000-row cap would skip or repeat rows, and a retry of a
// large slate could leave the same props ungraded.
const UNGRADED_ORDER = 'order=pick_id.asc';

export async function readUngraded(dates) {
  if (!logConfigured()) return [];
  const dateFilter = (dates && dates.length) ? `&date=in.(${dates.map(encodeURIComponent).join(',')})` : '';
  const withCtx = await readAll(`select=${UNGRADED_COLUMNS}&result=is.null${dateFilter}&${UNGRADED_ORDER}`);
  if (withCtx.ok) return overlayPretipReads(withCtx.rows);
  // analysis_context / lock columns may be missing on older schemas; grading still proceeds.
  // player + order stay on the fallback so name matching and page boundaries do too.
  const r = await readAll(`select=${UNGRADED_COLUMNS_NO_CONTEXT}&result=is.null${dateFilter}&${UNGRADED_ORDER}`);
  if (r.ok) return overlayPretipReads(r.rows);
  const legacy = await readAll(`select=pick_id,date,player,player_id,market,side,line&result=is.null${dateFilter}&${UNGRADED_ORDER}`);
  return legacy.ok ? legacy.rows : [];
}

function normalizeGrades(resultOrGrades) {
  if (resultOrGrades && typeof resultOrGrades === 'object') {
    const locked = resultOrGrades.locked_result || resultOrGrades.result || null;
    const opening = resultOrGrades.opening_result != null ? resultOrGrades.opening_result : locked;
    return { result: locked, opening_result: opening, locked_result: locked };
  }
  return { result: resultOrGrades, opening_result: resultOrGrades, locked_result: resultOrGrades };
}

function gradeFields(resultOrGrades, actual, { withDual = true } = {}) {
  const grades = normalizeGrades(resultOrGrades);
  const body = {
    result: grades.result,
    actual: actual != null ? actual : null,
    graded_at: new Date().toISOString(),
  };
  if (withDual) {
    body.opening_result = grades.opening_result;
    body.locked_result = grades.locked_result;
  }
  return body;
}

function pickUrl(pickId) {
  return `${BASE}/rest/v1/${TABLE}?pick_id=eq.${encodeURIComponent(pickId)}`;
}

async function patchPick(pickId, body) {
  return fetch(pickUrl(pickId), {
    method: 'PATCH', headers: { ...h(), Prefer: 'return=minimal' },
    body: JSON.stringify(body),
  });
}

export async function gradeOne(pickId, result, actual) {
  if (!logConfigured()) return false;
  const withDual = await patchPick(pickId, gradeFields(result, actual, { withDual: true }));
  if (withDual.ok) return true;
  const text = await withDual.text().catch(() => '');
  if (!isMissingGradeColumn(withDual.status, text)) return false;
  const res = await patchPick(pickId, gradeFields(result, actual, { withDual: false }));
  return res.ok;
}

// Settle result and postgame role in one PATCH. The same columns as gradeOne
// plus gradeRoleContext. If that write does not land, retry the result columns
// alone so a role-logging miss still cannot block the grade.
async function patchGrade(pickId, resultOrGrades, actual, extra = {}) {
  const dualBody = { ...gradeFields(resultOrGrades, actual, { withDual: true }), ...extra };
  const res = await patchPick(pickId, dualBody);
  if (res.ok) return true;
  const text = await res.text().catch(() => '');
  if (isMissingGradeColumn(res.status, text)) {
    const legacy = await patchPick(pickId, { ...gradeFields(resultOrGrades, actual, { withDual: false }), ...extra });
    if (legacy.ok) return true;
    const legacyText = await legacy.text().catch(() => '');
    return { ok: false, status: legacy.status, text: legacyText };
  }
  return { ok: false, status: res.status, text };
}

export async function gradeSettled(pickId, resultOrGrades, actual, analysisContext, boxPlayer) {
  if (!logConfigured() || !pickId) return false;
  let merged = null;
  try {
    const postgame = postgameRoleFacts(boxPlayer, projMinutesFromContext(analysisContext));
    merged = mergeRolePostgame(analysisContext, postgame);
  } catch (e) {
    console.warn('[nba prop-log] role postgame write error:', (e && e.message) || e);
  }
  if (!merged) {
    try {
      const wrote = await patchGrade(pickId, resultOrGrades, actual);
      return wrote === true;
    } catch (e) {
      console.warn('[nba prop-log] grade write error:', (e && e.message) || e);
      return false;
    }
  }
  try {
    const wrote = await patchGrade(pickId, resultOrGrades, actual, { analysis_context: merged });
    if (wrote === true) return true;
    if (wrote && !isMissingContextColumn(wrote.status, wrote.text) && !isMissingGradeColumn(wrote.status, wrote.text)) {
      console.warn('[nba prop-log] role postgame write failed:', wrote.status, wrote.text);
    }
    const retry = await patchGrade(pickId, resultOrGrades, actual);
    return retry === true;
  } catch (e) {
    console.warn('[nba prop-log] role postgame write error:', (e && e.message) || e);
    try {
      const retry = await patchGrade(pickId, resultOrGrades, actual);
      return retry === true;
    } catch (e2) {
      console.warn('[nba prop-log] grade write error:', (e2 && e2.message) || e2);
      return false;
    }
  }
}

// Best-effort postgame role write. Never throws: a logging miss must not
// undo or block the result grade. Pregame snapshot is preserved.
export async function gradeRoleContext(pickId, analysisContext, boxPlayer) {
  if (!logConfigured() || !pickId) return false;
  try {
    let ctx = analysisContext;
    if (ctx === undefined) {
      const res = await fetch(`${BASE}/rest/v1/${TABLE}?select=analysis_context&pick_id=eq.${encodeURIComponent(pickId)}`, { headers: h() });
      if (!res.ok) return false;
      const rows = await res.json().catch(() => []);
      ctx = Array.isArray(rows) && rows[0] ? rows[0].analysis_context : null;
    }
    const postgame = postgameRoleFacts(boxPlayer, projMinutesFromContext(ctx));
    const merged = mergeRolePostgame(ctx, postgame);
    const patch = await patchPick(pickId, { analysis_context: merged });
    if (!patch.ok) {
      const body = await patch.text().catch(() => '');
      if (!isMissingContextColumn(patch.status, body)) {
        console.warn('[nba prop-log] role postgame write failed:', patch.status, body);
      }
      return false;
    }
    return true;
  } catch (e) {
    console.warn('[nba prop-log] role postgame write error:', (e && e.message) || e);
    return false;
  }
}

// settled stat for a market from a box-score player row
export function actualForMarket(market, bp) {
  if (!bp) return null;
  const s = (...ks) => ks.reduce((a, k) => a + (bp[k] || 0), 0);
  switch (market) {
    case 'points': return bp.pts;
    case 'rebounds': return bp.reb;
    case 'assists': return bp.ast;
    case 'threes': return bp.fg3m;
    case 'pra': return s('pts', 'reb', 'ast');
    case 'pts_rebs': return s('pts', 'reb');
    case 'pts_asts': return s('pts', 'ast');
    case 'rebs_asts': return s('reb', 'ast');
    default: return null;
  }
}
export function gradeSide(side, actual, line) {
  if (actual == null || line == null) return null;
  if (actual === line) return 'push';
  const over = actual > line;
  return (side === 'over') === over ? 'win' : 'loss';
}

// Opening capture: `line` and `side` are never rewritten after first insert.
// Each pick_id is one logged side of a prop. Grade that side. verdict_side can
// differ on AVOID rows ("Avoid Under") and must not flip the grade.
export function openingGradeLine(row) {
  return row && row.line != null ? Number(row.line) : null;
}

export function openingGradeSide(row) {
  return normalizeSide(row && row.side);
}

export function lockedGradeSide(row) {
  return openingGradeSide(row);
}

export function gradeOpening(row, actual) {
  return gradeSide(openingGradeSide(row), actual, openingGradeLine(row));
}

export function gradeLocked(row, actual) {
  return gradeSide(lockedGradeSide(row), actual, pretipGradeLine(row));
}

// Nightly grader payload. `result` stays the public alias of the locked grade.
export function gradeLoggedPick(row, actual) {
  const opening_result = gradeOpening(row, actual);
  const locked_result = gradeLocked(row, actual);
  return {
    opening_result,
    locked_result,
    result: locked_result,
  };
}

export function voidLoggedPick() {
  return { opening_result: 'void', locked_result: 'void', result: 'void' };
}

// Public / default record: locked pre-tip grade. Fall back to `result` for
// rows graded before the dual-grade columns existed.
export function publicGrade(row) {
  if (!row) return null;
  const locked = String(row.locked_result == null ? '' : row.locked_result).trim().toLowerCase();
  if (locked) return locked;
  const res = String(row.result == null ? '' : row.result).trim().toLowerCase();
  return res || null;
}

export function openingGrade(row) {
  if (!row) return null;
  const opening = String(row.opening_result == null ? '' : row.opening_result).trim().toLowerCase();
  if (opening) return opening;
  // Before the dual-grade backfill, recompute from the stored opening line.
  if (row.actual != null && row.result && row.result !== 'void') {
    return gradeOpening(row, Number(row.actual));
  }
  if (row.result === 'void') return 'void';
  return null;
}

export function withPublicGrade(row) {
  if (!row) return row;
  return {
    ...row,
    result: publicGrade(row),
    locked_result: row.locked_result != null ? row.locked_result : publicGrade(row),
  };
}

// ---------- results wrap-up reads (api/cron/post-nba-results.js) ----------
// Unlike the calibration readers above, these report failures instead of
// returning [] so the wrap-up never mistakes a read error for "no picks".
// Pages through PostgREST's row cap.
async function readAll(query) {
  if (!logConfigured()) return { ok: false, rows: [], error: 'prop log not configured' };
  const rows = [];
  const page = 1000;
  for (let offset = 0; offset < 50000; offset += page) {
    let res;
    try {
      res = await fetch(`${BASE}/rest/v1/${TABLE}?${query}&limit=${page}&offset=${offset}`, { headers: h() });
    } catch (e) {
      return { ok: false, rows: [], error: String((e && e.message) || e) };
    }
    if (!res.ok) return { ok: false, rows: [], error: `prop-log read ${res.status}` };
    const batch = (await res.json().catch(() => null));
    if (!Array.isArray(batch)) return { ok: false, rows: [], error: 'prop-log read bad json' };
    rows.push(...batch);
    if (batch.length < page) break;
  }
  return { ok: true, rows };
}

async function readHistoryForPicks(pickIds) {
  const ids = (pickIds || []).filter(Boolean);
  if (!ids.length || !logConfigured()) return {};
  const byPick = {};
  const chunkSize = 40;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const inList = chunk.map((x) => '"' + String(x).replace(/"/g, '') + '"').join(',');
    try {
      const res = await supabaseFetch(`${BASE}/rest/v1/${HISTORY_TABLE}?select=pick_id,captured_at,verdict,verdict_side,projection,line,latest_line&pick_id=in.(${encodeURIComponent(inList)})&order=captured_at.asc`, { headers: h() });
      if (!res.ok) return byPick;
      const rows = await res.json().catch(() => []);
      for (const r of rows || []) {
        if (!r || !r.pick_id) continue;
        (byPick[r.pick_id] = byPick[r.pick_id] || []).push(r);
      }
    } catch (_) {
      return byPick;
    }
  }
  return byPick;
}

// Overlay the last pre-tip verdict / projection / line onto rows whose live
// fields were rewritten after tip. Safe no-op when nothing was rescored.
export async function overlayPretipReads(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;
  const needs = list.filter((r) => r && (r.locked_at || r.rescored_at));
  if (!needs.length) return list;
  const dates = [...new Set(needs.map((r) => r.date).filter(Boolean))];
  const byDate = await loadSchedulesForDates(dates);
  const scheduleById = {};
  for (const date of Object.keys(byDate)) Object.assign(scheduleById, indexSchedule(byDate[date]));
  const postTipIds = [];
  for (const r of needs) {
    if (r.locked_at) continue;
    const game = gameForPick(r, scheduleById);
    const tipAt = tipAtForGame(game);
    if (rowAlreadyPostTip(r, tipAt)) postTipIds.push(r.pick_id);
  }
  const history = postTipIds.length ? await readHistoryForPicks(postTipIds) : {};
  return list.map((r) => {
    if (!r) return r;
    const game = gameForPick(r, scheduleById);
    const tipAt = tipAtForGame(game);
    return applyPretipRead(r, { historyRows: history[r.pick_id] || [], tipAt });
  });
}

export function pretipGradeLine(row) {
  if (!row) return null;
  if (row.locked_line != null) return Number(row.locked_line);
  if (row.latest_line != null) return Number(row.latest_line);
  return row.line != null ? Number(row.line) : null;
}

// Every logged row for one slate date (graded or not).
export async function readRowsForDate(date) {
  const q = (cols) => `select=${cols}&date=eq.${encodeURIComponent(date)}&order=pick_id.asc`;
  const base = 'pick_id,date,game_id,player,player_id,market,side,line,latest_line,projection,logged_at,result,opening_result,locked_result,actual,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line,locked_verdict_side';
  const r = await readAll(q(base + ',verdict,verdict_side'));
  if (r.ok) return { ...r, verdictAvailable: true, rows: (await overlayPretipReads(r.rows)).map(withPublicGrade) };
  if (!r.ok && /prop-log read (400|404)/.test(r.error || '')) {
    const noDual = await readAll(q('pick_id,date,game_id,player,player_id,market,side,line,latest_line,projection,logged_at,result,actual,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line,locked_verdict_side,verdict,verdict_side'));
    if (noDual.ok) return { ...noDual, verdictAvailable: true, rows: (await overlayPretipReads(noDual.rows)).map(withPublicGrade) };
  }
  if (!r.ok && /prop-log read (400|404)/.test(r.error || '')) {
    const noLock = await readAll(q('pick_id,date,game_id,player,player_id,market,side,line,latest_line,projection,logged_at,result,actual,opening_verdict,opening_projection,rescored_at,verdict,verdict_side'));
    if (noLock.ok) return { ...noLock, verdictAvailable: true, rows: (await overlayPretipReads(noLock.rows)).map(withPublicGrade) };
  }
  if (!r.ok && /prop-log read (400|404)/.test(r.error || '')) {
    const noSide = await readAll(q('pick_id,date,player,player_id,market,side,line,projection,logged_at,result,actual,verdict'));
    if (noSide.ok) return { ...noSide, verdictAvailable: true, rows: noSide.rows.map((x) => withPublicGrade({ ...x, verdict_side: x.verdict_side || null })) };
  }
  // Before the verdict migration is applied, read the legacy columns instead.
  if (!r.ok && /prop-log read (400|404)/.test(r.error || '')) {
    const legacy = await readAll(q('pick_id,date,player,player_id,market,side,line,projection,logged_at,result,actual'));
    if (legacy.ok) return { ...legacy, verdictAvailable: false, rows: legacy.rows.map((x) => withPublicGrade({ ...x, verdict: null })) };
  }
  return { ...r, verdictAvailable: r.ok ? true : undefined };
}

// Win/loss/push record split by stored verdict, for audit reporting.
// Rows logged before verdict logging (verdict null) land in UNKNOWN.
export function tallyByVerdict(rows) {
  const out = {};
  for (const v of [...VERDICTS, 'UNKNOWN']) out[v] = { wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0, total: 0 };
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const t = out[normalizeVerdict(r.verdict) || 'UNKNOWN'];
    t.total++;
    const res = String(publicGrade(r) || '').trim().toLowerCase();
    if (res === 'win') t.wins++;
    else if (res === 'loss') t.losses++;
    else if (res === 'push') t.pushes++;
    else if (res === 'void') t.voids++;
    else t.pending++;
  }
  for (const v of Object.keys(out)) {
    const t = out[v];
    t.record = t.pushes > 0 ? `${t.wins}-${t.losses}-${t.pushes}` : `${t.wins}-${t.losses}`;
  }
  return out;
}

// Audit split using the opening grade and opening verdict. Does not replace
// the public locked-grade tally.
export function tallyByOpeningVerdict(rows) {
  const out = {};
  for (const v of [...VERDICTS, 'UNKNOWN']) out[v] = { wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0, total: 0 };
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const t = out[normalizeVerdict(r.opening_verdict != null ? r.opening_verdict : r.verdict) || 'UNKNOWN'];
    t.total++;
    const res = String(openingGrade(r) || '').trim().toLowerCase();
    if (res === 'win') t.wins++;
    else if (res === 'loss') t.losses++;
    else if (res === 'push') t.pushes++;
    else if (res === 'void') t.voids++;
    else t.pending++;
  }
  for (const v of Object.keys(out)) {
    const t = out[v];
    t.record = t.pushes > 0 ? `${t.wins}-${t.losses}-${t.pushes}` : `${t.wins}-${t.losses}`;
  }
  return out;
}

// Settled rows (win/loss/push/void) on or before a date, for the rolling record.
export async function readSettledThrough(date) {
  const settled = 'result=in.(win,loss,push,void)';
  const full = await readAll(`select=pick_id,date,game_id,result,opening_result,locked_result,verdict,verdict_side,line,latest_line,projection,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line,locked_verdict_side&${settled}&date=lte.${encodeURIComponent(date)}&order=pick_id.asc`);
  if (full.ok) return { ...full, rows: (await overlayPretipReads(full.rows)).map(withPublicGrade) };
  const noDual = await readAll(`select=pick_id,date,game_id,result,verdict,line,latest_line,projection,opening_verdict,opening_projection,rescored_at,locked_at,locked_verdict,locked_projection,locked_line&${settled}&date=lte.${encodeURIComponent(date)}&order=pick_id.asc`);
  if (noDual.ok) return { ...noDual, rows: (await overlayPretipReads(noDual.rows)).map(withPublicGrade) };
  const noLock = await readAll(`select=pick_id,date,game_id,result,verdict,line,latest_line,projection,opening_verdict,opening_projection,rescored_at&${settled}&date=lte.${encodeURIComponent(date)}&order=pick_id.asc`);
  if (noLock.ok) return { ...noLock, rows: (await overlayPretipReads(noLock.rows)).map(withPublicGrade) };
  if (!/prop-log read (400|404)/.test(full.error || '')) return full;
  return readAll(`select=date,result&${settled}&date=lte.${encodeURIComponent(date)}&order=pick_id.asc`);
}

// Split graded rows by the stored context columns so later audits can see
// which archetypes, injury spots, usage shifts, or verdict reasons miss.
export function groupGradedByContext(rows) {
  const keys = ['archetype', 'archetype_key', 'injury_status', 'usage_funnel', 'teammate_out_risk', 'verdict_reason', 'market'];
  const out = {};
  for (const k of keys) out[k] = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const res = String(publicGrade(r) || '').trim().toLowerCase();
    for (const k of keys) {
      const label = r[k] == null || r[k] === '' ? 'UNKNOWN' : String(r[k]);
      const t = out[k][label] || (out[k][label] = { wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0, total: 0 });
      t.total++;
      if (res === 'win') t.wins++;
      else if (res === 'loss') t.losses++;
      else if (res === 'push') t.pushes++;
      else if (res === 'void') t.voids++;
      else t.pending++;
    }
  }
  return out;
}

export default { logConfigured, logPicks, refreshLoggedPicks, readGradedHistory, readProjectionCalibrationHistory, readUngraded, gradeOne, gradeSettled, gradeRoleContext, actualForMarket, gradeSide, readRowsForDate, readSettledThrough, tallyByVerdict, tallyByOpeningVerdict, normalizeVerdict, normalizeSide, isBetLogRow, slateLogPicks, toLogRow, deriveSignals, usageShiftOf, analysisContextOf, rolePregameOf, groupGradedByContext, materialChangeReasons, teammatesOutKey, LINE_MOVE_POINTS, overlayPretipReads, pretipGradeLine, openingGradeLine, openingGradeSide, lockedGradeSide, gradeOpening, gradeLocked, gradeLoggedPick, voidLoggedPick, publicGrade, openingGrade, withPublicGrade, pickHasShadowMinutes, shadowFieldsOf, shadowFieldsDiffer, shadowPatchFromPick };
