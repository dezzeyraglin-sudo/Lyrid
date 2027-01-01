// Build published digest plays from each game's last pre-tip read.
// Used by the noon catch-up cron and by the morning wrap-up when the stored
// noon list is missing. Never uses live post-tip values.

import { FREE_TEASER } from '../access-config.js';
import { filterPublishedPlays } from './publishedSports.js';
import {
  applyPretipRead,
  gameForDigestPlay,
  gameHasStarted,
  indexSchedule,
  opponentFromMatchup,
  pretipReadFromHistory,
  tipAtForGame,
} from '../nba/tipFreeze.js';
import { isDigestInjuryBlocked, isPublishedDigestPlay } from './serverDigest.js';
import { normalizeNbaTeam, sameNbaTeam } from '../nba/teamAbbr.js';

export const DIGEST_MAX_PLAYS = 8;

export const NBA_MARKET_LABEL = {
  points: 'Points', rebounds: 'Rebounds', assists: 'Assists', pra: 'Pts+Reb+Ast',
  pts_rebs: 'Pts+Reb', pts_asts: 'Pts+Ast', rebs_asts: 'Reb+Ast', threes: '3-Pointers',
};

const nk = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');

function playKey(p) {
  return [p && p.sport, p && p.market, p && p.matchup, p && p.lean].map((x) => String(x || '').toLowerCase()).join('|');
}

export function scheduleReady(schedule) {
  return Array.isArray(schedule) && schedule.length > 0;
}

export function logRowGame(row, schedule) {
  if (!row) return null;
  const byId = indexSchedule(schedule);
  const id = row.game_id || row.gameId;
  if (id != null && byId[String(id)]) return byId[String(id)];
  return null;
}

export function logRowHasStarted(row, schedule, now = new Date()) {
  const game = logRowGame(row, schedule);
  if (game) return gameHasStarted(game, now);
  return false;
}

export function opponentForLogRow(row, schedule) {
  const ctx = row && (row.analysis_context || row.analysisContext) || {};
  if (ctx.opponent) return normalizeNbaTeam(ctx.opponent) || String(ctx.opponent).toUpperCase();
  const fromMatchup = opponentFromMatchup(ctx.matchup);
  if (fromMatchup) return normalizeNbaTeam(fromMatchup) || fromMatchup;
  const game = logRowGame(row, schedule);
  if (!game) return null;
  const home = normalizeNbaTeam(game.home && game.home.abbr) || String(game.home && game.home.abbr || '').toUpperCase();
  const away = normalizeNbaTeam(game.away && game.away.abbr) || String(game.away && game.away.abbr || '').toUpperCase();
  const team = normalizeNbaTeam(ctx.team || row.team) || String(ctx.team || row.team || '').toUpperCase();
  if (team && home && sameNbaTeam(team, home)) return away || null;
  if (team && away && sameNbaTeam(team, away)) return home || null;
  return null;
}

export function pretipLogRow(row, { historyRows = [], schedule = [], now = new Date() } = {}) {
  if (!row) return row;
  const game = logRowGame(row, schedule);
  const tipAt = tipAtForGame(game);
  const started = game ? gameHasStarted(game, now) : false;
  if (row.locked_at && (row.locked_verdict || row.locked_projection != null || row.locked_line != null)) {
    return applyPretipRead(row, { historyRows, tipAt });
  }
  if (started) {
    const snap = pretipReadFromHistory(historyRows, tipAt);
    if (snap) {
      return applyPretipRead({ ...row, rescored_at: row.rescored_at || now.toISOString() }, { historyRows, tipAt });
    }
    return applyPretipRead({ ...row, rescored_at: row.rescored_at || (tipAt || now.toISOString()) }, { historyRows, tipAt });
  }
  return applyPretipRead(row, { historyRows, tipAt });
}

function publishedTakeFromLog(row) {
  if (!row) return false;
  if (isDigestInjuryBlocked(row) || isDigestInjuryBlocked({
    injuryStatus: row.injury_status, designation: row.designation,
  })) return false;
  const verdict = String(row.locked_verdict || row.verdict || '').trim().toUpperCase();
  if (verdict !== 'TAKE') return false;
  const side = String(row.side || '').toLowerCase();
  if (side !== 'over' && side !== 'under') return false;
  const line = row.locked_line != null ? row.locked_line : (row.latest_line != null ? row.latest_line : row.line);
  return row.player && line != null && Number.isFinite(Number(line));
}

function edgeOf(row) {
  const proj = Number(row.locked_projection != null ? row.locked_projection : row.projection);
  const line = Number(row.locked_line != null ? row.locked_line : (row.latest_line != null ? row.latest_line : row.line));
  if (!Number.isFinite(proj) || !Number.isFinite(line)) return 0;
  return Math.abs(proj - line);
}

