// api/_lib/nba/teamAbbr.js
//
// One NBA team-abbreviation map for props, games, matchups, grouping and display.
//
// Sources disagree on a handful of teams:
//   roster index (espnRoster ID_TO_ABBR), bbref tables, PrizePicks : GSW NOP NYK SAS UTA WAS
//   ESPN scoreboard / gamelog / injuries                          : GS  NO  NY  SA  UTAH WSH
//   bbref / other feeds occasionally                             : BRK CHO PHO (and NY, GS, ...)
//
// normalizeNbaTeam() maps every known alias to ONE canonical code (the roster/bbref
// standard set). Props, games and matchups store and display the canonical code.

export const NBA_TEAM_CANONICAL = {
  // canonical codes map to themselves
  ATL: 'ATL', BOS: 'BOS', BKN: 'BKN', CHA: 'CHA', CHI: 'CHI', CLE: 'CLE', DAL: 'DAL',
  DEN: 'DEN', DET: 'DET', GSW: 'GSW', HOU: 'HOU', IND: 'IND', LAC: 'LAC', LAL: 'LAL',
  MEM: 'MEM', MIA: 'MIA', MIL: 'MIL', MIN: 'MIN', NOP: 'NOP', NYK: 'NYK', OKC: 'OKC',
  ORL: 'ORL', PHI: 'PHI', PHX: 'PHX', POR: 'POR', SAC: 'SAC', SAS: 'SAS', TOR: 'TOR',
  UTA: 'UTA', WAS: 'WAS',
  // ESPN scoreboard aliases
  GS: 'GSW', NO: 'NOP', NY: 'NYK', SA: 'SAS', UTAH: 'UTA', WSH: 'WAS',
  // bbref / other feed aliases
  BRK: 'BKN', CHO: 'CHA', PHO: 'PHX',
};

/** Canonical NBA team code for any known alias; unknown codes are returned upper-cased. */
export function normalizeNbaTeam(t) {
  if (t == null) return null;
  const s = String(t).trim().toUpperCase();
  if (!s) return null;
  return NBA_TEAM_CANONICAL[s] || s;
}

/** True when two abbreviations name the same franchise (alias-aware). */
export function sameNbaTeam(a, b) {
  const x = normalizeNbaTeam(a);
  return x != null && x === normalizeNbaTeam(b);
}

/**
 * Look up `key` in an object keyed by team abbreviation, tolerating aliases.
 * Exact key wins; otherwise the first key whose canonical code matches.
 */
export function getByNbaTeam(map, key) {
  if (!map || key == null) return null;
  if (Object.prototype.hasOwnProperty.call(map, key) && map[key] != null) return map[key];
  const want = normalizeNbaTeam(key);
  if (want == null) return null;
  for (const k of Object.keys(map)) {
    if (normalizeNbaTeam(k) === want && map[k] != null) return map[k];
  }
  return null;
}

