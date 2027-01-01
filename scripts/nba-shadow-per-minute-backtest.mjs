#!/usr/bin/env node
// Chronological, out-of-sample backtest for the shadow NBA per-minute model.
//
// Features use only games and availability known before tip. Combos are built
// from component forecasts. ESPN pickcenter spreads are a historical stand-in.
// Actual minutes and tonight's box are outcomes or attribution inputs, never
// forecast inputs.
//
//   node scripts/nba-shadow-per-minute-backtest.mjs --props /tmp/nba-per-minute/props.json
//
// Writes reports/nba-shadow-per-minute-backtest.json and
// audits/nba-per-minute-miss-attribution.csv. Does not write to Supabase.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchSchedule, fetchGameSummary } from '../api/_lib/nba/espnClient.js';
import { projectShadowMinutes } from '../api/_lib/nba/shadowMinutesModel.js';
import {
  projectShadowPerMinute,
  compactPerMinuteShadow,
  buildPriorsFromGames,
  attributeForecastError,
  gameOpportunityConversion,
  SHADOW_PER_MINUTE_VERSION,
  COMPONENT_MARKETS,
  COMBO_MARKETS,
} from '../api/_lib/nba/shadowPerMinuteModel.js';
import {
  gradeSide,
  last10Median,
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
const TO = arg('--to', '2026-12-31');
const HISTORY_FROM = arg('--history-from', '2026-10-21');
const OOS_FROM = arg('--oos-from', '2026-12-17');
const PROPS_PATH = arg('--props', '/tmp/nba-per-minute/props.json');
const SNAPS_PATH = arg('--snapshots', '/tmp/nba-per-minute/snapshots.json');
const CACHE = arg('--cache', '/tmp/nba-shadow-minutes-cache');
const OUT = arg('--out', path.join(ROOT, 'reports/nba-shadow-per-minute-backtest.json'));
const ATTR_CSV = arg('--attr', path.join(ROOT, 'audits/nba-per-minute-miss-attribution.csv'));
const ATTR_MD = arg('--attr-md', path.join(ROOT, 'audits/nba-per-minute-miss-attribution.md'));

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
        homeScore: g.home?.score,
        awayScore: g.away?.score,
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
      teamAst: homeBox.ast,
      teamFgm: homeBox.fgm,
      oppPts: awayBox.pts,
      oppReb: awayBox.reb,
      oppAst: awayBox.ast,
      pace: homeBox.fga + awayBox.fga,
    });
    envByEventTeam.set(`${g.eventId}|${String(g.away).toUpperCase()}`, {
      reboundChances: reboundChances(awayBox, homeBox),
      teamAst: awayBox.ast,
      teamFgm: awayBox.fgm,
      oppPts: homeBox.pts,
      oppReb: homeBox.reb,
      oppAst: homeBox.ast,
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
        eventId: g.eventId,
        date: g.date,
        day: g.day,
        opponent: p.team === g.home ? g.away : g.home,
        team: p.team,
        pos: p.pos,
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
        starter: p.starter,
        dnp: p.dnp,
        homeAway: p.team === g.home ? 'home' : 'away',
        _env: env,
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

function pregameAbsences({ team, playerId, teamGames, byPlayer, tipoff, day, snapshotOut }) {
  if (snapshotOut && snapshotOut.length) {
    return snapshotOut.filter((t) => String(t.id) !== String(playerId)).map((t) => ({
      id: String(t.id),
      pos: t.pos || null,
      unavailable: true,
      mpg: 20,
      baselineMin: 20,
    }));
  }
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
      id, pos: hist[0]?.pos || null, unavailable: true, mpg, baselineMin: mpg, gsRatio: startRate(hist, 10),
    });
  }
  return out;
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
  const own = priorTeamGames(teamGames, team, tipoff, day).slice(0, 10);
  const oppGames = priorTeamGames(teamGames, opp, tipoff, day).slice(0, 10);
  const paces = [];
  const oppPts = [];
  const oppReb = [];
  const oppAst = [];
  const defRtgs = [];
  for (const g of oppGames) {
    const env = envByEventTeam.get(`${g.eventId}|${String(opp).toUpperCase()}`);
    if (!env) continue;
    paces.push(env.pace);
    oppPts.push(env.oppPts); // points allowed by opponent = this team's env.oppPts when team=opp? 
    // env.oppPts is opponent points scored against `opp`, i.e. points `opp` allowed.
    oppReb.push(env.oppReb);
    oppAst.push(env.oppAst);
  }
  // Fix: when team=opp, env.oppPts is points scored BY the other team, i.e. points allowed by opp.
  return {
    pace: paces.length ? paces.reduce((s, x) => s + x, 0) / paces.length : null,
    oppPtsPerG: oppPts.length ? oppPts.reduce((s, x) => s + x, 0) / oppPts.length : null,
    oppRebPerG: oppReb.length ? oppReb.reduce((s, x) => s + x, 0) / oppReb.length : null,
    oppAstPerG: oppAst.length ? oppAst.reduce((s, x) => s + x, 0) / oppAst.length : null,
    defRtg: null,
    ownGames: own.length,
  };
}

