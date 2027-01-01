// api/_lib/nba/absenceRedistribution.js
//
// Shadow-only usage redistribution when a teammate is known Out before tip.
// Live projections, variant (a), TAKE / LEAN / AVOID, the scratch-risk LEAN
// cap, digest, and X posts stay unchanged.
//
// For each Out teammate, recent pregame games estimate the minutes and
// opportunity he vacates (FGA / 3PA / FTA, rebound-chance proxy, assist-
// opportunity proxy). Those totals are allocated to remaining players with
// empirical with/without splits shrunk toward position, role, replacement-
// starter, and coach-rotation priors. Multiple absences share one vacated
// pool so the same minutes are not counted twice. Team minutes stay at 240
// and team shot volume stays consistent with recent pace.
//
// Adjusted minutes and opportunity feed the PR #54 per-minute component
// models. Combos are built from those components. Features use only
// information known at prediction time.

import { priorGameLog } from './roleLog.js';
import { posGroup } from './usageFunnel.js';
import { sameNbaTeam, normalizeNbaTeam } from './teamAbbr.js';
import { isSnapshotUnavailable } from './injurySnapshot.js';
import {
  COMPONENT_MARKETS,
  COMBO_MARKETS,
  componentRates,
  contextAdjustments,
  restContext,
  forecastComponent,
  forecastCombo,
} from './shadowPerMinuteModel.js';

export const ABSENCE_REDIST_VERSION = '2027-01-01.absence.1';
export const ABSENCE_SHADOW_TAG = 'absence_redistribution_shadow';
export const TEAM_MINUTES = 240;
export const PLAYER_MIN_CAP = 42;
export const ROTATION_MPG = 12;
export const SPLIT_K = 6;
export const PACE_FGA_PER_POSSESSION = 0.88;

const LEAGUE_PACE = 99.5;
const REB_CHANCES_PER_MIN = 1.55;

const asNum = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const round2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const round3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const round4 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

