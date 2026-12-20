// api/_lib/nba/playerCardInfo.js
//
// Display-only stats for the NBA player card, so it shows the same kind of
// context the WNBA card shows: recent game log, season / L10 / L5 averages,
// minutes, home/away splits, rest, injury status, opponent and game context.
// Built ONLY from data analyze already has in memory (the ESPN game log, the
// schedule, the injury index and the minutes projection) — no new network calls.

import { sameNbaTeam } from './teamAbbr.js';
const DAY = 86400000;
const r1 = (x) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(1));
// ESPN game dates are UTC; an 8 PM ET tip is the next UTC day. Show the US date.
function etDate(iso) {
  if (!iso) return null;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return String(iso).slice(0, 10);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  } catch (_) { return String(iso).slice(0, 10); }
}
const r3 = (x) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(3));

function avg(rows, fn) {
  const v = rows.map(fn).filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

function tsPct(rows) {
  const s = (k) => rows.reduce((a, g) => a + (g[k] || 0), 0);
  const d = 2 * (s('fga') + 0.44 * s('fta'));
  return d > 0 ? s('pts') / d : null;
}

function windowAvg(rows, n) {
  const w = n ? rows.slice(0, n) : rows;
  if (!w.length) return null;
  return {
    gp: w.length,
    min: r1(avg(w, (g) => g.min)),
    pts: r1(avg(w, (g) => g.pts)),
    reb: r1(avg(w, (g) => g.reb)),
    ast: r1(avg(w, (g) => g.ast)),
    fg3m: r1(avg(w, (g) => g.fg3m)),
    fga: r1(avg(w, (g) => g.fga)),
    tsPct: r3(tsPct(w)),
  };
}

function splitAvg(rows) {
  if (!rows.length) return { gp: 0 };
  return {
    gp: rows.length,
    min: r1(avg(rows, (g) => g.min)),
    pts: r1(avg(rows, (g) => g.pts)),
    reb: r1(avg(rows, (g) => g.reb)),
    ast: r1(avg(rows, (g) => g.ast)),
  };
}

function seasonYear(label) {
  const m = String(label || '').match(/(\d{4})/);
  return m ? Number(m[1]) : null;
}

/**
 * gameLog: newest-first rows from espnClient.fetchPlayerGameLog
 * game:    { opponent, isHome, spread, date } from the schedule index
 * opts:    { slateDate, injury, teammatesOut:[{name,status}], drivers, scheduleTotal, projTotal }
 */
export function buildPlayerCardInfo(m, gameLog, game, mm, opts = {}) {
  const tip = game?.date ? Date.parse(game.date) : NaN;
  // Only games played BEFORE this tip-off (a finished game from the same night
  // must never show up as "recent" for a slate that is being re-analyzed).
  const prior = (gameLog || []).filter((g) => {
    if (!g || !(g.min > 0)) return false;
    const t = Date.parse(g.date);
    return Number.isNaN(tip) || Number.isNaN(t) ? true : t < tip - 3 * 3600000;
  });
  // Season averages use the newest season present in the log only.
  const newestSeason = prior.length ? seasonYear(prior[0].seasonType) : null;
  const seasonRows = newestSeason == null ? prior : prior.filter((g) => seasonYear(g.seasonType) === newestSeason);

  let restDays = null;
  if (prior.length && !Number.isNaN(tip)) {
    const last = Date.parse(prior[0].date);
    if (!Number.isNaN(last)) restDays = Math.max(0, Math.round((tip - last) / DAY) - 1);
  }
  const b2b = !!(mm?.flags?.b2b) || (restDays != null && restDays === 0);

  const inj = opts.injury || null;
  const status = m?.injuryStatus || (inj && inj.available === false ? 'Out' : null) || null;

  const vsOpp = game?.opponent ? seasonRows.filter((g) => sameNbaTeam(g.opponent, game.opponent)) : [];

  const info = {
    position: m?.pos || null,
    isHome: game ? !!game.isHome : null,
    spread: game && game.spread != null ? game.spread : null,
    gameTotal: opts.scheduleTotal ?? null,
    projGameTotal: opts.projTotal ?? null,
    tipoff: game?.date || null,
    injury: {
      status: status || (inj?.status && !/^active$/i.test(inj.status) ? inj.status : null),
      detail: inj?.type && !/^(out|active)$/i.test(inj.type) ? inj.type : null,
    },
    teammatesOut: (opts.teammatesOut || []).slice(0, 6),
    minutes: mm && mm.ok ? {
      proj: mm.projMinutes,
      floor: mm.floor,
      ceiling: mm.ceiling,
      base: mm.baseMean,
      l5: r1(avg(prior.slice(0, 5), (g) => g.min)),
      l10: r1(avg(prior.slice(0, 10), (g) => g.min)),
      season: r1(avg(seasonRows, (g) => g.min)),
      cv: mm.cv,
      b2b,
      restDays,
    } : {
      l5: r1(avg(prior.slice(0, 5), (g) => g.min)),
      l10: r1(avg(prior.slice(0, 10), (g) => g.min)),
      season: r1(avg(seasonRows, (g) => g.min)),
      b2b,
      restDays,
    },
    restDays,
    b2b,
    usageRate: opts.drivers?.usgPct ?? null,
    season: windowAvg(seasonRows, 0),
    l10: windowAvg(prior, 10),
    l5: windowAvg(prior, 5),
    splits: {
      home: splitAvg(seasonRows.filter((g) => g.homeAway === 'home')),
      away: splitAvg(seasonRows.filter((g) => g.homeAway === 'away')),
    },
    vsOpponent: vsOpp.length ? {
      n: vsOpp.length,
      pts: r1(avg(vsOpp, (g) => g.pts)),
      reb: r1(avg(vsOpp, (g) => g.reb)),
      ast: r1(avg(vsOpp, (g) => g.ast)),
    } : null,
    log: prior.slice(0, 10).map((g) => ({
      date: etDate(g.date),
      opp: g.opponent || null,
      ha: g.homeAway || null,
      min: g.min ?? null,
      pts: g.pts ?? null,
      reb: g.reb ?? null,
      ast: g.ast ?? null,
      fg3m: g.fg3m ?? null,
    })),
  };
  info.minutesRisk = assessMinutesRiskDisplay(prior, info, m, mm);
  return info;
}

// Hit counts of a market's past results against today's line, for the card.
export function hitRatesForLine(log, market, line) {
  if (!Array.isArray(log) || line == null) return null;
  const vals = log.map((g) => {
    const pts = g.pts || 0, reb = g.reb || 0, ast = g.ast || 0;
    switch (market) {
      case 'points': return g.pts;
      case 'rebounds': return g.reb;
      case 'assists': return g.ast;
      case 'pra': return pts + reb + ast;
      case 'pts_rebs': return pts + reb;
      case 'pts_asts': return pts + ast;
      case 'rebs_asts': return reb + ast;
      case 'threes': return g.fg3m;
      default: return null;
    }
  }).filter((v) => v != null);
  if (!vals.length) return null;
  const count = (arr) => ({
    over: arr.filter((v) => v > line).length,
    under: arr.filter((v) => v < line).length,
    push: arr.filter((v) => v === line).length,
    n: arr.length,
  });
  return { l5: count(vals.slice(0, 5)), l10: count(vals) };
}

export default { buildPlayerCardInfo, hitRatesForLine };

// ---------------------------------------------------------------------------
// Display-only "minutes risk" read for the player card.
//
// The engine's schemeFlags.minutesRisk is a scoring input and fires for almost
// any caution (every back-to-back, any projected minutes under 28 even for a
// bench player whose normal role is 20, any offseason team change). That made
// "min risk" show on most cards. This read is ONLY used for what the card and
// the verdict reason display; it never feeds isBet / tier / schemeScore.
//
// Flag only when there is a concrete minutes threat:
//   1. injury designation that can limit or scratch him (out / doubtful /
//      questionable / day-to-day / game-time decision)
//   2. projected minutes cut below 75% of his own baseline (minutes model's
//      reducedMinutes zone)
//   3. swingy minutes: last-10 minutes CV >= 0.30 (today's slate: median 0.17,
//      75th pct 0.22, ~top 15% are >= 0.30)
//   4. falling minutes: last-3 average down >= 25% vs the prior 7 games
//   5. returning from an absence of 10+ days with fewer than 3 games back
//   6. blowout spread (|spread| >= 12, the minutes model's blowout line) for a
//      rotation player who could be pulled early
// Back-to-back alone, a bench role, or a team change alone are not flagged.
export const MINUTES_RISK_DISPLAY = {
  swingCv: 0.30,
  fallingDrop: 0.25,
  returnGapDays: 10,
  returnGamesBack: 3,
  blowoutSpread: 12,
  blowoutMinMinutes: 18,
  cutRatio: 0.75,
};

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

export function assessMinutesRiskDisplay(prior, info, m, mm) {
  const C = MINUTES_RISK_DISPLAY;
  const reasons = [];
  const status = String((info?.injury && info.injury.status) || m?.injuryStatus || '').toLowerCase();
  const isOut = /\bout\b/.test(status);
  if (isOut || /doubt|question|day-to-day|day to day|gtd|game time/.test(status)) {
    reasons.push(isOut ? 'listed out' : 'injury status ' + status);
  }

  const proj = mm && mm.ok ? mm.projMinutes : null;
  const base = mm && mm.ok ? mm.baseMean : null;
  if (!isOut && ((mm?.flags?.reducedMinutes) || (proj != null && base > 0 && proj < C.cutRatio * base))) {
    reasons.push('projected minutes well below normal');
  }

  const mins = (prior || []).slice(0, 10).map((g) => g.min).filter((x) => x > 0);
  let cv = null, drop = null;
  if (mins.length >= 5) {
    const mu = mean(mins);
    cv = mu > 0 ? Math.sqrt(mean(mins.map((x) => (x - mu) ** 2))) / mu : null;
    if (cv != null && cv >= C.swingCv) reasons.push('minutes swing game to game');
    const l3 = mean(mins.slice(0, 3)), prev = mean(mins.slice(3));
    if (prev > 0) {
      drop = (l3 - prev) / prev;
      if (drop <= -C.fallingDrop) reasons.push('minutes falling lately');
    }
  }

  // return from absence: a 10+ day gap between games, counting games played since
  const dates = (prior || []).map((g) => Date.parse(g.date)).filter((t) => !Number.isNaN(t));
  let returning = false;
  const rest = info?.restDays;
  if (rest != null && rest >= C.returnGapDays) returning = true;
  for (let i = 0; i < Math.min(dates.length - 1, C.returnGamesBack - 1); i++) {
    if ((dates[i] - dates[i + 1]) / DAY >= C.returnGapDays) returning = true;
  }
  if (returning && !isOut) reasons.push('just back from an absence');

  const spread = info?.spread;
  const roleMin = base ?? mean(mins);
  if (spread != null && Math.abs(spread) >= C.blowoutSpread && roleMin != null && roleMin >= C.blowoutMinMinutes) {
    reasons.push('blowout spread, starters can sit late');
  }

  return {
    flag: reasons.length > 0,
    reasons,
    cv: cv == null ? null : +cv.toFixed(3),
    drop: drop == null ? null : +drop.toFixed(3),
  };
}