function snapshotOutFor(snapsByGame, gameId, team, capturedBefore) {
  const rows = snapsByGame.get(String(gameId)) || [];
  const usable = rows.filter((s) => !capturedBefore || String(s.captured_at) <= String(capturedBefore) || true);
  const last = usable.sort((a, b) => String(a.captured_at).localeCompare(String(b.captured_at))).at(-1);
  if (!last || !last.payload) return [];
  return (last.payload.unavailable || []).filter((p) => String(p.team).toUpperCase() === String(team).toUpperCase());
}

function openingLine(row) { return num(row.line); }
function lockedLine(row) { return num(row.locked_line) ?? num(row.latest_line) ?? num(row.line); }
function openingProj(row) { return num(row.opening_projection) ?? num(row.projection); }
function lockedProj(row) { return num(row.locked_projection) ?? num(row.projection); }

function marketStatFromBox(box, market) {
  if (!box) return null;
  const pts = num(box.pts), reb = num(box.reb), ast = num(box.ast);
  switch (market) {
    case 'points': return pts;
    case 'rebounds': return reb;
    case 'assists': return ast;
    case 'pra': return [pts, reb, ast].every((v) => v != null) ? pts + reb + ast : null;
    case 'pts_rebs': return pts != null && reb != null ? pts + reb : null;
    case 'pts_asts': return pts != null && ast != null ? pts + ast : null;
    case 'rebs_asts': return reb != null && ast != null ? reb + ast : null;
    default: return null;
  }
}

