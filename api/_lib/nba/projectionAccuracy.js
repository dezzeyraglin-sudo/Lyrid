// api/_lib/nba/projectionAccuracy.js
//
// Projection-accuracy measurement, separate from pick hit rate.
// Signed error = projection − actual (positive = over-projected).
// Target: about 50% of actuals above the projection, because projections
// are meant to be medians.

const MARKETS = ['points', 'rebounds', 'assists', 'pts_rebs', 'pts_asts', 'rebs_asts', 'pra'];

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function emptyBucket() {
  return {
    n: 0,
    sumProj: 0,
    sumActual: 0,
    sumSigned: 0,
    sumAbs: 0,
    above: 0,
    players: new Set(),
    games: new Set(),
    playerGames: new Set(),
  };
}

function addRow(bucket, row, projection) {
  const actual = num(row.actual);
  const proj = num(projection);
  if (actual == null || proj == null) return;
  bucket.n += 1;
  bucket.sumProj += proj;
  bucket.sumActual += actual;
  bucket.sumSigned += proj - actual;
  bucket.sumAbs += Math.abs(proj - actual);
  if (actual > proj) bucket.above += 1;
  if (row.player_id || row.playerId || row.player) bucket.players.add(String(row.player_id || row.playerId || row.player));
  if (row.game_id || row.gameId) bucket.games.add(String(row.game_id || row.gameId));
  const pg = `${row.player_id || row.playerId || row.player}|${row.game_id || row.gameId || row.date || ''}`;
  bucket.playerGames.add(pg);
}

function finalize(bucket) {
  if (!bucket.n) {
    return {
      n: 0, players: 0, games: 0, playerGames: 0,
      avgProjection: null, avgActual: null,
      meanSignedError: null, mae: null, pctActualAbove: null, pctCorrection: null,
    };
  }
  return {
    n: bucket.n,
    players: bucket.players.size,
    games: bucket.games.size,
    playerGames: bucket.playerGames.size,
    avgProjection: +(bucket.sumProj / bucket.n).toFixed(3),
    avgActual: +(bucket.sumActual / bucket.n).toFixed(3),
    meanSignedError: +(bucket.sumSigned / bucket.n).toFixed(3),
    mae: +(bucket.sumAbs / bucket.n).toFixed(3),
    pctActualAbove: +((100 * bucket.above) / bucket.n).toFixed(1),
    pctCorrection: bucket.sumProj ? +((bucket.sumActual / bucket.sumProj) - 1).toFixed(4) : null,
  };
}

export function measureProjectionAccuracy(rows, { projectionOf = null } = {}) {
  const overall = emptyBucket();
  const byMarket = {};
  const byMarketSide = {};
  const bySide = { over: emptyBucket(), under: emptyBucket() };

  for (const row of rows || []) {
    if (!row) continue;
    if (row.result && row.result !== 'win' && row.result !== 'loss') continue;
    const proj = projectionOf ? projectionOf(row) : (row.projection ?? row.opening_projection);
    if (num(proj) == null || num(row.actual) == null) continue;
    addRow(overall, row, proj);
    const market = row.market || 'unknown';
    if (!byMarket[market]) byMarket[market] = emptyBucket();
    addRow(byMarket[market], row, proj);
    const side = String(row.side || '').toLowerCase();
    if (side === 'over' || side === 'under') {
      addRow(bySide[side], row, proj);
      const key = `${market}|${side}`;
      if (!byMarketSide[key]) byMarketSide[key] = emptyBucket();
      addRow(byMarketSide[key], row, proj);
    }
  }

  const markets = {};
  for (const m of [...MARKETS, ...Object.keys(byMarket)]) {
    if (markets[m] || !byMarket[m]) continue;
    markets[m] = {
      overall: finalize(byMarket[m]),
      over: finalize(byMarketSide[`${m}|over`] || emptyBucket()),
      under: finalize(byMarketSide[`${m}|under`] || emptyBucket()),
    };
  }

  return {
    overall: finalize(overall),
    bySide: { over: finalize(bySide.over), under: finalize(bySide.under) },
    markets,
  };
}

export function applyFactorsToRows(rows, factorOf) {
  return (rows || []).map((r) => {
    const factor = factorOf(r);
    const proj = num(r.projection);
    if (proj == null || factor == null) return r;
    return { ...r, calibratedProjection: +(proj * factor).toFixed(4) };
  });
}

export default { measureProjectionAccuracy, applyFactorsToRows };
