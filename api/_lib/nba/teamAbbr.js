// api/_lib/nba/teamAbbr.js
//
// One NBA team-abbreviation normalizer for comparisons and lookups.
//
// Sources disagree on a handful of teams:
//   roster index (espnRoster ID_TO_ABBR), bbref tables, PrizePicks : GSW NOP NYK SAS UTA WAS
//   ESPN scoreboard / gamelog / injuries                          : GS  NO  NY  SA  UTAH WSH
//   bbref / other feeds occasionally                             : BRK CHO PHO (and NY, GS, ...)
//
// normalizeNbaTeam() maps every known alias to ONE canonical code (the roster/bbref
// standard set) so two abbreviations for the same franchise compare equal. It is for
// matching only: stored values and anything sent to the UI keep their original form.

const CANONICAL = {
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
  return CANONICAL[s] || s;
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

export default { normalizeNbaTeam, sameNbaTeam, getByNbaTeam };
