// api/_lib/nba/marketRelativeEval.js
//
// Paired, same-prop evaluation: calibrated Lyrid vs blind under vs blind over
// vs a last-10 median rival. Hit-rate differences use a game-clustered
// bootstrap so a hot slate cannot masquerade as an edge.

export function gradeSide(side, actual, line) {
  if (side !== 'over' && side !== 'under') return null;
  if (actual == null || line == null) return null;
  if (Number(actual) === Number(line)) return 'push';
  const wentOver = Number(actual) > Number(line);
  return (side === 'over') === wentOver ? 'win' : 'loss';
}

export function sideFromPred(pred, line) {
  if (pred == null || line == null) return null;
  if (Number(pred) > Number(line)) return 'over';
  if (Number(pred) < Number(line)) return 'under';
  return null;
}

export function median(values) {
  const xs = (values || []).filter((v) => Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

export function marketStat(game, market) {
  if (!game) return null;
  const pts = Number(game.pts);
  const reb = Number(game.reb);
  const ast = Number(game.ast);
  switch (market) {
    case 'points': return Number.isFinite(pts) ? pts : null;
    case 'rebounds': return Number.isFinite(reb) ? reb : null;
    case 'assists': return Number.isFinite(ast) ? ast : null;
    case 'pra': return [pts, reb, ast].every(Number.isFinite) ? pts + reb + ast : null;
    case 'pts_rebs': return [pts, reb].every(Number.isFinite) ? pts + reb : null;
    case 'pts_asts': return [pts, ast].every(Number.isFinite) ? pts + ast : null;
    case 'rebs_asts': return [reb, ast].every(Number.isFinite) ? reb + ast : null;
    default: return null;
  }
}

// Strictly prior games: exclude the prop's own event and any later tip.
export function last10Median(gameLog, { gameId = null, beforeDate = null, market, minGames = 3 } = {}) {
  const prior = [];
  for (const g of gameLog || []) {
    if (!g) continue;
    if (gameId && String(g.eventId || g.gameId || '') === String(gameId)) continue;
    if (beforeDate && g.date && String(g.date).slice(0, 10) >= String(beforeDate)) continue;
    const v = marketStat(g, market);
    if (v == null) continue;
    prior.push(v);
    if (prior.length >= 10) break;
  }
  if (prior.length < minGames) return null;
  return median(prior);
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return function rand() {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function hitRate(rows, resultOf) {
  let w = 0, n = 0;
  for (const row of rows) {
    const res = resultOf(row);
    if (res !== 'win' && res !== 'loss') continue;
    n += 1;
    if (res === 'win') w += 1;
  }
  return { n, wins: w, losses: n - w, rate: n ? w / n : null };
}

function clusterByGame(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const g = String(row.game_id || row.gameId || row.date || 'unk');
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(row);
  }
  return map;
}

export function clusteredBootstrapDiff(rows, rateA, rateB, {
  draws = 1000,
  seed = 1,
} = {}) {
  const clusters = clusterByGame(rows);
  const keys = [...clusters.keys()];
  if (!keys.length) return { diff: null, lo: null, hi: null, draws: 0, games: 0 };
  const pointA = rateA(rows);
  const pointB = rateB(rows);
  const point = (pointA.rate != null && pointB.rate != null) ? pointA.rate - pointB.rate : null;
  const rand = mulberry32(seed);
  const diffs = [];
  for (let d = 0; d < draws; d++) {
    const sample = [];
    for (let i = 0; i < keys.length; i++) {
      const pick = keys[Math.floor(rand() * keys.length)];
      sample.push(...clusters.get(pick));
    }
    const a = rateA(sample);
    const b = rateB(sample);
    if (a.rate == null || b.rate == null) continue;
    diffs.push(a.rate - b.rate);
  }
  diffs.sort((x, y) => x - y);
  const lo = diffs.length ? diffs[Math.floor(0.025 * (diffs.length - 1))] : null;
  const hi = diffs.length ? diffs[Math.floor(0.975 * (diffs.length - 1))] : null;
  return {
    diff: point != null ? +point.toFixed(4) : null,
    lo: lo != null ? +lo.toFixed(4) : null,
    hi: hi != null ? +hi.toFixed(4) : null,
    draws: diffs.length,
    games: keys.length,
    a: pointA,
    b: pointB,
  };
}

export function mae(rows, predOf) {
  let n = 0, sum = 0;
  for (const row of rows || []) {
    const pred = predOf(row);
    if (pred == null || row.actual == null) continue;
    n += 1;
    sum += Math.abs(Number(pred) - Number(row.actual));
  }
  return { n, mae: n ? +(sum / n).toFixed(3) : null };
}

export function pairedMaeDiff(rows, predA, predB, opts = {}) {
  const withAbs = (rowsIn, predOf) => {
    let n = 0, sum = 0;
    for (const row of rowsIn) {
      const pred = predOf(row);
      if (pred == null || row.actual == null) continue;
      n += 1;
      sum += Math.abs(Number(pred) - Number(row.actual));
    }
    return { n, rate: n ? sum / n : null, mae: n ? sum / n : null };
  };
  return clusteredBootstrapDiff(rows, (r) => withAbs(r, predA), (r) => withAbs(r, predB), opts);
}

export const HIGH_EDGE_MIN = 0.15;

export function projectionEdge(pred, line) {
  if (pred == null || line == null) return null;
  const l = Number(line);
  if (!Number.isFinite(l) || !(Math.abs(l) > 0)) return null;
  return Math.abs(Number(pred) - l) / Math.abs(l);
}

// Forecast headline uses every prop with actual + locked line + calibrated projection.
export function eligibleForecastProps(rows) {
  return (rows || []).filter((r) => r
    && r.actual != null
    && r.line != null
    && r.calibratedProjection != null);
}

// Selection comparison also needs a defined Lyrid side. L10 is optional so
// MAE can still be scored when gamelogs are unavailable.
export function eligiblePairedProps(rows, { requireL10 = false } = {}) {
  return eligibleForecastProps(rows).filter((r) => {
    if (!sideFromPred(r.calibratedProjection, r.line)) return false;
    if (requireL10 && (r.l10Median == null || !sideFromPred(r.l10Median, r.line))) return false;
    return true;
  });
}

export function eligibleHighEdgeOvers(rows, { minEdge = HIGH_EDGE_MIN } = {}) {
  return eligibleForecastProps(rows).filter((r) => {
    const line = Number(r.line);
    const proj = Number(r.calibratedProjection);
    if (!(proj > line)) return false;
    const edge = (proj - line) / Math.abs(line);
    return edge + 1e-12 >= minEdge;
  });
}

export function eligibleHighEdgeAll(rows, { minEdge = HIGH_EDGE_MIN } = {}) {
  return eligiblePairedProps(rows).filter((r) => {
    const edge = projectionEdge(r.calibratedProjection, r.line);
    return edge != null && edge + 1e-12 >= minEdge;
  });
}

function forecastBucket(rows, predOf) {
  let n = 0, abs = 0, signed = 0, above = 0;
  const errors = [];
  for (const row of rows || []) {
    const pred = predOf(row);
    if (pred == null || row.actual == null) continue;
    const err = Number(pred) - Number(row.actual);
    n += 1;
    abs += Math.abs(err);
    signed += err;
    errors.push(err);
    if (Number(row.actual) > Number(pred)) above += 1;
  }
  return {
    n,
    mae: n ? +(abs / n).toFixed(3) : null,
    meanSignedError: n ? +(signed / n).toFixed(3) : null,
    medianSignedError: n ? +median(errors).toFixed(3) : null,
    pctActualAbove: n ? +((100 * above) / n).toFixed(1) : null,
  };
}

export function forecastAccuracy(rows, opts = {}) {
  const eligible = eligibleForecastProps(rows);
  const markets = {};
  const names = [...new Set(eligible.map((r) => r.market).filter(Boolean))].sort();
  const pack = (subset) => ({
    n: subset.length,
    games: new Set(subset.map((r) => String(r.game_id || r.gameId || ''))).size,
    calibratedLyrid: forecastBucket(subset, (r) => r.calibratedProjection),
    marketLine: forecastBucket(subset, (r) => r.line),
    rawLyrid: forecastBucket(subset, (r) => r.rawProjection),
    l10Median: forecastBucket(subset.filter((r) => r.l10Median != null), (r) => r.l10Median),
    maeVsLine: pairedMaeDiff(subset, (r) => r.calibratedProjection, (r) => r.line, opts),
  });
  for (const m of names) markets[m] = pack(eligible.filter((r) => r.market === m));
  return { ...pack(eligible), markets };
}

export function comparePairedStrategies(rows, opts = {}) {
  const requireL10 = opts.requireL10 === true;
  const eligible = eligiblePairedProps(rows, { requireL10 });
  const lyrid = (r) => gradeSide(sideFromPred(r.calibratedProjection, r.line), r.actual, r.line);
  const under = (r) => gradeSide('under', r.actual, r.line);
  const over = (r) => gradeSide('over', r.actual, r.line);
  const l10 = (r) => gradeSide(sideFromPred(r.l10Median, r.line), r.actual, r.line);
  const l10Rows = eligible.filter((r) => r.l10Median != null && sideFromPred(r.l10Median, r.line));

  const strategies = {
    calibratedLyrid: hitRate(eligible, lyrid),
    blindUnder: hitRate(eligible, under),
    blindOver: hitRate(eligible, over),
    l10Median: hitRate(l10Rows, l10),
  };

  return {
    n: eligible.length,
    games: new Set(eligible.map((r) => String(r.game_id || r.gameId || ''))).size,
    strategies,
    paired: {
      lyridMinusBlindUnder: clusteredBootstrapDiff(eligible, (rs) => hitRate(rs, lyrid), (rs) => hitRate(rs, under), opts),
      lyridMinusBlindOver: clusteredBootstrapDiff(eligible, (rs) => hitRate(rs, lyrid), (rs) => hitRate(rs, over), opts),
      lyridMinusL10: clusteredBootstrapDiff(l10Rows, (rs) => hitRate(rs, lyrid), (rs) => hitRate(rs, l10), opts),
    },
  };
}

export function compareHighEdgeOvers(rows, opts = {}) {
  const eligible = eligibleHighEdgeOvers(rows, opts);
  const track = (r) => gradeSide('over', r.actual, r.line);
  const under = (r) => gradeSide('under', r.actual, r.line);
  const over = (r) => gradeSide('over', r.actual, r.line);
  return {
    n: eligible.length,
    games: new Set(eligible.map((r) => String(r.game_id || r.gameId || ''))).size,
    strategies: {
      highEdgeOver: hitRate(eligible, track),
      blindUnder: hitRate(eligible, under),
      blindOver: hitRate(eligible, over),
    },
    paired: {
      trackMinusBlindUnder: clusteredBootstrapDiff(eligible, (rs) => hitRate(rs, track), (rs) => hitRate(rs, under), opts),
      trackMinusBlindOver: clusteredBootstrapDiff(eligible, (rs) => hitRate(rs, track), (rs) => hitRate(rs, over), opts),
    },
  };
}

export function compareHighEdgeAll(rows, opts = {}) {
  const eligible = eligibleHighEdgeAll(rows, opts);
  const lyrid = (r) => gradeSide(sideFromPred(r.calibratedProjection, r.line), r.actual, r.line);
  const under = (r) => gradeSide('under', r.actual, r.line);
  const over = (r) => gradeSide('over', r.actual, r.line);
  const overPicks = eligible.filter((r) => sideFromPred(r.calibratedProjection, r.line) === 'over');
  return {
    n: eligible.length,
    games: new Set(eligible.map((r) => String(r.game_id || r.gameId || ''))).size,
    strategies: {
      calibratedLyrid: hitRate(eligible, lyrid),
      blindUnder: hitRate(eligible, under),
      blindOver: hitRate(eligible, over),
    },
    paired: {
      lyridMinusBlindUnder: clusteredBootstrapDiff(eligible, (rs) => hitRate(rs, lyrid), (rs) => hitRate(rs, under), opts),
      overPicksMinusBlindUnder: clusteredBootstrapDiff(overPicks, (rs) => hitRate(rs, lyrid), (rs) => hitRate(rs, under), opts),
    },
    overPicksN: overPicks.length,
  };
}

export default {
  forecastAccuracy,
  comparePairedStrategies,
  compareHighEdgeOvers,
  compareHighEdgeAll,
  eligibleForecastProps,
  eligiblePairedProps,
  eligibleHighEdgeOvers,
  clusteredBootstrapDiff,
  last10Median,
  gradeSide,
  sideFromPred,
};
