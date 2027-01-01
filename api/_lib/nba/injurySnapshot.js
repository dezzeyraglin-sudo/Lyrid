// api/_lib/nba/injurySnapshot.js
//
// One timestamped injury snapshot per analyze / rescan. Every player market in
// a game reads teammate status from this snapshot so PTS / REB / AST / combo
// rows cannot disagree the way Austin Reaves did on Dec 27, 2026.
//
// The snapshot is built from the injury index already fetched once per slate.
// It does not change live minutes or projections by itself; variant (b) uses
// it to recalculate minutes, usage, shot attempts, assists, and rebounds.

import { createHash } from 'node:crypto';
import { sameNbaTeam, normalizeNbaTeam } from './teamAbbr.js';

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export function isSnapshotUnavailable(status, available) {
  if (available === false) return true;
  const s = String(status || '').trim().toLowerCase();
  if (!s) return false;
  return s.includes('out') || s.includes('doubtful') || s.includes('suspend');
}

export function isUncertainSnapshotStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s) return false;
  return /question|doubt|gtd|game time|day-to-day|day to day|dtd/.test(s);
}

function statusOf(inj) {
  if (!inj) return 'Available';
  return inj.status || inj.designation || (inj.available === false ? 'Out' : 'Available');
}

function hashPayload(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function gamesFromSchedule(schedule) {
  const games = [];
  for (const g of schedule || []) {
    const gameId = g.eventId || g.gameId || g.id || null;
    if (!gameId) continue;
    games.push({
      gameId: String(gameId),
      date: g.date || null,
      home: normalizeNbaTeam(g.home?.abbr || g.home) || null,
      away: normalizeNbaTeam(g.away?.abbr || g.away) || null,
    });
  }
  return games;
}

function rosterPlayers(rosterIndex) {
  const byId = rosterIndex && rosterIndex.byId ? rosterIndex.byId : {};
  return Object.keys(byId).map((id) => {
    const p = byId[id] || {};
    return {
      id: String(p.id != null ? p.id : id),
      name: p.name || null,
      team: normalizeNbaTeam(p.team) || p.team || null,
      pos: p.pos || null,
    };
  });
}

// Build one slate snapshot. `capturedAt` is injectable so tests are stable.
export function buildInjurySnapshot({
  date = null,
  injuryIdx = {},
  rosterIndex = null,
  schedule = [],
  capturedAt = null,
} = {}) {
  const captured = capturedAt || new Date().toISOString();
  const games = gamesFromSchedule(schedule);
  const players = [];
  const byPlayerId = {};

  for (const p of rosterPlayers(rosterIndex)) {
    const inj = injuryIdx?.[p.id] || injuryIdx?.[Number(p.id)] || null;
    const status = statusOf(inj);
    const available = inj ? (inj.available !== false && !isSnapshotUnavailable(status, inj.available)) : true;
    const row = {
      id: p.id,
      name: p.name || (inj && inj.name) || null,
      team: p.team,
      pos: p.pos,
      status: available ? (status === 'Available' ? 'Available' : status) : status,
      available,
      unavailable: !available,
    };
    players.push(row);
    byPlayerId[p.id] = row;
  }

  // Injury-index players missing from the roster still belong on the snapshot
  // so a late scratch is not dropped.
  for (const id of Object.keys(injuryIdx || {})) {
    if (byPlayerId[String(id)]) continue;
    const inj = injuryIdx[id];
    const status = statusOf(inj);
    const available = inj ? (inj.available !== false && !isSnapshotUnavailable(status, inj.available)) : true;
    const row = {
      id: String(id),
      name: inj?.name || null,
      team: normalizeNbaTeam(inj?.team) || inj?.team || null,
      pos: inj?.pos || null,
      status,
      available,
      unavailable: !available,
    };
    players.push(row);
    byPlayerId[String(id)] = row;
  }

  const byGame = {};
  for (const g of games) {
    const teams = [g.home, g.away].filter(Boolean);
    const gamePlayers = players.filter((p) => teams.some((t) => sameNbaTeam(p.team, t)));
    byGame[g.gameId] = {
      gameId: g.gameId,
      home: g.home,
      away: g.away,
      unavailable: gamePlayers.filter((p) => p.unavailable).map((p) => ({
        id: p.id, name: p.name, team: p.team, pos: p.pos, status: p.status,
      })),
      uncertain: gamePlayers.filter((p) => isUncertainSnapshotStatus(p.status)).map((p) => ({
        id: p.id, name: p.name, team: p.team, pos: p.pos, status: p.status,
      })),
    };
  }

  const fingerprint = players
    .filter((p) => p.unavailable || isUncertainSnapshotStatus(p.status))
    .map((p) => `${p.id}:${String(p.status || '').toLowerCase()}`)
    .sort();
  const id = `nba-inj-${date || 'slate'}-${hashPayload({ date, fingerprint })}`;

  return {
    id,
    capturedAt: captured,
    date: date || null,
    games: byGame,
    players,
    byPlayerId,
    unavailableCount: players.filter((p) => p.unavailable).length,
  };
}

export function snapshotPlayer(snapshot, playerId) {
  if (!snapshot || playerId == null) return null;
  return snapshot.byPlayerId?.[String(playerId)] || null;
}

export function teammatesOutFromSnapshot(snapshot, teamAbbr, selfId) {
  if (!snapshot || !teamAbbr) return [];
  const self = selfId != null ? String(selfId) : null;
  return (snapshot.players || [])
    .filter((p) => p && p.unavailable && sameNbaTeam(p.team, teamAbbr) && p.id !== self)
    .map((p) => ({ name: p.name || null, status: p.status || 'Out', pos: p.pos || null }))
    .filter((p) => p.name);
}

export function teammatesOutCountFromSnapshot(snapshot, teamAbbr) {
  if (!snapshot || !teamAbbr) return 0;
  return (snapshot.players || []).filter((p) => p && p.unavailable && sameNbaTeam(p.team, teamAbbr)).length;
}

export function gameSnapshot(snapshot, gameId) {
  if (!snapshot || gameId == null) return null;
  return snapshot.games?.[String(gameId)] || null;
}

export function snapshotStamp(snapshot) {
  if (!snapshot) return null;
  return { id: snapshot.id || null, capturedAt: snapshot.capturedAt || null };
}

// Best-effort persist. Missing table / columns must never fail analyze.
export async function persistInjurySnapshot(snapshot, { supabaseUrl, supabaseKey } = {}) {
  const BASE = supabaseUrl || process.env.SUPABASE_URL || null;
  const KEY = supabaseKey || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
  if (!BASE || !KEY || !snapshot || !snapshot.id) return { ok: false, skipped: 'not_configured' };
  try {
    const rows = Object.values(snapshot.games || {}).map((g) => ({
      snapshot_id: snapshot.id,
      date: snapshot.date,
      game_id: g.gameId,
      captured_at: snapshot.capturedAt,
      payload: {
        home: g.home,
        away: g.away,
        unavailable: g.unavailable,
        uncertain: g.uncertain,
      },
    }));
    if (!rows.length) {
      rows.push({
        snapshot_id: snapshot.id,
        date: snapshot.date,
        game_id: '_slate',
        captured_at: snapshot.capturedAt,
        payload: { unavailableCount: snapshot.unavailableCount },
      });
    }
    const res = await fetch(`${BASE}/rest/v1/nba_injury_snapshots?on_conflict=snapshot_id,game_id`, {
      method: 'POST',
      headers: {
        apikey: KEY,
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=ignore-duplicates,return=minimal',
      },
      body: JSON.stringify(rows),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return { ok: false, status: res.status, body };
    }
    return { ok: true, rows: rows.length };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export default {
  buildInjurySnapshot,
  teammatesOutFromSnapshot,
  teammatesOutCountFromSnapshot,
  persistInjurySnapshot,
  snapshotStamp,
};
