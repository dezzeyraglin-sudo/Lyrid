// api/_lib/nba/shadowMinutesModel.js
//
// Shadow-mode NBA minutes model. Live projectMinutes(), projections, and
// TAKE / LEAN / AVOID stay unchanged. This module writes a minutes
// distribution and minutes × per-minute-rate stat forecasts beside each prop.
//
// Build order:
//   1. Baseline — last-5 / last-10 weighted, median-robust, starter vs bench
//   2. Rotation — teammate absences, replacement starters, team patterns,
//      shrunk toward the baseline when the sample is small
//   3. Game script — minutes quantiles from the pregame spread / blowout risk
//   4. Validation lives in scripts/nba-shadow-minutes-backtest.mjs
//
// Features may use only information available at prediction time. Actual
// minutes, final margin, and closing lines are outcomes, never inputs.

import { priorGameLog } from './roleLog.js';
import { marketStat } from './marketRelativeEval.js';
import { sameNbaTeam, normalizeNbaTeam } from './teamAbbr.js';
import { posGroup } from './usageFunnel.js';
import { isSnapshotUnavailable } from './injurySnapshot.js';

export const SHADOW_MINUTES_VERSION = '2026-12-31.minutes.1';
export const SHADOW_MARKETS = ['points', 'rebounds', 'assists', 'pra', 'pts_rebs', 'pts_asts', 'rebs_asts'];

const MIN_FLOOR = 0;
const MIN_CAP = 42;
const PATTERN_K = 8;
const ROTATION_MPG = 12;

const asNum = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const round2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const round3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