export function digestPlayFromLogRow(row, schedule) {
  const marketKey = String(row.market || '').toLowerCase();
  const side = String(row.side || '').toLowerCase();
  const line = row.locked_line != null ? row.locked_line : (row.latest_line != null ? row.latest_line : row.line);
  const opp = opponentForLogRow(row, schedule);
  return {
    sport: 'NBA',
    market: NBA_MARKET_LABEL[marketKey] || row.market || 'Prop',
    matchup: [row.player, opp ? `vs ${opp}` : ''].filter(Boolean).join(' '),
    lean: `${side.toUpperCase()} ${line}`.trim(),
    tier: 'STRONG',
    confidence: '',
    sample_n: '',
  };
}

export function freeSampleFromLogRow(row) {
  const marketKey = String(row.market || '').toLowerCase();
  const side = String(row.side || '').toLowerCase();
  const line = row.locked_line != null ? Number(row.locked_line) : (row.latest_line != null ? Number(row.latest_line) : Number(row.line));
  const pickDate = row.date || null;
  return {
    pickId: row.pick_id || (pickDate ? `${pickDate}|${row.player_id != null ? row.player_id : nk(row.player)}|${marketKey}|${side}` : null),
    date: pickDate,
    gameId: row.game_id != null ? String(row.game_id) : null,
    player: row.player,
    playerId: row.player_id != null ? String(row.player_id) : null,
    market: marketKey,
    side,
    line,
    projection: row.locked_projection != null ? Number(row.locked_projection) : (row.projection != null ? Number(row.projection) : null),
    tier: 'STRONG',
  };
}

// Rank TAKE rows the same way the noon digest does, optionally dropping games
// that have already started. `historyByPick` supplies last pre-tip snapshots.
export function buildDigestPlaysFromPretipRows(rows, {
  schedule = [],
  now = new Date(),
  historyByPick = {},
  excludeStarted = true,
  limit = DIGEST_MAX_PLAYS,
} = {}) {
  const prepared = [];
  for (const raw of Array.isArray(rows) ? rows : []) {
    if (!raw) continue;
    if (excludeStarted && scheduleReady(schedule) && logRowHasStarted(raw, schedule, now)) continue;
    if (excludeStarted && scheduleReady(schedule) && !logRowGame(raw, schedule) && raw.game_id) continue;
    const row = pretipLogRow(raw, { historyRows: historyByPick[raw.pick_id] || [], schedule, now });
    if (!publishedTakeFromLog(row)) continue;
    prepared.push(row);
  }
  prepared.sort((a, b) => edgeOf(b) - edgeOf(a));
  const seenPlayers = new Set();
  const plays = [];
  const freeSamples = [];
  for (const row of prepared) {
    const k = row.player_id != null ? 'id:' + row.player_id : 'nm:' + nk(row.player);
    if (seenPlayers.has(k)) continue;
    seenPlayers.add(k);
    const play = digestPlayFromLogRow(row, schedule);
    if (!play.matchup || !play.lean) continue;
    plays.push(play);
    if (freeSamples.length < (FREE_TEASER.picksPerSport || 2)) freeSamples.push(freeSampleFromLogRow(row));
    if (plays.length >= limit) break;
  }
  return {
    plays: filterPublishedPlays(plays).filter(isPublishedDigestPlay),
    freeSamples,
  };
}

export function filterUnstartedDigestPlays(plays, schedule, now = new Date()) {
  if (!scheduleReady(schedule)) return { ok: false, plays: [], reason: 'schedule_unavailable' };
  const kept = [];
  for (const p of Array.isArray(plays) ? plays : []) {
    if (String(p && p.sport || '').toUpperCase() !== 'NBA') {
      kept.push(p);
      continue;
    }
    const game = gameForDigestPlay(p, schedule);
    if (!game) continue;
    if (gameHasStarted(game, now)) continue;
    kept.push(p);
  }
  return { ok: true, plays: kept };
}

export function reconstructNoonPlaysFromCorrections(currentPlays, corrections) {
  let plays = (Array.isArray(currentPlays) ? currentPlays : []).map((p) => ({ ...p }));
  const list = Array.isArray(corrections) ? corrections.slice().reverse() : [];
  for (const c of list) {
    const added = Array.isArray(c && c.added) ? c.added : [];
    const pulled = Array.isArray(c && c.pulled) ? c.pulled : [];
    const addedKeys = new Set(added.map((p) => playKey({ sport: (p && p.sport) || 'NBA', ...p })));
    plays = plays.filter((p) => !addedKeys.has(playKey(p)));
    for (const p of pulled) {
      const play = {
        sport: (p && p.sport) || 'NBA',
        market: p && p.market,
        matchup: p && p.matchup,
        lean: p && p.lean,
        tier: (p && p.tier) || 'STRONG',
      };
      if (!play.matchup || !play.lean) continue;
      if (!plays.some((x) => playKey(x) === playKey(play))) plays.push(play);
    }
  }
  return plays;
}

export function noonPlaysFromRecord(rec) {
  if (!rec || rec.status !== 'recorded') return null;
  if (Array.isArray(rec.originalPlays) && rec.originalPlays.length) return rec.originalPlays;
  if (rec.originalPlays == null && Array.isArray(rec.plays) && rec.plays.length) return rec.plays;
  return null;
}
