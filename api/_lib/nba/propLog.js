// api/_lib/nba/propLog.js
// Server-side prop log + grading feed (plan step 4). ADDITIVE to the frontend's manual
// uploads — calibration reads from whichever has data (server preferred once flowing). Every
// analyzed prop is captured once (pick_id dedupe, never clobbering a graded row), including
// TAKE / LEAN / AVOID; a nightly grader settles them from ESPN box scores; analyze reads
// TAKE + legacy bet rows for calibration so research verdicts cannot move the live rates.
//
// Table (run once):
//   create table if not exists nba_prop_log (
//     pick_id text primary key, date text not null, game_id text,
//     player text, player_id text, market text not null, side text not null, line numeric,
//     projection numeric, tier text, regime text, signals jsonb, engine_version text,
//     verdict text,  -- TAKE / LEAN / AVOID at first capture (supabase/migrations/20261219_nba_prop_log_verdict.sql)
//     verdict_side text,  -- side the verdict applies to (supabase/migrations/20261222_nba_prop_log_verdict_side.sql)
//     result text, actual numeric,
//     logged_at timestamptz default now(), graded_at timestamptz);
//   create index if not exists nba_prop_log_grade on nba_prop_log (date, result);
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_KEY (or SUPABASE_SERVICE_ROLE_KEY).

const BASE = process.env.SUPABASE_URL || null;
const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
const TABLE = 'nba_prop_log';
export const VERDICTS = ['TAKE', 'LEAN', 'AVOID'];

// Normalize a board verdict to TAKE / LEAN / AVOID, or null when it is missing or
// not one of the three (never guess a verdict).
export function normalizeVerdict(v) {
  const s = String(v == null ? '' : v).trim().toUpperCase();
  return VERDICTS.includes(s) ? s : null;
}

// Shape one logged pick into an nba_prop_log row. With `withVerdict`, every row
// carries `verdict` (TAKE / LEAN / AVOID or null) so a batch never mixes keys
// (PostgREST rejects batches whose objects have different keys). Without it, the
// row is exactly the legacy shape.
export function normalizeSide(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'over' || s === 'under' ? s : null;
}

// TAKE / legacy rows (verdict never stored) are the bet board. LEAN and AVOID are
// research rows: logged for later audits, excluded from calibration and bet records.
export function isBetLogRow(r) {
  const v = normalizeVerdict(r && r.verdict);
  return v == null || v === 'TAKE';
}

export function toLogRow(p, { withVerdict = true, withVerdictSide = true } = {}) {
  const row = {
    pick_id: p.pickId, date: p.date, game_id: p.gameId || null,
    player: p.player || null, player_id: p.playerId != null ? String(p.playerId) : null,
    market: p.market, side: p.side, line: p.line != null ? p.line : null,
    projection: p.projection != null ? p.projection : null, tier: p.tier || null, regime: p.regime || null,
    signals: p.signalsFired || [], engine_version: p.engineVersion || null,
  };
  if (withVerdict) {
    row.verdict = normalizeVerdict(p.verdict);
    if (withVerdictSide) row.verdict_side = normalizeSide(p.verdictSide || p.side);
  }
  return row;
}

// Full analyzed slate -> prop-log picks. pick_id stays date|player|market|engineSide
// so a later LEAN/AVOID capture cannot duplicate or overwrite an existing TAKE row.
export function slateLogPicks(rows, date) {
  const nk = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return (rows || []).filter((c) => c && c.market && c.side && c.line != null).map((c) => ({
    pickId: `${date}|${c.playerId != null ? c.playerId : nk(c.player)}|${c.market}|${c.side}`,
    date, gameId: c.gameId || null, player: c.player, playerId: c.playerId,
    market: c.market, side: c.side, line: c.line, projection: c.projection,
    tier: c.tier, regime: c.regime, signalsFired: c.signalsFired || c.signals || [],
    engineVersion: 'nba-v4',
    verdict: c.verdict || null,
    verdictSide: c.verdictSide || c.side || null,
  }));
}

// True when a PostgREST/Postgres error says the `verdict` column is missing
// (migration 20261219_nba_prop_log_verdict.sql not applied yet).
export function isMissingVerdictColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  return (status === 400 || status === 404) && missing && /verdict/i.test(s) && !/verdict_side/i.test(s);
}

export function isMissingVerdictSideColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  return (status === 400 || status === 404) && missing && /verdict_side/i.test(s);
}

