#!/usr/bin/env node
// Chronological, out-of-sample backtest for the shadow NBA absence
// redistribution model. Features use only games and availability known
// before tip. Actual minutes and tonight's box are outcomes, never inputs.
//
//   node scripts/nba-absence-redistribution-backtest.mjs --props /tmp/nba-absence/props.json
//
// Writes reports/nba-absence-redistribution-backtest.json. Does not write
// to Supabase.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchSchedule, fetchGameSummary } from '../api/_lib/nba/espnClient.js';
import { projectShadowMinutes } from '../api/_lib/nba/shadowMinutesModel.js';
import {
  projectShadowPerMinute,
  compactPerMinuteShadow,
  buildPriorsFromGames,
} from '../api/_lib/nba/shadowPerMinuteModel.js';
import {
  redistributeTeam,
  projectAbsenceRedistribution,
  compactAbsenceRedistribution,
  vacatedFromLog,
  withWithoutSplit,
  ABSENCE_REDIST_VERSION,
} from '../api/_lib/nba/absenceRedistribution.js';
import {
  gradeSide,
  clusteredBootstrapDiff,
  median,
  sideFromPred,
} from '../api/_lib/nba/marketRelativeEval.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const FROM = arg('--from', '2026-11-19');
const TO = arg('--to', '2026-12-31');
const HISTORY_FROM = arg('--history-from', '2026-10-21');
const OOS_FROM = arg('--oos-from', '2026-12-17');
const PROPS_PATH = arg('--props', '/tmp/nba-absence/props.json');
const SNAPS_PATH = arg('--snapshots', '/tmp/nba-absence/snapshots.json');
const CACHE = arg('--cache', '/tmp/nba-shadow-minutes-cache');
const ATTR_CSV = arg('--attr', path.join(ROOT, 'audits/nba-per-minute-miss-attribution.csv'));
const OUT = arg('--out', path.join(ROOT, 'reports/nba-absence-redistribution-backtest.json'));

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

function teamSpread(summary, teamAbbr) {
  const lines = summary && summary.lines;
  if (!lines || lines.spread == null) return null;
  const fav = lines.favAbbr;
  const mag = Math.abs(Number(lines.spread));
  if (!fav || !Number.isFinite(mag)) return null;
  return String(fav).toUpperCase() === String(teamAbbr).toUpperCase() ? -mag : mag;
}

function num(v) {
  return v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
}

function maeBias(rows, predOf, actOf) {
  let n = 0, abs = 0;
  const signed = [];
  for (const r of rows) {
    const p = predOf(r);
    const a = actOf(r);
    if (p == null || a == null) continue;
    n += 1;
    abs += Math.abs(p - a);
    signed.push(p - a);
  }
  return {
    n,
    mae: n ? +(abs / n).toFixed(3) : null,
    medianBias: n ? +median(signed).toFixed(3) : null,
  };
}

function hitRate(rows, sideOf) {
  let n = 0, w = 0;
  for (const r of rows) {
    const res = gradeSide(sideOf(r), r.actual, r.line);
    if (res !== 'win' && res !== 'loss') continue;
    n += 1;
    if (res === 'win') w += 1;
  }
  const roi = n ? +(((w * (100 / 110)) - (n - w)) / n).toFixed(4) : null;
  return { n, wins: w, losses: n - w, rate: n ? +(w / n).toFixed(4) : null, roi };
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
      games.push({
        eventId: String(g.eventId),
        date: g.date || `${day}T00:00:00Z`,
        day,
        home: g.home?.abbr,
        away: g.away?.abbr,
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
          fga: p.fga,
          fgm: p.fgm,
          fg3a: p.fg3a,
          fta: p.fta,
          ftm: p.ftm,
          oreb: p.oreb,
          dreb: p.dreb,
          tov: p.tov,
        })),
      });
    }
    process.stdout.write(`espn ${day} games=${(schedule || []).length}\n`);
  }
  games.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.eventId).localeCompare(String(b.eventId)));
  return games;
}

