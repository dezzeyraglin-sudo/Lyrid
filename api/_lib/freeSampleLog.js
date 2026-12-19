// api/_lib/freeSampleLog.js
//
// Daily Free-sample pick snapshot, grading, and verified record reader.
//
// Why a separate snapshot table?
// Free preview picks (top FREE_TEASER.picksPerSport = 2) are otherwise computed
// dynamically on each request and drift as lines/injuries move. Locking the daily
// 2 Free picks once (ignore-duplicates on (date, sport, rank)) preserves the exact
// picks and lines Free visitors saw, so the homepage record is auditable and honest.
//
// Every function fails gracefully if Supabase env vars or public.free_sample_log
// are missing (never throws, never causes 500s).

import { FREE_TEASER } from './access-config.js';
import { actualForMarket, gradeSide } from './nba/propLog.js';
import { normNbaName } from '../nba/results.js';

const TABLE = 'free_sample_log';
export const HIT_RATE_MIN_DECIDED = 30;

export const MARKET_LABEL = {
  points: 'PTS',
  rebounds: 'REB',
  assists: 'AST',
  threes: '3PT',
  pra: 'PRA',
  pts_rebs: 'P+R',
  pts_asts: 'P+A',
  rebs_asts: 'R+A',
};

function getConfig(env = process.env) {
  const base = env.SUPABASE_URL || null;
  const key = env.SUPABASE_SERVICE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || null;
  return { base, key, ok: Boolean(base && key) };
}

function headers(key, extra = {}) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

export function isTableMissingError(status, text = '') {
  if (status === 404) return true;
  const s = String(text || '');
  return /PGRST205|42P01|does not exist|schema cache|free_sample_log/i.test(s) && (status === 400 || status === 404 || status === 500);
}

function normalizeSide(side) {
  const s = String(side || '').trim().toLowerCase();
  return s === 'over' || s === 'under' ? s : null;
}

/**
 * First-capture lock for today's Free preview picks.
 * Uses resolution=ignore-duplicates on (date, sport, rank) so re-runs never
 * overwrite already-locked picks or change their locked line.
 * Returns the number of rows submitted, or 0 on missing env/table/error.
 */
