#!/usr/bin/env node
// Chronological, out-of-sample backtest for the shadow NBA minutes model.
//
// Minutes features use only games and availability known before tip.
// ESPN pickcenter spreads are the historical stand-in for the pregame spread;
// they are not timestamped prediction-time snapshots. Actual minutes, final
// margin, and box-score starter flags are outcomes or diagnostics, never inputs.
//
//   node scripts/nba-shadow-minutes-backtest.mjs --props /tmp/nba-shadow-props.json
//   node scripts/nba-shadow-minutes-backtest.mjs --from 2026-11-19 --to 2026-12-30 --props ...
//
// Writes reports/nba-shadow-minutes-backtest.json. Does not write to Supabase.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchSchedule, fetchGameSummary } from '../api/_lib/nba/espnClient.js';
import {
  projectShadowMinutes,
  minutesBaseline,
  SHADOW_MINUTES_VERSION,
} from '../api/_lib/nba/shadowMinutesModel.js';
import {
  gradeSide,
  sideFromPred,
  clusteredBootstrapDiff,
  median,
} from '../api/_lib/nba/marketRelativeEval.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const FROM = arg('--from', '2026-11-19');
const TO = arg('--to', '2026-12-30');
const HISTORY_FROM = arg('--history-from', '2026-10-21');
const PROPS_PATH = arg('--props', null);
const CACHE = arg('--cache', '/tmp/nba-shadow-minutes-cache');
const OOS_FROM = arg('--oos-from', '2026-12-12');
const OUT = arg('--out', path.join(ROOT, 'reports/nba-shadow-minutes-backtest.json'));

function yyyymmdd(iso) { return String(iso).replace(/-/g, ''); }
function dayList(from, to) {
  const out = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

async function cachedJson(file, loader) {
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const data = await loader();
  fs.writeFileSync(file, JSON.stringify(data));
  return data;
}

function teamSpread(summary, teamAbbr, homeAbbr) {
  const lines = summary && summary.lines;
  if (!lines || lines.spread == null) return null;
  // fetchGameSummary lines.spread is the favorite's signed spread from parseSpreadDetails
  // via DraftKings details, e.g. "ATL -5.5" => spread -5.5, favAbbr ATL.
  const fav = lines.favAbbr;
  const mag = Math.abs(Number(lines.spread));
  if (!fav || !Number.isFinite(mag)) return null;
  const teamFav = String(fav).toUpperCase() === String(teamAbbr).toUpperCase();
  // Home favorite ATL -5.5 => ATL spread -5.5. Away favorite => away -mag, home +mag.
  return teamFav ? -mag : mag;
}

function marketLine(row) {
  if (row.locked_line != null && Number.isFinite(Number(row.locked_line))) return Number(row.locked_line);
  if (row.line != null && Number.isFinite(Number(row.line))) return Number(row.line);
  return null;
}

function maeBias(rows, predOf, actOf) {
  let n = 0, abs = 0, signed = 0;
  for (const r of rows) {
    const p = predOf(r);
    const a = actOf(r);
    if (p == null || a == null) continue;
    n += 1;
    abs += Math.abs(p - a);
    signed += p - a;
  }
  return {
    n,
    mae: n ? +(abs / n).toFixed(3) : null,
    bias: n ? +(signed / n).toFixed(3) : null,
  };
}

function segment(rows, pred) {
  return rows.filter(pred);
}

async function loadEspn({ from, to }) {
  ensureDir(CACHE);
  const games = [];
  for (const day of dayList(from, to)) {
    const schedFile = path.join(CACHE, `sched-${day}.json`);
    let schedule;
    try {
      schedule = await cachedJson(schedFile, () => fetchSchedule(yyyymmdd(day)));
    } catch (e) {
      console.warn('schedule failed', day, e.message);
      continue;
    }
    for (const g of schedule || []) {
      if (!g || !g.eventId) continue;
      const sumFile = path.join(CACHE, `sum-${g.eventId}.json`);
      let summary;
      try {
        summary = await cachedJson(sumFile, async () => {
          await sleep(40);
          return fetchGameSummary(g.eventId);
        });
      } catch (e) {
        console.warn('summary failed', g.eventId, e.message);
        continue;
      }
      const home = g.home?.abbr;
      const away = g.away?.abbr;
      const homeScore = g.home?.score;
      const awayScore = g.away?.score;
      const margin = (homeScore != null && awayScore != null) ? Math.abs(Number(homeScore) - Number(awayScore)) : null;
      games.push({
        eventId: String(g.eventId),
        date: g.date || `${day}T00:00:00Z`,
        day,
        home,
        away,
        homeScore,
        awayScore,
        margin,
        status: summary.status || g.status,
        lines: summary.lines || null,
        players: (summary.players || []).map((p) => ({
          id: p.id != null ? String(p.id) : null,
          name: p.name,
          pos: p.pos,
          team: p.team,
          starter: p.starter === true,
          dnp: !!p.dnp,
          min: p.min,
          pts: p.pts,
          reb: p.reb,
          ast: p.ast,
        })),
      });
    }
    process.stdout.write(`espn ${day} games=${(schedule || []).length}\n`);
  }
  games.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.eventId).localeCompare(String(b.eventId)));
  return games;
}

