// api/_lib/nba/roleLog.js
//
// Shadow starter / bench / minutes logging for nba_prop_log.
// Records the role information available before tip-off, then the ESPN box
// facts after the game. Does not change projections, calibration, or
// TAKE / LEAN / AVOID. Unknown stays unknown — never defaulted to bench.

const CORE = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba';
const UA = 'curl/8.5.0';
const LINEUP_TIMEOUT_MS = 8000;

const asNum = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const round3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);

function mean(vals) {
  return vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : null;
}

// true / false only. Missing or non-boolean stays unknown.
export function knownStarter(v) {
  if (v === true) return true;
  if (v === false) return false;
  return null;
}

export function roleFromStarter(started) {
  if (started === true) return 'starter';
  if (started === false) return 'bench';
  return null;
}

// Keep only games that tipped before this slate's tip-off so a re-analyze
// after the game cannot leak tonight's minutes or starter flag into pregame.
export function priorGameLog(gameLog, { tipoff = null, slateDate = null } = {}) {
  const tip = tipoff ? Date.parse(tipoff) : NaN;
  const slate = slateDate ? String(slateDate).slice(0, 10) : null;
  return (gameLog || []).filter((g) => {
    if (!g) return false;
    const t = Date.parse(g.date);
    if (!Number.isNaN(tip) && !Number.isNaN(t)) return t < tip;
    if (slate && g.date) {
      const day = String(g.date).slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) return day < slate;
    }
    return true;
  });
}

export function recentMinutesFromLog(gameLog, opts = {}) {
  const prior = priorGameLog(gameLog, opts).filter((g) => g.min != null && Number(g.min) > 0);
  const mins = prior.map((g) => Number(g.min)).filter((n) => Number.isFinite(n));
  return {
    games: mins.length,
    minL5: round1(mean(mins.slice(0, 5))),
    minL10: round1(mean(mins.slice(0, 10))),
    lastGameDate: prior[0] && prior[0].date ? prior[0].date : null,
  };
}

export function startingHistoryOf({ gs = null, g = null } = {}) {
  const games = asNum(g);
  const starts = asNum(gs);
  if (games == null || games <= 0 || starts == null) {
    return { gs: starts, g: games, gsRatio: null };
  }
  return { gs: starts, g: games, gsRatio: round3(starts / games) };
}

// Season start rate is an estimate, never a confirmed starter/bench label.
export function estimatedRoleFromHistory(gsRatio) {
  if (gsRatio == null || !Number.isFinite(Number(gsRatio))) return null;
  const r = Number(gsRatio);
  if (r >= 0.7) return 'starter';
  if (r <= 0.3) return 'bench';
  return 'mixed';
}

export function pregameRoleSnapshot({
  gameLog = [],
  tipoff = null,
  slateDate = null,
  gs = null,
  g = null,
  seasonMpg = null,
  projMinutes = null,
  confirmedStarter = null,
  confirmedSource = null,
  capturedAt = null,
} = {}) {
  const confirmed = knownStarter(confirmedStarter);
  const history = startingHistoryOf({ gs, g });
  const recent = recentMinutesFromLog(gameLog, { tipoff, slateDate });
  return {
    shadow: true,
    capturedAt: capturedAt || new Date().toISOString(),
    confirmed: {
      starter: confirmed,
      role: roleFromStarter(confirmed),
      source: confirmed == null ? null : (confirmedSource || 'espn_lineup'),
    },
    history: {
      gs: history.gs,
      g: history.g,
      gsRatio: history.gsRatio,
      estimatedRole: estimatedRoleFromHistory(history.gsRatio),
      estimatedRoleSource: history.gsRatio == null ? null : 'season_gs_ratio',
    },
    recentMinutes: {
      minL5: recent.minL5,
      minL10: recent.minL10,
      seasonMpg: asNum(seasonMpg),
      games: recent.games,
      lastGameDate: recent.lastGameDate,
    },
    projMinutes: asNum(projMinutes),
  };
}

