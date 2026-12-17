// api/nba/results.js — Lyrid NBA box-score results (for prop grading).
// GET /api/nba/results?date=YYYY-MM-DD
//
// Mirrors /api/wnba/results: returns per-player final box-score lines so the frontend
// gradeNbaProps() can grade logged NBA props. Same shape:
//   { ok, date, byPlayer: { <name>: { player, team, final, didPlay,
//        points, rebounds, assists, threes, pra, pts_rebs, pts_asts, rebs_asts } }, byGame }
// Each player is also keyed by a normalized name (lowercase, no accents/punctuation/suffix)
// as a fallback lookup. Only players from FINAL games are returned, so a live line is
// never graded. Never throws — degrades to empty maps.

import { fetchSchedule, fetchGameSummary } from '../_lib/nba/espnClient.js';

export function normNbaName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[.'`\u2019]/g, '')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/[^a-z ]/g, '')
    .replace(/\s+/g, ' ').trim();
}

export function nbaBoxRow(p, final) {
  const pts = Number(p.pts) || 0, reb = Number(p.reb) || 0, ast = Number(p.ast) || 0;
  const min = Number(p.min) || 0;
  return {
    player: p.name, team: p.team || null, playerId: p.id != null ? String(p.id) : null,
    points: pts, rebounds: reb, assists: ast, threes: Number(p.fg3m) || 0,
    pra: pts + reb + ast, pts_rebs: pts + reb, pts_asts: pts + ast, rebs_asts: reb + ast,
    minutes: min,
    didPlay: !p.dnp && min > 0,
    final: !!final,
  };
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const date = url.searchParams.get('date');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ ok: false, error: 'date=YYYY-MM-DD required' });
  }
  const ymd = date.replace(/-/g, '');
  const byPlayer = {};
  const byGame = {};
  let gamesSeen = 0, finalGames = 0;
  try {
    const sb = await fetchSchedule(ymd).catch(() => []);
    gamesSeen = sb.length;
    for (const g of sb) {
      byGame[g.eventId] = {
        home: g.home?.abbr || null, away: g.away?.abbr || null,
        homeScore: g.home?.score ?? null, awayScore: g.away?.score ?? null,
        final: /final/i.test(String(g.status || '')),
      };
    }
    const finals = sb.filter(g => /final/i.test(String(g.status || '')));
    finalGames = finals.length;
    const boxes = await Promise.all(finals.map(g =>
      fetchGameSummary(g.eventId).then(sm => sm.players || []).catch(() => [])
    ));
    for (const players of boxes) {
      for (const p of players) {
        if (!p.name) continue;
        const row = nbaBoxRow(p, true);
        byPlayer[p.name] = row;
        const k = normNbaName(p.name);
        if (k && k !== p.name && !byPlayer[k]) byPlayer[k] = row;
      }
    }
    return res.status(200).json({
      ok: true, date, byPlayer, playerCount: Object.keys(byPlayer).length, byGame,
      audit: { source: 'espn', gamesSeen, finalGames, fetchedAt: new Date().toISOString() },
    });
  } catch (err) {
    return res.status(200).json({
      ok: true, date, byPlayer: {}, playerCount: 0, byGame: {},
      audit: { source: 'espn', error: String(err && err.message || err), degraded: true },
    });
  }
}