function teamBox(players, team) {
  const rows = (players || []).filter((p) => String(p.team).toUpperCase() === String(team).toUpperCase() && p.min > 0);
  const sum = (k) => rows.reduce((s, p) => s + (num(p[k]) || 0), 0);
  return {
    fga: sum('fga'), fgm: sum('fgm'), fta: sum('fta'), ftm: sum('ftm'),
    reb: sum('reb'), ast: sum('ast'), pts: sum('pts'), min: sum('min'),
  };
}

function reboundChances(team, opp) {
  const missFg = (team.fga - team.fgm) + (opp.fga - opp.fgm);
  const missFt = (team.fta - team.ftm) + (opp.fta - opp.ftm);
  return Math.max(1, missFg + 0.5 * missFt);
}

function buildIndexes(games) {
  const byPlayer = new Map();
  const teamGames = new Map();
  const envByEventTeam = new Map();
  const allPlayerGames = [];
  for (const g of games) {
    const homeBox = teamBox(g.players, g.home);
    const awayBox = teamBox(g.players, g.away);
    envByEventTeam.set(`${g.eventId}|${String(g.home).toUpperCase()}`, {
      reboundChances: reboundChances(homeBox, awayBox),
      oppPts: awayBox.pts, oppReb: awayBox.reb, oppAst: awayBox.ast,
      pace: homeBox.fga + awayBox.fga,
    });
    envByEventTeam.set(`${g.eventId}|${String(g.away).toUpperCase()}`, {
      reboundChances: reboundChances(awayBox, homeBox),
      oppPts: homeBox.pts, oppReb: homeBox.reb, oppAst: homeBox.ast,
      pace: homeBox.fga + awayBox.fga,
    });
    for (const team of [g.home, g.away].filter(Boolean)) {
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
      const env = envByEventTeam.get(`${g.eventId}|${String(p.team).toUpperCase()}`) || null;
      const row = {
        eventId: g.eventId, date: g.date, day: g.day,
        opponent: p.team === g.home ? g.away : g.home,
        team: p.team, pos: p.pos, min: p.min, pts: p.pts, reb: p.reb, ast: p.ast,
        fga: p.fga, fgm: p.fgm, fg3a: p.fg3a, fta: p.fta, ftm: p.ftm,
        oreb: p.oreb, dreb: p.dreb, tov: p.tov, starter: p.starter, dnp: p.dnp,
        homeAway: p.team === g.home ? 'home' : 'away', _env: env,
      };
      if (!byPlayer.has(p.id)) byPlayer.set(p.id, []);
      byPlayer.get(p.id).push(row);
      if (p.min > 0) allPlayerGames.push(row);
    }
  }
  for (const rows of byPlayer.values()) {
    rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  }
  return { byPlayer, teamGames, envByEventTeam, allPlayerGames };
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

function loggedOutIds(row) {
  const list = Array.isArray(row && row.teammates_out) ? row.teammates_out : [];
  return list;
}

function snapshotOutFor(snapsByGame, gameId, team) {
  const rows = snapsByGame.get(String(gameId)) || [];
  const last = rows.sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at))).at(-1);
  if (!last || !last.payload) return { source: null, capturedAt: null, players: [] };
  const players = (last.payload.unavailable || []).filter((p) => String(p.team).toUpperCase() === String(team).toUpperCase());
  return { source: 'injury_snapshot', capturedAt: last.captured_at, players };
}

function proxyAbsences({ team, playerId, teamGames, byPlayer, tipoff, day }) {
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
      id, name: hist[0]?.name || null, pos: hist[0]?.pos || null, status: 'Out',
      mpg, startRate: startRate(hist, 10),
    });
  }
  return out;
}