function buildIndexes(games) {
  const byPlayer = new Map();
  const teamGames = new Map();
  for (const g of games) {
    const teams = [g.home, g.away].filter(Boolean);
    for (const team of teams) {
      const key = String(team).toUpperCase();
      if (!teamGames.has(key)) teamGames.set(key, []);
      teamGames.get(key).push({
        eventId: g.eventId,
        date: g.date,
        day: g.day,
        players: g.players.filter((p) => String(p.team).toUpperCase() === key),
      });
    }
    for (const p of g.players) {
      if (!p.id) continue;
      if (!byPlayer.has(p.id)) byPlayer.set(p.id, []);
      byPlayer.get(p.id).push({
        eventId: g.eventId,
        date: g.date,
        day: g.day,
        opponent: p.team === g.home ? g.away : g.home,
        team: p.team,
        min: p.min,
        pts: p.pts,
        reb: p.reb,
        ast: p.ast,
        starter: p.starter,
        dnp: p.dnp,
      });
    }
  }
  for (const rows of byPlayer.values()) {
    rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  }
  return { byPlayer, teamGames };
}

function priorTeamGames(teamGames, team, tipoff, day) {
  const rows = teamGames.get(String(team).toUpperCase()) || [];
  const tip = Date.parse(tipoff);
  return rows.filter((g) => {
    const t = Date.parse(g.date);
    if (!Number.isNaN(tip) && !Number.isNaN(t)) return t < tip;
    return g.day < day;
  }).sort((a, b) => String(b.date).localeCompare(String(a.date)));
}

function recentMpg(playerGames, n = 5) {
  const mins = (playerGames || []).filter((g) => g.min > 0).slice(0, n).map((g) => g.min);
  return mins.length ? mins.reduce((s, x) => s + x, 0) / mins.length : null;
}

function startRate(playerGames, n = 10) {
  const rows = (playerGames || []).filter((g) => g.min > 0).slice(0, n);
  if (!rows.length) return null;
  return rows.filter((g) => g.starter).length / rows.length;
}

// Pregame absence proxy: a rotation teammate who missed the last two team
// games. Missing one game is often rest or a coach decision, and treating that
// as an absence inflated shadow minutes. Tonight's DNP is not used.
function pregameAbsences({ team, playerId, teamGames, byPlayer, tipoff, day }) {
  const prior = priorTeamGames(teamGames, team, tipoff, day);
  if (prior.length < 2) return [];
  const lastTwo = prior.slice(0, 2);
  const window = prior.slice(0, 6);
  const ids = new Set();
  for (const g of window) for (const p of g.players) if (p.id) ids.add(p.id);
  const played = lastTwo.map((g) => new Set(g.players.filter((p) => p.min > 0).map((p) => p.id)));
  const out = [];
  for (const id of ids) {
    if (id === String(playerId)) continue;
    if (played[0].has(id) || played[1].has(id)) continue;
    const hist = (byPlayer.get(id) || []).filter((g) => Date.parse(g.date) < Date.parse(tipoff) && g.min > 0);
    const mpg = recentMpg(hist, 5);
    if (mpg == null || mpg < 16) continue;
    out.push({
      id,
      pos: hist[0]?.pos || null,
      unavailable: true,
      mpg,
      baselineMin: mpg,
      gsRatio: startRate(hist, 10),
    });
  }
  return out;
}

