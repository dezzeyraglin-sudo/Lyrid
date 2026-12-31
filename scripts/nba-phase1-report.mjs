#!/usr/bin/env node
// Read-only phase-1 report: projection accuracy by market, variant comparison,
// unique players/games, and opening vs latest line.
//
//   node scripts/nba-phase1-report.mjs
//   node scripts/nba-phase1-report.mjs --from 2026-12-22 --to 2026-12-29
//
// Requires SUPABASE_URL + SUPABASE_SERVICE_KEY. Writes nothing.

import { measureProjectionAccuracy } from '../api/_lib/nba/projectionAccuracy.js';
import { marketFactor } from '../api/_lib/nba/marketCalibration.js';
import { MARKET_CALIBRATION } from '../api/_lib/nba/nbaMarketCalibration.config.js';

const BASE = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function readGraded({ from, to }) {
  if (!BASE || !KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY are required');
  const rows = [];
  const page = 1000;
  for (let offset = 0; offset < 20000; offset += page) {
    let url = `${BASE}/rest/v1/nba_prop_log?select=pick_id,date,game_id,player,player_id,market,side,line,latest_line,projection,opening_projection,actual,result,verdict,opening_verdict,variant_reads,shadow_tags,live_variant,injury_snapshot_id,analysis_context&result=in.(win,loss)&order=pick_id.asc&limit=${page}&offset=${offset}`;
    if (from) url += `&date=gte.${from}`;
    if (to) url += `&date=lte.${to}`;
    const res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) {
      const body = await res.text();
      if (/variant_reads|injury_snapshot|shadow_tags|live_variant/i.test(body)) {
        url = url.replace(',variant_reads,shadow_tags,live_variant,injury_snapshot_id', '');
        const retry = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
        if (!retry.ok) throw new Error(`read failed ${retry.status}: ${await retry.text()}`);
        const batch = await retry.json();
        rows.push(...batch);
        if (batch.length < page) break;
        continue;
      }
      throw new Error(`read failed ${res.status}: ${body}`);
    }
    const batch = await res.json();
    rows.push(...batch);
    if (batch.length < page) break;
  }
  return rows;
}

function variantOf(row, id) {
  const reads = row.variant_reads || (row.analysis_context && row.analysis_context.variants) || null;
  return reads && reads[id] ? reads[id] : null;
}

function gradeVariant(row, read) {
  if (!read || read.line == null && row.line == null || row.actual == null) return null;
  const line = row.line;
  const side = String(read.verdictSide || read.side || row.side || '').toLowerCase();
  if (side !== 'over' && side !== 'under') return null;
  if (Number(row.actual) === Number(line)) return 'push';
  const wentOver = Number(row.actual) > Number(line);
  return (side === 'over') === wentOver ? 'win' : 'loss';
}

function summarizeVariant(rows, id) {
  const acc = { n: 0, w: 0, l: 0, takeLean: 0, takeLeanW: 0, players: new Set(), games: new Set() };
  for (const row of rows) {
    const read = id === 'logged' ? { verdict: row.verdict, verdictSide: row.side, side: row.side, projection: row.projection } : variantOf(row, id);
    if (!read) continue;
    const result = gradeVariant(row, read);
    if (result !== 'win' && result !== 'loss') continue;
    acc.n += 1;
    if (result === 'win') acc.w += 1; else acc.l += 1;
    if (row.player_id) acc.players.add(String(row.player_id));
    if (row.game_id) acc.games.add(String(row.game_id));
    const v = String(read.verdict || '').toUpperCase();
    if (v === 'TAKE' || v === 'LEAN') {
      acc.takeLean += 1;
      if (result === 'win') acc.takeLeanW += 1;
    }
  }
  return {
    n: acc.n,
    record: `${acc.w}-${acc.l}`,
    hitRate: acc.n ? +((100 * acc.w) / acc.n).toFixed(1) : null,
    takeLeanN: acc.takeLean,
    takeLeanHitRate: acc.takeLean ? +((100 * acc.takeLeanW) / acc.takeLean).toFixed(1) : null,
    players: acc.players.size,
    games: acc.games.size,
  };
}

function clvSummary(rows) {
  let n = 0, toward = 0, against = 0, unchanged = 0;
  for (const r of rows) {
    if (r.line == null || r.latest_line == null) continue;
    n += 1;
    const move = Number(r.latest_line) - Number(r.line);
    if (Math.abs(move) < 1e-9) { unchanged += 1; continue; }
    const side = String(r.side || '').toLowerCase();
    const beat = (side === 'over' && move > 0) || (side === 'under' && move < 0);
    if (beat) toward += 1; else against += 1;
  }
  return { n, toward, against, unchanged };
}

function printAccuracy(title, report) {
  console.log(`\n${title}`);
  console.log(`  overall n=${report.overall.n} players=${report.overall.players} games=${report.overall.games} playerGames=${report.overall.playerGames}`);
  console.log(`  signed=${report.overall.meanSignedError} MAE=${report.overall.mae} above=${report.overall.pctActualAbove}%`);
  for (const [market, m] of Object.entries(report.markets)) {
    console.log(`  ${market}: n=${m.overall.n} signed=${m.overall.meanSignedError} MAE=${m.overall.mae} above=${m.overall.pctActualAbove}% | over above=${m.over.pctActualAbove}% MAE=${m.over.mae} | under above=${m.under.pctActualAbove}% MAE=${m.under.mae}`);
  }
}

const from = arg('--from');
const to = arg('--to');
const rows = await readGraded({ from, to });
const before = measureProjectionAccuracy(rows);
const after = measureProjectionAccuracy(rows, {
  projectionOf: (r) => (r.projection != null ? r.projection * marketFactor(r.market) : null),
});

console.log(`NBA phase-1 report  calibration ${MARKET_CALIBRATION.version}  rows=${rows.length}`);
printAccuracy('Projection accuracy BEFORE (logged projections)', before);
printAccuracy('Projection accuracy AFTER applying versioned market factors to logged projections', after);

console.log('\nVariant comparison (graded at opening line)');
for (const id of ['a', 'b', 'c', 'd']) {
  const s = summarizeVariant(rows, id);
  console.log(`  ${id}: ${s.record} (${s.hitRate}%, n=${s.n}) TAKE/LEAN ${s.takeLeanHitRate}% of ${s.takeLeanN}  players=${s.players} games=${s.games}`);
}

const clv = clvSummary(rows);
console.log(`\nLine movement (opening vs latest): n=${clv.n} toward=${clv.toward} against=${clv.against} unchanged=${clv.unchanged}`);
console.log('\nRead variants from nba_prop_log.variant_reads or analysis_context.variants.');
console.log('Live board is variant a until a later change is approved.');
