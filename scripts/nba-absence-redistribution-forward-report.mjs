#!/usr/bin/env node
// Read-only forward shadow report for the owner's Jan 15 audit.
// Compares logged absence-redistribution forecasts with live Lyrid, the
// PR #54 per-minute shadow, and the locked market line from deploy date
// onward. Does not write to Supabase.
//
//   node scripts/nba-absence-redistribution-forward-report.mjs --from 2027-01-01 --to 2027-01-15
//
// Requires SUPABASE_URL and SUPABASE_SERVICE_KEY (or SUPABASE_SERVICE_ROLE_KEY).
// Selects explicit nba_prop_log columns only.

import { gradeSide, clusteredBootstrapDiff, median, sideFromPred } from '../api/_lib/nba/marketRelativeEval.js';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const FROM = arg('--from', '2027-01-01');
const TO = arg('--to', '2027-01-15');
const BASE = process.env.SUPABASE_URL || null;
const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;

const COLS = [
  'pick_id', 'date', 'game_id', 'player', 'player_id', 'market', 'side',
  'line', 'latest_line', 'locked_line', 'projection', 'locked_projection',
  'actual', 'result', 'locked_result', 'verdict', 'teammates_out_count',
  'analysis_context', 'variant_reads', 'shadow_tags',
].join(',');

function num(v) {
  return v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
}

function lockedLine(row) {
  return num(row.locked_line) ?? num(row.latest_line) ?? num(row.line);
}

function lockedProj(row) {
  return num(row.locked_projection) ?? num(row.projection);
}

function maeBias(rows, predOf) {
  let n = 0, abs = 0;
  const signed = [];
  for (const r of rows) {
    const p = predOf(r);
    if (p == null || r.actual == null) continue;
    n += 1;
    abs += Math.abs(p - r.actual);
    signed.push(p - r.actual);
  }
  return { n, mae: n ? +(abs / n).toFixed(3) : null, medianBias: n ? +median(signed).toFixed(3) : null };
}

function hitRate(rows, sideOf) {
  let n = 0, w = 0;
  for (const r of rows) {
    const res = gradeSide(sideOf(r), r.actual, r.line);
    if (res !== 'win' && res !== 'loss') continue;
    n += 1;
    if (res === 'win') w += 1;
  }
  return { n, wins: w, losses: n - w, rate: n ? +(w / n).toFixed(4) : null };
}

async function readRows() {
  if (!BASE || !KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY are required for the read-only forward report');
  }
  const rows = [];
  const page = 1000;
  for (let offset = 0; offset < 50000; offset += page) {
    const url = `${BASE}/rest/v1/nba_prop_log?select=${COLS}&date=gte.${encodeURIComponent(FROM)}&date=lte.${encodeURIComponent(TO)}&result=in.(win,loss,push)&order=pick_id.asc&limit=${page}&offset=${offset}`;
    const res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) throw new Error(`prop-log read ${res.status}: ${await res.text().catch(() => '')}`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error('prop-log read returned non-array');
    rows.push(...batch);
    if (batch.length < page) break;
  }
  return rows;
}

function shadowOf(row) {
  const ctx = row.analysis_context || {};
  const reads = row.variant_reads || {};
  return {
    absence: reads.absenceRedistribution || ctx.absenceShadow || null,
    perMinute: reads.perMinute || ctx.perMinuteShadow || null,
  };
}

function marketProj(shadow, market) {
  if (!shadow) return null;
  if (shadow.projection != null && (!shadow.markets || !market)) return num(shadow.projection);
  if (shadow.markets && shadow.markets[market] && shadow.markets[market].projection != null) {
    return num(shadow.markets[market].projection);
  }
  return num(shadow.projection);
}

function marketPOver(shadow, market) {
  if (!shadow) return null;
  if (shadow.pOver != null) return num(shadow.pOver);
  if (shadow.markets && shadow.markets[market]) return num(shadow.markets[market].pOver);
  return null;
}