function availableTeammates({ team, playerId, teamGames, byPlayer, tipoff, day }) {
  const prior = priorTeamGames(teamGames, team, tipoff, day);
  const ids = new Set();
  for (const g of prior.slice(0, 5)) for (const p of g.players) if (p.id && p.min > 0) ids.add(p.id);
  const abs = new Set(pregameAbsences({ team, playerId, teamGames, byPlayer, tipoff, day }).map((t) => t.id));
  const out = [];
  for (const id of ids) {
    if (id === String(playerId) || abs.has(id)) continue;
    const hist = (byPlayer.get(id) || []).filter((g) => Date.parse(g.date) < Date.parse(tipoff));
    const mpg = recentMpg(hist.filter((g) => g.min > 0), 5);
    out.push({
      id,
      pos: hist[0]?.pos || null,
      unavailable: false,
      mpg,
      baselineMin: mpg,
      gsRatio: startRate(hist.filter((g) => g.min > 0), 10),
    });
  }
  return out;
}

function scoreMinutes(rows) {
  const pack = (subset) => ({
    n: subset.length,
    games: new Set(subset.map((r) => r.gameId)).size,
    shadow: maeBias(subset, (r) => r.shadowMin, (r) => r.actualMin),
    last10: maeBias(subset, (r) => r.last10, (r) => r.actualMin),
    lyrid: maeBias(subset.filter((r) => r.lyridMin != null), (r) => r.lyridMin, (r) => r.actualMin),
    shadowMinusLast10Mae: clusteredBootstrapDiff(
      subset.map((r) => ({ ...r, game_id: r.gameId, actual: r.actualMin })),
      (xs) => { const m = maeBias(xs, (r) => r.shadowMin, (r) => r.actualMin); return { n: m.n, rate: m.mae }; },
      (xs) => { const m = maeBias(xs, (r) => r.last10, (r) => r.actualMin); return { n: m.n, rate: m.mae }; },
      { draws: 400, seed: 7 },
    ),
  });
  return {
    overall: pack(rows),
    blowout20: pack(segment(rows, (r) => r.actualMargin != null && r.actualMargin >= 20)),
    proj32: pack(segment(rows, (r) => r.shadowMin != null && r.shadowMin >= 32)),
    last10_32: pack(segment(rows, (r) => r.last10 != null && r.last10 >= 32)),
    bench: pack(segment(rows, (r) => r.role === 'bench')),
    starter: pack(segment(rows, (r) => r.role === 'starter')),
    twoPlusOut: pack(segment(rows, (r) => (r.teammatesOut || 0) >= 2)),
    spreadMissing: pack(segment(rows, (r) => r.spread == null)),
    spreadPresent: pack(segment(rows, (r) => r.spread != null)),
  };
}