function resolveAbsences({ row, team, playerId, teamGames, byPlayer, tipoff, day, snap }) {
  if (snap && snap.players && snap.players.length) {
    return {
      source: 'injury_snapshot',
      capturedAt: snap.capturedAt,
      players: snap.players.filter((p) => String(p.id) !== String(playerId)).map((p) => ({
        id: String(p.id), name: p.name || null, pos: p.pos || null, status: p.status || 'Out',
      })),
    };
  }
  const logged = loggedOutIds(row);
  if (logged.length) {
    const prior = priorTeamGames(teamGames, team, tipoff, day);
    const byName = new Map();
    for (const g of prior.slice(0, 8)) {
      for (const p of g.players) if (p.name) byName.set(String(p.name).toLowerCase(), p);
    }
    const players = [];
    for (const t of logged) {
      const name = t && (t.name || t);
      const hit = name ? byName.get(String(name).toLowerCase()) : null;
      if (hit && String(hit.id) !== String(playerId)) {
        players.push({ id: String(hit.id), name: hit.name, pos: hit.pos || t.pos || null, status: t.status || 'Out' });
      }
    }
    if (players.length) {
      return { source: 'logged_teammates_out', capturedAt: row.injury_snapshot_at || tipoff, players };
    }
  }
  return {
    source: 'missed_last_two_proxy',
    capturedAt: tipoff,
    players: proxyAbsences({ team, playerId, teamGames, byPlayer, tipoff, day }),
  };
}

function availableTeammates({ team, playerId, teamGames, byPlayer, tipoff, day, absIds }) {
  const prior = priorTeamGames(teamGames, team, tipoff, day);
  const ids = new Set();
  for (const g of prior.slice(0, 5)) for (const p of g.players) if (p.id && p.min > 0) ids.add(p.id);
  const out = [];
  for (const id of ids) {
    if (id === String(playerId) || absIds.has(id)) continue;
    const hist = (byPlayer.get(id) || []).filter((g) => Date.parse(g.date) < Date.parse(tipoff));
    const mpg = recentMpg(hist.filter((g) => g.min > 0), 5);
    out.push({
      id, pos: hist[0]?.pos || null, unavailable: false, mpg, baselineMin: mpg, gsRatio: startRate(hist.filter((g) => g.min > 0), 10),
    });
  }
  return out;
}

function priorTeamContext(teamGames, envByEventTeam, team, opp, tipoff, day) {
  const oppGames = priorTeamGames(teamGames, opp, tipoff, day).slice(0, 10);
  const paces = [], oppPts = [], oppReb = [], oppAst = [];
  for (const g of oppGames) {
    const env = envByEventTeam.get(`${g.eventId}|${String(opp).toUpperCase()}`);
    if (!env) continue;
    paces.push(env.pace); oppPts.push(env.oppPts); oppReb.push(env.oppReb); oppAst.push(env.oppAst);
  }
  const avg = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  return { pace: avg(paces), oppPtsPerG: avg(oppPts), oppRebPerG: avg(oppReb), oppAstPerG: avg(oppAst) };
}

function lockedLine(row) { return num(row.locked_line) ?? num(row.latest_line) ?? num(row.line); }
function lockedProj(row) { return num(row.locked_projection) ?? num(row.projection); }

