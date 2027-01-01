// api/nba/slate.js
// Lightweight NBA board: schedule + line counts. No projections.

import * as espn from '../_lib/nba/espnClient.js';
import { fetchNbaProps } from '../_lib/nba/prizepicks.js';
import { normalizeNbaTeam } from '../_lib/nba/teamAbbr.js';
import { chicagoDateISO } from '../_lib/nba/chicagoDate.js';

// America/Chicago calendar date (UTC rolls to tomorrow at 6 PM CT).
function todayISO(now = new Date()) { return chicagoDateISO(now); }

export default async function handler(req, res) {
  try {
    const date = (req.query?.date) || todayISO();
    const [schedule, props] = await Promise.all([
      espn.fetchSchedule(date.replace(/-/g, '')),
      fetchNbaProps().catch(() => ({ lines: [], count: 0 })),
    ]);
    const propsByTeam = {};
    for (const l of props.lines || []) if (l.team) { const t = normalizeNbaTeam(l.team); propsByTeam[t] = (propsByTeam[t] || 0) + 1; }

    const games = schedule.map((g) => ({
      gameId: g.eventId, date: g.date, status: g.status,
      home: normalizeNbaTeam(g.home.abbr) || g.home.abbr,
      away: normalizeNbaTeam(g.away.abbr) || g.away.abbr,
      favAbbr: normalizeNbaTeam(g.favAbbr) || g.favAbbr, spread: g.spread, total: g.total,
      standardProps: (propsByTeam[normalizeNbaTeam(g.home.abbr)] || 0) + (propsByTeam[normalizeNbaTeam(g.away.abbr)] || 0),
    }));
    res.status(200).json({ date, games, totalStandardProps: props.count || 0 });
  } catch (e) {
    res.status(500).json({ error: String(e && e.message || e) });
  }
}