function scoreStats(props) {
  const eligible = props.filter((r) => r.actual != null && r.line != null && r.shadowStat != null);
  const bucket = (subset, predOf) => maeBias(subset, predOf, (r) => r.actual);
  const hit = (subset, sideOf) => {
    let n = 0, w = 0;
    for (const r of subset) {
      const side = sideOf(r);
      const res = gradeSide(side, r.actual, r.line);
      if (res !== 'win' && res !== 'loss') continue;
      n += 1;
      if (res === 'win') w += 1;
    }
    return { n, wins: w, rate: n ? +(w / n).toFixed(4) : null };
  };
  const paired = eligible.filter((r) => sideFromPred(r.shadowStat, r.line));
  return {
    n: eligible.length,
    games: new Set(eligible.map((r) => r.gameId)).size,
    shadow: bucket(eligible, (r) => r.shadowStat),
    marketLine: bucket(eligible, (r) => r.line),
    last10Rate: bucket(eligible.filter((r) => r.last10Stat != null), (r) => r.last10Stat),
    lyrid: bucket(eligible.filter((r) => r.lyridProj != null), (r) => r.lyridProj),
    oracleMinutes: bucket(eligible.filter((r) => r.oracleStat != null), (r) => r.oracleStat),
    shadowMinusLineMae: clusteredBootstrapDiff(
      eligible.map((r) => ({ ...r, game_id: r.gameId })),
      (xs) => ({ rate: maeBias(xs, (r) => r.shadowStat, (r) => r.actual).mae, n: xs.length }),
      (xs) => ({ rate: maeBias(xs, (r) => r.line, (r) => r.actual).mae, n: xs.length }),
      { draws: 400, seed: 11 },
    ),
    shadowHit: hit(paired, (r) => sideFromPred(r.shadowStat, r.line)),
    blindUnder: hit(paired, () => 'under'),
    shadowMinusBlindUnder: clusteredBootstrapDiff(
      paired.map((r) => ({ ...r, game_id: r.gameId })),
      (xs) => hit(xs, (r) => sideFromPred(r.shadowStat, r.line)),
      (xs) => hit(xs, () => 'under'),
      { draws: 400, seed: 13 },
    ),
    byMarket: Object.fromEntries(
      [...new Set(eligible.map((r) => r.market))].sort().map((m) => {
        const sub = eligible.filter((r) => r.market === m);
        return [m, { n: sub.length, shadow: bucket(sub, (r) => r.shadowStat), line: bucket(sub, (r) => r.line) }];
      }),
    ),
  };
}

