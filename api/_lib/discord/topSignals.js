// api/_lib/discord/topSignals.js
// -----------------------------------------------------------------------------
// "Yesterday's top signals" for the morning Discord NBA results wrap-up
// (api/cron/post-nba-results.js).
//
// Top signals = the plays in the noon Discord "Lyrid — Today's Top Signals"
// digest (api/cron/post-digest.js): up to DIGEST_MAX_PLAYS (8) plays, NBA
// isBet candidates ranked STRONG before LEAN then by edge, as rendered by
// digestEmbed() (first 8). The digest labels plays with engineTier, which can
// be LEAN even when the wrap-up must still grade that published play. NFL
// proven-edge plays are omitted from published digests while
// NFL_PUBLISHED_SIGNALS is false.
//
// 1. Exact: post-digest records the plays it posted in discord_digest_posts
//    (supabase/migrations/20261219_discord_digest_posts.sql). The wrap-up reads
//    yesterday's row and grades those exact plays against nba_prop_log.
// 2. Fallback (no recorded row, table missing, or read error): recompute the
//    top signals from yesterday's nba_prop_log with the same ranking rule,
//    capped at the same 8, and label the post as recomputed.
//
// Nothing here writes to Supabase except recordDigestPost (called by the digest
// cron after Discord accepted the post). Every reader fails soft.
// -----------------------------------------------------------------------------

import { gradeSide, pretipGradeLine } from '../nba/propLog.js';
import { isPublishedSport } from '../digest/publishedSports.js';
import {
  buildDigestPlaysFromPretipRows,
  noonPlaysFromRecord,
  reconstructNoonPlaysFromCorrections,
} from '../digest/pretipDigest.js';

export const DIGEST_MAX_PLAYS = 8;   // digestEmbed: plays.slice(0, 8); serverDigest MAX_PLAYS
export const DIGEST_TABLE = 'discord_digest_posts';

const NBA_TIER_RANK = { STRONG: 0, LEAN: 1 };

// Digest market label -> nba_prop_log market key (serverDigest NBA_MARKET_LABEL).
const LABEL_TO_MARKET = {
  points: 'points', rebounds: 'rebounds', assists: 'assists', 'pts+reb+ast': 'pra',
  'pts+reb': 'pts_rebs', 'pts+ast': 'pts_asts', 'reb+ast': 'rebs_asts', '3-pointers': 'threes',
  pts: 'points', reb: 'rebounds', ast: 'assists', pra: 'pra', 'p+r': 'pts_rebs', 'p+a': 'pts_asts',
  'r+a': 'rebs_asts', '3pt': 'threes',
};

export const normName = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]/g, '');

export function marketKeyFromLabel(label) {
  const k = String(label || '').trim().toLowerCase();
  if (LABEL_TO_MARKET[k]) return LABEL_TO_MARKET[k];
  const raw = k.replace(/\s+/g, '_');
  return ['points', 'rebounds', 'assists', 'pra', 'pts_rebs', 'pts_asts', 'rebs_asts', 'threes'].includes(raw) ? raw : null;
}

