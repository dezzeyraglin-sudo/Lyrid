#!/usr/bin/env node
/**
 * Offline NBA usage-funnel research.
 *
 * Does not import or change live NBA verdicts. Fetches public ESPN box scores,
 * reconstructs realized teammate absences, and joins Lyrid's graded nba_prop_log
 * rows when a dump is provided.
 *
 * Usage:
 *   node research/usage-funnel/analyze.mjs \
 *     --from 2026-10-20 --to 2026-12-21 \
 *     --props /tmp/nba_prop_log.json \
 *     --cache /tmp/nba-box-cache \
 *     --out research/usage-funnel/results.json
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const WEB = 'https://site.web.api.espn.com/apis/site/v2/sports/basketball/nba';
const UA = 'curl/8.5.0';

const args = parseArgs(process.argv.slice(2));
const FROM = args.from || '2026-10-20';
const TO = args.to || '2026-12-21';
const CACHE = args.cache || '/tmp/nba-box-cache';
const PROPS = args.props || '/tmp/nba_prop_log.json';
const OUT = args.out || path.join(__dirname, 'results.json');
const CONCURRENCY = Number(args.concurrency || 6);

const ROTATION_MPG = 18;
const STAR_MPG = 28;
const HIGH_USG = 24; // Basketball-Reference style USG% 
const MIN_PRIOR_GAMES = 5;
const MIN_TEAM_GAMES = 5;

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) o[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return o;
}

function yyyymmdd(iso) { return iso.replace(/-/g, ''); }
function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function datesBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
function num(v, d = null) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function parseMinutes(v) {
  if (v == null) return null;
  const s = String(v);
  return s.includes(':') ? num(s.split(':')[0]) : num(s);
}
function splitPair(s) {
  if (typeof s !== 'string' || !s.includes('-')) return { made: null, att: null };
  const [m, a] = s.split('-');
  return { made: num(m), att: num(a) };
}
function mean(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; }
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function round(n, d = 3) { return n == null || !Number.isFinite(n) ? null : Number(n.toFixed(d)); }
function pct(n, d) { return d ? n / d : null; }
function posGroup(pos) {
  const s = String(pos || '').toUpperCase();
  if (!s) return null;
  if (s.includes('C')) return 'C';
  if (s.includes('G')) return 'G';
  if (s.includes('F')) return 'F';
  return s;
}
function poss(p) {
  return (p.fga || 0) + 0.44 * (p.fta || 0) + (p.tov || 0);
}
// Standard usage rate: 100 * ((FGA + 0.44*FTA + TOV) * (TmMP / 5)) / (MP * TmPoss)
function usagePct(playerPoss, minutes, teamPoss, teamMinutes) {
  if (!(minutes > 0) || !(teamPoss > 0) || !(teamMinutes > 0)) return null;
  return 100 * (playerPoss * (teamMinutes / 5)) / (minutes * teamPoss);
}
function marketValue(p, market) {
  switch (market) {
    case 'points': return p.pts;
    case 'rebounds': return p.reb;
    case 'assists': return p.ast;
    case 'threes': return p.fg3m;
    case 'pra': return (p.pts || 0) + (p.reb || 0) + (p.ast || 0);
    case 'pts_rebs': return (p.pts || 0) + (p.reb || 0);
    case 'pts_asts': return (p.pts || 0) + (p.ast || 0);
    case 'rebs_asts': return (p.reb || 0) + (p.ast || 0);
    default: return null;
  }
}

async function espnGet(url) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) { lastErr = new Error(`ESPN ${res.status} ${url}`); await sleep(400 * (attempt + 1)); continue; }
      return await res.json();
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function cachePath(kind, id) {
  return path.join(CACHE, kind, `${id}.json`);
}
function readCache(kind, id) {
  const p = cachePath(kind, id);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function writeCache(kind, id, data) {
  const p = cachePath(kind, id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data));
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function normalizeBox(sm, eventId, date) {
  const players = [];
  for (const tb of sm?.boxscore?.players || []) {
    const abbr = tb.team?.abbreviation ?? null;
    const block = (tb.statistics || [])[0] || {};
    const keys = block.keys || [];
    for (const raw of block.athletes || []) {
      const s = {};
      keys.forEach((k, i) => { s[k] = raw.stats?.[i]; });
      const fg = splitPair(s['fieldGoalsMade-fieldGoalsAttempted']);
      const fg3 = splitPair(s['threePointFieldGoalsMade-threePointFieldGoalsAttempted']);
      const ft = splitPair(s['freeThrowsMade-freeThrowsAttempted']);
      const min = parseMinutes(s.minutes);
      const dnp = !!raw.didNotPlay || !(min > 0);
      players.push({
        id: raw.athlete?.id != null ? String(raw.athlete.id) : null,
        name: raw.athlete?.displayName ?? null,
        pos: raw.athlete?.position?.abbreviation ?? null,
        team: abbr,
        starter: !!raw.starter,
        dnp,
        reason: raw.reason ?? null,
        min: dnp ? 0 : min,
        pts: dnp ? 0 : num(s.points, 0),
        reb: dnp ? 0 : num(s.rebounds, 0),
        ast: dnp ? 0 : num(s.assists, 0),
        tov: dnp ? 0 : num(s.turnovers, 0),
        fga: dnp ? 0 : (fg.att || 0),
        fgm: dnp ? 0 : (fg.made || 0),
        fg3m: dnp ? 0 : (fg3.made || 0),
        fta: dnp ? 0 : (ft.att || 0),
      });
    }
  }
  const status = sm?.header?.competitions?.[0]?.status?.type?.name
    ?? (sm?.boxscore ? 'STATUS_FINAL' : null);
  return { eventId: String(eventId), date, status, players };
}

async function loadSeason() {
  fs.mkdirSync(CACHE, { recursive: true });
  const dates = datesBetween(FROM, TO);
  const games = [];
  for (const date of dates) {
    let sb = readCache('scoreboard', yyyymmdd(date));
    if (!sb) {
      sb = await espnGet(`${SITE}/scoreboard?dates=${yyyymmdd(date)}`);
      writeCache('scoreboard', yyyymmdd(date), sb);
    }
    for (const ev of sb?.events || []) {
      const status = ev.competitions?.[0]?.status?.type?.name || ev.status?.type?.name;
      games.push({ eventId: String(ev.id), date, status, name: ev.name });
    }
  }
  const finals = games.filter((g) => /FINAL/i.test(g.status || '') || g.status === 'STATUS_FINAL');
  console.error(`scoreboards: ${dates.length} dates, ${games.length} events, ${finals.length} finals`);

  const boxes = await mapPool(finals, CONCURRENCY, async (g, idx) => {
    if (idx % 50 === 0) console.error(`box ${idx}/${finals.length}`);
    let sm = readCache('summary', g.eventId);
    if (!sm) {
      sm = await espnGet(`${WEB}/summary?event=${g.eventId}`);
      writeCache('summary', g.eventId, sm);
    }
    return normalizeBox(sm, g.eventId, g.date);
  });
  return boxes.filter((b) => b.players.length);
}

function emptyHist() {
  return { games: [], teamGames: 0 };
}

function priorStats(hist) {
  const played = (hist?.games || []).filter((g) => g.min > 0);
  if (!played.length) return null;
  const mins = played.map((g) => g.min);
  const usg = played.map((g) => g.usg).filter((x) => x != null);
  return {
    n: played.length,
    mpg: mean(mins),
    usg: mean(usg), // already stored as USG%
    ppg: mean(played.map((g) => g.pts)),
    rpg: mean(played.map((g) => g.reb)),
    apg: mean(played.map((g) => g.ast)),
    fga: mean(played.map((g) => g.fga)),
    poss: mean(played.map((g) => g.poss)),
    starterRate: mean(played.map((g) => (g.starter ? 1 : 0))),
  };
}

function tally() {
  return { n: 0, wins: 0, losses: 0, pushes: 0, overs: 0, unders: 0, overHits: 0, underHits: 0 };
}
function addGrade(t, side, result, actual, line) {
  t.n++;
  if (result === 'push' || (actual != null && line != null && actual === line)) { t.pushes++; return; }
  const over = actual > line;
  if (over) t.overs++; else t.unders++;
  if (side === 'over') {
    if (result === 'win' || over) t.wins++; else t.losses++;
    if (over) t.overHits++;
  } else if (side === 'under') {
    if (result === 'win' || !over) t.wins++; else t.losses++;
    if (!over) t.underHits++;
  } else {
    if (over) t.overHits++; else t.underHits++;
  }
}
function rate(w, l) {
  const n = w + l;
  return { wins: w, losses: l, n, hitRate: n ? round(w / n, 4) : null, record: `${w}-${l}` };
}
function summarizeTally(t) {
  return {
    n: t.n,
    decided: t.wins + t.losses,
    wins: t.wins,
    losses: t.losses,
    pushes: t.pushes,
    hitRate: (t.wins + t.losses) ? round(t.wins / (t.wins + t.losses), 4) : null,
    overRate: (t.overs + t.unders) ? round(t.overs / (t.overs + t.unders), 4) : null,
    overs: t.overs,
    unders: t.unders,
  };
}

function bucketDelta(rows, key) {
  const xs = rows.map((r) => r[key]).filter((x) => x != null && Number.isFinite(x));
  return {
    n: xs.length,
    mean: round(mean(xs), 3),
    median: round(median(xs), 3),
    shareUp: xs.length ? round(xs.filter((x) => x > 0).length / xs.length, 4) : null,
    shareDown: xs.length ? round(xs.filter((x) => x < 0).length / xs.length, 4) : null,
  };
}

function analyze(boxes, props) {
  boxes.sort((a, b) => a.date.localeCompare(b.date) || a.eventId.localeCompare(b.eventId));

  const playerHist = new Map(); // id -> games
  const teamHist = new Map(); // team -> { games, roster: Map(id -> lastSeen) }
  const playerTeam = new Map(); // id -> team

  const playerGameRows = [];
  const absenceEvents = [];
  const boxByGamePlayer = new Map();

  for (const box of boxes) {
    const byTeam = new Map();
    for (const p of box.players) {
      if (!p.team || !p.id) continue;
      if (!byTeam.has(p.team)) byTeam.set(p.team, []);
      byTeam.get(p.team).push(p);
    }

    for (const [team, roster] of byTeam) {
      const teamState = teamHist.get(team) || { games: 0, roster: new Map() };
      const played = roster.filter((p) => !p.dnp && p.min > 0);
      const teamPoss = played.reduce((s, p) => s + poss(p), 0) || 1;
      const teamMin = played.reduce((s, p) => s + (p.min || 0), 0) || 1;

      const absences = [];
      if (teamState.games >= MIN_TEAM_GAMES) {
        for (const [id, meta] of teamState.roster) {
          if (playerTeam.get(id) !== team) continue;
          const prior = priorStats(playerHist.get(id));
          if (!prior || prior.n < MIN_PRIOR_GAMES || prior.mpg < ROTATION_MPG) continue;
          const tonight = roster.find((p) => p.id === id);
          const sat = !tonight || tonight.dnp || !(tonight.min > 0);
          if (!sat) continue;
          absences.push({
            id, name: meta.name, pos: meta.pos, posGroup: posGroup(meta.pos),
            priorMpg: prior.mpg, priorUsg: prior.usg, priorPpg: prior.ppg,
            star: prior.mpg >= STAR_MPG || (prior.usg != null && prior.usg >= HIGH_USG) || (prior.ppg != null && prior.ppg >= 18),
            highUsage: prior.usg != null && prior.usg >= HIGH_USG,
          });
        }
      }

      const starAbsences = absences.filter((a) => a.star);
      const highUsgAbsences = absences.filter((a) => a.highUsage);

      if (absences.length) {
        absenceEvents.push({
          date: box.date, eventId: box.eventId, team,
          absences: absences.map((a) => ({ id: a.id, name: a.name, pos: a.pos, mpg: round(a.priorMpg, 1), usg: round(a.priorUsg, 3), ppg: round(a.priorPpg, 1), star: a.star })),
          rotationOut: absences.length,
          starOut: starAbsences.length,
          highUsageOut: highUsgAbsences.length,
        });
      }

      const teamNightRows = [];
      for (const p of played) {
        const prior = priorStats(playerHist.get(p.id));
        const usg = usagePct(poss(p), p.min, teamPoss, teamMin);
        const row = {
          date: box.date, eventId: box.eventId, team, id: p.id, name: p.name, pos: p.pos,
          min: p.min, pts: p.pts, reb: p.reb, ast: p.ast, fga: p.fga, usg, poss: poss(p),
          starter: p.starter,
          priorN: prior?.n || 0,
          priorMpg: prior?.mpg ?? null,
          priorUsg: prior?.usg ?? null,
          priorPpg: prior?.ppg ?? null,
          priorRpg: prior?.rpg ?? null,
          priorApg: prior?.apg ?? null,
          dMin: prior ? p.min - prior.mpg : null,
          dUsg: prior && prior.usg != null && usg != null ? usg - prior.usg : null,
          dPts: prior ? p.pts - prior.ppg : null,
          dReb: prior ? p.reb - prior.rpg : null,
          dAst: prior ? p.ast - prior.apg : null,
          rotationOut: absences.length,
          starOut: starAbsences.length,
          highUsageOut: highUsgAbsences.length,
          samePosOut: absences.filter((a) => a.posGroup && a.posGroup === posGroup(p.pos)).length,
          samePosStarOut: starAbsences.filter((a) => a.posGroup && a.posGroup === posGroup(p.pos)).length,
          absentNames: absences.map((a) => a.name),
          starAbsentNames: starAbsences.map((a) => a.name),
          nextManSamePos: false,
          topRemainingUsg: false,
        };
        if (prior && prior.n >= MIN_PRIOR_GAMES) playerGameRows.push(row);
        boxByGamePlayer.set(`${box.eventId}|${p.id}`, row);
        boxByGamePlayer.set(`${box.date}|${p.id}`, row);
        teamNightRows.push(row);
      }

      // Pregame labels: who the rotation would expect to absorb a star absence.
      if (starAbsences.length && teamNightRows.length) {
        const withPrior = teamNightRows.filter((r) => r.priorN >= MIN_PRIOR_GAMES);
        const topUsg = [...withPrior].filter((r) => r.priorUsg != null).sort((a, b) => b.priorUsg - a.priorUsg)[0];
        if (topUsg) topUsg.topRemainingUsg = true;
        for (const star of starAbsences) {
          const same = withPrior
            .filter((r) => posGroup(r.pos) && posGroup(r.pos) === star.posGroup)
            .sort((a, b) => (b.priorMpg || 0) - (a.priorMpg || 0));
          if (same[0]) same[0].nextManSamePos = true;
        }
      }

      // update history AFTER measuring this game
      teamState.games += 1;
      for (const p of roster) {
        if (!p.id) continue;
        teamState.roster.set(p.id, { name: p.name, pos: p.pos });
        playerTeam.set(p.id, team);
        const hist = playerHist.get(p.id) || emptyHist();
        if (!p.dnp && p.min > 0) {
          hist.games.push({
            date: box.date, eventId: box.eventId, team,
            min: p.min, pts: p.pts, reb: p.reb, ast: p.ast, fga: p.fga, fta: p.fta, tov: p.tov,
            poss: poss(p), usg: usagePct(poss(p), p.min, teamPoss, teamMin), starter: p.starter, teamMin,
          });
        }
        playerHist.set(p.id, hist);
      }
      teamHist.set(team, teamState);
    }
  }

  const withPrior = playerGameRows;
  const noOut = withPrior.filter((r) => r.rotationOut === 0);
  const anyOut = withPrior.filter((r) => r.rotationOut >= 1);
  const twoOut = withPrior.filter((r) => r.rotationOut >= 2);
  const starOut = withPrior.filter((r) => r.starOut >= 1);
  const highUsgOut = withPrior.filter((r) => r.highUsageOut >= 1);
  const samePosStar = withPrior.filter((r) => r.samePosStarOut >= 1);
  const diffPosStar = withPrior.filter((r) => r.starOut >= 1 && r.samePosStarOut === 0);

  function roleBucket(r) {
    if (r.priorMpg >= 30) return 'mpg_30_plus';
    if (r.priorMpg >= 24) return 'mpg_24_30';
    if (r.priorMpg >= 18) return 'mpg_18_24';
    return 'mpg_under_18';
  }
  function usgBucket(r) {
    if (r.priorUsg == null) return 'usg_unknown';
    if (r.priorUsg >= 28) return 'usg_28_plus';
    if (r.priorUsg >= 24) return 'usg_24_28';
    if (r.priorUsg >= 20) return 'usg_20_24';
    if (r.priorUsg >= 16) return 'usg_16_20';
    return 'usg_under_16';
  }

  function splitBy(rows, keyFn) {
    const groups = {};
    for (const r of rows) {
      const k = keyFn(r);
      (groups[k] ||= []).push(r);
    }
    const out = {};
    for (const [k, rs] of Object.entries(groups)) {
      out[k] = {
        n: rs.length,
        dMin: bucketDelta(rs, 'dMin'),
        dUsg: bucketDelta(rs, 'dUsg'),
        dPts: bucketDelta(rs, 'dPts'),
        dReb: bucketDelta(rs, 'dReb'),
        dAst: bucketDelta(rs, 'dAst'),
        naivePtsOver: naiveOver(rs, 'pts', 'priorPpg'),
        naiveRebOver: naiveOver(rs, 'reb', 'priorRpg'),
        naiveAstOver: naiveOver(rs, 'ast', 'priorApg'),
      };
    }
    return out;
  }

  function naiveOver(rows, actualKey, priorKey) {
    let over = 0, under = 0, push = 0;
    for (const r of rows) {
      if (r[priorKey] == null) continue;
      if (r[actualKey] > r[priorKey]) over++;
      else if (r[actualKey] < r[priorKey]) under++;
      else push++;
    }
    const n = over + under;
    return { over, under, push, n, overRate: n ? round(over / n, 4) : null };
  }

  const boxSummary = {
    games: boxes.length,
    playerGamesWithPrior: withPrior.length,
    absenceEvents: absenceEvents.length,
    teamGamesWithRotationOut: new Set(absenceEvents.map((e) => `${e.eventId}|${e.team}`)).size,
    contexts: {
      no_rotation_out: contextBlock(noOut),
      any_rotation_out: contextBlock(anyOut),
      two_plus_rotation_out: contextBlock(twoOut),
      star_out: contextBlock(starOut),
      high_usage_out: contextBlock(highUsgOut),
      same_pos_star_out: contextBlock(samePosStar),
      star_out_other_pos: contextBlock(diffPosStar),
    },
    nextManSamePos: contextBlock(withPrior.filter((r) => r.nextManSamePos)),
    topRemainingUsg: contextBlock(withPrior.filter((r) => r.topRemainingUsg)),
    highUsageOutNextMan: contextBlock(withPrior.filter((r) => r.highUsageOut >= 1 && r.nextManSamePos)),
    starOutByRole: splitBy(starOut, roleBucket),
    starOutByUsage: splitBy(starOut, usgBucket),
    anyOutByRole: splitBy(anyOut, roleBucket),
    noOutByRole: splitBy(noOut, roleBucket),
    samePosStarByRole: splitBy(samePosStar, roleBucket),
  };

  function contextBlock(rows) {
    return {
      n: rows.length,
      dMin: bucketDelta(rows, 'dMin'),
      dUsg: bucketDelta(rows, 'dUsg'),
      dPts: bucketDelta(rows, 'dPts'),
      dReb: bucketDelta(rows, 'dReb'),
      dAst: bucketDelta(rows, 'dAst'),
      naivePtsOver: naiveOver(rows, 'pts', 'priorPpg'),
      naiveRebOver: naiveOver(rows, 'reb', 'priorRpg'),
      naiveAstOver: naiveOver(rows, 'ast', 'priorApg'),
      naivePtsOverMedian: naiveOverMedian(rows, 'pts'),
    };
  }

  function naiveOverMedian(rows, actualKey) {
    let over = 0, under = 0, push = 0;
    for (const r of rows) {
      const hist = (playerHist.get(r.id)?.games || []).filter((g) => g.date < r.date);
      const vals = hist.map((g) => g[actualKey]).filter((x) => x != null);
      const med = median(vals);
      if (med == null) continue;
      if (r[actualKey] > med) over++;
      else if (r[actualKey] < med) under++;
      else push++;
    }
    const n = over + under;
    return { over, under, push, n, overRate: n ? round(over / n, 4) : null };
  }

  // Who absorbed the most minutes / usage on star-out team-games?
  const absorb = { minutes: {}, usage: {}, points: {} };
  const starTeamGames = new Map();
  for (const r of starOut) {
    const k = `${r.eventId}|${r.team}`;
    if (!starTeamGames.has(k)) starTeamGames.set(k, []);
    starTeamGames.get(k).push(r);
  }
  const absorbCounts = {
    teamGames: starTeamGames.size,
    topMinGainerRole: {},
    topUsgGainerRole: {},
    topMinGainerSamePos: { yes: 0, no: 0 },
    topUsgGainerSamePos: { yes: 0, no: 0 },
    topMinGain: [],
    topUsgGain: [],
  };
  for (const rows of starTeamGames.values()) {
    const byMin = [...rows].filter((r) => r.dMin != null).sort((a, b) => b.dMin - a.dMin);
    const byUsg = [...rows].filter((r) => r.dUsg != null).sort((a, b) => b.dUsg - a.dUsg);
    if (byMin[0]) {
      const role = roleBucket(byMin[0]);
      absorbCounts.topMinGainerRole[role] = (absorbCounts.topMinGainerRole[role] || 0) + 1;
      absorbCounts.topMinGain.push(byMin[0].dMin);
      if (byMin[0].samePosStarOut >= 1) absorbCounts.topMinGainerSamePos.yes++;
      else absorbCounts.topMinGainerSamePos.no++;
    }
    if (byUsg[0]) {
      const role = roleBucket(byUsg[0]);
      absorbCounts.topUsgGainerRole[role] = (absorbCounts.topUsgGainerRole[role] || 0) + 1;
      absorbCounts.topUsgGain.push(byUsg[0].dUsg);
      if (byUsg[0].samePosStarOut >= 1) absorbCounts.topUsgGainerSamePos.yes++;
      else absorbCounts.topUsgGainerSamePos.no++;
    }
  }
  absorbCounts.meanTopMinGain = round(mean(absorbCounts.topMinGain), 2);
  absorbCounts.meanTopUsgGain = round(mean(absorbCounts.topUsgGain), 4);
  delete absorbCounts.topMinGain;
  delete absorbCounts.topUsgGain;

  // Prop join
  const propSummary = props?.length ? gradeProps(props, boxByGamePlayer, boxes) : { available: false };

  return {
    window: { from: FROM, to: TO },
    definitions: {
      rotationAbsence: `prior games >= ${MIN_PRIOR_GAMES}, prior mpg >= ${ROTATION_MPG}, sat or missing from box`,
      starAbsence: `rotation absence AND (prior mpg >= ${STAR_MPG} OR prior USG% >= ${HIGH_USG} OR prior ppg >= 18)`,
      highUsageAbsence: `rotation absence AND prior USG% >= ${HIGH_USG}`,
      usagePct: '100 * ((FGA + 0.44*FTA + TOV) * (TmMP / 5)) / (MP * TmPoss)',
      walkForward: 'baselines use only games before the target game',
      naiveOver: 'actual stat vs player prior mean; NOT a sportsbook line',
    },
    box: boxSummary,
    absorb: absorbCounts,
    props: propSummary,
    sampleAbsenceEvents: absenceEvents.slice(0, 8),
  };
}

function gradeProps(props, boxByGamePlayer, boxes) {
  const byDatePlayer = new Map();
  for (const box of boxes) {
    for (const p of box.players) {
      if (!p.id) continue;
      byDatePlayer.set(`${box.date}|${p.id}`, { box, player: p });
    }
  }

  const joined = [];
  let unmatched = 0;
  for (const p of props) {
    const id = p.player_id != null ? String(p.player_id) : null;
    const row = (p.game_id && id && boxByGamePlayer.get(`${p.game_id}|${id}`))
      || (id && boxByGamePlayer.get(`${p.date}|${id}`))
      || null;
    if (!row) { unmatched++; continue; }
    joined.push({ ...p, box: row });
  }

  function subset(pred) { return joined.filter(pred); }
  function gradeRows(rows, { takeOnly = false, side = null, market = null } = {}) {
    const t = tally();
    const overs = tally();
    const unders = tally();
    for (const r of rows) {
      if (takeOnly && !(r.verdict == null || r.verdict === 'TAKE')) continue;
      if (side && r.side !== side) continue;
      if (market && r.market !== market) continue;
      if (r.result !== 'win' && r.result !== 'loss' && r.result !== 'push') continue;
      addGrade(t, r.side, r.result, Number(r.actual), Number(r.line));
      if (r.side === 'over') addGrade(overs, 'over', r.result, Number(r.actual), Number(r.line));
      if (r.side === 'under') addGrade(unders, 'under', r.result, Number(r.actual), Number(r.line));
    }
    return {
      loggedSide: summarizeTally(t),
      overs: { n: overs.n, wins: overs.wins, losses: overs.losses, pushes: overs.pushes, hitRate: (overs.wins + overs.losses) ? round(overs.wins / (overs.wins + overs.losses), 4) : null },
      unders: { n: unders.n, wins: unders.wins, losses: unders.losses, pushes: unders.pushes, hitRate: (unders.wins + unders.losses) ? round(unders.wins / (unders.wins + unders.losses), 4) : null },
      actualOverRate: summarizeTally(t).overRate,
    };
  }

  const contexts = {
    all_joined: (r) => true,
    no_rotation_out: (r) => r.box.rotationOut === 0,
    any_rotation_out: (r) => r.box.rotationOut >= 1,
    two_plus_rotation_out: (r) => r.box.rotationOut >= 2,
    star_out: (r) => r.box.starOut >= 1,
    high_usage_out: (r) => r.box.highUsageOut >= 1,
    same_pos_star_out: (r) => r.box.samePosStarOut >= 1,
    star_out_minutes_up: (r) => r.box.starOut >= 1 && r.box.dMin != null && r.box.dMin >= 3,
      star_out_usage_up: (r) => r.box.starOut >= 1 && r.box.dUsg != null && r.box.dUsg >= 3,
      star_out_bench: (r) => r.box.starOut >= 1 && r.box.priorMpg != null && r.box.priorMpg < 24,
      star_out_starter: (r) => r.box.starOut >= 1 && r.box.priorMpg != null && r.box.priorMpg >= 28,
      next_man_same_pos: (r) => r.box.nextManSamePos,
      top_remaining_usg: (r) => r.box.topRemainingUsg,
      high_usage_out_next_man: (r) => r.box.highUsageOut >= 1 && r.box.nextManSamePos,
    };

  const all = {};
  const takes = {};
  for (const [name, pred] of Object.entries(contexts)) {
    const rows = subset(pred);
    all[name] = { rows: rows.length, ...gradeRows(rows) };
    takes[name] = { rows: rows.filter((r) => r.verdict === 'TAKE').length, ...gradeRows(rows.filter((r) => r.verdict === 'TAKE')) };
  }

    const byMarketStar = {};
  const takeByMarketStar = {};
  for (const market of [...new Set(joined.map((r) => r.market))]) {
    byMarketStar[market] = gradeRows(subset((r) => r.box.starOut >= 1), { market });
    takeByMarketStar[market] = gradeRows(subset((r) => r.box.starOut >= 1 && r.verdict === 'TAKE'), { market });
  }

  // Realized production vs line when star out, regardless of Lyrid side
  const starJoined = subset((r) => r.box.starOut >= 1 && (r.result === 'win' || r.result === 'loss' || r.result === 'push'));
  let overLine = 0, underLine = 0, pushLine = 0;
  for (const r of starJoined) {
    const actual = Number(r.actual), line = Number(r.line);
    if (actual > line) overLine++;
    else if (actual < line) underLine++;
    else pushLine++;
  }

  const takeRows = props.filter((r) => r.verdict === 'TAKE');
  const takeWL = takeRows.filter((r) => r.result === 'win' || r.result === 'loss');
  const takeWins = takeWL.filter((r) => r.result === 'win').length;
  const takeLosses = takeWL.filter((r) => r.result === 'loss').length;
  const takePushes = takeRows.filter((r) => r.result === 'push').length;
  const legacyRows = props.filter((r) => r.verdict == null);
  const legacyWL = legacyRows.filter((r) => r.result === 'win' || r.result === 'loss');

  return {
    available: true,
    loggedRows: props.length,
    joined: joined.length,
    unmatched,
    takeRecord: { wins: takeWins, losses: takeLosses, pushes: takePushes, n: takeWins + takeLosses, hitRate: (takeWins + takeLosses) ? round(takeWins / (takeWins + takeLosses), 4) : null },
    legacyRecord: { wins: legacyWL.filter((r) => r.result === 'win').length, losses: legacyWL.filter((r) => r.result === 'loss').length, n: legacyWL.length },
    contextsAllLogged: all,
    contextsTakeOnly: takes,
    starOutByMarket: byMarketStar,
    takeStarOutByMarket: takeByMarketStar,
    starOutActualVsLine: {
      n: overLine + underLine,
      overs: overLine,
      unders: underLine,
      pushes: pushLine,
      overRate: (overLine + underLine) ? round(overLine / (overLine + underLine), 4) : null,
    },
  };
}

async function main() {
  const boxes = await loadSeason();
  let props = [];
  if (PROPS && fs.existsSync(PROPS)) props = JSON.parse(fs.readFileSync(PROPS, 'utf8'));
  const results = analyze(boxes, props);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log(JSON.stringify({
    games: results.box.games,
    playerGamesWithPrior: results.box.playerGamesWithPrior,
    absenceEvents: results.box.absenceEvents,
    propsJoined: results.props.joined ?? 0,
    out: OUT,
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