async function main() {
  const props = PROPS_PATH && fs.existsSync(PROPS_PATH)
    ? JSON.parse(fs.readFileSync(PROPS_PATH, 'utf8'))
    : [];
  console.log(`props loaded: ${props.length}`);
  const games = await loadEspn({ from: HISTORY_FROM, to: TO });
  console.log(`espn games: ${games.length}`);
  const { byPlayer, teamGames } = buildIndexes(games);
  const gameById = new Map(games.map((g) => [g.eventId, g]));

  const propPlayers = new Set(props.map((p) => String(p.player_id)).filter(Boolean));
  const lyridMinByKey = new Map();
  for (const p of props) {
    const ctx = p.analysis_context || {};
    const proj = ctx.projMinutes ?? ctx.role?.pregame?.projMinutes ?? null;
    if (proj == null || !p.player_id || !p.game_id) continue;
    lyridMinByKey.set(`${p.game_id}|${p.player_id}`, Number(proj));
  }

  const minuteRows = [];
  for (const g of games) {
    if (g.day < FROM || g.day > TO) continue;
    for (const p of g.players) {
      if (!p.id || !(p.min > 0)) continue;
      if (propPlayers.size && !propPlayers.has(p.id)) continue;
      const hist = (byPlayer.get(p.id) || []).filter((row) => Date.parse(row.date) < Date.parse(g.date));
      if (hist.filter((row) => row.min > 0).length < 5) continue;
      const abs = pregameAbsences({
        team: p.team, playerId: p.id, teamGames, byPlayer, tipoff: g.date, day: g.day,
      });
      const mates = [
        ...abs,
        ...availableTeammates({
          team: p.team, playerId: p.id, teamGames, byPlayer, tipoff: g.date, day: g.day,
        }),
      ];
      const gsRatio = startRate(hist.filter((row) => row.min > 0), 10);
      const estimatedRole = gsRatio == null ? null : (gsRatio >= 0.7 ? 'starter' : gsRatio <= 0.3 ? 'bench' : 'mixed');
      const spread = teamSpread({ lines: g.lines }, p.team, g.home);
      const priorTeam = priorTeamGames(teamGames, p.team, g.date, g.day);
      const pred = projectShadowMinutes({
        playerId: p.id,
        pos: p.pos,
        gameLog: hist,
        tipoff: g.date,
        slateDate: g.day,
        gameId: g.eventId,
        spread,
        spreadSource: spread != null ? 'espn_pickcenter_historical' : null,
        confirmedStarter: null, // historical confirmed lineups were not stored
        gsRatio,
        estimatedRole,
        teammates: mates,
        teamGames: priorTeam,
        capturedAt: g.date,
      });
      const base = minutesBaseline({
        gameLog: hist, tipoff: g.date, slateDate: g.day, gameId: g.eventId, gsRatio, estimatedRole,
      });
      minuteRows.push({
        date: g.day,
        gameId: g.eventId,
        playerId: p.id,
        player: p.name,
        team: p.team,
        actualMin: p.min,
        actualStarter: p.starter,
        actualMargin: g.margin,
        shadowMin: pred.ok ? pred.projMinutes : null,
        last10: base.ok ? base.minL10 : null,
        lyridMin: lyridMinByKey.get(`${g.eventId}|${p.id}`) ?? null,
        role: estimatedRole,
        teammatesOut: abs.length,
        spread,
        blowoutProb: pred.blowoutProb ?? null,
        rates: pred.rates || null,
        stats: pred.stats || null,
      });
    }
  }

  const oosMinutes = minuteRows.filter((r) => r.date >= OOS_FROM && r.shadowMin != null && r.last10 != null);
  const allMinutes = minuteRows.filter((r) => r.shadowMin != null && r.last10 != null);

  const minIndex = new Map(minuteRows.map((r) => [`${r.gameId}|${r.playerId}`, r]));
  const statRows = [];
  const seen = new Set();
  for (const p of props) {
    if (!p || p.actual == null) continue;
    if (p.result && !['win', 'loss', 'push'].includes(p.result)) continue;
    const line = marketLine(p);
    if (line == null || !p.player_id || !p.game_id) continue;
    const key = `${p.game_id}|${p.player_id}|${p.market}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const m = minIndex.get(`${p.game_id}|${p.player_id}`);
    if (!m || m.date < OOS_FROM) continue;
    const rate = m.rates ? m.rates[p.market] : null;
    const shadowStat = m.stats ? m.stats[p.market] : null;
    const last10Stat = rate != null && m.last10 != null ? +(rate * m.last10).toFixed(2) : null;
    const oracleStat = rate != null && m.actualMin != null ? +(rate * m.actualMin).toFixed(2) : null;
    statRows.push({
      date: m.date,
      gameId: p.game_id,
      playerId: p.player_id,
      market: p.market,
      line,
      actual: Number(p.actual),
      shadowStat,
      last10Stat,
      oracleStat,
      lyridProj: p.locked_projection != null ? Number(p.locked_projection) : (p.projection != null ? Number(p.projection) : null),
    });
  }

  const missing = {
    timestampedPregameSpreads: minuteRows.filter((r) => r.date >= OOS_FROM && r.spread == null).length,
    historicalSpreadsArePickcenter: true,
    confirmedLineupsHistorical: false,
    injurySnapshotsBefore: '2026-12-30',
    propsLoaded: props.length,
    note: 'Pregame spreads at prediction time were not stored on nba_prop_log. Historical ESPN pickcenter lines are used as a stand-in and may be closing numbers. Confirmed lineups and injury snapshots are missing for most of the window, so the backtest uses prior-game starter rates and a missed-last-two-games absence proxy.',
  };

  const report = {
    version: SHADOW_MINUTES_VERSION,
    window: { from: FROM, to: TO, oosFrom: OOS_FROM },
    minutes: {
      all: scoreMinutes(allMinutes),
      oos: scoreMinutes(oosMinutes),
    },
    stats: {
      oos: scoreStats(statRows),
    },
    coverage: {
      espnGames: games.length,
      minuteRows: minuteRows.length,
      oosMinuteRows: oosMinutes.length,
      oosStatRows: statRows.length,
      medianAbsSpread: median(oosMinutes.map((r) => r.spread == null ? null : Math.abs(r.spread)).filter((v) => v != null)),
    },
    missing,
  };

  ensureDir(path.dirname(OUT));
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    oosMinutes: report.minutes.oos.overall,
    oosStats: {
      n: report.stats.oos.n,
      shadowMae: report.stats.oos.shadow.mae,
      lineMae: report.stats.oos.marketLine.mae,
      lyridMae: report.stats.oos.lyrid.mae,
      oracleMae: report.stats.oos.oracleMinutes.mae,
    },
    coverage: report.coverage,
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