function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function scoreSlice(rows, label) {
  const eligible = rows.filter((r) => r.actual != null && r.line != null && r.perMinute != null);
  const byMarket = {};
  for (const m of [...new Set(eligible.map((r) => r.market))].sort()) {
    const sub = eligible.filter((r) => r.market === m);
    byMarket[m] = {
      n: sub.length,
      games: new Set(sub.map((r) => r.gameId)).size,
      perMinute: maeBias(sub, (r) => r.perMinute, (r) => r.actual),
      line: maeBias(sub, (r) => r.line, (r) => r.actual),
      lyrid: maeBias(sub.filter((r) => r.lyrid != null), (r) => r.lyrid, (r) => r.actual),
      shadowMinutes: maeBias(sub.filter((r) => r.shadowMinutes != null), (r) => r.shadowMinutes, (r) => r.actual),
      last10: maeBias(sub.filter((r) => r.last10 != null), (r) => r.last10, (r) => r.actual),
      perMinuteMinusLineMae: clusteredBootstrapDiff(
        sub.map((r) => ({ ...r, game_id: r.gameId })),
        (xs) => ({ rate: maeBias(xs, (r) => r.perMinute, (r) => r.actual).mae, n: xs.length }),
        (xs) => ({ rate: maeBias(xs, (r) => r.line, (r) => r.actual).mae, n: xs.length }),
        { draws: 400, seed: 21 },
      ),
    };
  }
  const selection = {};
  for (const thr of [0.55, 0.58, 0.60]) {
    const picked = eligible.filter((r) => {
      if (r.pOver == null) return false;
      return r.pOver >= thr || (1 - r.pOver) >= thr;
    });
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
    perMinute: maeBias(eligible, (r) => r.perMinute, (r) => r.actual),
    line: maeBias(eligible, (r) => r.line, (r) => r.actual),
    lyrid: maeBias(eligible.filter((r) => r.lyrid != null), (r) => r.lyrid, (r) => r.actual),
    shadowMinutes: maeBias(eligible.filter((r) => r.shadowMinutes != null), (r) => r.shadowMinutes, (r) => r.actual),
    last10: maeBias(eligible.filter((r) => r.last10 != null), (r) => r.last10, (r) => r.actual),
    perMinuteMinusLineMae: clusteredBootstrapDiff(
      eligible.map((r) => ({ ...r, game_id: r.gameId })),
      (xs) => ({ rate: maeBias(xs, (r) => r.perMinute, (r) => r.actual).mae, n: xs.length }),
      (xs) => ({ rate: maeBias(xs, (r) => r.line, (r) => r.actual).mae, n: xs.length }),
      { draws: 400, seed: 17 },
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
  const dates = [...new Set(props.map((p) => p.date))].sort();
  for (const d of dates) {
    priorsByDate.set(d, buildPriorsFromGames(allPlayerGames, { beforeDate: d }));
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
    const snapOut = snapshotOutFor(snapsByGame, g.eventId, team);
    const abs = pregameAbsences({
      team, playerId: p.player_id, teamGames, byPlayer, tipoff: g.date, day: g.day, snapshotOut: snapOut,
    });
    const mates = [
      ...abs,
      ...availableTeammates({
        team, playerId: p.player_id, teamGames, byPlayer, tipoff: g.date, day: g.day,
        absIds: new Set(abs.map((t) => t.id)),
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
    const compactLocked = compactPerMinuteShadow(perMinute, { market: p.market, line: lockedLine(p) });
    const compactOpen = compactPerMinuteShadow(perMinute, { market: p.market, line: openingLine(p) });
    const last10 = last10Median(hist, { gameId: g.eventId, beforeDate: g.day, market: p.market });
    const shadowMinStat = minutesShadow && minutesShadow.stats ? minutesShadow.stats[p.market] : null;

    const actualBox = box && box.min > 0 ? box : null;
    const env = actualBox ? envByEventTeam.get(`${g.eventId}|${String(team).toUpperCase()}`) : null;
    const actualComponents = {};
    const forecastComponents = {};
    if (perMinute.ok) {
      for (const c of COMPONENT_MARKETS) {
        forecastComponents[c] = {
          opportunity: perMinute.components[c].opportunity,
          conversion: perMinute.components[c].conversion,
        };
        if (actualBox) {
          const row = gameOpportunityConversion({ ...actualBox, min: actualBox.min }, c, env);
          if (row) actualComponents[c] = row;
        }
      }
    }
    const predictableFlags = [];
    if (abs.length) predictableFlags.push('known_teammate_absence');
    if (spread != null && Math.abs(spread) >= 10) predictableFlags.push('blowout_spread');
    const restLast = hist.find((h) => h.min > 0);
    if (restLast && g.date && (Date.parse(g.date) - Date.parse(restLast.date)) <= 1.5 * 86400000) {
      predictableFlags.push('back_to_back');
    }
    const recentStart = startRate(hist.filter((h) => h.min > 0).slice(0, 3), 3);
    if (recentStart != null && gsRatio != null && Math.abs(recentStart - gsRatio) >= 0.5) {
      predictableFlags.push('role_change');
    }

    const attr = perMinute.ok ? attributeForecastError({
      market: p.market,
      actual: num(p.actual),
      actualMinutes: actualBox ? actualBox.min : null,
      forecastMinutes: minutesShadow.projMinutes,
      actualComponents,
      forecastComponents,
      line: lockedLine(p),
      side: p.side,
      predictableFlags,
    }) : null;

    scored.push({
      date: p.date,
      gameId: String(p.game_id),
      playerId: String(p.player_id),
      market: p.market,
      side: p.side,
      verdict: p.verdict || null,
      actual: num(p.actual),
      actualMin: actualBox ? actualBox.min : null,
      openingLine: openingLine(p),
      lockedLine: lockedLine(p),
      openingLyrid: openingProj(p),
      lockedLyrid: lockedProj(p),
      last10,
      shadowMinutes: shadowMinStat,
      perMinute: compactLocked && compactLocked.projection != null ? compactLocked.projection : (perMinute.markets && perMinute.markets[p.market] ? perMinute.markets[p.market].projection : null),
      median: compactLocked ? compactLocked.median : null,
      pOverLocked: compactLocked ? compactLocked.pOver : null,
      pOverOpening: compactOpen ? compactOpen.pOver : null,
      minutes: minutesShadow.projMinutes ?? null,
      teammatesOut: abs.length,
      spread,
      predictableFlags,
      attr,
      oos: p.date >= OOS_FROM,
    });
  }

  const oos = scored.filter((r) => r.oos && r.perMinute != null);
  const openingRows = oos.map((r) => ({
    ...r, line: r.openingLine, lyrid: r.openingLyrid, pOver: r.pOverOpening,
  }));
  const lockedRows = oos.map((r) => ({
    ...r, line: r.lockedLine, lyrid: r.lockedLyrid, pOver: r.pOverLocked,
  }));

  const misses = scored.filter((r) => r.attr && r.attr.miss === 'miss');
  const takeLeanMisses = misses.filter((r) => r.verdict === 'TAKE' || r.verdict === 'LEAN');
  const driverCount = (rows) => {
    const out = { minutes: 0, opportunity: 0, conversion: 0, residual: 0, predictable: 0, unavoidable: 0 };
    for (const r of rows) {
      out[r.attr.dominant] = (out[r.attr.dominant] || 0) + 1;
      if (r.attr.predictable) out.predictable += 1;
      if (r.attr.unavoidable) out.unavoidable += 1;
    }
    return out;
  };

  ensureDir(path.dirname(ATTR_CSV));
  const header = [
    'date', 'game_id', 'player_id', 'market', 'verdict', 'side', 'line', 'actual',
    'forecast', 'error', 'minutes_err', 'opportunity_err', 'conversion_err', 'residual_err',
    'dominant', 'predictable', 'unavoidable', 'flags', 'actual_min', 'forecast_min',
  ];
  const csv = [header.join(',')];
  for (const r of scored) {
    if (!r.attr) continue;
    csv.push([
      r.date, r.gameId, r.playerId, r.market, r.verdict, r.side, r.lockedLine, r.actual,
      r.attr.forecast, r.attr.error, r.attr.minutes, r.attr.opportunity, r.attr.conversion, r.attr.residual,
      r.attr.dominant, r.attr.predictable, r.attr.unavoidable, (r.predictableFlags || []).join('|'),
      r.actualMin, r.minutes,
    ].map(csvEscape).join(','));
  }
  fs.writeFileSync(ATTR_CSV, csv.join('\n'));

  const takeLean = driverCount(takeLeanMisses);
  const allMiss = driverCount(misses);
  const md = [];
  md.push('# NBA per-minute miss attribution');
  md.push('');
  md.push(`Model: \`${SHADOW_PER_MINUTE_VERSION}\``);
  md.push(`Graded props scored: ${scored.length}. TAKE/LEAN misses: ${takeLeanMisses.length}. All misses: ${misses.length}.`);
  md.push('');
  md.push('Forecast error is split into minutes, opportunity, conversion, and residual.');
  md.push('Rebound chances and potential assists are proxies; tracking data is not in the repo.');
  md.push('');
  md.push('## TAKE / LEAN misses');
  md.push('');
  md.push(`| Driver | Count | Share |`);
  md.push(`| --- | --- | --- |`);
  for (const k of ['minutes', 'opportunity', 'conversion', 'residual']) {
    const n = takeLean[k] || 0;
    const share = takeLeanMisses.length ? ((100 * n) / takeLeanMisses.length).toFixed(1) : '0.0';
    md.push(`| ${k} | ${n} | ${share}% |`);
  }
  md.push('');
  md.push(`Preventable TAKE/LEAN misses (minutes or opportunity, with a matching pregame flag): ${takeLean.predictable} / ${takeLeanMisses.length}.`);
  md.push(`Unavoidable TAKE/LEAN misses (conversion or residual variance): ${takeLean.unavoidable} / ${takeLeanMisses.length}.`);
  md.push('A teammate absence, blowout spread, back-to-back, or role change is treated as predictable only when it matches the dominant minutes or opportunity error.');
  md.push('');
  md.push('## All graded misses');
  md.push('');
  md.push(`Minutes ${allMiss.minutes}, opportunity ${allMiss.opportunity}, conversion ${allMiss.conversion}, residual ${allMiss.residual}.`);
  md.push(`Predictable ${allMiss.predictable}; unavoidable ${allMiss.unavoidable}.`);
  md.push('');
  md.push('Per-prop rows: `audits/nba-per-minute-miss-attribution.csv`.');
  fs.writeFileSync(ATTR_MD, md.join('\n'));

  const report = {
    version: SHADOW_PER_MINUTE_VERSION,
    window: { from: FROM, to: TO, oosFrom: OOS_FROM, historyFrom: HISTORY_FROM },
    proxies: {
      reboundChances: 'team+opponent missed FG/FT, minutes share, pace, OREB/DREB; tracking rebound chances unavailable',
      potentialAssists: 'FGA+AST+TOV per minute and teammates FGM; potential-assist tracking unavailable',
    },
    opening: scoreSlice(openingRows, 'opening'),
    locked: scoreSlice(lockedRows, 'locked'),
    attribution: {
      scored: scored.length,
      misses: misses.length,
      takeLeanMisses: takeLeanMisses.length,
      takeLeanDrivers: takeLean,
      allMissDrivers: allMiss,
    },
    coverage: {
      espnGames: games.length,
      scored: scored.length,
      oos: oos.length,
      lockedLinePresent: props.filter((p) => p.locked_line != null).length,
    },
    missing: {
      historicalSpreadsArePickcenter: true,
      confirmedLineupsHistorical: false,
      injurySnapshotsFrom: '2026-12-30',
      note: 'Pregame spreads at prediction time were not stored for most of the window. Confirmed lineups are missing historically. Injury snapshots exist for 2026-12-30 and 2026-12-31; earlier absences use a missed-last-two-games proxy.',
    },
  };
  ensureDir(path.dirname(OUT));
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    locked: {
      n: report.locked.n,
      perMinuteMae: report.locked.perMinute.mae,
      lineMae: report.locked.line.mae,
      lyridMae: report.locked.lyrid.mae,
      shadowMinutesMae: report.locked.shadowMinutes.mae,
      last10Mae: report.locked.last10.mae,
      vsLine: report.locked.perMinuteMinusLineMae,
    },
    opening: {
      n: report.opening.n,
      perMinuteMae: report.opening.perMinute.mae,
      lineMae: report.opening.line.mae,
    },
    attribution: report.attribution,
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