export function postgameRoleFacts(bp, projMinutes = null) {
  const started = bp ? knownStarter(bp.starter) : null;
  const minutes = bp ? asNum(bp.min) : null;
  const proj = asNum(projMinutes);
  return {
    started,
    role: roleFromStarter(started),
    minutes,
    projMinutes: proj,
    minutesDelta: minutes != null && proj != null ? round1(minutes - proj) : null,
    dnp: bp && bp.dnp != null ? !!bp.dnp : null,
    source: bp ? 'espn_box' : null,
    recordedAt: new Date().toISOString(),
  };
}

// Merge postgame facts onto analysis_context without touching the pregame snapshot.
export function mergeRolePostgame(analysisContext, postgame) {
  const ctx = analysisContext && typeof analysisContext === 'object' && !Array.isArray(analysisContext)
    ? { ...analysisContext }
    : {};
  const prevRole = ctx.role && typeof ctx.role === 'object' && !Array.isArray(ctx.role)
    ? { ...ctx.role }
    : {};
  const pregame = prevRole.pregame != null ? prevRole.pregame : (ctx.rolePregame || null);
  ctx.role = {
    ...prevRole,
    pregame,
    postgame: postgame || null,
  };
  return ctx;
}

export function projMinutesFromContext(analysisContext) {
  if (!analysisContext || typeof analysisContext !== 'object') return null;
  const pre = analysisContext.role && analysisContext.role.pregame;
  if (pre && pre.projMinutes != null) return asNum(pre.projMinutes);
  return asNum(analysisContext.projMinutes);
}

// ESPN's pregame competition roster marks every player starter:false / DNP.
// Trust a lineup only when the team has exactly five starter:true flags.
export function confirmedLineupFromEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const starters = list.filter((e) => e && e.starter === true);
  if (starters.length !== 5) return null;
  const byId = {};
  for (const e of list) {
    const id = e && (e.playerId != null ? e.playerId : e.id);
    if (id == null) continue;
    const started = knownStarter(e.starter);
    if (started == null) continue;
    byId[String(id)] = started;
  }
  return Object.keys(byId).length ? byId : null;
}

export function isPregameStatus(status) {
  const s = String(status || '');
  if (!s) return false;
  if (/final|in_progress|in progress|halftime|end of|delayed/i.test(s) && !/scheduled/i.test(s)) return false;
  return /scheduled|pre/i.test(s) || s === 'STATUS_SCHEDULED';
}

async function espnGetJson(url, { timeout = LINEUP_TIMEOUT_MS } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`ESPN ${res.status} ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTeamRosterEntries(eventId, teamId) {
  const url = `${CORE}/events/${eventId}/competitions/${eventId}/competitors/${teamId}/roster?lang=en&region=us`;
  const data = await espnGetJson(url);
  return Array.isArray(data && data.entries) ? data.entries : [];
}

// Best-effort confirmed starters for games that have not tipped.
// Returns { [playerId]: true|false }. Missing ids stay unknown.
export async function fetchConfirmedStarters(schedule) {
  const out = {};
  for (const g of schedule || []) {
    if (!g || !g.eventId || !isPregameStatus(g.status)) continue;
    const teamIds = [g.home && g.home.id, g.away && g.away.id].filter((id) => id != null);
    for (const teamId of teamIds) {
      try {
        const entries = await fetchTeamRosterEntries(g.eventId, teamId);
        const confirmed = confirmedLineupFromEntries(entries);
        if (!confirmed) continue;
        Object.assign(out, confirmed);
      } catch (_) { /* unknown stays unknown */ }
    }
  }
  return out;
}

export default {
  knownStarter,
  roleFromStarter,
  priorGameLog,
  recentMinutesFromLog,
  startingHistoryOf,
  estimatedRoleFromHistory,
  pregameRoleSnapshot,
  postgameRoleFacts,
  mergeRolePostgame,
  projMinutesFromContext,
  confirmedLineupFromEntries,
  isPregameStatus,
  fetchConfirmedStarters,
};