export async function lockFreeSamples({
  date,
  sport = 'nba',
  picks = [],
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const cfg = getConfig(env);
  if (!cfg.ok || !date || !Array.isArray(picks) || !picks.length) return 0;

  const normSport = String(sport || 'nba').trim().toLowerCase();
  const limit = FREE_TEASER.picksPerSport || 2;
  const valid = [];
  for (const p of picks) {
    if (!p || !p.player) continue;
    const side = normalizeSide(p.side || p.lean);
    const line = p.line != null && p.line !== '' ? Number(p.line) : null;
    const market = String(p.market || '').trim().toLowerCase();
    if (!side || line == null || !Number.isFinite(line) || !market) continue;
    valid.push({
      date: String(date),
      sport: normSport,
      rank: valid.length + 1,
      pick_id: p.pickId || p.pick_id || null,
      game_id: p.gameId != null ? String(p.gameId) : (p.game_id != null ? String(p.game_id) : null),
      player: String(p.player).trim(),
      player_id: p.playerId != null ? String(p.playerId) : (p.player_id != null ? String(p.player_id) : null),
      market,
      side,
      line,
      projection: p.projection != null && Number.isFinite(Number(p.projection)) ? Number(p.projection) : null,
      tier: p.tier ? String(p.tier) : null,
    });
    if (valid.length >= limit) break;
  }

  if (!valid.length) return 0;

  try {
    const res = await fetchImpl(`${cfg.base}/rest/v1/${TABLE}?on_conflict=date,sport,rank`, {
      method: 'POST',
      headers: headers(cfg.key, { Prefer: 'resolution=ignore-duplicates,return=minimal' }),
      body: JSON.stringify(valid),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (isTableMissingError(res.status, txt)) {
        console.warn('[free-sample-log] table not found; skipping lock');
      } else {
        console.warn(`[free-sample-log] lock failed (${res.status}): ${txt.slice(0, 200)}`);
      }
      return 0;
    }
    return valid.length;
  } catch (e) {
    console.warn('[free-sample-log] lock error:', (e && e.message) || e);
    return 0;
  }
}

/**
 * Read ungraded rows from free_sample_log.
 * Never throws; returns [] if env/table missing.
 */
export async function readUngradedFreeSamples({
  sport = 'nba',
  beforeDate = null,
  dates = null,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const cfg = getConfig(env);
  if (!cfg.ok) return [];
  const normSport = String(sport || 'nba').trim().toLowerCase();
  let url = `${cfg.base}/rest/v1/${TABLE}?select=date,sport,rank,pick_id,game_id,player,player_id,market,side,line&sport=eq.${encodeURIComponent(normSport)}&result=is.null&limit=2000`;
  if (Array.isArray(dates) && dates.length) {
    url += `&date=in.(${dates.map(encodeURIComponent).join(',')})`;
  } else if (beforeDate) {
    url += `&date=lt.${encodeURIComponent(beforeDate)}`;
  }
  try {
    const res = await fetchImpl(url, { headers: headers(cfg.key) });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (isTableMissingError(res.status, txt)) {
        console.warn('[free-sample-log] table not found; skipping ungraded read');
      } else {
        console.warn(`[free-sample-log] ungraded read failed (${res.status}): ${txt.slice(0, 200)}`);
      }
      return [];
    }
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) ? rows : [];
  } catch (e) {
    console.warn('[free-sample-log] ungraded read error:', (e && e.message) || e);
    return [];
  }
}

/**
 * Pure grading helper for a single free_sample_log row against ESPN box scores.
 * Uses the exact locked line & side (matching nba_prop_log semantics).
 */
export function gradeFreeSampleRow(row, { boxById = {}, boxByName = {}, allFinal = false } = {}) {
  if (!row) return { status: 'pending' };
  const bp =
    (row.player_id != null && boxById[String(row.player_id)]) ||
    (row.player && boxByName[normNbaName(row.player)]) ||
    null;

  if (!bp) {
    if (allFinal) return { status: 'grade', result: 'void', actual: null };
    return { status: 'pending' };
  }

  const actual = actualForMarket(row.market, bp);
  if (bp.dnp || actual == null) {
    return { status: 'grade', result: 'void', actual: actual != null ? actual : null };
  }

  const line = row.line != null ? Number(row.line) : null;
  const result = gradeSide(normalizeSide(row.side), actual, line);
  if (!result) return { status: 'pending' };
  return { status: 'grade', result, actual };
}

/**
 * Persist a grade for one free_sample_log row (only if still ungraded).
 */
export async function gradeOneFreeSample({
  date,
  sport = 'nba',
  rank,
  result,
  actual,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const cfg = getConfig(env);
  if (!cfg.ok || !date || rank == null || !result) return false;
  const normSport = String(sport || 'nba').trim().toLowerCase();
  const url = `${cfg.base}/rest/v1/${TABLE}?date=eq.${encodeURIComponent(date)}&sport=eq.${encodeURIComponent(normSport)}&rank=eq.${encodeURIComponent(rank)}&result=is.null`;
  try {
    const res = await fetchImpl(url, {
      method: 'PATCH',
      headers: headers(cfg.key, { Prefer: 'return=minimal' }),
      body: JSON.stringify({
        result,
        actual: actual != null ? actual : null,
        graded_at: new Date().toISOString(),
      }),
    });
    return res.ok;
  } catch (e) {
    console.warn('[free-sample-log] grade write error:', (e && e.message) || e);
    return false;
  }
}

/**
 * Grade all ungraded free_sample_log rows for a single date using box-score maps.
 * Never throws; returns { graded, voided, pending }.
 */
export async function gradeFreeSamplesForDate({
  date,
  sport = 'nba',
  rows = [],
  boxById = {},
  boxByName = {},
  allFinal = false,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  let graded = 0;
  let voided = 0;
  let pending = 0;
  if (!Array.isArray(rows) || !rows.length) return { graded, voided, pending };

  for (const row of rows) {
    const outcome = gradeFreeSampleRow(row, { boxById, boxByName, allFinal });
    if (outcome.status !== 'grade') {
      pending++;
      continue;
    }
    const ok = await gradeOneFreeSample({
      date: row.date || date,
      sport: row.sport || sport,
      rank: row.rank,
      result: outcome.result,
      actual: outcome.actual,
      env,
      fetchImpl,
    });
    if (!ok) {
      pending++;
      continue;
    }
    if (outcome.result === 'void') voided++;
    else graded++;
  }
  return { graded, voided, pending };
}

/**
 * Pure aggregator for settled free_sample_log rows.
 * Computes W-L-P-void totals, hitRate (only surfaced when wins+losses >= 30),
 * and returns ALL locked Free picks from the most recent graded date (both wins and losses).
 */
export function summarizeFreeSampleRows(rows = []) {
  const settled = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && (r.result === 'win' || r.result === 'loss' || r.result === 'push' || r.result === 'void')
  );

  let wins = 0;
  let losses = 0;
  let pushes = 0;
  let voids = 0;

  for (const r of settled) {
    if (r.result === 'win') wins++;
    else if (r.result === 'loss') losses++;
    else if (r.result === 'push') pushes++;
    else if (r.result === 'void') voids++;
  }

  const decided = wins + losses;
  const totalGraded = wins + losses + pushes;
  const hitRate = decided > 0 ? +(wins / decided).toFixed(4) : null;
  const showHitRate = decided >= HIT_RATE_MIN_DECIDED;

  // Prefer the most recent date that has at least one non-void graded pick;
  // fall back to the most recent settled date if all settled rows are voids.
  const nonVoid = settled.filter((r) => r.result !== 'void');
  const pool = nonVoid.length ? nonVoid : settled;
  let latestDate = null;
  for (const r of pool) {
    if (r.date && (!latestDate || r.date > latestDate)) latestDate = r.date;
  }

  const latestPicks = latestDate
    ? settled
        .filter((r) => r.date === latestDate)
        .sort((a, b) => (Number(a.rank) || 0) - (Number(b.rank) || 0))
        .map((r) => ({
          date: r.date,
          rank: Number(r.rank) || 1,
          player: r.player,
          market: r.market,
          marketLabel: MARKET_LABEL[String(r.market || '').toLowerCase()] || r.market,
          side: String(r.side || '').toLowerCase(),
          line: r.line != null ? Number(r.line) : null,
          actual: r.actual != null ? Number(r.actual) : null,
          result: r.result,
        }))
    : [];

  return {
    totalGraded,
    decided,
    wins,
    losses,
    pushes,
    voids,
    hitRate,
    showHitRate,
    minForHitRate: HIT_RATE_MIN_DECIDED,
    latestDate,
    latestPicks,
  };
}

function emptyRecord(sport, available = false) {
  return {
    ok: true,
    available,
    sport,
    totalGraded: 0,
    decided: 0,
    wins: 0,
    losses: 0,
    pushes: 0,
    voids: 0,
    hitRate: null,
    showHitRate: false,
    minForHitRate: HIT_RATE_MIN_DECIDED,
    latestDate: null,
    latestPicks: [],
  };
}

/**
 * Read the verified Free-sample record from Supabase.
 * Degrades gracefully (available: false, 0 graded) if env or table is missing.
 */
export async function readFreeSampleRecord({
  sport = 'nba',
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const normSport = String(sport || 'nba').trim().toLowerCase();
  const cfg = getConfig(env);
  if (!cfg.ok) return emptyRecord(normSport, false);

  const url = `${cfg.base}/rest/v1/${TABLE}?select=date,sport,rank,player,market,side,line,actual,result&sport=eq.${encodeURIComponent(normSport)}&result=not.is.null&order=date.desc,rank.asc&limit=5000`;
  try {
    const res = await fetchImpl(url, { headers: headers(cfg.key) });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (isTableMissingError(res.status, txt)) {
        console.warn('[free-sample-log] table not found; returning unavailable record');
      } else {
        console.warn(`[free-sample-log] record read failed (${res.status}): ${txt.slice(0, 200)}`);
      }
      return emptyRecord(normSport, false);
    }
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) return emptyRecord(normSport, false);
    return {
      ok: true,
      available: true,
      sport: normSport,
      ...summarizeFreeSampleRows(rows),
    };
  } catch (e) {
    console.warn('[free-sample-log] record read error:', (e && e.message) || e);
    return emptyRecord(normSport, false);
  }
}

export default {
  HIT_RATE_MIN_DECIDED,
  MARKET_LABEL,
  isTableMissingError,
  lockFreeSamples,
  readUngradedFreeSamples,
  gradeFreeSampleRow,
  gradeOneFreeSample,
  gradeFreeSamplesForDate,
  summarizeFreeSampleRows,
  readFreeSampleRecord,
};

// ---------------------------------------------------------------------------
// Read-only helpers for the public SEO pages (/nba-player-props, /results).
// Both never throw and return { ok: false, rows: [] } when env/table is missing.
// ---------------------------------------------------------------------------

async function readRows(url, { env = process.env, fetchImpl = fetch } = {}) {
  const cfg = getConfig(env);
  if (!cfg.ok) return { ok: false, rows: [] };
  try {
    const res = await fetchImpl(url, { headers: headers(cfg.key) });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      console.warn(`[free-sample-log] seo read failed (${res.status}): ${txt.slice(0, 200)}`);
      return { ok: false, rows: [] };
    }
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) return { ok: false, rows: [] };
    return { ok: true, rows };
  } catch (e) {
    console.warn('[free-sample-log] seo read error:', (e && e.message) || e);
    return { ok: false, rows: [] };
  }
}

