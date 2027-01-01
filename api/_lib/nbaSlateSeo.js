// api/_lib/nbaSlateSeo.js
//
// Read-only NBA schedule for the daily /nba-player-props/today SEO page.
// Source: ESPN's public scoreboard (same endpoint the NBA data layer uses in
// api/_lib/nba/espnClient.js), fetched with a short timeout and no retries so
// the page always renders quickly. Never throws: failures return ok:false.

import { normalizeNbaTeam } from './nba/teamAbbr.js';

const SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
const UA = 'curl/8.5.0'; // ESPN blocks browser-like UAs; curl passes (see espnClient.js)
export const SLATE_TIMEOUT_MS = 3500;

function team(c) {
  const t = (c && c.team) || {};
  const score = c && c.score != null && c.score !== '' && Number.isFinite(Number(c.score)) ? Number(c.score) : null;
  return {
    abbr: normalizeNbaTeam(t.abbreviation) || t.abbreviation || null,
    name: t.displayName || t.name || t.abbreviation || null,
    score,
  };
}

export function normalizeScoreboard(sb) {
  const events = sb && Array.isArray(sb.events) ? sb.events : [];
  const games = [];
  for (const ev of events) {
    const comp = (ev && Array.isArray(ev.competitions) && ev.competitions[0]) || {};
    const cs = Array.isArray(comp.competitors) ? comp.competitors : [];
    const home = cs.find((c) => c && c.homeAway === 'home');
    const away = cs.find((c) => c && c.homeAway === 'away');
    if (!home || !away) continue;
    const st = (comp.status && comp.status.type) || (ev.status && ev.status.type) || {};
    const venue = comp.venue || {};
    const addr = venue.address || {};
    games.push({
      id: ev.id != null ? String(ev.id) : null,
      start: ev.date || comp.date || null,
      state: st.state || null, // pre | in | post
      statusName: st.name || null,
      statusDetail: st.shortDetail || st.detail || null,
      completed: Boolean(st.completed),
      home: team(home),
      away: team(away),
      venue: venue.fullName || null,
      city: addr.city || null,
      region: addr.state || null,
    });
  }
  games.sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')));
  return games;
}

/**
 * Games on the NBA slate for a calendar date (YYYY-MM-DD).
 * Returns { ok, games }. ok:false means the schedule could not be loaded.
 */
export async function fetchNbaSlateForDate({ date, fetchImpl = fetch, timeoutMs = SLATE_TIMEOUT_MS } = {}) {
  const d = String(date || '').replace(/-/g, '');
  if (!/^\d{8}$/.test(d)) return { ok: false, games: [] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(SCOREBOARD + '?dates=' + d, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!res || !res.ok) return { ok: false, games: [] };
    const sb = await res.json();
    if (!sb || !Array.isArray(sb.events)) return { ok: false, games: [] };
    return { ok: true, games: normalizeScoreboard(sb) };
  } catch (e) {
    console.warn('[nba-slate-seo] scoreboard read failed:', (e && e.message) || e);
    return { ok: false, games: [] };
  } finally {
    clearTimeout(timer);
  }
}

export default { fetchNbaSlateForDate, normalizeScoreboard, SLATE_TIMEOUT_MS };