function parseAttrCsv(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8').trim().split('\n');
  const header = text[0].split(',');
  return text.slice(1).map((line) => {
    const cols = [];
    let cur = '', q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { q = !q; continue; }
      if (ch === ',' && !q) { cols.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cols.push(cur);
    const row = {};
    header.forEach((h, i) => { row[h] = cols[i]; });
    return row;
  });
}

function scoreSlice(rows, label) {
  const eligible = rows.filter((r) => r.actual != null && r.line != null && r.redistribution != null);
  const byMarket = {};
  for (const m of [...new Set(eligible.map((r) => r.market))].sort()) {
    const sub = eligible.filter((r) => r.market === m);
    byMarket[m] = {
      n: sub.length,
      games: new Set(sub.map((r) => r.gameId)).size,
      redistribution: maeBias(sub, (r) => r.redistribution, (r) => r.actual),
      perMinute: maeBias(sub.filter((r) => r.perMinute != null), (r) => r.perMinute, (r) => r.actual),
      line: maeBias(sub, (r) => r.line, (r) => r.actual),
      lyrid: maeBias(sub.filter((r) => r.lyrid != null), (r) => r.lyrid, (r) => r.actual),
      redistributionMinusLineMae: clusteredBootstrapDiff(
        sub.map((r) => ({ ...r, game_id: r.gameId })),
        (xs) => ({ rate: maeBias(xs, (r) => r.redistribution, (r) => r.actual).mae, n: xs.length }),
        (xs) => ({ rate: maeBias(xs, (r) => r.line, (r) => r.actual).mae, n: xs.length }),
        { draws: 400, seed: 21 },
      ),
      redistributionMinusPerMinuteMae: clusteredBootstrapDiff(
        sub.filter((r) => r.perMinute != null).map((r) => ({ ...r, game_id: r.gameId })),
        (xs) => ({ rate: maeBias(xs, (r) => r.redistribution, (r) => r.actual).mae, n: xs.length }),
        (xs) => ({ rate: maeBias(xs, (r) => r.perMinute, (r) => r.actual).mae, n: xs.length }),
        { draws: 400, seed: 22 },
      ),
    };
  }
  const selection = {};
  for (const thr of [0.55, 0.58, 0.60]) {
    const picked = eligible.filter((r) => r.pOver != null && (r.pOver >= thr || (1 - r.pOver) >= thr));
    const sideOf = (r) => (r.pOver >= 0.5 ? 'over' : 'under');
    selection[`p${Math.round(thr * 100)}`] = {
      n: picked.length,
      games: new Set(picked.map((r) => r.gameId)).size,
      model: hitRate(picked, sideOf),
      blindUnder: hitRate(picked, () => 'under'),
      blindOver: hitRate(picked, () => 'over'),
      modelMinusBlindUnder: clusteredBootstrapDiff(
        picked.map((r) => ({ ...r, game_id: r.gameId })),
        (xs) => hitRate(xs, sideOf),
        (xs) => hitRate(xs, () => 'under'),
        { draws: 400, seed: 31 },
      ),
    };
  }
  return {
    label,
    n: eligible.length,
    games: new Set(eligible.map((r) => r.gameId)).size,
    redistribution: maeBias(eligible, (r) => r.redistribution, (r) => r.actual),
    perMinute: maeBias(eligible.filter((r) => r.perMinute != null), (r) => r.perMinute, (r) => r.actual),
    line: maeBias(eligible, (r) => r.line, (r) => r.actual),
    lyrid: maeBias(eligible.filter((r) => r.lyrid != null), (r) => r.lyrid, (r) => r.actual),
    redistributionMinusLineMae: clusteredBootstrapDiff(
      eligible.map((r) => ({ ...r, game_id: r.gameId })),
      (xs) => ({ rate: maeBias(xs, (r) => r.redistribution, (r) => r.actual).mae, n: xs.length }),
      (xs) => ({ rate: maeBias(xs, (r) => r.line, (r) => r.actual).mae, n: xs.length }),
      { draws: 400, seed: 17 },
    ),
    redistributionMinusPerMinuteMae: clusteredBootstrapDiff(
      eligible.filter((r) => r.perMinute != null).map((r) => ({ ...r, game_id: r.gameId })),
      (xs) => ({ rate: maeBias(xs, (r) => r.redistribution, (r) => r.actual).mae, n: xs.length }),
      (xs) => ({ rate: maeBias(xs, (r) => r.perMinute, (r) => r.actual).mae, n: xs.length }),
      { draws: 400, seed: 18 },
    ),
    redistributionMinusLyridMae: clusteredBootstrapDiff(
      eligible.filter((r) => r.lyrid != null).map((r) => ({ ...r, game_id: r.gameId })),
      (xs) => ({ rate: maeBias(xs, (r) => r.redistribution, (r) => r.actual).mae, n: xs.length }),
      (xs) => ({ rate: maeBias(xs, (r) => r.lyrid, (r) => r.actual).mae, n: xs.length }),
      { draws: 400, seed: 19 },
    ),
    byMarket,
    selection,
    blindUnderAll: hitRate(eligible, () => 'under'),
    blindOverAll: hitRate(eligible, () => 'over'),
  };
}

async function main() {
  const props = JSON.parse(fs.readFileSync(PROPS_PATH, 'utf8'));
  const snaps = fs.existsSync(SNAPS_PATH) ? JSON.parse(fs.readFileSync(SNAPS_PATH, 'utf8')) : [];
  const snapsByGame = new Map();
  for (const s of snaps) {
    const id = String(s.game_id);
    if (!snapsByGame.has(id)) snapsByGame.set(id, []);
    snapsByGame.get(id).push(s);
  }
  console.log(`props loaded: ${props.length}; snapshots: ${snaps.length}`);
  const games = await loadEspn({ from: HISTORY_FROM, to: TO });
  console.log(`espn games: ${games.length}`);
  const { byPlayer, teamGames, envByEventTeam, allPlayerGames } = buildIndexes(games);
  const gameById = new Map(games.map((g) => [g.eventId, g]));

  const priorsByDate = new Map();
  for (const d of [...new Set(props.map((p) => p.date))].sort()) {
    priorsByDate.set(d, buildPriorsFromGames(allPlayerGames, { beforeDate: d }));
  }

  const planCache = new Map();
  function teamPlanFor({ team, abs, g, ctx }) {
    const key = `${g.eventId}|${String(team).toUpperCase()}|${abs.players.map((p) => p.id).sort().join(',')}`;
    if (planCache.has(key)) return planCache.get(key);
    const prior = priorTeamGames(teamGames, team, g.date, g.day);
    const ids = new Set();
    for (const game of prior.slice(0, 8)) for (const p of game.players) if (p.id) ids.add(String(p.id));
    const absIds = new Set(abs.players.map((p) => String(p.id)));
    const absent = [];
    for (const a of abs.players) {
      const hist = (byPlayer.get(String(a.id)) || []).filter((row) => Date.parse(row.date) < Date.parse(g.date));
      const vacated = vacatedFromLog(hist, { tipoff: g.date, slateDate: g.day, gameId: g.eventId, pos: a.pos });
      if (vacated.minutes != null && vacated.minutes < 12) continue;
      absent.push({
        ...a,
        startRate: vacated.startRate,
        vacated: vacated.minutes != null ? vacated : { minutes: 18, fga: 8, fg3a: 3, fta: 2, tsa: 9, rebChances: 28, astOpp: 12 },
      });
    }
    const players = [];
    for (const id of ids) {
      if (absIds.has(id)) continue;
      const hist = (byPlayer.get(id) || []).filter((row) => Date.parse(row.date) < Date.parse(g.date));
      const played = hist.filter((row) => row.min > 0);
      if (played.length < 3) continue;
      const mpg = recentMpg(played, 8);
      if (mpg == null || mpg < 8) continue;
      const split = withWithoutSplit({
        playerId: id,
        absentIds: [...absIds],
        teamGames: prior,
        tipoff: g.date,
        slateDate: g.day,
        gameId: g.eventId,
      });
      players.push({
        id,
        pos: played[0].pos,
        baselineMinutes: split.withN >= 2 ? split.with.minutes : mpg,
        mpg,
        startRate: startRate(played, 10),
        role: (startRate(played, 10) || 0) >= 0.7 ? 'starter' : 'bench',
        gameLog: hist,
      });
    }
    const plan = redistributeTeam({
      team,
      players,
      absent,
      teamGames: prior,
      tipoff: g.date,
      slateDate: g.day,
      gameId: g.eventId,
      pace: ctx.pace,
      capturedAt: abs.capturedAt || g.date,
      absenceSource: abs.source,
    });
    planCache.set(key, plan);
    return plan;
  }

  const scored = [];
  const seen = new Set();
  for (const p of props) {
    if (!p || p.actual == null || !p.player_id || !p.game_id) continue;
    const key = `${p.date}|${p.game_id}|${p.player_id}|${p.market}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const g = gameById.get(String(p.game_id));
    if (!g) continue;
    const box = (g.players || []).find((row) => String(row.id) === String(p.player_id));
    const hist = (byPlayer.get(String(p.player_id)) || []).filter((row) => Date.parse(row.date) < Date.parse(g.date));
    if (hist.filter((row) => row.min > 0).length < 5) continue;
    const team = box ? box.team : hist[0].team;
    const opp = team === g.home ? g.away : team === g.away ? g.home : hist[0].opponent;
    const snap = snapshotOutFor(snapsByGame, g.eventId, team);
    const abs = resolveAbsences({
      row: p, team, playerId: p.player_id, teamGames, byPlayer, tipoff: g.date, day: g.day, snap,
    });
    const mates = [
      ...abs.players.map((t) => ({ ...t, unavailable: true, mpg: 20, baselineMin: 20 })),
      ...availableTeammates({
        team, playerId: p.player_id, teamGames, byPlayer, tipoff: g.date, day: g.day,
        absIds: new Set(abs.players.map((t) => String(t.id))),
      }),
    ];
    const gsRatio = startRate(hist.filter((row) => row.min > 0), 10);
    const estimatedRole = gsRatio == null ? null : (gsRatio >= 0.7 ? 'starter' : gsRatio <= 0.3 ? 'bench' : 'mixed');
    const spread = teamSpread({ lines: g.lines }, team);
    const minutesShadow = projectShadowMinutes({
      playerId: p.player_id,
      pos: box?.pos || hist[0].pos,
      gameLog: hist,
      tipoff: g.date,
      slateDate: g.day,
      gameId: g.eventId,
      spread,
      confirmedStarter: null,
      gsRatio,
      estimatedRole,
      teammates: mates,
      teamGames: priorTeamGames(teamGames, team, g.date, g.day),
      capturedAt: g.date,
    });
    const ctx = priorTeamContext(teamGames, envByEventTeam, team, opp, g.date, g.day);
    const envByEvent = {};
    for (const h of hist) if (h.eventId && h._env) envByEvent[String(h.eventId)] = h._env;
    const perMinute = projectShadowPerMinute({
      playerId: p.player_id,
      pos: box?.pos || hist[0].pos,
      gameLog: hist,
      tipoff: g.date,
      slateDate: g.day,
      gameId: g.eventId,
      isHome: team === g.home,
      matchup: { pace: ctx.pace, defRtg: ctx.oppPtsPerG, oppRebPerG: ctx.oppRebPerG },
      oppPtsPerG: ctx.oppPtsPerG,
      oppRebPerG: ctx.oppRebPerG,
      oppAstPerG: ctx.oppAstPerG,
      minutesShadow,
      teammates: mates,
      priors: priorsByDate.get(p.date),
      envByEvent,
      capturedAt: g.date,
      lines: { [p.market]: lockedLine(p) },
    });
    const compactPm = compactPerMinuteShadow(perMinute, { market: p.market, line: lockedLine(p) });
    const plan = abs.players.length ? teamPlanFor({ team, abs, g, ctx }) : { applied: false, allocations: {}, absent: [] };
    const redist = projectAbsenceRedistribution({
      playerId: p.player_id,
      pos: box?.pos || hist[0].pos,
      gameLog: hist,
      tipoff: g.date,
      slateDate: g.day,
      gameId: g.eventId,
      isHome: team === g.home,
      matchup: { pace: ctx.pace, defRtg: ctx.oppPtsPerG, oppRebPerG: ctx.oppRebPerG },
      oppPtsPerG: ctx.oppPtsPerG,
      oppRebPerG: ctx.oppRebPerG,
      oppAstPerG: ctx.oppAstPerG,
      minutesShadow,
      teamPlan: plan,
      absenceList: { capturedAt: abs.capturedAt, source: abs.source, players: abs.players },
      priors: priorsByDate.get(p.date),
      envByEvent,
      capturedAt: g.date,
      lines: { [p.market]: lockedLine(p) },
    });
    const compactRd = compactAbsenceRedistribution(redist, { market: p.market, line: lockedLine(p) });
    scored.push({
      date: p.date,
      gameId: String(p.game_id),
      playerId: String(p.player_id),
      market: p.market,
      side: p.side,
      verdict: p.verdict || null,
      actual: num(p.actual),
      line: lockedLine(p),
      lyrid: lockedProj(p),
      perMinute: compactPm && compactPm.projection != null ? compactPm.projection : null,
      redistribution: compactRd && compactRd.projection != null ? compactRd.projection : (redist.markets && redist.markets[p.market] ? redist.markets[p.market].projection : null),
      median: compactRd ? compactRd.median : null,
      pOver: compactRd ? compactRd.pOver : null,
      perMinutePOver: compactPm ? compactPm.pOver : null,
      teammatesOut: abs.players.length,
      absenceSource: abs.source,
      applied: !!(redist && redist.applied),
      oos: p.date >= OOS_FROM || p.date === '2026-11-19',
      absenceGame: abs.players.length > 0,
    });
  }

  const oosAbsence = scored.filter((r) => r.oos && r.absenceGame && r.redistribution != null);
  const locked = scoreSlice(oosAbsence, 'locked-absence');

  const attr = parseAttrCsv(ATTR_CSV);
  const isMiss = (r) => {
    const actual = num(r.actual);
    const line = num(r.line);
    if (actual == null || line == null || actual === line) return false;
    const wentOver = actual > line;
    const win = (r.side === 'over' && wentOver) || (r.side === 'under' && actual < line);
    return !win;
  };
  const preventable = attr.filter((r) => (r.verdict === 'TAKE' || r.verdict === 'LEAN')
    && isMiss(r)
    && String(r.predictable) === 'true'
    && String(r.flags || '').includes('known_teammate_absence'));
  const scoredByKey = new Map(scored.map((r) => [`${r.date}|${r.gameId}|${r.playerId}|${r.market}`, r]));
  let movedCorrect = 0, movedOut = 0, stillMiss = 0, unmatched = 0;
  const preventableDetail = { n: preventable.length, matched: 0, movedCorrect: 0, movedOutOfTakeLean: 0, stillMiss: 0 };
  for (const miss of preventable) {
    const hit = scoredByKey.get(`${miss.date}|${miss.game_id}|${miss.player_id}|${miss.market}`);
    if (!hit || hit.redistribution == null) { unmatched += 1; continue; }
    preventableDetail.matched += 1;
    const liveSide = miss.side;
    const redistSide = sideFromPred(hit.redistribution, hit.line);
    const actualSide = hit.actual > hit.line ? 'over' : hit.actual < hit.line ? 'under' : 'push';
    const correct = redistSide && actualSide !== 'push' && redistSide === actualSide;
    const pSide = hit.pOver == null ? null : (liveSide === 'over' ? hit.pOver : 1 - hit.pOver);
    const outOfTakeLean = (redistSide && redistSide !== liveSide) || (pSide != null && pSide < 0.55);
    if (correct) { movedCorrect += 1; preventableDetail.movedCorrect += 1; }
    if (outOfTakeLean) { movedOut += 1; preventableDetail.movedOutOfTakeLean += 1; }
    if (!correct && !outOfTakeLean) { stillMiss += 1; preventableDetail.stillMiss += 1; }
  }
  preventableDetail.unmatched = unmatched;

  const report = {
    version: ABSENCE_REDIST_VERSION,
    window: { from: FROM, to: TO, oosFrom: OOS_FROM, historyFrom: HISTORY_FROM },
    lockedAbsence: locked,
    preventableTakeLean: preventableDetail,
    coverage: {
      espnGames: games.length,
      scored: scored.length,
      oosAbsence: oosAbsence.length,
      absenceSources: oosAbsence.reduce((acc, r) => {
        acc[r.absenceSource] = (acc[r.absenceSource] || 0) + 1;
        return acc;
      }, {}),
    },
    missing: {
      historicalSpreadsArePickcenter: true,
      confirmedLineupsHistorical: false,
      injurySnapshotsFrom: '2026-12-30',
      note: 'Injury snapshots exist from 2026-12-30. Earlier absences use logged teammates_out when names match a prior box, otherwise the missed-last-two-games proxy used by PR #54.',
    },
  };
  ensureDir(path.dirname(OUT));
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    lockedAbsence: {
      n: locked.n,
      games: locked.games,
      redistributionMae: locked.redistribution.mae,
      perMinuteMae: locked.perMinute.mae,
      lyridMae: locked.lyrid.mae,
      lineMae: locked.line.mae,
      vsLine: locked.redistributionMinusLineMae,
      vsPerMinute: locked.redistributionMinusPerMinuteMae,
      vsLyrid: locked.redistributionMinusLyridMae,
    },
    preventableTakeLean: preventableDetail,
    selection55: locked.selection.p55,
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