const SEO_SELECT = 'date,sport,rank,player,market,side,line,actual,result';

/**
 * Recent settled (graded) Free-sample rows across dates, newest first.
 * Returns every result type (win, loss, push, void) so nothing is cherry-picked.
 */
export async function readRecentGradedFreeSamples({ sport = 'nba', limit = 40, env = process.env, fetchImpl = fetch } = {}) {
  const s = encodeURIComponent(String(sport || 'nba').trim().toLowerCase());
  const n = Math.max(1, Math.min(200, Number(limit) || 40));
  const cfg = getConfig(env);
  if (!cfg.ok) return { ok: false, rows: [] };
  return readRows(`${cfg.base}/rest/v1/${TABLE}?select=${SEO_SELECT}&sport=eq.${s}&result=not.is.null&order=date.desc,rank.asc&limit=${n}`, { env, fetchImpl });
}

const SEO_DETAIL_SELECT = SEO_SELECT + ',game_id,projection';

/**
 * Same as readFreeSamplesForDate, plus the saved game id (ESPN event id, used to
 * show the matchup) and the saved projection, for the daily slate SEO page.
 */
export async function readFreeSampleDetailsForDate({ date, sport = 'nba', env = process.env, fetchImpl = fetch } = {}) {
  if (!date) return { ok: false, rows: [] };
  const s = encodeURIComponent(String(sport || 'nba').trim().toLowerCase());
  const cfg = getConfig(env);
  if (!cfg.ok) return { ok: false, rows: [] };
  return readRows(`${cfg.base}/rest/v1/${TABLE}?select=${SEO_DETAIL_SELECT}&sport=eq.${s}&date=eq.${encodeURIComponent(date)}&order=rank.asc&limit=10`, { env, fetchImpl });
}

/**
 * The Free preview picks snapshotted for one date (graded or not).
 */
export async function readFreeSamplesForDate({ date, sport = 'nba', env = process.env, fetchImpl = fetch } = {}) {
  if (!date) return { ok: false, rows: [] };
  const s = encodeURIComponent(String(sport || 'nba').trim().toLowerCase());
  const cfg = getConfig(env);
  if (!cfg.ok) return { ok: false, rows: [] };
  return readRows(`${cfg.base}/rest/v1/${TABLE}?select=${SEO_SELECT}&sport=eq.${s}&date=eq.${encodeURIComponent(date)}&order=rank.asc&limit=10`, { env, fetchImpl });
}