// Engine edge is |p - 0.5| where p is the model's probability for its side, so a
// normal approximation from |projection - line| / sd reproduces the digest's
// edge ordering closely when the live edge was not stored.
function normCdf(z) {
  // Abramowitz & Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

const MARKET_SD = {
  points: 6.0, rebounds: 2.8, assists: 2.2, threes: 1.4,
  pra: 8.0, pts_rebs: 6.8, pts_asts: 6.5, rebs_asts: 3.6,
};

export function approxEdge(row) {
  const proj = Number(row && row.projection);
  const line = Number(row && row.line);
  if (!Number.isFinite(proj) || !Number.isFinite(line)) return 0;
  const sd = MARKET_SD[String(row.market || '').toLowerCase()] || 6;
  const z = Math.abs(proj - line) / sd;
  return Math.max(0, normCdf(z) - 0.5);
}

function engineTierOf(row) {
  // nba_prop_log.tier is the calibration badge (PROVISIONAL); the engine tier is
  // not stored, so derive it from the stored verdict when present, else from the
  // approximate edge using the engine's own cutoffs (STRONG >= 0.15, LEAN >= 0.08).
  const v = String((row && row.verdict) || '').toUpperCase();
  if (v === 'TAKE') return 'STRONG';
  if (v === 'LEAN') return 'LEAN';
  const e = approxEdge(row);
  return e >= 0.15 ? 'STRONG' : e >= 0.08 ? 'LEAN' : 'PASS';
}

// Same ordering as serverDigest.nbaPlaysFromAnalysis: STRONG before LEAN, then edge desc.
export function rankTopSignals(rows, limit = DIGEST_MAX_PLAYS) {
  // Full-slate logging stores LEAN / AVOID next to TAKE. Fallback reconstructs
  // the digest's published NBA board: TAKE and LEAN, plus legacy rows logged
  // before verdicts existed. AVOID stays off, and the list is still capped.
  const list = (Array.isArray(rows) ? rows : []).filter((r) => {
    if (!r) return false;
    const v = String(r.verdict || '').trim().toUpperCase();
    return !v || v === 'TAKE' || v === 'LEAN';
  });
  return list.map((r, i) => ({ r, i, tier: engineTierOf(r), edge: approxEdge(r) }))
    .sort((a, b) => {
      const ta = NBA_TIER_RANK[a.tier] ?? 5;
      const tb = NBA_TIER_RANK[b.tier] ?? 5;
      if (ta !== tb) return ta - tb;
      if (b.edge !== a.edge) return b.edge - a.edge;
      return a.i - b.i;
    })
    .slice(0, limit)
    .map(x => x.r);
}

// ---------- recorded digest plays ----------

// Turn one recorded digest play (digest shape) into an NBA signal descriptor,
// or null when it is not an NBA player prop.
export function parseDigestPlay(p) {
  if (!p || String(p.sport || '').toUpperCase() !== 'NBA') return null;
  const market = marketKeyFromLabel(p.market);
  const m = String(p.lean || '').trim().match(/^(OVER|UNDER)\s+(-?\d+(?:\.\d+)?)/i);
  const player = String(p.matchup || '').replace(/\s+(vs\.?|@)\s+.*$/i, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!market || !m || !player) return null;
  return { player, market, side: m[1].toLowerCase(), line: Number(m[2]), tier: p.tier || null, sport: 'NBA' };
}

function findLogRow(sig, rows) {
  const name = normName(sig.player);
  const cands = rows.filter(r => r && normName(r.player) === name && String(r.market || '').toLowerCase() === sig.market);
  return cands.find(r => String(r.side || '').toLowerCase() === sig.side) || cands[0] || null;
}

// Grade one posted signal. Uses the POSTED side and line (what Discord saw);
// the actual stat comes from the graded nba_prop_log row for that player/market.
export function gradeSignal(sig, rows) {
  const log = findLogRow(sig, rows);
  const out = {
    player: (log && log.player) || sig.player,
    market: sig.market,
    side: sig.side,
    line: sig.line != null ? sig.line : (log ? (pretipGradeLine(log) ?? log.line) : null),
    actual: log && log.actual != null ? log.actual : null,
    result: null,
    matched: !!log,
  };
  if (!log) return out;                       // never logged -> pending / ungraded
  const res = String(log.locked_result || log.result || '').toLowerCase();
  if (res === 'void') { out.result = 'void'; return out; }
  if (log.actual == null || log.actual === '') {
    const lockedLine = log.locked_line != null ? log.locked_line : log.line;
    const lockedSide = String(log.side || '').toLowerCase();
    out.result = ['win', 'loss', 'push'].includes(res) && Number(lockedLine) === Number(out.line) &&
      lockedSide === sig.side ? res : null;
    return out;
  }
  out.result = gradeSide(sig.side, Number(log.actual), Number(out.line));
  return out;
}

// ---------- Supabase reads / writes (fail soft) ----------

function cfg(env = process.env) {
  const base = env.SUPABASE_URL || null;
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || null;
  return { base, key, ok: !!(base && key) };
}
const hdr = (key, extra = {}) => ({ apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...extra });

export function isMissingTable(status, text) {
  return (status === 404 || status === 400) && /PGRST205|42P01|does not exist|schema cache/i.test(String(text || ''));
}

// Called by post-digest after Discord accepted the post. Never throws.
export function digestPlaySnapshot(plays) {
  return (Array.isArray(plays) ? plays : []).slice(0, DIGEST_MAX_PLAYS).map(p => {
    const o = {};
    for (const k of ['sport', 'market', 'matchup', 'lean', 'tier', 'confidence', 'sample_n']) if (p && p[k] !== undefined) o[k] = p[k];
    return o;
  });
}

export function digestPlayKey(p) {
  return [p && p.sport, p && p.market, p && p.matchup, p && p.lean].map(x => String(x || '').toLowerCase()).join('|');
}

export async function recordDigestPost({ date, source, plays, messageId = null, env = process.env, fetchImpl = fetch } = {}) {
  const c = cfg(env);
  if (!c.ok || !date) return { ok: false, error: 'not_configured' };
  const shown = digestPlaySnapshot(plays);
  const row = { date, source: source || null, plays: shown, original_plays: shown };
  if (messageId) row.message_id = String(messageId);
  try {
    const post = async (body) => fetchImpl(c.base + '/rest/v1/' + DIGEST_TABLE + '?on_conflict=date', {
      method: 'POST',
      headers: hdr(c.key, { Prefer: 'resolution=ignore-duplicates,return=minimal' }),
      body: JSON.stringify([body]),
    });
    let res = await post(row);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (/message_id|original_plays|corrections|updated_at|PGRST204|42703/i.test(txt)) {
        res = await post({ date, source: source || null, plays: shown });
      } else {
        return { ok: false, missing: isMissingTable(res.status, txt), error: res.status + ' ' + txt.slice(0, 200) };
      }
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, missing: isMissingTable(res.status, txt), error: res.status + ' ' + txt.slice(0, 200) };
    }
    await fillMissingDigestMeta({ date, source, plays: shown, messageId, env, fetchImpl });
    return { ok: true, plays: shown.length };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function fillMissingDigestMeta({ date, source, plays, messageId, env, fetchImpl }) {
  const current = await readDigestPost(date, { env, fetchImpl });
  if (!current || current.status !== 'recorded') return;
  const patch = {};
  if ((!Array.isArray(current.originalPlays) || !current.originalPlays.length) && Array.isArray(plays) && plays.length) {
    patch.original_plays = plays;
  }
  if (!current.messageId && messageId) patch.message_id = String(messageId);
  if (!Object.keys(patch).length) return;
  const c = cfg(env);
  if (!c.ok) return;
  try {
    await fetchImpl(c.base + '/rest/v1/' + DIGEST_TABLE + '?date=eq.' + encodeURIComponent(date), {
      method: 'PATCH',
      headers: hdr(c.key, { Prefer: 'return=minimal' }),
      body: JSON.stringify(patch),
    });
  } catch (_) { /* best-effort: the first insert already stored plays */ }
}

export async function updateDigestPost({ date, plays, correction, env = process.env, fetchImpl = fetch } = {}) {
  const c = cfg(env);
  if (!c.ok || !date) return { ok: false, error: 'not_configured' };
  const shown = digestPlaySnapshot(plays);
  try {
    const current = await readDigestPost(date, { env, fetchImpl });
    const corrections = Array.isArray(current.corrections) ? current.corrections.slice() : [];
    if (correction) corrections.push(correction);
    const body = {
      plays: shown,
      corrections,
      updated_at: new Date().toISOString(),
    };
    const patch = async (payload) => fetchImpl(c.base + '/rest/v1/' + DIGEST_TABLE + '?date=eq.' + encodeURIComponent(date), {
      method: 'PATCH',
      headers: hdr(c.key, { Prefer: 'return=minimal' }),
      body: JSON.stringify(payload),
    });
    let res = await patch(body);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (/corrections|updated_at|PGRST204|42703/i.test(txt)) {
        res = await patch({ plays: shown });
      } else {
        return { ok: false, missing: isMissingTable(res.status, txt), error: res.status + ' ' + txt.slice(0, 200) };
      }
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { ok: false, missing: isMissingTable(res.status, txt), error: res.status + ' ' + txt.slice(0, 200) };
    }
    return { ok: true, plays: shown.length };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// Returns { status: 'recorded', plays } | { status: 'none' } | { status: 'unavailable', error }
export async function readDigestPost(date, { env = process.env, fetchImpl = fetch } = {}) {
  const c = cfg(env);
  if (!c.ok) return { status: 'unavailable', error: 'not_configured' };
  const read = async (cols) => fetchImpl(c.base + '/rest/v1/' + DIGEST_TABLE + '?select=' + cols + '&date=eq.' + encodeURIComponent(date), { headers: hdr(c.key) });
  try {
    let res = await read('date,source,plays,posted_at,message_id,original_plays,corrections,updated_at');
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      if (/message_id|original_plays|corrections|updated_at|PGRST204|42703/i.test(txt)) {
        res = await read('date,source,plays,posted_at');
      } else {
        return { status: 'unavailable', missing: isMissingTable(res.status, txt), error: res.status + ' ' + txt.slice(0, 200) };
      }
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { status: 'unavailable', missing: isMissingTable(res.status, txt), error: res.status + ' ' + txt.slice(0, 200) };
    }
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) return { status: 'unavailable', error: 'bad_json' };
    if (!rows.length) return { status: 'none' };
    return {
      status: 'recorded',
      plays: Array.isArray(rows[0].plays) ? rows[0].plays : [],
      source: rows[0].source || null,
      messageId: rows[0].message_id || null,
      originalPlays: Array.isArray(rows[0].original_plays) ? rows[0].original_plays : null,
      corrections: Array.isArray(rows[0].corrections) ? rows[0].corrections : [],
    };
  } catch (e) {
    return { status: 'unavailable', error: String((e && e.message) || e) };
  }
}

