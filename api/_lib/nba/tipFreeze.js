// api/_lib/nba/tipFreeze.js
// Freeze NBA prop-log reads at tip-off. A game has started when ESPN status is
// no longer pre (STATUS_SCHEDULED / state pre) or when the scheduled tip time
// has passed. Live and final boards, depleted PrizePicks slates, and in-game
// lines must not rewrite verdict, projection, latest_line, or superseded.

import { fetchSchedule } from './espnClient.js';

export const _test = { fetchSchedule: null, now: null };

const PRE_STATUS = /scheduled|^pre$|status_scheduled/i;
const STARTED_STATUS = /in_progress|in progress|halftime|end of|final|postponed|delayed|status_final|status_in_progress/i;

export function isPregameStatus(status) {
  const s = String(status || '').trim();
  if (!s) return false;
  if (STARTED_STATUS.test(s) && !PRE_STATUS.test(s)) return false;
  return PRE_STATUS.test(s);
}

export function tipTimeMs(tipoff) {
  if (tipoff == null || tipoff === '') return NaN;
  if (typeof tipoff === 'number' && Number.isFinite(tipoff)) return tipoff;
  return Date.parse(String(tipoff));
}

// True when this game must no longer be rescored.
export function gameHasStarted(game, now = new Date()) {
  if (!game) return false;
  const status = game.status || game.gameStatus || game.state || null;
  if (status && !isPregameStatus(status)) return true;
  const tip = tipTimeMs(game.date || game.tipoff || game.startTime || game.tipAt);
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (Number.isFinite(tip) && Number.isFinite(nowMs) && nowMs >= tip) return true;
  return false;
}

export function indexSchedule(schedule) {
  const byId = {};
  for (const g of schedule || []) {
    const id = g && (g.eventId || g.gameId || g.id);
    if (id == null || id === '') continue;
    byId[String(id)] = g;
  }
  return byId;
}

export function gameForPick(pick, scheduleById) {
  if (!pick) return null;
  const id = pick.gameId || pick.game_id;
  if (id != null && scheduleById && scheduleById[String(id)]) return scheduleById[String(id)];
  if (pick.tipoff || pick.gameStatus || pick.status) {
    return {
      eventId: id || null,
      date: pick.tipoff || pick.dateTip || null,
      status: pick.gameStatus || pick.status || null,
    };
  }
  return null;
}

export function pickHasStarted(pick, scheduleById, now = new Date()) {
  const game = gameForPick(pick, scheduleById);
  if (game && gameHasStarted(game, now)) return true;
  // Row-level fallback when the schedule lookup missed but the pick carries tip/status.
  if (pick && (pick.tipoff || pick.gameStatus)) {
    return gameHasStarted({ date: pick.tipoff, status: pick.gameStatus }, now);
  }
  return false;
}

export function yyyymmdd(isoDate) {
  return String(isoDate || '').replace(/-/g, '');
}

export async function loadScheduleForDate(date) {
  // Unit tests mock global fetch for Supabase. Hitting ESPN from those mocks
  // would consume scripted responses. Opt in with _test.fetchSchedule, or
  // fetch for real when the Supabase URL is not the example test host.
  const loader = _test.fetchSchedule
    || ((process.env.SUPABASE_URL || '').includes('example.supabase.co') ? async () => [] : fetchSchedule);
  try {
    const rows = await loader(yyyymmdd(date));
    return Array.isArray(rows) ? rows : [];
  } catch (_) {
    return [];
  }
}

export async function loadSchedulesForDates(dates) {
  const out = {};
  for (const date of [...new Set((dates || []).filter(Boolean))]) {
    out[date] = await loadScheduleForDate(date);
  }
  return out;
}

export function tipAtForGame(game) {
  const tip = tipTimeMs(game && (game.date || game.tipoff));
  return Number.isFinite(tip) ? new Date(tip).toISOString() : null;
}

// Digest plays look like { matchup: "Zion Williamson vs DET" }. Map opponent
// abbr onto the ESPN game so a started game cannot be pulled or added.
export function opponentFromMatchup(matchup) {
  const m = String(matchup || '').match(/\s+(?:vs\.?|@)\s+([A-Za-z]{2,4})\s*$/i);
  return m ? m[1].toUpperCase() : null;
}

export function gameForDigestPlay(play, schedule) {
  const opp = opponentFromMatchup(play && play.matchup);
  if (!opp) return null;
  const want = opp === 'GSW' ? 'GS' : opp === 'NOP' ? 'NO' : opp === 'NYK' ? 'NY'
    : opp === 'SAS' ? 'SA' : opp === 'UTA' ? 'UTAH' : opp === 'WAS' ? 'WSH' : opp;
  for (const g of schedule || []) {
    const home = String(g?.home?.abbr || '').toUpperCase();
    const away = String(g?.away?.abbr || '').toUpperCase();
    if (home === want || away === want || home === opp || away === opp) return g;
  }
  return null;
}