export function mean(vals) {
  const xs = (vals || []).filter((v) => Number.isFinite(Number(v))).map(Number);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

function tsaOf(g) {
  const fga = asNum(g && g.fga);
  const fta = asNum(g && g.fta);
  if (fga == null && g && g.fg3a == null) return null;
  return (fga || 0) + 0.44 * (fta || 0);
}

function creationOf(g) {
  const fga = asNum(g && g.fga);
  const ast = asNum(g && g.ast) || 0;
  const tov = asNum(g && g.tov) || 0;
  if (fga == null && (g == null || g.ast == null)) return null;
  return (fga || 0) + ast + tov;
}

function rebChancesOf(g) {
  const reb = asNum(g && g.reb);
  const min = asNum(g && g.min);
  if (min == null || min <= 0) return null;
  // Tracking rebound chances are unavailable. Minutes × league chance rate
  // is the opportunity proxy; the player's rebounds identify conversion.
  if (g && g._env && asNum(g._env.reboundChances) != null) {
    return g._env.reboundChances * (min / 48);
  }
  return REB_CHANCES_PER_MIN * min;
}

export function playedPriorGames(gameLog, opts = {}) {
  return priorGameLog(gameLog, opts)
    .filter((g) => g && asNum(g.min) != null && Number(g.min) > 0)
    .filter((g) => {
      if (opts.gameId && String(g.eventId || g.gameId || '') === String(opts.gameId)) return false;
      return true;
    })
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

function recencyMean(games, pick, n5 = 5, n10 = 10) {
  const rows = games || [];
  const l5 = mean(rows.slice(0, n5).map(pick).filter((v) => v != null));
  const l10 = mean(rows.slice(0, n10).map(pick).filter((v) => v != null));
  if (l5 != null && l10 != null && rows.length >= 5) return 0.55 * l5 + 0.45 * l10;
  return l10 ?? l5;
}

function startRate(games, n = 10) {
  const rows = (games || []).filter((g) => g && asNum(g.min) > 0).slice(0, n);
  if (!rows.length) return null;
  const known = rows.filter((g) => g.starter === true || g.starter === false);
  if (!known.length) return null;
  return known.filter((g) => g.starter === true).length / known.length;
}

export function isKnownOutStatus(status, unavailable = null) {
  if (unavailable === true) return true;
  return isSnapshotUnavailable(status, unavailable === false ? true : unavailable);
}

export function snapshotAbsenceList({
  snapshot = null,
  team = null,
  selfId = null,
  capturedAt = null,
} = {}) {
  const stamp = capturedAt || (snapshot && snapshot.capturedAt) || null;
  const players = [];
  for (const p of (snapshot && snapshot.players) || []) {
    if (!p || p.id == null) continue;
    if (team && p.team && !sameNbaTeam(p.team, team)) continue;
    if (selfId != null && String(p.id) === String(selfId)) continue;
    const out = p.unavailable === true || isKnownOutStatus(p.status, p.available);
    if (!out) continue;
    players.push({
      id: String(p.id),
      name: p.name || null,
      pos: p.pos || null,
      status: p.status || 'Out',
      team: normalizeNbaTeam(p.team) || p.team || team || null,
    });
  }
  return {
    capturedAt: stamp,
    source: snapshot ? 'injury_snapshot' : 'none',
    players,
  };
}

function gameVolume(g) {
  return {
    minutes: asNum(g.min) || 0,
    fga: asNum(g.fga) || 0,
    fg3a: asNum(g.fg3a) || 0,
    fta: asNum(g.fta) || 0,
    tsa: tsaOf(g) || 0,
    rebChances: rebChancesOf(g) || 0,
    astOpp: creationOf(g) || 0,
    reb: asNum(g.reb) || 0,
    ast: asNum(g.ast) || 0,
    starter: g.starter === true,
  };
}

export function vacatedFromLog(gameLog, opts = {}) {
  const prior = playedPriorGames(gameLog, opts);
  if (!prior.length) {
    return {
      games: 0,
      minutes: null,
      fga: null,
      fg3a: null,
      fta: null,
      tsa: null,
      rebChances: null,
      astOpp: null,
      startRate: null,
      lastGameDate: null,
    };
  }
  const pick = (key) => recencyMean(prior, (g) => gameVolume(g)[key]);
  return {
    games: prior.length,
    minutes: round2(pick('minutes')),
    fga: round2(pick('fga')),
    fg3a: round2(pick('fg3a')),
    fta: round2(pick('fta')),
    tsa: round2(pick('tsa')),
    rebChances: round2(pick('rebChances')),
    astOpp: round2(pick('astOpp')),
    startRate: startRate(prior, 10),
    lastGameDate: prior[0].date || null,
    pos: prior[0].pos || opts.pos || null,
  };
}

function emptyVolume() {
  return { minutes: 0, fga: 0, fg3a: 0, fta: 0, tsa: 0, rebChances: 0, astOpp: 0 };
}

function addVolume(a, b, scale = 1) {
  const out = emptyVolume();
  for (const k of Object.keys(out)) out[k] = (a[k] || 0) + scale * (b[k] || 0);
  return out;
}

function scaleVolume(v, s) {
  const out = emptyVolume();
  for (const k of Object.keys(out)) out[k] = (v[k] || 0) * s;
  return out;
}

function posSimilarity(a, b) {
  const ga = posGroup(a);
  const gb = posGroup(b);
  if (!ga || !gb) return 0.45;
  if (ga === gb) return 1;
  if ((ga === 'F' && gb === 'C') || (ga === 'C' && gb === 'F')) return 0.62;
  if ((ga === 'G' && gb === 'F') || (ga === 'F' && gb === 'G')) return 0.38;
  return 0.22;
}

function roleOf(player) {
  if (!player) return null;
  if (player.confirmedStarter === true) return 'starter';
  if (player.confirmedStarter === false) return 'bench';
  if (player.role === 'starter' || player.role === 'bench' || player.role === 'mixed') return player.role;
  const gs = asNum(player.gsRatio ?? player.startRate);
  if (gs == null) return null;
  if (gs >= 0.7) return 'starter';
  if (gs <= 0.3) return 'bench';
  return 'mixed';
}

function isUsualStarter(player) {
  if (!player) return false;
  if (player.confirmedStarter === true) return true;
  const gs = asNum(player.startRate ?? player.gsRatio);
  if (gs != null && gs >= 0.6) return true;
  const mpg = asNum(player.baselineMinutes ?? player.mpg);
  return mpg != null && mpg >= 28;
}

export function teamGamesFromPlayerLogs(players, opts = {}) {
  const byEvent = new Map();
  for (const p of players || []) {
    if (!p || p.id == null) continue;
    const prior = playedPriorGames(p.gameLog || [], opts);
    for (const g of prior) {
      const id = String(g.eventId || g.gameId || '');
      if (!id) continue;
      if (!byEvent.has(id)) byEvent.set(id, { eventId: id, date: g.date, players: [] });
      byEvent.get(id).players.push({
        id: String(p.id),
        pos: p.pos || g.pos || null,
        min: g.min,
        pts: g.pts,
        reb: g.reb,
        ast: g.ast,
        fga: g.fga,
        fg3a: g.fg3a,
        fta: g.fta,
        fgm: g.fgm,
        tov: g.tov,
        starter: g.starter === true,
      });
    }
  }
  return [...byEvent.values()].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

function priorTeamGames(teamGames, opts = {}) {
  const tip = opts.tipoff ? Date.parse(opts.tipoff) : NaN;
  const day = opts.slateDate ? String(opts.slateDate).slice(0, 10) : null;
  const gameId = opts.gameId != null ? String(opts.gameId) : null;
  return (teamGames || []).filter((g) => {
    if (!g) return false;
    if (gameId && String(g.eventId || g.gameId || '') === gameId) return false;
    const t = Date.parse(g.date);
    if (!Number.isNaN(tip) && !Number.isNaN(t)) return t < tip;
    if (day && g.date) return String(g.date).slice(0, 10) < day;
    return true;
  }).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

function playedIds(game) {
  return new Set((game.players || []).filter((p) => asNum(p.min) > 0).map((p) => String(p.id)));
}

function playerRow(game, id) {
  return (game.players || []).find((p) => String(p.id) === String(id)) || null;
}

// With/without split for one remaining player against the current absence set.
// Exact-set games (every listed Out teammate also sat) are preferred. If that
// sample is thin, single-absence games are pooled and later capped so two
// absences cannot add the same minutes twice.
export function withWithoutSplit({
  playerId,
  absentIds = [],
  teamGames = [],
  tipoff = null,
  slateDate = null,
  gameId = null,
} = {}) {
  const self = playerId != null ? String(playerId) : null;
  const absent = [...new Set((absentIds || []).map(String).filter((id) => id && id !== self))];
  const empty = {
    withN: 0, withoutN: 0, exactWithoutN: 0,
    with: emptyVolume(), without: emptyVolume(),
    delta: emptyVolume(), source: 'none',
  };
  if (!self || !absent.length) return empty;
  const games = priorTeamGames(teamGames, { tipoff, slateDate, gameId });
  const withRows = [];
  const exactRows = [];
  const singleRows = [];
  for (const g of games) {
    const row = playerRow(g, self);
    if (!row || !(asNum(row.min) > 0)) continue;
    const played = playedIds(g);
    const missed = absent.filter((id) => !played.has(id));
    const vol = gameVolume(row);
    if (missed.length === 0) withRows.push(vol);
    if (missed.length === absent.length) exactRows.push(vol);
    else if (missed.length > 0) singleRows.push(vol);
  }
  const pool = (rows) => {
    const out = emptyVolume();
    if (!rows.length) return out;
    for (const k of Object.keys(out)) out[k] = mean(rows.map((r) => r[k])) || 0;
    return out;
  };
  const withVol = pool(withRows);
  let withoutVol = pool(exactRows);
  let withoutN = exactRows.length;
  let source = exactRows.length ? 'exact_absence_set' : 'none';
  if (exactRows.length < 2 && singleRows.length) {
    withoutVol = pool(singleRows);
    withoutN = singleRows.length;
    source = exactRows.length ? 'exact_plus_partial' : 'partial_absence';
    if (exactRows.length) {
      const mixed = emptyVolume();
      for (const k of Object.keys(mixed)) {
        mixed[k] = ((pool(exactRows)[k] || 0) * exactRows.length + (withoutVol[k] || 0) * singleRows.length)
          / (exactRows.length + singleRows.length);
      }
      withoutVol = mixed;
      withoutN = exactRows.length + singleRows.length;
    }
  }
  const delta = emptyVolume();
  if (withRows.length && withoutN) {
    for (const k of Object.keys(delta)) delta[k] = (withoutVol[k] || 0) - (withVol[k] || 0);
  }
  return {
    withN: withRows.length,
    withoutN,
    exactWithoutN: exactRows.length,
    with: withVol,
    without: withoutVol,
    delta,
    source: withRows.length && withoutN ? source : 'none',
  };
}

function heuristicWeight(player, absent, kind) {
  const role = roleOf(player);
  const mpg = asNum(player.baselineMinutes) ?? asNum(player.mpg) ?? 16;
  let w = 0;
  for (const src of absent) {
    const sim = posSimilarity(player.pos, src.pos);
    const srcStarter = isUsualStarter(src);
    const selfStarter = role === 'starter' || player.confirmedStarter === true;
    const roleMatch = srcStarter === selfStarter ? 1 : 0.62;
    let bump = 1;
    if (kind === 'minutes') {
      const headroom = clamp((PLAYER_MIN_CAP - mpg) / PLAYER_MIN_CAP, 0.12, 1);
      bump = 0.55 + 0.45 * headroom;
      if (player.replacementStarter) bump *= 1.85;
      if (role === 'bench' && srcStarter && sim >= 0.6) bump *= 1.28;
    } else if (kind === 'usage') {
      bump = 0.7 + 0.3 * clamp(mpg / 32, 0.3, 1.15);
      if (selfStarter) bump *= 1.08;
    } else if (kind === 'reb') {
      bump = posGroup(player.pos) === 'C' || posGroup(player.pos) === 'F' ? 1.2 : 0.7;
    } else if (kind === 'ast') {
      bump = posGroup(player.pos) === 'G' ? 1.2 : 0.75;
    }
    w += sim * roleMatch * bump * Math.max(8, mpg);
  }
  return Math.max(0.01, w);
}

export function detectReplacementStarter({
  player,
  absent = [],
  split = null,
} = {}) {
  if (!player || !absent.length) return { replacement: false, reason: null };
  const startersOut = absent.filter((a) => isUsualStarter(a));
  if (!startersOut.length) return { replacement: false, reason: null };
  const same = startersOut.filter((a) => posSimilarity(player.pos, a.pos) >= 0.6);
  if (!same.length) return { replacement: false, reason: null };
  const role = roleOf(player);
  const withoutStart = split && split.withoutN >= 2 && split.without && split.without.minutes >= 26;
  if (player.confirmedStarter === true && (role !== 'starter' || (player.baselineMinutes != null && player.baselineMinutes < 28))) {
    return { replacement: true, reason: 'confirmed_starter_with_usual_starter_out' };
  }
  if (role !== 'starter' && withoutStart) {
    return { replacement: true, reason: 'started_or_played_starter_minutes_without' };
  }
  if (role === 'bench' && same.length && (player.baselineMinutes == null || player.baselineMinutes < 28)) {
    const bestBench = player.benchRank === 1 || player.nextMan === true;
    if (bestBench) return { replacement: true, reason: 'same_position_next_man' };
  }
  return { replacement: false, reason: null };
}

function coachRotationShare(split, vacatedMinutes) {
  if (!split || split.withoutN < 2 || !(vacatedMinutes > 0)) return null;
  const delta = split.delta && split.delta.minutes;
  if (delta == null) return null;
  return clamp(delta / vacatedMinutes, -0.15, 0.85);
}

function allocatePool(players, weights) {
  const sum = weights.reduce((s, w) => s + w, 0) || 1;
  return players.map((p, i) => weights[i] / sum);
}

function conserveMinutes(players, allocations, vacatedMinutes = 0) {
  const n = players.length;
  if (!n) return allocations;
  const bases = players.map((p) => asNum(p.withMinutes) ?? asNum(p.baselineMinutes) ?? 0);
  const extras = allocations.map((a) => Math.max(0, a.minutes || 0));
  const extraSum = extras.reduce((s, x) => s + x, 0);
  // Never hand out more extra minutes than the Out teammates vacated.
  if (extraSum > vacatedMinutes + 1e-9 && extraSum > 0) {
    const scale = vacatedMinutes / extraSum;
    for (let i = 0; i < extras.length; i++) extras[i] *= scale;
  }
  const mins = extras.map((extra, i) => clamp(bases[i] + extra, 0, PLAYER_MIN_CAP));
  let total = mins.reduce((s, x) => s + x, 0);
  // Cap the tracked rotation at 240. Do not invent minutes to fill 240 when
  // the pool is only the players we can see; the rest of the roster still plays.
  if (total > TEAM_MINUTES + 0.05) {
    let overflow = total - TEAM_MINUTES;
    for (let iter = 0; iter < 8 && overflow > 0.05; iter++) {
      const adjustable = mins
        .map((m, i) => ({ i, room: Math.max(0, m - bases[i]) }))
        .filter((x) => x.room > 0.05);
      const room = adjustable.reduce((s, x) => s + x.room, 0);
      if (room <= 0) break;
      for (const x of adjustable) {
        const cut = overflow * (x.room / room);
        mins[x.i] = clamp(mins[x.i] - cut, bases[x.i], PLAYER_MIN_CAP);
      }
      total = mins.reduce((s, x) => s + x, 0);
      overflow = total - TEAM_MINUTES;
    }
  }
  return allocations.map((a, i) => ({
    ...a,
    minutes: mins[i] - bases[i],
    projMinutes: mins[i],
  }));
}

function capTeamOpportunity(players, allocations, vacated, teamCaps) {
  const keys = [
    ['fga', teamCaps.fga],
    ['fg3a', teamCaps.fg3a],
    ['fta', teamCaps.fta],
    ['tsa', teamCaps.tsa],
    ['rebChances', teamCaps.rebChances],
    ['astOpp', teamCaps.astOpp],
  ];
  const next = allocations.map((a) => ({ ...a }));
  for (const [key, cap] of keys) {
    const baseSum = players.reduce((s, p) => s + (asNum(p.withVolume && p.withVolume[key]) || 0), 0);
    const addSum = next.reduce((s, a) => s + (a[key] || 0), 0);
    const vacatedCap = vacated[key] != null ? vacated[key] : addSum;
    let targetAdd = Math.min(addSum, Math.max(0, vacatedCap));
    if (cap != null && baseSum + targetAdd > cap + 1e-6) {
      targetAdd = Math.max(0, cap - baseSum);
    }
    if (addSum > 1e-9 && Math.abs(targetAdd - addSum) > 1e-9) {
      const scale = targetAdd / addSum;
      for (const row of next) row[key] = (row[key] || 0) * scale;
    }
  }
  return next;
}

function teamCapsFromHistory(teamGames, opts = {}) {
  const games = priorTeamGames(teamGames, opts).slice(0, 10);
  if (!games.length) {
    const pace = opts.pace || LEAGUE_PACE;
    const fga = pace * PACE_FGA_PER_POSSESSION;
    return {
      fga,
      fg3a: fga * 0.38,
      fta: fga * 0.26,
      tsa: fga + 0.44 * fga * 0.26,
      rebChances: 88,
      astOpp: fga + 26 + 13,
      source: 'pace_prior',
    };
  }
  const sums = games.map((g) => {
    const rows = (g.players || []).filter((p) => asNum(p.min) > 0);
    const add = (k) => rows.reduce((s, p) => s + (asNum(p[k]) || 0), 0);
    const fga = add('fga');
    const fta = add('fta');
    return {
      minutes: add('min'),
      fga,
      fg3a: add('fg3a'),
      fta,
      tsa: fga + 0.44 * fta,
      rebChances: rows.reduce((s, p) => s + (rebChancesOf(p) || 0), 0),
      astOpp: rows.reduce((s, p) => s + (creationOf(p) || 0), 0),
    };
  });
  const avg = (k) => mean(sums.map((s) => s[k]));
  const pace = opts.pace || LEAGUE_PACE;
  const paceScale = pace && LEAGUE_PACE ? clamp(pace / LEAGUE_PACE, 0.92, 1.08) : 1;
  return {
    fga: avg('fga') * paceScale,
    fg3a: avg('fg3a') * paceScale,
    fta: avg('fta') * paceScale,
    tsa: avg('tsa') * paceScale,
    rebChances: avg('rebChances') * paceScale,
    astOpp: avg('astOpp') * paceScale,
    source: 'recent_team_games',
  };
}

function blendDelta(heuristic, empirical, n) {
  const w = n > 0 ? n / (n + SPLIT_K) : 0;
  return (1 - w) * heuristic + w * empirical;
}

export function redistributeTeam({
  team = null,
  players = [],
  absent = [],
  teamGames = [],
  tipoff = null,
  slateDate = null,
  gameId = null,
  pace = null,
  capturedAt = null,
  absenceSource = null,
} = {}) {
  const stamp = capturedAt || new Date().toISOString();
  const rotationOut = (absent || []).filter((a) => {
    const mpg = asNum(a.vacated && a.vacated.minutes) ?? asNum(a.mpg);
    return mpg == null || mpg >= ROTATION_MPG;
  });
  const available = (players || []).filter((p) => p && p.id != null && !p.unavailable);
  const vacated = emptyVolume();
  for (const a of rotationOut) {
    const v = a.vacated || {};
    vacated.minutes += asNum(v.minutes) || 0;
    vacated.fga += asNum(v.fga) || 0;
    vacated.fg3a += asNum(v.fg3a) || 0;
    vacated.fta += asNum(v.fta) || 0;
    vacated.tsa += asNum(v.tsa) || 0;
    vacated.rebChances += asNum(v.rebChances) || 0;
    vacated.astOpp += asNum(v.astOpp) || 0;
  }

  const absentIds = rotationOut.map((a) => String(a.id));
  const prepared = available.map((p) => {
    const split = withWithoutSplit({
      playerId: p.id,
      absentIds,
      teamGames,
      tipoff,
      slateDate,
      gameId,
    });
    // Prefer minutes from games the currently Out teammates actually played.
    // Recent averages already include ongoing absences, so adding vacated
    // minutes on top of those averages would count the same bump twice.
    const withMinutes = split.withN >= 2 ? split.with.minutes : (asNum(p.baselineMinutes) ?? asNum(p.mpg));
    const withVolume = split.withN >= 2 ? { ...split.with } : {
      minutes: withMinutes,
      fga: asNum(p.baselineFga),
      fg3a: asNum(p.baselineFg3a),
      fta: asNum(p.baselineFta),
      tsa: asNum(p.baselineTsa),
      rebChances: asNum(p.baselineRebChances),
      astOpp: asNum(p.baselineAstOpp),
    };
    return {
      ...p,
      split,
      withMinutes,
      withVolume,
      replacement: detectReplacementStarter({ player: { ...p, baselineMinutes: withMinutes }, absent: rotationOut, split }),
    };
  });

  // Next-man rank among bench players at each position, from recent minutes.
  const benchByPos = {};
  for (const p of prepared) {
    if (roleOf(p) === 'starter' || p.confirmedStarter === true) continue;
    const g = posGroup(p.pos) || 'X';
    (benchByPos[g] ||= []).push(p);
  }
  for (const g of Object.keys(benchByPos)) {
    benchByPos[g].sort((a, b) => (b.withMinutes || 0) - (a.withMinutes || 0));
    benchByPos[g].forEach((p, i) => { p.benchRank = i + 1; p.nextMan = i === 0; });
  }
  for (const p of prepared) {
    p.replacement = detectReplacementStarter({
      player: { ...p, baselineMinutes: p.withMinutes },
      absent: rotationOut,
      split: p.split,
    });
    p.replacementStarter = !!p.replacement.replacement;
  }

  const minW = prepared.map((p) => heuristicWeight(p, rotationOut, 'minutes'));
  const usgW = prepared.map((p) => heuristicWeight(p, rotationOut, 'usage'));
  const rebW = prepared.map((p) => heuristicWeight(p, rotationOut, 'reb'));
  const astW = prepared.map((p) => heuristicWeight(p, rotationOut, 'ast'));
  const minShare = allocatePool(prepared, minW);
  const usgShare = allocatePool(prepared, usgW);
  const rebShare = allocatePool(prepared, rebW);
  const astShare = allocatePool(prepared, astW);

  let allocations = prepared.map((p, i) => {
    const splitN = Math.min(p.split.withN, p.split.withoutN);
    const empMin = p.split.delta.minutes || 0;
    const heurMin = minShare[i] * vacated.minutes;
    const coach = coachRotationShare(p.split, vacated.minutes);
    const priorMin = coach != null ? 0.65 * heurMin + 0.35 * (coach * vacated.minutes) : heurMin;
    const minutes = blendDelta(priorMin, empMin, splitN);
    const empFga = p.split.delta.fga || 0;
    const emp3 = p.split.delta.fg3a || 0;
    const empFta = p.split.delta.fta || 0;
    const empTsa = p.split.delta.tsa || 0;
    const empReb = p.split.delta.rebChances || 0;
    const empAst = p.split.delta.astOpp || 0;
    return {
      id: String(p.id),
      minutes,
      fga: blendDelta(usgShare[i] * vacated.fga, empFga, splitN),
      fg3a: blendDelta(usgShare[i] * vacated.fg3a, emp3, splitN),
      fta: blendDelta(usgShare[i] * vacated.fta, empFta, splitN),
      tsa: blendDelta(usgShare[i] * vacated.tsa, empTsa, splitN),
      rebChances: blendDelta(rebShare[i] * vacated.rebChances, empReb, splitN),
      astOpp: blendDelta(astShare[i] * vacated.astOpp, empAst, splitN),
      splitSource: p.split.source,
      splitN,
      replacementStarter: p.replacementStarter,
      replacementReason: p.replacement.reason,
    };
  });

  // Multiple absences: keep the allocated minutes inside the vacated pool so
  // two Out teammates cannot each donate a full with/without bump.
  const minuteAdd = allocations.reduce((s, a) => s + Math.max(0, a.minutes), 0);
  if (minuteAdd > vacated.minutes + 1e-6 && minuteAdd > 0) {
    const scale = vacated.minutes / minuteAdd;
    allocations = allocations.map((a) => ({ ...a, minutes: a.minutes > 0 ? a.minutes * scale : a.minutes }));
  }

  allocations = conserveMinutes(prepared, allocations, vacated.minutes);
  const caps = teamCapsFromHistory(teamGames, { tipoff, slateDate, gameId, pace });
  allocations = capTeamOpportunity(prepared, allocations, vacated, caps);

  const byId = {};
  allocations.forEach((a, i) => {
    const p = prepared[i];
    const projMinutes = a.projMinutes != null ? a.projMinutes : clamp((p.withMinutes || 0) + (a.minutes || 0), 0, PLAYER_MIN_CAP);
    byId[a.id] = {
      ...a,
      minutes: round2(a.minutes),
      fga: round2(a.fga),
      fg3a: round2(a.fg3a),
      fta: round2(a.fta),
      tsa: round2(a.tsa),
      rebChances: round2(a.rebChances),
      astOpp: round2(a.astOpp),
      projMinutes: round1(projMinutes),
      withMinutes: round1(p.withMinutes),
      withVolume: p.withVolume ? {
        fga: round2(p.withVolume.fga),
        fg3a: round2(p.withVolume.fg3a),
        fta: round2(p.withVolume.fta),
        tsa: round2(p.withVolume.tsa),
        rebChances: round2(p.withVolume.rebChances),
        astOpp: round2(p.withVolume.astOpp),
      } : null,
      split: {
        source: p.split.source,
        withN: p.split.withN,
        withoutN: p.split.withoutN,
        exactWithoutN: p.split.exactWithoutN,
      },
    };
  });

  const splitSources = [...new Set(prepared.map((p) => p.split.source).filter((s) => s && s !== 'none'))];
  const sampleN = mean(prepared.map((p) => Math.min(p.split.withN, p.split.withoutN))) || 0;
  let confidence = 'low';
  if (absenceSource === 'injury_snapshot' && sampleN >= 3) confidence = 'high';
  else if ((absenceSource === 'injury_snapshot' || absenceSource === 'logged_teammates_out') && sampleN >= 1) confidence = 'medium';
  else if (sampleN >= 3) confidence = 'medium';

  const minuteSum = Object.values(byId).reduce((s, a) => s + (a.projMinutes || 0), 0);
  return {
    team: normalizeNbaTeam(team) || team || null,
    capturedAt: stamp,
    absenceSource: absenceSource || null,
    absent: rotationOut.map((a) => ({
      id: String(a.id),
      name: a.name || null,
      pos: a.pos || null,
      status: a.status || 'Out',
      vacated: a.vacated || null,
    })),
    vacated: {
      minutes: round2(vacated.minutes),
      fga: round2(vacated.fga),
      fg3a: round2(vacated.fg3a),
      fta: round2(vacated.fta),
      tsa: round2(vacated.tsa),
      rebChances: round2(vacated.rebChances),
      astOpp: round2(vacated.astOpp),
    },
    allocations: byId,
    teamMinutes: round1(minuteSum),
    teamCaps: {
      fga: round2(caps.fga),
      fg3a: round2(caps.fg3a),
      fta: round2(caps.fta),
      tsa: round2(caps.tsa),
      rebChances: round2(caps.rebChances),
      astOpp: round2(caps.astOpp),
      source: caps.source,
    },
    splitSource: splitSources.length === 1 ? splitSources[0] : (splitSources.length ? 'mixed' : 'heuristic_prior'),
    confidence,
    applied: rotationOut.length > 0 && available.length > 0,
  };
}

function shiftMinutesShadow(minutesShadow, projMinutes) {
  if (!minutesShadow || minutesShadow.ok === false) {
    return { ok: true, projMinutes, sd: 4.5, quantiles: null };
  }
  const from = asNum(minutesShadow.projMinutes);
  const delta = from != null ? projMinutes - from : 0;
  const q = minutesShadow.quantiles;
  const shift = (v) => (v == null ? null : clamp(v + delta, 0, PLAYER_MIN_CAP));
  return {
    ...minutesShadow,
    ok: true,
    projMinutes,
    closeMinutes: minutesShadow.closeMinutes != null ? shift(minutesShadow.closeMinutes) : projMinutes,
    quantiles: q ? {
      p10: shift(q.p10),
      p25: shift(q.p25),
      p50: shift(q.p50),
      p75: shift(q.p75),
      p90: shift(q.p90),
    } : null,
  };
}

function baselineMinutesOf(minutesShadow, player) {
  if (minutesShadow && minutesShadow.ok && minutesShadow.baseline != null) {
    const script = minutesShadow.gameScript && minutesShadow.gameScript.expected != null && minutesShadow.closeMinutes
      ? (minutesShadow.gameScript.expected - minutesShadow.closeMinutes)
      : 0;
    return clamp((minutesShadow.baseline || 0) + (script || 0), 0, PLAYER_MIN_CAP);
  }
  if (minutesShadow && minutesShadow.projMinutes != null) {
    const rot = minutesShadow.rotation && minutesShadow.rotation.adj ? minutesShadow.rotation.adj : 0;
    return clamp(minutesShadow.projMinutes - rot, 0, PLAYER_MIN_CAP);
  }
  return asNum(player && player.projMinutes);
}

function volumeFromRates(minutes, rates) {
  const m = asNum(minutes) || 0;
  const pts = rates && rates.points;
  const reb = rates && rates.rebounds;
  const ast = rates && rates.assists;
  const tsaRate = pts && pts.opportunity != null ? pts.opportunity : 0.48;
  return {
    minutes: m,
    tsa: tsaRate * m,
    fga: tsaRate * m * 0.86,
    fg3a: tsaRate * m * 0.32,
    fta: tsaRate * m * 0.28,
    rebChances: (reb && reb.opportunity != null ? reb.opportunity : REB_CHANCES_PER_MIN) * m,
    astOpp: (ast && ast.opportunity != null ? ast.opportunity : 0.58) * m,
  };
}

export function projectAbsenceRedistribution(ctx = {}) {
  const capturedAt = ctx.capturedAt || new Date().toISOString();
  const minutesShadow = ctx.minutesShadow || null;
  const teamPlan = ctx.teamPlan || null;
  const selfId = ctx.playerId != null ? String(ctx.playerId) : null;
  const alloc = teamPlan && selfId ? teamPlan.allocations[selfId] : null;
  const absenceList = ctx.absenceList || {
    capturedAt: ctx.absenceCapturedAt || capturedAt,
    source: ctx.absenceSource || (teamPlan && teamPlan.absenceSource) || 'none',
    players: (teamPlan && teamPlan.absent) || [],
  };

  if (!minutesShadow || minutesShadow.ok === false || minutesShadow.projMinutes == null) {
    return {
      ok: false,
      shadow: true,
      version: ABSENCE_REDIST_VERSION,
      reason: 'shadow minutes unavailable',
      capturedAt,
      absenceList,
    };
  }

  const applied = !!(teamPlan && teamPlan.applied && alloc);
  const role = (minutesShadow.inputs && minutesShadow.inputs.role) || ctx.role || null;
  const rest = restContext(ctx.gameLog || [], {
    tipoff: ctx.tipoff, slateDate: ctx.slateDate, gameId: ctx.gameId,
  });
  const matchup = ctx.matchup || {};
  const shadowBase = baselineMinutesOf(minutesShadow, ctx);
  const baseMinutes = applied && alloc && alloc.withMinutes != null ? alloc.withMinutes : shadowBase;
  const projMinutes = applied && alloc.projMinutes != null ? alloc.projMinutes : minutesShadow.projMinutes;
  const adjMinutesShadow = shiftMinutesShadow(minutesShadow, projMinutes);

  const components = {};
  const rates = {};
  for (const component of COMPONENT_MARKETS) {
    const base = componentRates({
      gameLog: ctx.gameLog || [],
      tipoff: ctx.tipoff,
      slateDate: ctx.slateDate,
      gameId: ctx.gameId,
      pos: ctx.pos,
      role,
      component,
      priors: ctx.priors || null,
      envByEvent: ctx.envByEvent || null,
    });
    // Redistribution replaces the blunt teammate-absence usage bump.
    const adj = contextAdjustments({
      component,
      isHome: ctx.isHome,
      restDays: rest.restDays,
      b2b: rest.b2b,
      pace: matchup.pace ?? ctx.pace ?? null,
      oppDefRtg: matchup.defRtg ?? ctx.oppDefRtg ?? null,
      oppPtsPerG: ctx.oppPtsPerG ?? null,
      oppRebPerG: matchup.oppRebPerG ?? ctx.oppRebPerG ?? null,
      oppAstPerG: ctx.oppAstPerG ?? null,
      teammatesOut: [],
      pos: ctx.pos,
      role,
    });
    let opportunity = base.opportunity != null ? base.opportunity * adj.opportunityMult : null;
    const conversion = base.conversion != null ? base.conversion * adj.conversionMult : null;
    if (applied && opportunity != null && projMinutes > 0) {
      const withVol = alloc.withVolume || null;
      let baseVol = opportunity * (baseMinutes || minutesShadow.projMinutes || projMinutes);
      if (withVol && alloc.split && alloc.split.withN >= 2) {
        if (component === 'points' && withVol.tsa != null) baseVol = withVol.tsa;
        if (component === 'rebounds' && withVol.rebChances != null) baseVol = withVol.rebChances;
        if (component === 'assists' && withVol.astOpp != null) baseVol = withVol.astOpp;
      }
      let add = 0;
      if (component === 'points') add = alloc.tsa || 0;
      if (component === 'rebounds') add = alloc.rebChances || 0;
      if (component === 'assists') add = alloc.astOpp || 0;
      opportunity = (baseVol + add) / projMinutes;
    }
    const production = opportunity != null && conversion != null ? opportunity * conversion : null;
    const forecast = production != null
      ? forecastComponent({
        minutesShadow: adjMinutesShadow,
        rate: production,
        component,
        line: ctx.lines && ctx.lines[component],
      })
      : { ok: false };
    components[component] = {
      opportunity: round4(opportunity),
      conversion: round4(conversion),
      rate: round4(production),
      baseOpportunity: base.opportunity,
      baseConversion: base.conversion,
      adj,
      games: base.games,
      proxy: component !== 'points',
      forecast: forecast.ok ? {
        projection: forecast.projection,
        median: forecast.median,
        mean: forecast.mean,
        sd: forecast.sd,
        pOver: forecast.pOver,
      } : null,
    };
    rates[component] = production;
  }

  const markets = {};
  for (const component of COMPONENT_MARKETS) {
    const f = components[component].forecast;
    markets[component] = f ? {
      projection: f.projection,
      median: f.median,
      pOver: ctx.lines && ctx.lines[component] != null
        ? forecastComponent({
          minutesShadow: adjMinutesShadow,
          rate: rates[component],
          component,
          line: ctx.lines[component],
        }).pOver
        : f.pOver,
      rate: components[component].rate,
    } : null;
  }
  for (const market of Object.keys(COMBO_MARKETS)) {
    const combo = forecastCombo({
      minutesShadow: adjMinutesShadow,
      rates,
      market,
      line: ctx.lines && ctx.lines[market],
    });
    markets[market] = combo.ok ? {
      projection: combo.projection,
      median: combo.median,
      pOver: combo.pOver,
      components: combo.components,
      corrInflation: combo.corrInflation,
    } : null;
  }

  return {
    ok: true,
    shadow: true,
    version: ABSENCE_REDIST_VERSION,
    capturedAt,
    applied,
    projMinutes: round1(projMinutes),
    baseMinutes: round1(baseMinutes),
    components,
    rates: {
      points: round4(rates.points),
      rebounds: round4(rates.rebounds),
      assists: round4(rates.assists),
    },
    markets,
    absenceList,
    vacated: teamPlan ? teamPlan.vacated : null,
    allocation: alloc || null,
    splitSource: alloc ? alloc.splitSource : (teamPlan ? teamPlan.splitSource : null),
    confidence: teamPlan ? teamPlan.confidence : (applied ? 'low' : null),
    replacementStarter: alloc ? !!alloc.replacementStarter : false,
    teamMinutes: teamPlan ? teamPlan.teamMinutes : null,
    teamCaps: teamPlan ? teamPlan.teamCaps : null,
    inputs: {
      capturedAt,
      absenceCapturedAt: absenceList.capturedAt || null,
      absenceSource: absenceList.source || null,
      absentIds: (absenceList.players || []).map((p) => String(p.id)),
      minutesVersion: minutesShadow.version || null,
      role,
      pos: ctx.pos || null,
    },
  };
}

export function compactAbsenceRedistribution(pred, { market = null, line = null } = {}) {
  if (!pred || !pred.ok) {
    return pred ? {
      shadow: true,
      ok: false,
      reason: pred.reason || null,
      version: pred.version || ABSENCE_REDIST_VERSION,
    } : null;
  }
  const row = market && pred.markets ? pred.markets[market] : null;
  let pOver = row && row.pOver != null ? row.pOver : null;
  const minutesShadow = {
    ok: true,
    projMinutes: pred.projMinutes,
    quantiles: null,
    sd: 4.5,
  };
  if (market && line != null && pred.rates) {
    if (COMPONENT_MARKETS.includes(market) && pred.rates[market] != null) {
      pOver = forecastComponent({
        minutesShadow, rate: pred.rates[market], component: market, line,
      }).pOver;
    } else if (COMBO_MARKETS[market]) {
      pOver = forecastCombo({
        minutesShadow, rates: pred.rates, market, line,
      }).pOver;
    }
  }
  return {
    shadow: true,
    ok: true,
    version: pred.version,
    capturedAt: pred.capturedAt,
    applied: !!pred.applied,
    projMinutes: pred.projMinutes,
    projection: row ? row.projection : null,
    median: row ? row.median : null,
    pOver,
    splitSource: pred.splitSource || null,
    confidence: pred.confidence || null,
    replacementStarter: !!pred.replacementStarter,
    allocation: pred.allocation || null,
    vacated: pred.vacated || null,
    absenceList: pred.absenceList || null,
  };
}

function playerFromMerged(m, logsById) {
  const id = m && m.id != null ? String(m.id) : null;
  const gsRatio = m && m.rolePregame && m.rolePregame.history ? m.rolePregame.history.gsRatio : null;
  const minutesShadow = m && m.minutesShadow;
  return {
    id,
    name: m.name || null,
    pos: m.pos || null,
    team: m.currentTeam || m.team || null,
    unavailable: false,
    confirmedStarter: m.confirmedStarter != null ? m.confirmedStarter
      : (m.rolePregame && m.rolePregame.confirmed ? m.rolePregame.confirmed.starter : null),
    gsRatio,
    startRate: gsRatio,
    role: minutesShadow && minutesShadow.inputs ? minutesShadow.inputs.role : null,
    gameLog: (logsById && id && logsById[id]) || m.gameLog || [],
    baselineMinutes: baselineMinutesOf(minutesShadow, m),
    mpg: m.seasonMpg ?? null,
    minutesShadow,
  };
}

export function buildTeamPlan({
  team,
  merged = [],
  snapshot = null,
  rosterIndex = null,
  logsById = {},
  teamGames = null,
  tipoff = null,
  slateDate = null,
  gameId = null,
  pace = null,
  capturedAt = null,
} = {}) {
  const absence = snapshotAbsenceList({ snapshot, team, capturedAt: snapshot && snapshot.capturedAt });
  const logs = { ...logsById };
  const rosterPlayers = [];
  for (const m of merged || []) {
    if (!m || m.id == null) continue;
    if (team && m.currentTeam && !sameNbaTeam(m.currentTeam, team)) continue;
    const row = playerFromMerged(m, logs);
    logs[row.id] = row.gameLog;
    rosterPlayers.push(row);
  }
  if (rosterIndex && rosterIndex.byId) {
    for (const id of Object.keys(rosterIndex.byId)) {
      const p = rosterIndex.byId[id];
      if (!p || (team && !sameNbaTeam(p.team, team))) continue;
      if (rosterPlayers.some((r) => r.id === String(id))) continue;
      rosterPlayers.push({
        id: String(id),
        name: p.name || null,
        pos: p.pos || null,
        team: p.team || team,
        unavailable: false,
        gameLog: logs[String(id)] || [],
        baselineMinutes: null,
        mpg: null,
      });
    }
  }
  for (const p of (snapshot && snapshot.players) || []) {
    if (!p || !team || !sameNbaTeam(p.team, team)) continue;
    const id = String(p.id);
    const hit = rosterPlayers.find((r) => r.id === id);
    const unavailable = p.unavailable === true || isKnownOutStatus(p.status, p.available);
    if (hit) hit.unavailable = unavailable;
    else {
      rosterPlayers.push({
        id,
        name: p.name || null,
        pos: p.pos || null,
        team: p.team,
        unavailable,
        gameLog: logs[id] || [],
      });
    }
  }

  const opts = { tipoff, slateDate, gameId };
  const absent = [];
  for (const p of rosterPlayers.filter((r) => r.unavailable)) {
    const vacated = vacatedFromLog(p.gameLog || logs[p.id] || [], { ...opts, pos: p.pos });
    if ((vacated.minutes == null || vacated.minutes < ROTATION_MPG) && vacated.games > 0 && vacated.minutes < ROTATION_MPG) {
      continue;
    }
    if (vacated.minutes == null && (p.mpg == null || p.mpg < ROTATION_MPG)) continue;
    absent.push({
      id: p.id,
      name: p.name,
      pos: p.pos,
      status: 'Out',
      mpg: vacated.minutes,
      startRate: vacated.startRate,
      vacated: vacated.minutes != null ? vacated : {
        minutes: p.mpg || 18,
        fga: 8, fg3a: 3, fta: 2, tsa: 9, rebChances: (p.mpg || 18) * REB_CHANCES_PER_MIN, astOpp: 10,
        games: 0,
      },
    });
  }

  const available = rosterPlayers.filter((p) => !p.unavailable).map((p) => {
    const rates = {};
    if (p.gameLog && p.gameLog.length) {
      for (const component of COMPONENT_MARKETS) {
        rates[component] = componentRates({
          gameLog: p.gameLog,
          tipoff, slateDate, gameId,
          pos: p.pos,
          role: p.role,
          component,
        });
      }
    }
    const vol = volumeFromRates(p.baselineMinutes || p.mpg || 16, rates);
    return {
      ...p,
      baselineFga: vol.fga,
      baselineFg3a: vol.fg3a,
      baselineFta: vol.fta,
      baselineTsa: vol.tsa,
      baselineRebChances: vol.rebChances,
      baselineAstOpp: vol.astOpp,
    };
  });

  const games = teamGames && teamGames.length
    ? teamGames
    : teamGamesFromPlayerLogs([...available, ...rosterPlayers.filter((p) => p.unavailable)], opts);

  return redistributeTeam({
    team,
    players: available,
    absent,
    teamGames: games,
    tipoff,
    slateDate,
    gameId,
    pace,
    capturedAt: capturedAt || (snapshot && snapshot.capturedAt) || null,
    absenceSource: snapshot ? 'injury_snapshot' : 'player_logs',
  });
}

export async function collectAbsenceLogs({
  merged = [],
  snapshot = null,
  rosterIndex = null,
  fetchGameLog = null,
} = {}) {
  const logs = {};
  for (const m of merged || []) {
    if (m && m.id != null) logs[String(m.id)] = m.gameLog || [];
  }
  if (typeof fetchGameLog !== 'function') return logs;
  const need = new Set();
  for (const p of (snapshot && snapshot.players) || []) {
    if (!p || p.id == null) continue;
    const unavailable = p.unavailable === true || isKnownOutStatus(p.status, p.available);
    if (unavailable && !logs[String(p.id)]) need.add(String(p.id));
  }
  // Out teammates often have no PrizePicks line. Their recent logs are the
  // vacated-minutes source. Remaining players without a line stay in the
  // allocation pool with role priors rather than extra hot-path fetches.
  const ids = [...need].slice(0, 40);
  await Promise.all(ids.map(async (id) => {
    try { logs[id] = await fetchGameLog(id); }
    catch (_) { logs[id] = logs[id] || []; }
  }));
  return logs;
}

export function attachAbsenceRedistributionToSlate(merged, {
  snapshot = null,
  rosterIndex = null,
  logsById = null,
  teamGamesByTeam = null,
  capturedAt = null,
  priors = null,
  envByEvent = null,
} = {}) {
  const stamp = capturedAt || (snapshot && snapshot.capturedAt) || new Date().toISOString();
  const logs = logsById || {};
  for (const m of merged || []) {
    if (m && m.id != null && !logs[String(m.id)]) logs[String(m.id)] = m.gameLog || [];
  }
  const teams = [...new Set((merged || []).map((m) => normalizeNbaTeam(m && (m.currentTeam || m.team))).filter(Boolean))];
  const plans = {};
  for (const team of teams) {
    const sample = (merged || []).find((m) => sameNbaTeam(m.currentTeam || m.team, team));
    try {
      plans[team] = buildTeamPlan({
        team,
        merged,
        snapshot,
        rosterIndex,
        logsById: logs,
        teamGames: teamGamesByTeam && teamGamesByTeam[team] ? teamGamesByTeam[team] : null,
        tipoff: sample && sample.tipoff,
        slateDate: sample && sample.date,
        gameId: sample && sample.gameId,
        pace: sample && sample.matchup ? sample.matchup.pace : null,
        capturedAt: stamp,
      });
    } catch (_) {
      plans[team] = { applied: false, allocations: {}, vacated: null, confidence: 'low', absenceSource: 'error' };
    }
  }
  for (const m of merged || []) {
    if (!m) continue;
    const team = normalizeNbaTeam(m.currentTeam || m.team) || m.currentTeam;
    const absenceList = snapshotAbsenceList({
      snapshot,
      team,
      selfId: m.id,
      capturedAt: stamp,
    });
    try {
      m.absenceShadow = projectAbsenceRedistribution({
        playerId: m.id,
        pos: m.pos,
        gameLog: m.gameLog || [],
        tipoff: m.tipoff || null,
        slateDate: m.date || null,
        gameId: m.gameId || null,
        isHome: m.isHome,
        matchup: m.matchup || null,
        minutesShadow: m.minutesShadow || null,
        teamPlan: team ? plans[team] : null,
        absenceList,
        role: m.minutesShadow && m.minutesShadow.inputs ? m.minutesShadow.inputs.role : null,
        priors,
        envByEvent,
        capturedAt: stamp,
      });
    } catch (_) {
      m.absenceShadow = {
        ok: false, shadow: true, version: ABSENCE_REDIST_VERSION, reason: 'absence redistribution failed', capturedAt: stamp,
      };
    }
  }
  return merged;
}

export default {
  ABSENCE_REDIST_VERSION,
  ABSENCE_SHADOW_TAG,
  redistributeTeam,
  projectAbsenceRedistribution,
  attachAbsenceRedistributionToSlate,
  compactAbsenceRedistribution,
  vacatedFromLog,
  withWithoutSplit,
  detectReplacementStarter,
  snapshotAbsenceList,
  collectAbsenceLogs,
  buildTeamPlan,
};