// Pick rows that existed when the noon digest ran, so the fallback does not
// include props first logged later in the day. Rows without logged_at are kept.
export function rowsLoggedByDigestTime(rows, date) {
  // Noon Central is 18:00 UTC (CST) or 17:00 UTC (CDT). Use 18:00 UTC + a small
  // grace so a digest that ran a little late still counts.
  const cutoff = Date.parse(date + 'T18:20:00Z');
  return (Array.isArray(rows) ? rows : []).filter(r => {
    if (!r || !r.logged_at) return true;
    const t = Date.parse(r.logged_at);
    return !Number.isFinite(t) || t <= cutoff;
  });
}

/**
 * Resolve yesterday's top signals.
 * @returns {{ mode: 'posted'|'recomputed', reason: string|null, signals: object[], otherSports: object[] }}
 */
function gradePostedPlays(plays, rows) {
  const signals = [];
  const otherSports = [];
  for (const p of (Array.isArray(plays) ? plays : []).slice(0, DIGEST_MAX_PLAYS)) {
    const sig = parseDigestPlay(p);
    if (sig) signals.push(gradeSignal(sig, rows));
    else if (isPublishedSport(p && p.sport)) otherSports.push(p);
  }
  return { signals, otherSports };
}

export async function resolveTopSignals({ date, rows, readDigest = readDigestPost, schedule = [] } = {}) {
  const all = Array.isArray(rows) ? rows : [];
  const rec = await readDigest(date);
  if (rec && rec.status === 'recorded') {
    let plays = noonPlaysFromRecord(rec);
    let reason = null;
    if (!plays) {
      const rebuilt = reconstructNoonPlaysFromCorrections(rec.plays, rec.corrections);
      if (rebuilt.length) {
        plays = rebuilt;
        reason = 'rebuilt_from_corrections';
      } else {
        const pretip = buildDigestPlaysFromPretipRows(all, { schedule, excludeStarted: false });
        plays = pretip.plays;
        reason = plays.length ? 'rebuilt_from_pretip_log' : 'noon_list_missing';
      }
    }
    const graded = gradePostedPlays(plays, all);
    return {
      mode: 'posted',
      reason,
      signals: graded.signals,
      otherSports: graded.otherSports,
      digestSource: rec.source || null,
    };
  }
  const pool = rowsLoggedByDigestTime(all, date);
  const signals = rankTopSignals(pool, DIGEST_MAX_PLAYS).map(r => gradeSignal({
    player: r.player, market: String(r.market || '').toLowerCase(), side: String(r.side || '').toLowerCase(), line: pretipGradeLine(r),
  }, all));
  const reason = rec && rec.status === 'unavailable'
    ? (rec.missing ? 'digest_record_table_missing' : 'digest_record_unavailable')
    : 'digest_not_recorded';
  return { mode: 'recomputed', reason, signals, otherSports: [] };
}
