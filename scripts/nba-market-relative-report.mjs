#!/usr/bin/env node
// Read-only market-relative evaluation.
//
// Headline: forecast MAE and median calibration vs the market line on
// identical unseen props, overall and by market. Rolling-origin calibration
// uses only dates strictly before each scored slate.
//
// Secondary: selection hit-rate vs blind under / blind over / L10 median on
// the same props, plus the shadow high-edge OVER track. An apparent under
// edge must beat blind unders on identical props.
//
//   node scripts/nba-market-relative-report.mjs
//   node scripts/nba-market-relative-report.mjs --from 2026-12-20 --to 2026-12-30
//   node scripts/nba-market-relative-report.mjs --espn
//   node scripts/nba-market-relative-report.mjs --fixture path/to/rows.json
//
// Requires SUPABASE_URL + SUPABASE_SERVICE_KEY unless --fixture is set.
// Writes nothing. Never uses select=*.

import fs from 'node:fs';
import { fitRollingMedianCalibration, rawProjectionOf, lockedLineOf } from '../api/_lib/nba/marketCalibration.js';
import { fetchPlayerGameLog } from '../api/_lib/nba/espnClient.js';
import {
  forecastAccuracy,
  comparePairedStrategies,
  compareHighEdgeOvers,
  compareHighEdgeAll,
  last10Median,
} from '../api/_lib/nba/marketRelativeEval.js';

const BASE = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

const SELECT_COLS = [
  'pick_id', 'date', 'game_id', 'player', 'player_id', 'market', 'side',
  'line', 'latest_line', 'projection', 'opening_projection', 'actual',
  'result', 'locked_result', 'locked_projection', 'locked_line',
  'analysis_context', 'superseded',
].join(',');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