// True when a PostgREST/Postgres error says a CLV column (latest_line /
// line_updated_at) is missing (supabase/migrations/20261221_nba_prop_log_clv.sql
// not applied yet).
export function isMissingClvColumn(status, body) {
  const s = String(body || '');
  let code = null;
  try { code = JSON.parse(s).code || null; } catch (_) { /* plain text */ }
  const missing = code === '42703' || code === 'PGRST204'
    || /42703|PGRST204|does not exist|schema cache/i.test(s);
  return (status === 400 || status === 404) && missing && /latest_line|line_updated_at/i.test(s);
}

const h = () => ({ apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' });
export function logConfigured() { return !!(BASE && KEY); }

// first-capture: insert, IGNORE duplicates so a re-run never overwrites a graded row.
async function postRows(rows) {
  const res = await fetch(`${BASE}/rest/v1/${TABLE}?on_conflict=pick_id`, {
    method: 'POST', headers: { ...h(), Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows),
  });
  const body = res.ok ? '' : await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, body };
}

// Writes `verdict` when the column exists. If the migration hasn't been applied
// yet, PostgREST rejects the batch for the unknown column; retry once without
// `verdict` so live logging keeps working, and warn so the migration gets run.
// First capture keeps the OPENING line in `line` (ignore-duplicates never overwrites it).
// When the CLV columns exist, re-analyses also record the latest seen line in
// `latest_line` (+ line_updated_at) so opening vs latest / closing line value can be
// measured. If the columns don't exist yet, this falls back to the insert-only behavior.
async function updateLatestLines(picks) {
  const ids = picks.map((p) => p.pickId).filter(Boolean);
  if (!ids.length) return { ok: true, updated: 0 };
  const existing = [];
  const chunkSize = 40;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const inList = chunk.map((x) => '"' + String(x).replace(/"/g, '') + '"').join(',');
    const res = await fetch(`${BASE}/rest/v1/${TABLE}?select=pick_id,line,latest_line&pick_id=in.(${encodeURIComponent(inList)})`, { headers: h() });
    if (!res.ok) return { ok: false, status: res.status, body: await res.text().catch(() => '') };
    existing.push(...((await res.json().catch(() => [])) || []));
  }
  const byId = {};
  for (const e of existing) byId[e.pick_id] = e;
  const now = new Date().toISOString();
  const pending = [];
  for (const p of picks) {
    const e = byId[p.pickId];
    if (!e || p.line == null) continue;
    // Rows logged before CLV shipped have latest_line NULL. Backfill even when the
    // live line still equals the opening line; otherwise latest_line stays empty
    // unless the line later moves.
    const latestMissing = e.latest_line == null;
    const cur = e.latest_line != null ? Number(e.latest_line) : (e.line != null ? Number(e.line) : null);
    if (!latestMissing && cur != null && Math.abs(cur - Number(p.line)) < 1e-9) continue;
    pending.push(p);
  }
  let updated = 0;
  for (const p of pending) {
    const pr = await fetch(`${BASE}/rest/v1/${TABLE}?pick_id=eq.${encodeURIComponent(p.pickId)}`, {
      method: 'PATCH', headers: { ...h(), Prefer: 'return=minimal' },
      body: JSON.stringify({ latest_line: Number(p.line), line_updated_at: now }),
    });
    if (!pr.ok) return { ok: false, status: pr.status, body: await pr.text().catch(() => '') };
    updated++;
  }
  return { ok: true, updated };
}

export async function logPicks(picks) {
  if (!logConfigured() || !picks || !picks.length) return 0;
  const nowIso = new Date().toISOString();
  const withClv = (rows) => rows.map((row, i) => ({ ...row, latest_line: picks[i].line != null ? picks[i].line : null, line_updated_at: nowIso }));
  let rows = withClv(picks.map((p) => toLogRow(p)));
  let r = await postRows(rows);
  let clvMissing = false;
  if (!r.ok && isMissingClvColumn(r.status, r.body)) {
    clvMissing = true;
    rows = picks.map((p) => toLogRow(p));
    r = await postRows(rows);
  }
  if (!r.ok && rows.some((x) => 'verdict_side' in x) && isMissingVerdictSideColumn(r.status, r.body)) {
    console.warn('[nba prop-log] verdict_side column missing on nba_prop_log; writing verdict without verdict_side. '
      + 'Apply supabase/migrations/20261222_nba_prop_log_verdict_side.sql to save the side each verdict applies to.');
    rows = picks.map((p) => toLogRow(p, { withVerdictSide: false }));
    if (!clvMissing) rows = withClv(rows);
    r = await postRows(rows);
    if (!r.ok && !clvMissing && isMissingClvColumn(r.status, r.body)) {
      clvMissing = true;
      rows = picks.map((p) => toLogRow(p, { withVerdictSide: false }));
      r = await postRows(rows);
    }
  }
  if (!r.ok && rows.some((x) => 'verdict' in x) && isMissingVerdictColumn(r.status, r.body)) {
    console.warn('[nba prop-log] verdict column missing on nba_prop_log; writing without verdict. '
      + 'Apply supabase/migrations/20261219_nba_prop_log_verdict.sql to start saving TAKE / LEAN / AVOID.');
    rows = picks.map((p) => toLogRow(p, { withVerdict: false }));
    if (!clvMissing) rows = withClv(rows);
    r = await postRows(rows);
    if (!r.ok && !clvMissing && isMissingClvColumn(r.status, r.body)) {
      clvMissing = true;
      r = await postRows(picks.map((p) => toLogRow(p, { withVerdict: false })));
    }
  }
  if (!r.ok) throw new Error(`prop-log write ${r.status}: ${r.body}`);
  if (!clvMissing) {
    try {
      const u = await updateLatestLines(picks);
      if (!u.ok && !isMissingClvColumn(u.status, u.body)) console.warn('[nba prop-log] latest_line update failed:', u.status, u.body);
    } catch (e) { console.warn('[nba prop-log] latest_line update error:', (e && e.message) || e); }
  }
  return rows.length;
}

// graded rows -> calibration cohort observations
export async function readGradedHistory({ sinceDays = 150, limit = 8000 } = {}) {
  if (!logConfigured()) return [];
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString().slice(0, 10);
  const q = (cols) => `${BASE}/rest/v1/${TABLE}?select=${cols}&result=in.(win,loss)&date=gte.${since}`;
  // line + actual are required for market base rates. verdict lets calibration
  // ignore LEAN / AVOID research rows once the full slate is logged.
  const readCols = async (cols) => {
    const rows = [];
    const page = 1000;
    for (let offset = 0; offset < limit; offset += page) {
      const res = await fetch(`${q(cols)}&limit=${Math.min(page, limit - offset)}&offset=${offset}`, { headers: h() });
      if (!res.ok) return { ok: false, status: res.status, body: await res.text().catch(() => ''), rows: [] };
      const batch = await res.json().catch(() => []);
      if (!Array.isArray(batch)) return { ok: false, status: 500, body: 'bad json', rows: [] };
      rows.push(...batch);
      if (batch.length < page) break;
    }
    return { ok: true, rows };
  };
  let got = await readCols('market,side,regime,signals,result,line,actual,verdict');
  if (!got.ok && isMissingVerdictColumn(got.status, got.body)) {
    got = await readCols('market,side,regime,signals,result,line,actual');
  }
  if (!got.ok) return [];
  return got.rows.filter(isBetLogRow).map((r) => ({
    market: r.market, side: r.side, regime: r.regime || 'settled', signalsFired: r.signals || [],
    result: r.result, line: r.line != null ? Number(r.line) : null, actual: r.actual != null ? Number(r.actual) : null,
    verdict: normalizeVerdict(r.verdict),
  }));
}

export async function readUngraded(dates) {
  if (!logConfigured()) return [];
  let query = `select=pick_id,date,player_id,market,side,line&result=is.null`;
  if (dates && dates.length) query += `&date=in.(${dates.map(encodeURIComponent).join(',')})`;
  const r = await readAll(query);
  return r.ok ? r.rows : [];
}

export async function gradeOne(pickId, result, actual) {
  if (!logConfigured()) return false;
  const res = await fetch(`${BASE}/rest/v1/${TABLE}?pick_id=eq.${encodeURIComponent(pickId)}`, {
    method: 'PATCH', headers: { ...h(), Prefer: 'return=minimal' },
    body: JSON.stringify({ result, actual: actual != null ? actual : null, graded_at: new Date().toISOString() }),
  });
  return res.ok;
}

// settled stat for a market from a box-score player row
export function actualForMarket(market, bp) {
  if (!bp) return null;
  const s = (...ks) => ks.reduce((a, k) => a + (bp[k] || 0), 0);
  switch (market) {
    case 'points': return bp.pts;
    case 'rebounds': return bp.reb;
    case 'assists': return bp.ast;
    case 'threes': return bp.fg3m;
    case 'pra': return s('pts', 'reb', 'ast');
    case 'pts_rebs': return s('pts', 'reb');
    case 'pts_asts': return s('pts', 'ast');
    case 'rebs_asts': return s('reb', 'ast');
    default: return null;
  }
}
export function gradeSide(side, actual, line) {
  if (actual == null || line == null) return null;
  if (actual === line) return 'push';
  const over = actual > line;
  return (side === 'over') === over ? 'win' : 'loss';
}

// ---------- results wrap-up reads (api/cron/post-nba-results.js) ----------
// Unlike the calibration readers above, these report failures instead of
// returning [] so the wrap-up never mistakes a read error for "no picks".
// Pages through PostgREST's row cap.
async function readAll(query) {
  if (!logConfigured()) return { ok: false, rows: [], error: 'prop log not configured' };
  const rows = [];
  const page = 1000;
  for (let offset = 0; offset < 50000; offset += page) {
    let res;
    try {
      res = await fetch(`${BASE}/rest/v1/${TABLE}?${query}&limit=${page}&offset=${offset}`, { headers: h() });
    } catch (e) {
      return { ok: false, rows: [], error: String((e && e.message) || e) };
    }
    if (!res.ok) return { ok: false, rows: [], error: `prop-log read ${res.status}` };
    const batch = (await res.json().catch(() => null));
    if (!Array.isArray(batch)) return { ok: false, rows: [], error: 'prop-log read bad json' };
    rows.push(...batch);
    if (batch.length < page) break;
  }
  return { ok: true, rows };
}

// Every logged row for one slate date (graded or not).
export async function readRowsForDate(date) {
  const q = (cols) => `select=${cols}&date=eq.${encodeURIComponent(date)}&order=pick_id.asc`;
  const base = 'pick_id,date,player,player_id,market,side,line,projection,logged_at,result,actual';
  const r = await readAll(q(base + ',verdict,verdict_side'));
  if (!r.ok && /prop-log read (400|404)/.test(r.error || '')) {
    const noSide = await readAll(q(base + ',verdict'));
    if (noSide.ok) return { ...noSide, verdictAvailable: true, rows: noSide.rows.map((x) => ({ ...x, verdict_side: x.verdict_side || null })) };
  }
  // Before the verdict migration is applied, read the legacy columns instead.
  if (!r.ok && /prop-log read (400|404)/.test(r.error || '')) {
    const legacy = await readAll(q(base));
    if (legacy.ok) return { ...legacy, verdictAvailable: false, rows: legacy.rows.map((x) => ({ ...x, verdict: null })) };
  }
  return { ...r, verdictAvailable: r.ok ? true : undefined };
}

// Win/loss/push record split by stored verdict, for audit reporting.
// Rows logged before verdict logging (verdict null) land in UNKNOWN.
export function tallyByVerdict(rows) {
  const out = {};
  for (const v of [...VERDICTS, 'UNKNOWN']) out[v] = { wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0, total: 0 };
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    const t = out[normalizeVerdict(r.verdict) || 'UNKNOWN'];
    t.total++;
    const res = String(r.result == null ? '' : r.result).trim().toLowerCase();
    if (res === 'win') t.wins++;
    else if (res === 'loss') t.losses++;
    else if (res === 'push') t.pushes++;
    else if (res === 'void') t.voids++;
    else t.pending++;
  }
  for (const v of Object.keys(out)) {
    const t = out[v];
    t.record = t.pushes > 0 ? `${t.wins}-${t.losses}-${t.pushes}` : `${t.wins}-${t.losses}`;
  }
  return out;
}

// Settled rows (win/loss/push/void) on or before a date, for the rolling record.
export async function readSettledThrough(date) {
  const full = await readAll(`select=date,result,verdict&result=in.(win,loss,push,void)&date=lte.${encodeURIComponent(date)}&order=pick_id.asc`);
  if (full.ok || !/prop-log read (400|404)/.test(full.error || '')) return full;
  return readAll(`select=date,result&result=in.(win,loss,push,void)&date=lte.${encodeURIComponent(date)}&order=pick_id.asc`);
}

export default { logConfigured, logPicks, readGradedHistory, readUngraded, gradeOne, actualForMarket, gradeSide, readRowsForDate, readSettledThrough, tallyByVerdict, normalizeVerdict, normalizeSide, isBetLogRow, slateLogPicks, toLogRow };