function slateDate(value) {
  if (value == null || value === '') return '';
  const s = String(value);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

/**
 * Order-independent game key. Prefer ESPN game_id; otherwise sorted canonical
 * team pair plus slate date so WAS vs SA and SAS vs WSH collapse together.
 */
export function nbaGameKey(input = {}) {
  const id = input.gameId != null && input.gameId !== '' ? input.gameId
    : (input.game_id != null && input.game_id !== '' ? input.game_id : null);
  if (id != null && String(id).trim() !== '') return 'id:' + String(id).trim();
  const a = normalizeNbaTeam(input.team || input.away || (input.awayTeam && input.awayTeam.abbr));
  const b = normalizeNbaTeam(input.opponent || input.home || (input.homeTeam && input.homeTeam.abbr));
  const pair = [a, b].filter(Boolean).sort();
  const date = slateDate(input.date || input.slateDate);
  return 'pair:' + pair.join('-') + (date ? '|' + date : '');
}

/**
 * Display label from canonical data. Prefer away @ home when home/away (or
 * isHome) is known; otherwise fall back to team vs opponent with canonical codes.
 */
export function nbaMatchupLabel(input = {}) {
  let home = normalizeNbaTeam(input.home || (input.homeTeam && (input.homeTeam.abbr || input.homeTeam)));
  let away = normalizeNbaTeam(input.away || (input.awayTeam && (input.awayTeam.abbr || input.awayTeam)));
  const team = normalizeNbaTeam(input.team || input.currentTeam);
  const opponent = normalizeNbaTeam(input.opponent);
  if ((!home || !away) && team && opponent) {
    if (input.isHome === true) { home = team; away = opponent; }
    else if (input.isHome === false) { away = team; home = opponent; }
  }
  if (home && away) return away + ' @ ' + home;
  if (team || opponent) return (team || '?') + ' vs ' + (opponent || '?');
  return '? @ ?';
}

/** Canonicalize team / opponent / home / away on a prop, card or game row. */
export function canonicalizeNbaMatchup(row) {
  if (!row || typeof row !== 'object') return row;
  const team = normalizeNbaTeam(row.team || row.currentTeam);
  const opponent = normalizeNbaTeam(row.opponent);
  const home = normalizeNbaTeam(row.home && row.home.abbr ? row.home.abbr : row.home);
  const away = normalizeNbaTeam(row.away && row.away.abbr ? row.away.abbr : row.away);
  const next = { ...row };
  if (team) {
    next.team = team;
    if (row.currentTeam != null) next.currentTeam = team;
  }
  if (opponent) next.opponent = opponent;
  if (home) next.home = home;
  if (away) next.away = away;
  if (row.favAbbr != null) next.favAbbr = normalizeNbaTeam(row.favAbbr) || row.favAbbr;
  return next;
}

function propSide(p) {
  return String((p && (p.side || p.lean || p.verdictSide)) || '').toLowerCase();
}

function propStamp(p) {
  const t = Date.parse((p && (p.lineUpdatedAt || p.line_updated_at || p.logged_at || p.loggedAt)) || '');
  return Number.isFinite(t) ? t : 0;
}

/**
 * Keep one row per player + market + side. Prefer the later line timestamp
 * (existing latest-line / last-analyze wins); otherwise keep the later row.
 */
export function dedupeNbaPropRows(rows) {
  const seen = new Map();
  for (const row of rows || []) {
    if (!row) continue;
    const player = row.playerId != null && row.playerId !== '' ? String(row.playerId) : String(row.player || '');
    const key = player + '|' + String(row.market || '') + '|' + propSide(row);
    const prev = seen.get(key);
    if (!prev) { seen.set(key, row); continue; }
    const prevT = propStamp(prev);
    const nextT = propStamp(row);
    seen.set(key, nextT >= prevT ? row : prev);
  }
  return [...seen.values()];
}

/**
 * Group player cards / prop rows into one entry per game.
 * Uses ESPN game_id when present, otherwise the canonical team-pair + date key.
 * Duplicate player/market/side rows inside a game are collapsed.
 */
export function groupNbaCardsByGame(cards, { games = [] } = {}) {
  const byId = {};
  for (const g of games || []) {
    const id = g && (g.gameId || g.eventId || g.id);
    if (id != null && id !== '') byId[String(id)] = g;
  }
  const groups = [];
  const index = {};
  for (const card of cards || []) {
    if (!card) continue;
    const gameId = card.gameId || card.game_id || null;
    const sched = gameId != null ? byId[String(gameId)] : null;
    const key = nbaGameKey({
      gameId,
      team: card.team,
      opponent: card.opponent,
      home: card.home || (sched && (sched.home && sched.home.abbr ? sched.home.abbr : sched.home)),
      away: card.away || (sched && (sched.away && sched.away.abbr ? sched.away.abbr : sched.away)),
      date: card.date || (sched && sched.date),
    });
    if (!index[key]) {
      const home = normalizeNbaTeam(card.home || (sched && (sched.home && sched.home.abbr ? sched.home.abbr : sched.home)));
      const away = normalizeNbaTeam(card.away || (sched && (sched.away && sched.away.abbr ? sched.away.abbr : sched.away)));
      index[key] = {
        key,
        gameId: gameId != null ? String(gameId) : null,
        home: home || null,
        away: away || null,
        date: card.date || (sched && sched.date) || null,
        label: nbaMatchupLabel({
          home, away,
          team: card.team, opponent: card.opponent, isHome: card.isHome != null ? card.isHome : (card.cardInfo && card.cardInfo.isHome),
        }),
        players: [],
        topEdge: 0,
        bets: 0,
      };
      groups.push(index[key]);
    }
    const g = index[key];
    if (!g.home || !g.away) {
      const home = normalizeNbaTeam(card.home);
      const away = normalizeNbaTeam(card.away);
      if (home) g.home = home;
      if (away) g.away = away;
      if ((!g.home || !g.away) && card.team && card.opponent) {
        const isHome = card.isHome != null ? card.isHome : (card.cardInfo && card.cardInfo.isHome);
        if (isHome === true) { g.home = normalizeNbaTeam(card.team); g.away = normalizeNbaTeam(card.opponent); }
        if (isHome === false) { g.away = normalizeNbaTeam(card.team); g.home = normalizeNbaTeam(card.opponent); }
      }
      g.label = nbaMatchupLabel({ home: g.home, away: g.away, team: card.team, opponent: card.opponent, isHome: card.isHome });
    }
    g.players.push(canonicalizeNbaMatchup(card));
    g.topEdge = Math.max(g.topEdge, card.topEdge || 0);
    g.bets += card.bets || 0;
  }
  for (const g of groups) {
    const merged = [];
    const byPlayer = {};
    for (const p of g.players) {
      const pk = String(p.playerId != null && p.playerId !== '' ? p.playerId : p.player || '');
      if (!byPlayer[pk]) {
        byPlayer[pk] = { ...p, props: Array.isArray(p.props) ? p.props.slice() : [] };
        merged.push(byPlayer[pk]);
      } else if (Array.isArray(p.props)) {
        byPlayer[pk].props = byPlayer[pk].props.concat(p.props);
      }
    }
    for (const p of merged) {
      if (Array.isArray(p.props) && p.props.length) p.props = dedupeNbaPropRows(p.props);
    }
    g.players = merged;
    if (g.away && g.home) g.label = g.away + ' @ ' + g.home;
  }
  return groups;
}

export default {
  NBA_TEAM_CANONICAL, normalizeNbaTeam, sameNbaTeam, getByNbaTeam,
  nbaGameKey, nbaMatchupLabel, canonicalizeNbaMatchup, dedupeNbaPropRows, groupNbaCardsByGame,
};