export function digestPlayHasStarted(play, schedule, now = new Date()) {
  if (String(play && play.sport || '').toUpperCase() !== 'NBA') return false;
  const game = gameForDigestPlay(play, schedule);
  return gameHasStarted(game, now);
}

export function digestScheduleReady(schedule) {
  return Array.isArray(schedule) && schedule.length > 0;
}

// Fail closed: a missing schedule or an unmatched NBA play is treated as
// unknown, never as "not started".
export function digestPlayFreezeState(play, schedule, now = new Date()) {
  if (String(play && play.sport || '').toUpperCase() !== 'NBA') return 'open';
  if (!digestScheduleReady(schedule)) return 'unknown';
  const game = gameForDigestPlay(play, schedule);
  if (!game) return 'unknown';
  return gameHasStarted(game, now) ? 'started' : 'open';
}

// Keep posted plays whose games have started. Drop live-board adds from started
// games. Pre-tip games still follow the live TAKE list. If the schedule is
// missing or any NBA play cannot be matched, keep the previous list unchanged.
export function freezeDigestPlays(prevPlays, nextPlays, schedule, now = new Date()) {
  const prev = Array.isArray(prevPlays) ? prevPlays : [];
  const next = Array.isArray(nextPlays) ? nextPlays : [];
  if (!digestScheduleReady(schedule)) return prev.slice();
  const unknown = [...prev, ...next].some((p) => digestPlayFreezeState(p, schedule, now) === 'unknown');
  if (unknown) return prev.slice();
  const startedPrev = prev.filter((p) => digestPlayFreezeState(p, schedule, now) === 'started');
  const openNext = next.filter((p) => digestPlayFreezeState(p, schedule, now) === 'open');
  const seen = new Set();
  const out = [];
  for (const p of [...startedPrev, ...openNext]) {
    const key = [p && p.sport, p && p.market, p && p.matchup, p && p.lean].map((x) => String(x || '').toLowerCase()).join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

// Last pre-tip read for grading / records. Prefer a lock written at tip, then
// the last history snapshot captured before tip, then opening_* when the live
// row was rewritten after tip, else the current row.
export function pretipReadFromHistory(historyRows, tipAt) {
  const tipMs = tipTimeMs(tipAt);
  if (!Number.isFinite(tipMs)) return null;
  let best = null;
  for (const h of historyRows || []) {
    const t = tipTimeMs(h && h.captured_at);
    if (!Number.isFinite(t) || t >= tipMs) continue;
    if (!best || t >= tipTimeMs(best.captured_at)) best = h;
  }
  return best;
}

export function applyPretipRead(row, { historyRows = [], tipAt = null } = {}) {
  if (!row) return row;
  if (row.locked_at && (row.locked_verdict || row.locked_projection != null || row.locked_line != null)) {
    return {
      ...row,
      verdict: row.locked_verdict != null ? row.locked_verdict : row.verdict,
      projection: row.locked_projection != null ? row.locked_projection : row.projection,
      latest_line: row.locked_line != null ? row.locked_line : row.latest_line,
      verdict_side: row.locked_verdict_side != null ? row.locked_verdict_side : row.verdict_side,
      pretip_source: 'locked',
    };
  }
  const rescoredMs = tipTimeMs(row.rescored_at);
  const tipMs = tipTimeMs(tipAt);
  const postTip = Number.isFinite(rescoredMs) && Number.isFinite(tipMs) && rescoredMs >= tipMs;
  if (!postTip) return { ...row, pretip_source: 'live' };
  const snap = pretipReadFromHistory(historyRows, tipAt);
  if (snap) {
    return {
      ...row,
      verdict: snap.verdict != null ? snap.verdict : row.verdict,
      projection: snap.projection != null ? snap.projection : row.projection,
      latest_line: snap.latest_line != null ? snap.latest_line : (snap.line != null ? snap.line : row.latest_line),
      verdict_side: snap.verdict_side != null ? snap.verdict_side : row.verdict_side,
      superseded: false,
      pretip_source: 'history',
    };
  }
  return {
    ...row,
    verdict: row.opening_verdict != null ? row.opening_verdict : row.verdict,
    projection: row.opening_projection != null ? row.opening_projection : row.projection,
    latest_line: row.line != null ? row.line : row.latest_line,
    superseded: false,
    pretip_source: 'opening',
  };
}