async function main() {
  const raw = await readRows();
  const scored = [];
  for (const row of raw) {
    if (row.actual == null) continue;
    const { absence, perMinute } = shadowOf(row);
    const line = lockedLine(row);
    scored.push({
      date: row.date,
      gameId: row.game_id,
      game_id: row.game_id,
      playerId: row.player_id,
      market: row.market,
      side: row.side,
      verdict: row.verdict,
      actual: num(row.actual),
      line,
      lyrid: lockedProj(row),
      perMinute: marketProj(perMinute, row.market),
      redistribution: marketProj(absence, row.market),
      pOver: marketPOver(absence, row.market),
      absenceGame: (row.teammates_out_count || 0) > 0 || !!(absence && absence.applied),
      tagged: Array.isArray(row.shadow_tags) && row.shadow_tags.includes('absence_redistribution_shadow'),
    });
  }
  const absence = scored.filter((r) => r.absenceGame && r.redistribution != null && r.line != null);
  const byMarket = {};
  for (const m of [...new Set(absence.map((r) => r.market))].sort()) {
    const sub = absence.filter((r) => r.market === m);
    byMarket[m] = {
      n: sub.length,
      redistribution: maeBias(sub, (r) => r.redistribution),
      perMinute: maeBias(sub.filter((r) => r.perMinute != null), (r) => r.perMinute),
      lyrid: maeBias(sub.filter((r) => r.lyrid != null), (r) => r.lyrid),
      line: maeBias(sub, (r) => r.line),
    };
  }
  const selection = {};
  for (const thr of [0.55, 0.58, 0.60]) {
    const picked = absence.filter((r) => r.pOver != null && (r.pOver >= thr || (1 - r.pOver) >= thr));
    const sideOf = (r) => (r.pOver >= 0.5 ? 'over' : 'under');
    selection[`p${Math.round(thr * 100)}`] = {
      n: picked.length,
      model: hitRate(picked, sideOf),
      blindUnder: hitRate(picked, () => 'under'),
      modelMinusBlindUnder: clusteredBootstrapDiff(
        picked,
        (xs) => hitRate(xs, sideOf),
        (xs) => hitRate(xs, () => 'under'),
        { draws: 400, seed: 41 },
      ),
    };
  }
  const takeLeanMisses = absence.filter((r) => (r.verdict === 'TAKE' || r.verdict === 'LEAN')
    && gradeSide(r.side, r.actual, r.line) === 'loss');
  let movedCorrect = 0, movedOut = 0;
  for (const r of takeLeanMisses) {
    const redistSide = sideFromPred(r.redistribution, r.line);
    const actualSide = r.actual > r.line ? 'over' : r.actual < r.line ? 'under' : null;
    if (redistSide && actualSide && redistSide === actualSide) movedCorrect += 1;
    const pSide = r.pOver == null ? null : (r.side === 'over' ? r.pOver : 1 - r.pOver);
    if ((redistSide && redistSide !== r.side) || (pSide != null && pSide < 0.55)) movedOut += 1;
  }

  const report = {
    readOnly: true,
    from: FROM,
    to: TO,
    rowsRead: raw.length,
    scored: scored.length,
    tagged: scored.filter((r) => r.tagged).length,
    absenceGames: {
      n: absence.length,
      games: new Set(absence.map((r) => r.gameId)).size,
      redistribution: maeBias(absence, (r) => r.redistribution),
      perMinute: maeBias(absence.filter((r) => r.perMinute != null), (r) => r.perMinute),
      lyrid: maeBias(absence.filter((r) => r.lyrid != null), (r) => r.lyrid),
      line: maeBias(absence, (r) => r.line),
      byMarket,
      selection,
      takeLeanMisses: takeLeanMisses.length,
      movedToCorrectSide: movedCorrect,
      movedOutOfTakeLean: movedOut,
    },
    watch: [
      'Whether redistribution MAE on absence games beats live Lyrid and the PR #54 per-minute shadow.',
      'Whether TAKE/LEAN misses with a known Out teammate move to the correct side or lose TAKE/LEAN confidence.',
      'Whether selection at 55/58/60 beats blind unders on the same props.',
      'Absence snapshot timestamps: every logged absence list should be captured before tip.',
    ],
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