async function readGraded({ from, to }) {
  if (!BASE || !KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY are required');
  const rows = [];
  const page = 1000;
  for (let offset = 0; offset < 20000; offset += page) {
    let url = `${BASE}/rest/v1/nba_prop_log?select=${SELECT_COLS}&result=in.(win,loss,push)&order=pick_id.asc&limit=${page}&offset=${offset}`;
    if (from) url += `&date=gte.${from}`;
    if (to) url += `&date=lte.${to}`;
    const res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) {
      const body = await res.text();
      if (/locked_result|locked_line|locked_projection|analysis_context|superseded/i.test(body)) {
        const fallback = SELECT_COLS.replace(',locked_result', '').replace(',locked_projection', '').replace(',locked_line', '').replace(',analysis_context', '').replace(',superseded', '');
        url = `${BASE}/rest/v1/nba_prop_log?select=${fallback}&result=in.(win,loss,push)&order=pick_id.asc&limit=${page}&offset=${offset}`;
        if (from) url += `&date=gte.${from}`;
        if (to) url += `&date=lte.${to}`;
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
  return rows.filter((r) => r && r.superseded !== true);
}

function dedupe(rows) {
  const seen = new Map();
  for (const row of rows || []) {
    const player = row.player_id != null ? row.player_id : row.player;
    const key = `${player}|${row.market}|${row.game_id || row.date}`;
    if (!seen.has(key)) seen.set(key, row);
  }
  return [...seen.values()];
}

async function loadGameLogs(playerIds) {
  const logs = {};
  for (const id of playerIds) {
    try {
      logs[String(id)] = await fetchPlayerGameLog(id);
    } catch (_) {
      logs[String(id)] = [];
    }
  }
  return logs;
}

function pct(rate) {
  return rate == null ? 'n/a' : `${(100 * rate).toFixed(1)}%`;
}

function fmtDiff(block, { pctPoints = true } = {}) {
  if (!block || block.diff == null) return 'n/a';
  const fmt = pctPoints ? (x) => `${(100 * x).toFixed(1)} pp` : (x) => x.toFixed(3);
  return `${fmt(block.diff)}  95% CI [${fmt(block.lo)}, ${fmt(block.hi)}]  games=${block.games}`;
}

function printForecast(title, block) {
  console.log(`\n${title}  n=${block.n} games=${block.games}`);
  const rows = [
    ['market line', block.marketLine],
    ['calibrated Lyrid', block.calibratedLyrid],
    ['raw Lyrid', block.rawLyrid],
    ['L10 median', block.l10Median],
  ];
  for (const [name, s] of rows) {
    if (!s || !s.n) {
      console.log(`  ${name}: n=0`);
      continue;
    }
    console.log(`  ${name}: MAE=${s.mae}  median err=${s.medianSignedError}  mean err=${s.meanSignedError}  % actual>pred=${s.pctActualAbove}%  n=${s.n}`);
  }
  console.log(`  calibrated − line MAE: ${fmtDiff(block.maeVsLine, { pctPoints: false })}  (positive = Lyrid worse)`);
}

const from = arg('--from', '2026-12-20');
const to = arg('--to');
const fixture = arg('--fixture');
const wantEspn = hasFlag('--espn');
const draws = Number(arg('--draws', '1000'));

const rawRows = fixture
  ? JSON.parse(fs.readFileSync(fixture, 'utf8'))
  : await readGraded({ from, to });

const rows = dedupe(rawRows).filter((r) => r.actual != null && (r.locked_line != null || r.line != null));
const dates = [...new Set(rows.map((r) => r.date).filter(Boolean))].sort();

let logsByPlayer = {};
if (wantEspn) {
  const ids = [...new Set(rows.map((r) => r.player_id).filter(Boolean))];
  console.log(`Fetching ESPN gamelogs for ${ids.length} players…`);
  logsByPlayer = await loadGameLogs(ids);
}

const scored = [];
for (const date of dates) {
  const fitted = fitRollingMedianCalibration(rawRows, { beforeDate: date });
  for (const row of rows.filter((r) => r.date === date)) {
    const raw = rawProjectionOf(row);
    if (raw == null) continue;
    const factor = fitted.markets[row.market] ? fitted.markets[row.market].factor : 1;
    const line = lockedLineOf(row);
    const log = logsByPlayer[String(row.player_id)] || row.gameLog || [];
    const l10 = row.l10Median != null
      ? Number(row.l10Median)
      : last10Median(log, { gameId: row.game_id, beforeDate: date, market: row.market });
    scored.push({
      ...row,
      line,
      rawProjection: raw,
      calibratedProjection: +(raw * factor).toFixed(4),
      calibrationFactor: factor,
      l10Median: l10,
    });
  }
}

const opts = { draws, seed: 31 };
const forecast = forecastAccuracy(scored, opts);
const paired = comparePairedStrategies(scored, opts);
const highEdge = compareHighEdgeAll(scored, opts);
const highOver = compareHighEdgeOvers(scored, opts);

console.log(`NBA market-relative report  window ${from || 'start'} → ${to || 'end'}  unique props=${rows.length}`);
console.log('Headline metric: forecast MAE and median calibration vs the market line on identical unseen props.');

printForecast('HEADLINE  overall forecast accuracy', forecast);
for (const [market, block] of Object.entries(forecast.markets)) {
  printForecast(`HEADLINE  ${market}`, block);
}

if (forecast.maeVsLine && forecast.maeVsLine.diff != null) {
  if (forecast.maeVsLine.hi != null && forecast.maeVsLine.hi < 0) {
    console.log('\nHeadline bar: calibrated Lyrid MAE beat the market line (CI below 0).');
  } else {
    console.log('\nHeadline bar: calibrated Lyrid has not beaten the market line on MAE.');
  }
}

console.log('\nSECONDARY  selection hit-rate on identical props (pushes excluded)');
console.log(`  eligible n=${paired.n} games=${paired.games}`);
for (const [name, s] of Object.entries(paired.strategies)) {
  console.log(`  ${name}: ${s.wins}-${s.losses}  ${pct(s.rate)}  n=${s.n}`);
}
console.log(`  calibrated Lyrid − blind under: ${fmtDiff(paired.paired.lyridMinusBlindUnder)}`);
console.log(`  calibrated Lyrid − blind over:  ${fmtDiff(paired.paired.lyridMinusBlindOver)}`);
console.log(`  calibrated Lyrid − L10 median:  ${fmtDiff(paired.paired.lyridMinusL10)}`);

console.log('\nSECONDARY  calibrated edge ≥ 15% vs blind under on the same props');
console.log(`  n=${highEdge.n} games=${highEdge.games}  Lyrid ${pct(highEdge.strategies.calibratedLyrid.rate)}  blind under ${pct(highEdge.strategies.blindUnder.rate)}`);
console.log(`  Lyrid − blind under: ${fmtDiff(highEdge.paired.lyridMinusBlindUnder)}`);
console.log(`  Lyrid over picks − blind under on those over props: ${fmtDiff(highEdge.paired.overPicksMinusBlindUnder)}  n=${highEdge.overPicksN}`);
console.log('  Backtest reference (not this run): ≥15% calibrated Lyrid +2.8 pp vs blind under (CI −2.6 to +8.5); over picks +7.2 pp (CI −6.3 to +21.6).');

console.log('\nSHADOW  high-edge OVER track (calibrated proj ≥ 15% above the line)');
console.log(`  identical props n=${highOver.n} games=${highOver.games}`);
for (const [name, s] of Object.entries(highOver.strategies)) {
  console.log(`  ${name}: ${s.wins}-${s.losses}  ${pct(s.rate)}  n=${s.n}`);
}
console.log(`  track − blind under: ${fmtDiff(highOver.paired.trackMinusBlindUnder)}`);
console.log(`  track − blind over:  ${fmtDiff(highOver.paired.trackMinusBlindOver)}`);
console.log('  Live verdicts are unchanged; this track is tagged shadow_high_edge_over.');

const under = paired.paired.lyridMinusBlindUnder;
if (under && under.diff != null) {
  if (under.lo != null && under.lo > 0) {
    console.log('\nSecondary bar: calibrated Lyrid beat blind unders on the same props (CI above 0).');
  } else {
    console.log('\nSecondary bar: calibrated Lyrid has not beaten blind unders on the same props.');
  }
}