export function mean(vals) {
  const xs = (vals || []).filter((v) => Number.isFinite(Number(v))).map(Number);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

export function median(vals) {
  const xs = (vals || []).filter((v) => Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function stdev(vals) {
  const xs = (vals || []).filter((v) => Number.isFinite(Number(v))).map(Number);
  if (xs.length < 2) return null;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

function quantile(vals, q) {
  const xs = (vals || []).filter((v) => Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (!xs.length) return null;
  if (xs.length === 1) return xs[0];
  const pos = clamp(q, 0, 1) * (xs.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return xs[lo];
  return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo);
}

// Standard normal CDF, Abramowitz-Stegun 7.1.26.
function normCdf(z) {
  const x = Number(z);
  if (!Number.isFinite(x)) return null;
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-0.5 * x * x);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x >= 0 ? 1 - p : p;
}

export function playedPriorGames(gameLog, opts = {}) {
  return priorGameLog(gameLog, opts)
    .filter((g) => g && asNum(g.min) != null && Number(g.min) > 0)
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

export function lastNMinutes(games, n) {
  return (games || []).slice(0, n).map((g) => Number(g.min)).filter((v) => Number.isFinite(v));
}

export function roleFromInputs({ confirmedStarter = null, gsRatio = null, estimatedRole = null } = {}) {
  if (confirmedStarter === true) return { role: 'starter', source: 'confirmed_lineup' };
  if (confirmedStarter === false) return { role: 'bench', source: 'confirmed_lineup' };
  if (estimatedRole === 'starter' || estimatedRole === 'bench' || estimatedRole === 'mixed') {
    return { role: estimatedRole, source: 'season_gs_ratio' };
  }
  const r = asNum(gsRatio);
  if (r == null) return { role: null, source: null };
  if (r >= 0.7) return { role: 'starter', source: 'season_gs_ratio' };
  if (r <= 0.3) return { role: 'bench', source: 'season_gs_ratio' };
  return { role: 'mixed', source: 'season_gs_ratio' };
}

function roleMinutes(games, role) {
  if (role !== 'starter' && role !== 'bench') return null;
  const wantStart = role === 'starter';
  const mins = (games || [])
    .filter((g) => g && g.starter === wantStart && asNum(g.min) > 0)
    .slice(0, 10)
    .map((g) => Number(g.min));
  return mins.length >= 3 ? mean(mins) : null;
}

// Recency-weighted last-5 / last-10, pulled toward the last-10 median so one
// outlier night cannot dominate. Then blend toward starter-game or bench-game
// minutes when the current role is known.
export function minutesBaseline({
  gameLog = [],
  tipoff = null,
  slateDate = null,
  gameId = null,
  confirmedStarter = null,
  gsRatio = null,
  estimatedRole = null,
} = {}) {
  const prior = playedPriorGames(gameLog, { tipoff, slateDate }).filter((g) => {
    if (gameId && String(g.eventId || g.gameId || '') === String(gameId)) return false;
    return true;
  });
  const mins = prior.map((g) => Number(g.min));
  if (!mins.length) return { ok: false, reason: 'no recent minutes', prior };
  const l5 = mean(lastNMinutes(prior, 5));
  const l10 = mean(lastNMinutes(prior, 10));
  const l10Median = median(lastNMinutes(prior, 10));
  const recency = mins.length >= 5 && l5 != null && l10 != null
    ? 0.55 * l5 + 0.45 * l10
    : (l10 ?? l5);
  const robust = recency != null && l10Median != null
    ? 0.70 * recency + 0.30 * l10Median
    : recency;
  const roleInfo = roleFromInputs({ confirmedStarter, gsRatio, estimatedRole });
  const roleMean = roleMinutes(prior, roleInfo.role);
  let baseline = robust;
  let roleAdj = 0;
  if (roleMean != null && robust != null) {
    const weight = roleInfo.source === 'confirmed_lineup' ? 0.45 : 0.25;
    baseline = (1 - weight) * robust + weight * roleMean;
    roleAdj = baseline - robust;
  } else if (roleInfo.role === 'bench' && robust != null && robust >= 28) {
    // Season role says bench, but recent minutes look like a starter. Trust recent.
    roleAdj = 0;
  } else if (roleInfo.role === 'starter' && robust != null && robust <= 20) {
    roleAdj = 0;
  }
  const recentSd = stdev(lastNMinutes(prior, 10)) ?? 4.5;
  return {
    ok: true,
    prior,
    games: prior.length,
    minL5: round1(l5),
    minL10: round1(l10),
    minL10Median: round1(l10Median),
    recency: round1(recency),
    robust: round1(robust),
    role: roleInfo.role,
    roleSource: roleInfo.source,
    roleMean: round1(roleMean),
    roleAdj: round1(roleAdj),
    baseline: round1(clamp(baseline, MIN_FLOOR, MIN_CAP)),
    sd: round2(recentSd),
    lastGameDate: prior[0] && prior[0].date ? prior[0].date : null,
  };
}

function teammateBaseline(t) {
  const direct = asNum(t && (t.baselineMin ?? t.mpg ?? t.minL10 ?? t.seasonMpg));
  return direct;
}

function isRotationTeammate(t) {
  const mpg = teammateBaseline(t);
  if (mpg != null) return mpg >= ROTATION_MPG;
  return t && t.unavailable === true;
}

// How this player's minutes moved in prior team games when the same teammates
// were absent. Only games strictly before `beforeDate` / `tipoff` are used.
export function teamAbsencePattern({
  playerId,
  absentIds = [],
  teamGames = [],
  beforeDate = null,
  tipoff = null,
  playerBaseline = null,
} = {}) {
  const self = playerId != null ? String(playerId) : null;
  const absent = new Set((absentIds || []).map(String).filter((id) => id && id !== self));
  if (!self || !absent.size) return { n: 0, delta: null, shrunk: 0 };
  const tip = tipoff ? Date.parse(tipoff) : NaN;
  const day = beforeDate ? String(beforeDate).slice(0, 10) : null;
  const deltas = [];
  for (const g of teamGames || []) {
    if (!g) continue;
    const t = Date.parse(g.date);
    if (!Number.isNaN(tip) && !Number.isNaN(t) && !(t < tip)) continue;
    if (day && g.date && String(g.date).slice(0, 10) >= day) continue;
    const players = g.players || [];
    const selfRow = players.find((p) => String(p.id) === self);
    if (!selfRow || !(asNum(selfRow.min) > 0)) continue;
    const played = new Set(players.filter((p) => asNum(p.min) > 0).map((p) => String(p.id)));
    const missed = [...absent].filter((id) => !played.has(id));
    if (missed.length !== absent.size) continue;
    const base = asNum(playerBaseline);
    if (base == null) continue;
    deltas.push(Number(selfRow.min) - base);
  }
  if (!deltas.length) return { n: 0, delta: null, shrunk: 0 };
  const delta = mean(deltas);
  const n = deltas.length;
  const shrunk = delta * (n / (n + PATTERN_K));
  return { n, delta: round2(delta), shrunk: round2(shrunk) };
}

export function rotationAdjustment({
  playerId = null,
  pos = null,
  baseline = null,
  role = null,
  confirmedStarter = null,
  teammates = [],
  teamGames = [],
  slateDate = null,
  tipoff = null,
} = {}) {
  const self = playerId != null ? String(playerId) : null;
  const out = (teammates || []).filter((t) => t && t.unavailable && String(t.id) !== self && isRotationTeammate(t));
  const absentIds = out.map((t) => String(t.id));
  const vacated = out.reduce((s, t) => s + (teammateBaseline(t) || 0), 0);
  const available = (teammates || []).filter((t) => t && !t.unavailable && String(t.id) !== self);
  const selfPos = posGroup(pos);
  let share = 0;
  if (vacated > 0) {
    const weights = available.map((t) => {
      const same = selfPos && posGroup(t.pos) === selfPos;
      const mpg = teammateBaseline(t) || 16;
      return { id: String(t.id), w: (same ? 0.55 : 0.20) * Math.max(8, mpg) };
    });
    const selfSame = out.some((t) => selfPos && posGroup(t.pos) === selfPos);
    const selfW = (selfSame ? 0.55 : 0.20) * Math.max(8, baseline || 16);
    const denom = weights.reduce((s, x) => s + x.w, 0) + selfW;
    share = denom > 0 ? (selfW / denom) * vacated * 0.85 : 0;
  }
  share = clamp(share, 0, 4);

  const usualStartersOut = out.filter((t) => (asNum(t.gsRatio) != null && t.gsRatio >= 0.6) || (teammateBaseline(t) || 0) >= 28);
  let replacement = 0;
  const fillingIn = confirmedStarter === true || role === 'starter';
  if (fillingIn && usualStartersOut.length && (baseline == null || baseline < 30)) {
    replacement = Math.min(2.5, 1.0 * usualStartersOut.length);
  }

  const pattern = teamAbsencePattern({
    playerId: self,
    absentIds,
    teamGames,
    beforeDate: slateDate,
    tipoff,
    playerBaseline: baseline,
  });

  // Heuristic redistribution is the prior. Observed team pattern replaces it
  // as games accumulate, with n/(n+8) shrinkage so a 1-game sample cannot swing
  // the projection.
  const heuristic = share + replacement;
  const n = pattern.n;
  const w = n / (n + PATTERN_K);
  const blended = n > 0 && pattern.shrunk != null
    ? (1 - w) * heuristic + w * pattern.shrunk
    : heuristic * 0.35; // no team history: shrink the heuristic toward zero
  // Teammate absences did not reliably raise minutes in the graded window, so
  // the bump stays small unless a repeated team pattern supports it.
  // Two or more absences get an extra shrink: last-10 was already closer than
  // a large redistribution on those games.
  const multi = out.length >= 2 ? 0.45 : 1;
  const adj = clamp(blended * multi, -3, out.length >= 2 ? 1.5 : 3.5);
  return {
    teammatesOut: out.length,
    absentIds,
    vacated: round1(vacated),
    share: round2(share),
    replacement: round2(replacement),
    heuristic: round2(heuristic),
    patternN: n,
    patternDelta: pattern.delta,
    patternShrunk: pattern.shrunk,
    adj: round2(adj),
  };
}

export function blowoutProbability(spread) {
  const s = asNum(spread);
  if (s == null) return { absSpread: null, expectedMargin: null, blowoutProb: 0, source: null };
  // Team-perspective spread: negative means this team is favored.
  // Expected margin ≈ -spread. NBA game margin sd is about 12.
  const expectedMargin = -s;
  const sd = 12;
  const pFavBlow = 1 - (normCdf((19.5 - expectedMargin) / sd) ?? 0.5);
  const pDogBlow = normCdf((-19.5 - expectedMargin) / sd) ?? 0;
  const blowoutProb = clamp((pFavBlow || 0) + (pDogBlow || 0), 0, 0.85);
  return {
    absSpread: round1(Math.abs(s)),
    expectedMargin: round1(expectedMargin),
    blowoutProb: round3(blowoutProb),
    source: 'pregame_spread',
  };
}

function scriptMinutes(closeMin, role, baseline) {
  const m = closeMin;
  const bench = role === 'bench' || (baseline != null && baseline < 18);
  const starter = role === 'starter' || (baseline != null && baseline >= 28);
  if (bench) return clamp(m + 1.8, MIN_FLOOR, MIN_CAP); // garbage time, not a cut
  if (starter) return clamp(m - 5.4, MIN_FLOOR, MIN_CAP);
  return clamp(m - 2.6, MIN_FLOOR, MIN_CAP);
}

export function gameScriptDistribution({
  closeMinutes,
  sd = 4.5,
  spread = null,
  role = null,
  baseline = null,
  recentMinutes = [],
} = {}) {
  const close = asNum(closeMinutes);
  if (close == null) return { ok: false, reason: 'no close-game minutes' };
  const risk = blowoutProbability(spread);
  const p = risk.blowoutProb || 0;
  const blow = scriptMinutes(close, role, baseline);
  const expected = (1 - p) * close + p * blow;
  const spreadSd = (sd || 4.5) * (1 + 0.35 * p);
  const residuals = (recentMinutes || []).map((m) => Number(m) - (baseline ?? close)).filter((v) => Number.isFinite(v));
  const qShift = expected - (baseline ?? close);
  const fromResid = (q, z) => {
    if (residuals.length >= 5) {
      const raw = quantile(residuals, q);
      return expected + (raw - (mean(residuals) || 0)) * (spreadSd / Math.max(sd || 4.5, 1));
    }
    return expected + z * spreadSd;
  };
  const q = {
    p10: round1(clamp(fromResid(0.10, -1.2816), MIN_FLOOR, MIN_CAP)),
    p25: round1(clamp(fromResid(0.25, -0.6745), MIN_FLOOR, MIN_CAP)),
    p50: round1(clamp(fromResid(0.50, 0), MIN_FLOOR, MIN_CAP)),
    p75: round1(clamp(fromResid(0.75, 0.6745), MIN_FLOOR, MIN_CAP)),
    p90: round1(clamp(fromResid(0.90, 1.2816), MIN_FLOOR, MIN_CAP)),
  };
  return {
    ok: true,
    closeMinutes: round1(close),
    blowoutMinutes: round1(blow),
    expected: round1(clamp(expected, MIN_FLOOR, MIN_CAP)),
    sd: round2(spreadSd),
    quantiles: q,
    ...risk,
  };
}

export function perMinuteRate(gameLog, market, opts = {}) {
  const prior = playedPriorGames(gameLog, opts).filter((g) => {
    if (opts.gameId && String(g.eventId || g.gameId || '') === String(opts.gameId)) return false;
    return true;
  }).slice(0, 10);
  let mins = 0;
  let stats = 0;
  let n = 0;
  for (const g of prior) {
    const m = asNum(g.min);
    const v = marketStat(g, market);
    if (m == null || m <= 0 || v == null) continue;
    mins += m;
    stats += v;
    n += 1;
  }
  if (n < 3 || mins <= 0) return { rate: null, games: n, minutes: mins };
  return { rate: stats / mins, games: n, minutes: round1(mins) };
}

export function shadowStatProjection(minutes, rate) {
  const m = asNum(minutes);
  const r = asNum(rate);
  if (m == null || r == null) return null;
  return round2(m * r);
}

export function projectShadowMinutes(ctx = {}) {
  const capturedAt = ctx.capturedAt || new Date().toISOString();
  const base = minutesBaseline(ctx);
  if (!base.ok) {
    return {
      ok: false,
      shadow: true,
      version: SHADOW_MINUTES_VERSION,
      reason: base.reason,
      capturedAt,
    };
  }
  const rotation = rotationAdjustment({
    playerId: ctx.playerId,
    pos: ctx.pos,
    baseline: base.baseline,
    role: base.role,
    confirmedStarter: ctx.confirmedStarter,
    teammates: ctx.teammates || [],
    teamGames: ctx.teamGames || [],
    slateDate: ctx.slateDate,
    tipoff: ctx.tipoff,
  });
  const closeMinutes = clamp((base.baseline || 0) + (rotation.adj || 0), MIN_FLOOR, MIN_CAP);
  const script = gameScriptDistribution({
    closeMinutes,
    sd: base.sd,
    spread: ctx.spread,
    role: base.role,
    baseline: base.baseline,
    recentMinutes: lastNMinutes(base.prior, 10),
  });
  const minutes = script.ok ? script.expected : closeMinutes;
  const rates = {};
  const stats = {};
  for (const market of SHADOW_MARKETS) {
    const r = perMinuteRate(ctx.gameLog, market, {
      tipoff: ctx.tipoff,
      slateDate: ctx.slateDate,
      gameId: ctx.gameId,
    });
    rates[market] = r.rate != null ? round3(r.rate) : null;
    stats[market] = shadowStatProjection(minutes, r.rate);
  }
  const inputs = {
    capturedAt,
    spread: asNum(ctx.spread),
    spreadCapturedAt: ctx.spreadCapturedAt || capturedAt,
    spreadSource: ctx.spreadSource || (ctx.spread != null ? 'espn_scoreboard' : null),
    confirmedStarter: ctx.confirmedStarter === true || ctx.confirmedStarter === false ? ctx.confirmedStarter : null,
    confirmedSource: ctx.confirmedStarter === true || ctx.confirmedStarter === false
      ? (ctx.confirmedSource || 'espn_lineup')
      : null,
    lineupCapturedAt: ctx.lineupCapturedAt || null,
    injuryCapturedAt: ctx.injuryCapturedAt || null,
    injurySnapshotId: ctx.injurySnapshotId || null,
    designation: ctx.designation || null,
    gsRatio: asNum(ctx.gsRatio),
    role: base.role,
    roleSource: base.roleSource,
    minL5: base.minL5,
    minL10: base.minL10,
    minL10Median: base.minL10Median,
    games: base.games,
    lastGameDate: base.lastGameDate,
    teammatesOut: rotation.teammatesOut,
    absentIds: rotation.absentIds,
  };
  return {
    ok: true,
    shadow: true,
    version: SHADOW_MINUTES_VERSION,
    capturedAt,
    projMinutes: round1(minutes),
    closeMinutes: round1(closeMinutes),
    baseline: base.baseline,
    last10: base.minL10,
    quantiles: script.quantiles || null,
    sd: script.sd || base.sd,
    blowoutProb: script.blowoutProb ?? 0,
    absSpread: script.absSpread,
    baselineDetail: {
      recency: base.recency,
      robust: base.robust,
      roleAdj: base.roleAdj,
      roleMean: base.roleMean,
      sd: base.sd,
    },
    rotation,
    gameScript: {
      closeMinutes: script.closeMinutes,
      blowoutMinutes: script.blowoutMinutes,
      expected: script.expected,
      blowoutProb: script.blowoutProb,
      absSpread: script.absSpread,
      expectedMargin: script.expectedMargin,
    },
    rates,
    stats,
    inputs,
  };
}

function mpgFromLog(gameLog, opts) {
  const prior = playedPriorGames(gameLog, opts);
  return mean(lastNMinutes(prior, 10));
}

export function teammatesForShadow({
  player,
  merged = [],
  snapshot = null,
  rosterIndex = null,
} = {}) {
  const team = player && (player.currentTeam || player.team);
  const self = player && player.id != null ? String(player.id) : null;
  const byId = {};
  const opts = { tipoff: player && player.tipoff, slateDate: player && player.date };
  for (const m of merged || []) {
    if (!m || m.id == null) continue;
    if (team && m.currentTeam && !sameNbaTeam(m.currentTeam, team)) continue;
    byId[String(m.id)] = {
      id: String(m.id),
      name: m.name || null,
      pos: m.pos || null,
      team: m.currentTeam || team || null,
      unavailable: false,
      mpg: mpgFromLog(m.gameLog, opts) ?? asNum(m.seasonMpg),
      baselineMin: mpgFromLog(m.gameLog, opts) ?? asNum(m.seasonMpg),
      gsRatio: m.rolePregame && m.rolePregame.history ? m.rolePregame.history.gsRatio : null,
    };
  }
  if (rosterIndex && rosterIndex.byId) {
    for (const id of Object.keys(rosterIndex.byId)) {
      const p = rosterIndex.byId[id];
      if (!p || (team && !sameNbaTeam(p.team, team))) continue;
      if (!byId[String(id)]) {
        byId[String(id)] = {
          id: String(id),
          name: p.name || null,
          pos: p.pos || null,
          team: p.team || team || null,
          unavailable: false,
          mpg: null,
          baselineMin: null,
          gsRatio: null,
        };
      }
    }
  }
  for (const p of (snapshot && snapshot.players) || []) {
    if (!p || p.id == null) continue;
    if (team && !sameNbaTeam(p.team, team)) continue;
    const id = String(p.id);
    if (self && id === self) continue;
    const unavailable = p.unavailable === true || isSnapshotUnavailable(p.status, p.available);
    const prev = byId[id] || {
      id,
      name: p.name || null,
      pos: p.pos || null,
      team: p.team || team || null,
      mpg: null,
      baselineMin: null,
      gsRatio: null,
    };
    byId[id] = { ...prev, unavailable, status: p.status || (unavailable ? 'Out' : 'Available') };
  }
  if (self && byId[self]) byId[self].unavailable = false;
  return Object.values(byId);
}

export function compactMinutesShadow(pred, { market = null } = {}) {
  if (!pred || !pred.ok) {
    return pred ? { shadow: true, ok: false, reason: pred.reason || null, version: pred.version || SHADOW_MINUTES_VERSION } : null;
  }
  return {
    shadow: true,
    ok: true,
    version: pred.version,
    capturedAt: pred.capturedAt,
    projMinutes: pred.projMinutes,
    closeMinutes: pred.closeMinutes,
    baseline: pred.baseline,
    last10: pred.last10,
    quantiles: pred.quantiles,
    blowoutProb: pred.blowoutProb,
    absSpread: pred.absSpread,
    rotationAdj: pred.rotation ? pred.rotation.adj : null,
    teammatesOut: pred.rotation ? pred.rotation.teammatesOut : null,
    rate: market && pred.rates ? pred.rates[market] ?? null : null,
    projection: market && pred.stats ? pred.stats[market] ?? null : null,
    stats: pred.stats || null,
    inputs: pred.inputs || null,
  };
}

export function attachShadowMinutesToSlate(merged, {
  snapshot = null,
  confirmedStarters = null,
  rosterIndex = null,
  capturedAt = null,
  teamGamesByTeam = null,
} = {}) {
  const stamp = capturedAt || (snapshot && snapshot.capturedAt) || new Date().toISOString();
  for (const m of merged || []) {
    if (!m) continue;
    const confirmed = confirmedStarters && m.id != null ? confirmedStarters[String(m.id)] : undefined;
    const confirmedStarter = confirmed === true || confirmed === false ? confirmed : null;
    const gsRatio = m.rolePregame && m.rolePregame.history ? m.rolePregame.history.gsRatio : null;
    const estimatedRole = m.rolePregame && m.rolePregame.history ? m.rolePregame.history.estimatedRole : null;
    const team = normalizeNbaTeam(m.currentTeam) || m.currentTeam;
    try {
      m.minutesShadow = projectShadowMinutes({
        playerId: m.id,
        pos: m.pos,
        gameLog: m.gameLog || [],
        tipoff: m.tipoff || null,
        slateDate: m.date || null,
        gameId: m.gameId || null,
        spread: m.spread ?? null,
        spreadCapturedAt: stamp,
        spreadSource: m.spread != null ? 'espn_scoreboard' : null,
        confirmedStarter,
        confirmedSource: confirmedStarter == null ? null : 'espn_lineup',
        lineupCapturedAt: confirmedStarter == null ? null : stamp,
        injuryCapturedAt: snapshot ? snapshot.capturedAt : stamp,
        injurySnapshotId: snapshot ? snapshot.id : null,
        designation: (m.availability && m.availability.status) || m.injuryStatus || null,
        gsRatio,
        estimatedRole,
        teammates: teammatesForShadow({ player: m, merged, snapshot, rosterIndex }),
        teamGames: teamGamesByTeam && team ? (teamGamesByTeam[team] || []) : [],
        capturedAt: stamp,
      });
    } catch (_) {
      m.minutesShadow = { ok: false, shadow: true, version: SHADOW_MINUTES_VERSION, reason: 'shadow minutes failed', capturedAt: stamp };
    }
  }
  return merged;
}

export default {
  SHADOW_MINUTES_VERSION,
  projectShadowMinutes,
  minutesBaseline,
  rotationAdjustment,
  gameScriptDistribution,
  attachShadowMinutesToSlate,
  compactMinutesShadow,
  perMinuteRate,
  shadowStatProjection,
};
