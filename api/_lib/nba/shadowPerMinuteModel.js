// api/_lib/nba/shadowPerMinuteModel.js
//
// Shadow-mode NBA per-minute production model. Live projections, variant (a),
// TAKE / LEAN / AVOID, digest, and X posts stay unchanged.
//
// Each counting component is:
//   forecast = shadow minutes × opportunity rate × conversion rate
// Combos (P+R, P+A, R+A, PRA) are built from the component distributions,
// with shared-minutes correlation plus a residual same-game correlation bump.
// Combos are not fit directly.
//
// Tracking data the repo cannot access, and the proxies used instead:
//   - Rebound chances: team + opponent missed field goals and free throws,
//     scaled by the player's minutes share, pace, and OREB/DREB split.
//   - Potential assists / touches: player FGA + AST + TOV per minute, plus
//     teammates' field goals made as the finish pool.
//
// Features may use only information available before tip. Actual minutes,
// tonight's box, and later games are outcomes, never inputs.

import { priorGameLog } from './roleLog.js';
import { posGroup } from './usageFunnel.js';
import { teammatesForShadow } from './shadowMinutesModel.js';

export const SHADOW_PER_MINUTE_VERSION = '2027-01-01.perminute.1';
export const COMPONENT_MARKETS = ['points', 'rebounds', 'assists'];
export const COMBO_MARKETS = {
  pra: ['points', 'rebounds', 'assists'],
  pts_rebs: ['points', 'rebounds'],
  pts_asts: ['points', 'assists'],
  rebs_asts: ['rebounds', 'assists'],
};
export const SHADOW_MARKETS = [...COMPONENT_MARKETS, ...Object.keys(COMBO_MARKETS)];

export const PROXY_NOTES = {
  reboundChances: 'proxy: team+opponent missed FG/FT × minutes share × pace × OREB/DREB split; rebound-chance tracking is not available',
  potentialAssists: 'proxy: (FGA + AST + TOV) per minute as a touches/usage stand-in, with teammates FGM as the finish pool; potential-assist tracking is not available',
  pointsOpportunity: 'true shooting attempts per minute from FGA and FTA (0.44 × FTA); 3PA tracked separately for conversion mix',
};

const LEAGUE_PACE = 99.5;
const K_MINUTES = 96;
const K_CONV = 80;
const RATE_CAP = { lo: 0.88, hi: 1.12 };
const COMBO_CORR = 0.12;

const DEFAULT_PRIORS = {
  points: {
    G: { opportunity: 0.52, conversion: 1.12 },
    F: { opportunity: 0.46, conversion: 1.10 },
    C: { opportunity: 0.42, conversion: 1.14 },
    default: { opportunity: 0.48, conversion: 1.12 },
  },
  rebounds: {
    G: { opportunity: 1.55, conversion: 0.075 },
    F: { opportunity: 1.55, conversion: 0.125 },
    C: { opportunity: 1.55, conversion: 0.175 },
    default: { opportunity: 1.55, conversion: 0.115 },
  },
  assists: {
    G: { opportunity: 0.72, conversion: 0.22 },
    F: { opportunity: 0.52, conversion: 0.16 },
    C: { opportunity: 0.42, conversion: 0.14 },
    default: { opportunity: 0.58, conversion: 0.18 },
  },
};

const NB_K = { points: 10, rebounds: 12, assists: 6 };

const asNum = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const round2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const round3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const round4 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

export function mean(vals) {
  const xs = (vals || []).filter((v) => Number.isFinite(Number(v))).map(Number);
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

export function shrinkRate(observed, sampleWeight, prior, k) {
  const obs = asNum(observed);
  const pri = asNum(prior);
  const n = Math.max(0, asNum(sampleWeight) || 0);
  const kk = Math.max(1e-6, asNum(k) || K_MINUTES);
  if (obs == null && pri == null) return null;
  if (obs == null) return pri;
  if (pri == null) return obs;
  const w = n / (n + kk);
  return w * obs + (1 - w) * pri;
}

export function playedPriorGames(gameLog, opts = {}) {
  return priorGameLog(gameLog, opts)
    .filter((g) => g && asNum(g.min) != null && Number(g.min) > 0)
    .filter((g) => {
      if (opts.gameId && String(g.eventId || g.gameId || '') === String(opts.gameId)) return false;
      return true;
    })
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

function tsaOf(g) {
  const fga = asNum(g.fga);
  const fta = asNum(g.fta);
  if (fga == null && g.twoPa == null && g.fg3a == null) return null;
  const attempts = fga != null ? fga : ((asNum(g.twoPa) || 0) + (asNum(g.fg3a) || 0));
  return attempts + 0.44 * (fta || 0);
}

function creationOf(g) {
  const fga = asNum(g.fga) ?? ((asNum(g.twoPa) || 0) + (asNum(g.fg3a) || 0));
  const ast = asNum(g.ast) || 0;
  const tov = asNum(g.tov) || 0;
  if (fga == null && g.ast == null) return null;
  return (fga || 0) + ast + tov;
}

export function gameOpportunityConversion(game, component, env = null) {
  const min = asNum(game && game.min);
  if (min == null || min <= 0) return null;
  if (component === 'points') {
    const tsa = tsaOf(game);
    const pts = asNum(game.pts);
    if (tsa == null || pts == null || tsa <= 0) return null;
    return {
      opportunity: tsa / min,
      conversion: pts / tsa,
      production: pts / min,
      volume: tsa,
      stat: pts,
      minutes: min,
    };
  }
  if (component === 'rebounds') {
    const reb = asNum(game.reb);
    if (reb == null) return null;
    // Tracking rebound chances are unavailable. Game-level proxy: team and
    // opponent missed shots, scaled to the player's minutes. Without a box
    // environment, use a pace-neutral 1.55 chances/min prior and let the
    // player's rebound rate identify conversion.
    const chances = env && asNum(env.reboundChances) != null
      ? env.reboundChances * (min / 48)
      : 1.55 * min;
    const oppRate = chances / min;
    const conversion = chances > 0 ? reb / chances : 0.12;
    return {
      opportunity: oppRate,
      conversion,
      production: reb / min,
      volume: chances,
      stat: reb,
      minutes: min,
      proxy: true,
    };
  }
  if (component === 'assists') {
    const ast = asNum(game.ast);
    const creation = creationOf(game);
    if (ast == null || creation == null || creation <= 0) return null;
    return {
      opportunity: creation / min,
      conversion: ast / creation,
      production: ast / min,
      volume: creation,
      stat: ast,
      minutes: min,
      proxy: true,
    };
  }
  return null;
}

function poolRates(games, component, envByEvent = null) {
  let minutes = 0;
  let volume = 0;
  let stat = 0;
  let n = 0;
  for (const g of games || []) {
    const env = envByEvent && g.eventId ? envByEvent[String(g.eventId)] : (g._env || null);
    const row = gameOpportunityConversion(g, component, env);
    if (!row) continue;
    minutes += row.minutes;
    volume += row.volume;
    stat += row.stat;
    n += 1;
  }
  if (n < 1 || minutes <= 0 || volume <= 0) {
    return { games: n, minutes, opportunity: null, conversion: null, production: null };
  }
  return {
    games: n,
    minutes,
    opportunity: volume / minutes,
    conversion: stat / volume,
    production: stat / minutes,
  };
}

export function priorFor(component, pos, role, priors = null) {
  const table = (priors && priors[component]) || DEFAULT_PRIORS[component] || DEFAULT_PRIORS.points;
  const group = posGroup(pos) || 'default';
  const base = table[group] || table.default || DEFAULT_PRIORS[component].default;
  if (role === 'bench' && component === 'points') {
    return { opportunity: base.opportunity * 0.96, conversion: base.conversion };
  }
  if (role === 'starter' && component === 'rebounds' && group === 'C') {
    return { opportunity: base.opportunity, conversion: base.conversion * 1.04 };
  }
  return { ...base };
}

export function shrinkComponentRates({
  recent = null,
  season = null,
  prior,
  component,
} = {}) {
  const priorOpp = prior && prior.opportunity;
  const priorConv = prior && prior.conversion;
  const seasonOpp = shrinkRate(season && season.opportunity, season && season.minutes, priorOpp, K_MINUTES);
  const seasonConv = shrinkRate(season && season.conversion, season && season.minutes, priorConv, K_CONV);
  const recentOpp = shrinkRate(recent && recent.opportunity, recent && recent.minutes, seasonOpp ?? priorOpp, K_MINUTES * 0.55);
  const recentConv = shrinkRate(recent && recent.conversion, recent && recent.minutes, seasonConv ?? priorConv, K_CONV);
  // Volume follows recent role; conversion stays closer to the longer sample.
  const opportunity = recentOpp ?? seasonOpp ?? priorOpp;
  const conversion = (recentConv != null && seasonConv != null)
    ? 0.35 * recentConv + 0.65 * seasonConv
    : (seasonConv ?? recentConv ?? priorConv);
  return {
    opportunity: round4(opportunity),
    conversion: round4(conversion),
    production: opportunity != null && conversion != null ? round4(opportunity * conversion) : null,
    recent,
    season,
    prior,
    component,
  };
}

export function componentRates({
  gameLog = [],
  tipoff = null,
  slateDate = null,
  gameId = null,
  pos = null,
  role = null,
  component,
  priors = null,
  envByEvent = null,
} = {}) {
  const priorGames = playedPriorGames(gameLog, { tipoff, slateDate, gameId });
  const season = poolRates(priorGames, component, envByEvent);
  const recent = poolRates(priorGames.slice(0, 10), component, envByEvent);
  const prior = priorFor(component, pos, role, priors);
  const shrunk = shrinkComponentRates({ recent, season, prior, component });
  return {
    ...shrunk,
    games: season.games,
    minutes: round1(season.minutes),
    recentGames: recent.games,
    lastGameDate: priorGames[0] && priorGames[0].date ? priorGames[0].date : null,
    proxy: component !== 'points',
  };
}

function daysBetween(later, earlier) {
  const a = Date.parse(later);
  const b = Date.parse(earlier);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((a - b) / 86400000);
}

export function restContext(gameLog, { tipoff = null, slateDate = null, gameId = null } = {}) {
  const prior = playedPriorGames(gameLog, { tipoff, slateDate, gameId });
  const last = prior[0] && prior[0].date;
  const tip = tipoff || slateDate;
  const restDays = last && tip ? daysBetween(tip, last) : null;
  const b2b = restDays != null && restDays <= 1;
  return { restDays, b2b, lastGameDate: last || null };
}

export function contextAdjustments({
  component,
  isHome = null,
  restDays = null,
  b2b = false,
  pace = null,
  leaguePace = LEAGUE_PACE,
  oppDefRtg = null,
  leagueDefRtg = 114,
  oppPtsPerG = null,
  leaguePtsPerG = 114,
  oppRebPerG = null,
  leagueRebPerG = 44,
  oppAstPerG = null,
  leagueAstPerG = 26,
  teammatesOut = [],
  pos = null,
  role = null,
} = {}) {
  let opportunityMult = 1;
  let conversionMult = 1;
  const notes = [];

  if (pace != null && leaguePace) {
    const paceMult = clamp(1 + 0.45 * ((pace - leaguePace) / leaguePace), RATE_CAP.lo, RATE_CAP.hi);
    opportunityMult *= paceMult;
    notes.push('pace');
  }

  if (component === 'points') {
    const def = oppDefRtg ?? oppPtsPerG;
    const lg = oppDefRtg != null ? leagueDefRtg : leaguePtsPerG;
    if (def != null && lg) {
      conversionMult *= clamp(1 + 0.35 * ((def - lg) / lg), RATE_CAP.lo, RATE_CAP.hi);
      notes.push('opp_points_defense');
    }
  } else if (component === 'rebounds') {
    if (oppRebPerG != null && leagueRebPerG) {
      opportunityMult *= clamp(1 + 0.30 * ((oppRebPerG - leagueRebPerG) / leagueRebPerG), RATE_CAP.lo, RATE_CAP.hi);
      notes.push('opp_rebound_env');
    }
  } else if (component === 'assists') {
    if (oppAstPerG != null && leagueAstPerG) {
      conversionMult *= clamp(1 + 0.25 * ((oppAstPerG - leagueAstPerG) / leagueAstPerG), RATE_CAP.lo, RATE_CAP.hi);
      notes.push('opp_assist_defense');
    }
  }

  if (isHome === true) {
    conversionMult *= 1.012;
    notes.push('home');
  } else if (isHome === false) {
    conversionMult *= 0.990;
    notes.push('away');
  }

  if (b2b || (restDays != null && restDays <= 1)) {
    opportunityMult *= 0.975;
    conversionMult *= 0.985;
    notes.push('back_to_back');
  } else if (restDays != null && restDays >= 3) {
    conversionMult *= 1.008;
    notes.push('extra_rest');
  }

  const out = (teammatesOut || []).filter((t) => t && t.unavailable !== false);
  if (out.length) {
    const selfPos = posGroup(pos);
    const same = out.filter((t) => selfPos && posGroup(t.pos) === selfPos).length;
    let bump = 0;
    if (component === 'points') bump = 0.018 * out.length + 0.012 * same;
    if (component === 'assists') bump = 0.022 * out.length + 0.010 * same;
    if (component === 'rebounds') {
      const bigsOut = out.filter((t) => posGroup(t.pos) === 'C' || posGroup(t.pos) === 'F').length;
      bump = 0.016 * bigsOut + 0.008 * out.length;
    }
    if (role === 'bench') bump *= 0.7;
    opportunityMult *= clamp(1 + bump, 1, 1.12);
    notes.push('teammate_absence_usage');
  }

  opportunityMult = clamp(opportunityMult, RATE_CAP.lo, RATE_CAP.hi);
  conversionMult = clamp(conversionMult, RATE_CAP.lo, RATE_CAP.hi);
  return {
    opportunityMult: round4(opportunityMult),
    conversionMult: round4(conversionMult),
    notes,
  };
}

function negbinPMF(mu, k, maxN) {
  const out = new Array(maxN + 1).fill(0);
  if (!(mu > 0)) { out[0] = 1; return out; }
  const kk = Math.max(0.5, k);
  out[0] = Math.pow(kk / (kk + mu), kk);
  for (let x = 1; x <= maxN; x++) out[x] = out[x - 1] * ((x + kk - 1) / x) * (mu / (mu + kk));
  const sum = out.reduce((s, v) => s + v, 0) || 1;
  return out.map((v) => v / sum);
}

function convolve(a, b) {
  const out = new Array(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    if (!a[i]) continue;
    for (let j = 0; j < b.length; j++) if (b[j]) out[i + j] += a[i] * b[j];
  }
  return out;
}

function addScaled(acc, pmf, w) {
  if (acc.length < pmf.length) acc = acc.concat(new Array(pmf.length - acc.length).fill(0));
  for (let i = 0; i < pmf.length; i++) acc[i] += pmf[i] * w;
  return acc;
}

function pmfStats(pmf) {
  const total = pmf.reduce((s, v) => s + v, 0) || 1;
  let meanV = 0;
  for (let i = 0; i < pmf.length; i++) meanV += i * (pmf[i] / total);
  let varV = 0;
  for (let i = 0; i < pmf.length; i++) varV += ((i - meanV) ** 2) * (pmf[i] / total);
  const pct = (q) => {
    let c = 0;
    for (let i = 0; i < pmf.length; i++) {
      c += pmf[i] / total;
      if (c >= q) return i;
    }
    return pmf.length - 1;
  };
  return { mean: meanV, median: pct(0.5), variance: varV, sd: Math.sqrt(varV), pct };
}

export function pOverFromPmf(pmf, line) {
  if (!pmf || line == null) return null;
  const total = pmf.reduce((s, v) => s + v, 0) || 1;
  const thr = Math.floor(Number(line)) + 1; // P(X > line) for x.5 lines; integer lines treat push separately
  let over = 0;
  let push = 0;
  for (let i = 0; i < pmf.length; i++) {
    if (i > Number(line)) over += pmf[i];
    else if (i === Number(line)) push += pmf[i];
  }
  const p = over / total;
  return { pOver: p, pPush: push / total, threshold: thr };
}

function minutesNodes(minutesShadow, fallbackMinutes) {
  const q = minutesShadow && minutesShadow.quantiles;
  const proj = asNum(minutesShadow && minutesShadow.projMinutes) ?? asNum(fallbackMinutes);
  if (q && q.p10 != null && q.p50 != null && q.p90 != null) {
    return [
      { m: q.p10, w: 0.15 },
      { m: q.p25 ?? ((q.p10 + q.p50) / 2), w: 0.20 },
      { m: q.p50, w: 0.30 },
      { m: q.p75 ?? ((q.p50 + q.p90) / 2), w: 0.20 },
      { m: q.p90, w: 0.15 },
    ].map((n) => ({ m: clamp(n.m, 0, 42), w: n.w }));
  }
  if (proj == null) return [];
  const sd = asNum(minutesShadow && minutesShadow.sd) ?? 4.5;
  return [
    { m: clamp(proj - 1.28 * sd, 0, 42), w: 0.15 },
    { m: clamp(proj - 0.67 * sd, 0, 42), w: 0.20 },
    { m: clamp(proj, 0, 42), w: 0.30 },
    { m: clamp(proj + 0.67 * sd, 0, 42), w: 0.20 },
    { m: clamp(proj + 1.28 * sd, 0, 42), w: 0.15 },
  ];
}

function componentPmf(component, minutes, rate) {
  const mu = Math.max(0, minutes * rate);
  const maxN = Math.max(8, Math.ceil(mu * 2.8 + 8));
  return negbinPMF(mu, NB_K[component] || 8, maxN);
}

export function forecastComponent({
  minutesShadow,
  rate,
  component,
  line = null,
} = {}) {
  const nodes = minutesNodes(minutesShadow, minutesShadow && minutesShadow.projMinutes);
  const r = asNum(rate);
  if (!nodes.length || r == null) return { ok: false, reason: 'missing minutes or rate' };
  let mix = [];
  for (const { m, w } of nodes) mix = addScaled(mix, componentPmf(component, m, r), w);
  const stats = pmfStats(mix);
  const projMinutes = asNum(minutesShadow && minutesShadow.projMinutes);
  const projection = projMinutes != null ? projMinutes * r : stats.mean;
  const over = line != null ? pOverFromPmf(mix, line) : null;
  return {
    ok: true,
    projection: round2(projection),
    mean: round2(stats.mean),
    median: stats.median,
    sd: round2(stats.sd),
    pOver: over ? round3(over.pOver) : null,
    pPush: over ? round3(over.pPush) : null,
    pmf: mix,
  };
}

export function forecastCombo({
  minutesShadow,
  rates,
  market,
  line = null,
} = {}) {
  const comps = COMBO_MARKETS[market];
  if (!comps) return { ok: false, reason: 'unknown combo' };
  const nodes = minutesNodes(minutesShadow, minutesShadow && minutesShadow.projMinutes);
  if (!nodes.length) return { ok: false, reason: 'missing minutes' };
  for (const c of comps) {
    if (asNum(rates && rates[c]) == null) return { ok: false, reason: `missing ${c} rate` };
  }
  let mix = [];
  for (const { m, w } of nodes) {
    let combo = null;
    for (const c of comps) {
      const pmf = componentPmf(c, m, rates[c]);
      combo = combo == null ? pmf : convolve(combo, pmf);
    }
    mix = addScaled(mix, combo, w);
  }
  const stats = pmfStats(mix);
  const corrInfl = 1 + COMBO_CORR * Math.max(0, comps.length - 1);
  const sdInfl = stats.sd * corrInfl;
  const projMinutes = asNum(minutesShadow && minutesShadow.projMinutes);
  const projection = projMinutes != null
    ? projMinutes * comps.reduce((s, c) => s + rates[c], 0)
    : stats.mean;
  let pOver = null;
  if (line != null) {
    const raw = pOverFromPmf(mix, line);
    // Inflate combo spread so residual component correlation is not ignored.
    if (sdInfl > 0) {
      const z = ((Number(line) + 0.5) - stats.mean) / sdInfl;
      const pUnderOrEq = 0.5 * (1 + erfApprox(z / Math.SQRT2));
      pOver = clamp(1 - pUnderOrEq, 0.01, 0.99);
    } else {
      pOver = raw.pOver;
    }
  }
  return {
    ok: true,
    projection: round2(projection),
    mean: round2(stats.mean),
    median: stats.median,
    sd: round2(sdInfl),
    pOver: pOver != null ? round3(pOver) : null,
    components: comps,
    corrInflation: round3(corrInfl),
    pmf: mix,
  };
}

function erfApprox(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

function teammateOutList(teammates, selfId) {
  return (teammates || []).filter((t) => t && t.unavailable && String(t.id) !== String(selfId || ''));
}

export function projectShadowPerMinute(ctx = {}) {
  const capturedAt = ctx.capturedAt || new Date().toISOString();
  const minutesShadow = ctx.minutesShadow || null;
  if (!minutesShadow || minutesShadow.ok === false || minutesShadow.projMinutes == null) {
    return {
      ok: false,
      shadow: true,
      version: SHADOW_PER_MINUTE_VERSION,
      reason: 'shadow minutes unavailable',
      capturedAt,
    };
  }
  const role = (minutesShadow.inputs && minutesShadow.inputs.role) || ctx.role || null;
  const rest = restContext(ctx.gameLog || [], {
    tipoff: ctx.tipoff, slateDate: ctx.slateDate, gameId: ctx.gameId,
  });
  const outs = teammateOutList(ctx.teammates || [], ctx.playerId);
  const matchup = ctx.matchup || {};
  const components = {};
  const rates = {};
  for (const component of COMPONENT_MARKETS) {
    const base = componentRates({
      gameLog: ctx.gameLog || [],
      tipoff: ctx.tipoff,
      slateDate: ctx.slateDate,
      gameId: ctx.gameId,
      pos: ctx.pos,
      role,
      component,
      priors: ctx.priors || null,
      envByEvent: ctx.envByEvent || null,
    });
    const adj = contextAdjustments({
      component,
      isHome: ctx.isHome,
      restDays: rest.restDays,
      b2b: rest.b2b,
      pace: matchup.pace ?? ctx.pace ?? null,
      oppDefRtg: matchup.defRtg ?? ctx.oppDefRtg ?? null,
      oppPtsPerG: ctx.oppPtsPerG ?? null,
      oppRebPerG: matchup.oppRebPerG ?? ctx.oppRebPerG ?? null,
      oppAstPerG: ctx.oppAstPerG ?? null,
      teammatesOut: outs,
      pos: ctx.pos,
      role,
    });
    const opportunity = base.opportunity != null ? base.opportunity * adj.opportunityMult : null;
    const conversion = base.conversion != null ? base.conversion * adj.conversionMult : null;
    const production = opportunity != null && conversion != null ? opportunity * conversion : null;
    const forecast = production != null
      ? forecastComponent({ minutesShadow, rate: production, component, line: ctx.lines && ctx.lines[component] })
      : { ok: false };
    components[component] = {
      opportunity: round4(opportunity),
      conversion: round4(conversion),
      rate: round4(production),
      baseOpportunity: base.opportunity,
      baseConversion: base.conversion,
      adj,
      games: base.games,
      minutesSample: base.minutes,
      proxy: base.proxy,
      proxyNote: component === 'points' ? PROXY_NOTES.pointsOpportunity
        : component === 'rebounds' ? PROXY_NOTES.reboundChances
          : PROXY_NOTES.potentialAssists,
      forecast: forecast.ok ? {
        projection: forecast.projection,
        median: forecast.median,
        mean: forecast.mean,
        sd: forecast.sd,
        pOver: forecast.pOver,
      } : null,
    };
    rates[component] = production;
  }

  const markets = {};
  for (const component of COMPONENT_MARKETS) {
    const f = components[component].forecast;
    markets[component] = f ? {
      projection: f.projection,
      median: f.median,
      pOver: ctx.lines && ctx.lines[component] != null
        ? forecastComponent({ minutesShadow, rate: rates[component], component, line: ctx.lines[component] }).pOver
        : f.pOver,
      rate: components[component].rate,
    } : null;
  }
  for (const market of Object.keys(COMBO_MARKETS)) {
    const combo = forecastCombo({
      minutesShadow,
      rates,
      market,
      line: ctx.lines && ctx.lines[market],
    });
    markets[market] = combo.ok ? {
      projection: combo.projection,
      median: combo.median,
      pOver: combo.pOver,
      components: combo.components,
      corrInflation: combo.corrInflation,
    } : null;
  }

  const inputs = {
    capturedAt,
    minutesVersion: minutesShadow.version || null,
    projMinutes: minutesShadow.projMinutes,
    minutesSd: minutesShadow.sd ?? null,
    minutesQuantiles: minutesShadow.quantiles || null,
    isHome: ctx.isHome === true || ctx.isHome === false ? ctx.isHome : null,
    restDays: rest.restDays,
    b2b: rest.b2b,
    pace: matchup.pace ?? ctx.pace ?? null,
    oppDefRtg: matchup.defRtg ?? null,
    teammatesOut: outs.length,
    absentIds: outs.map((t) => String(t.id)),
    role,
    pos: ctx.pos || null,
    lastGameDate: rest.lastGameDate,
    proxies: PROXY_NOTES,
  };

  return {
    ok: true,
    shadow: true,
    version: SHADOW_PER_MINUTE_VERSION,
    capturedAt,
    projMinutes: minutesShadow.projMinutes,
    components,
    rates: {
      points: round4(rates.points),
      rebounds: round4(rates.rebounds),
      assists: round4(rates.assists),
    },
    markets,
    inputs,
  };
}

export function compactPerMinuteShadow(pred, { market = null, line = null } = {}) {
  if (!pred || !pred.ok) {
    return pred ? { shadow: true, ok: false, reason: pred.reason || null, version: pred.version || SHADOW_PER_MINUTE_VERSION } : null;
  }
  const row = market && pred.markets ? pred.markets[market] : null;
  let pOver = row && row.pOver != null ? row.pOver : null;
  if (market && line != null && pred.rates) {
    if (COMPONENT_MARKETS.includes(market) && pred.rates[market] != null) {
      pOver = forecastComponent({
        minutesShadow: { ok: true, projMinutes: pred.projMinutes, quantiles: pred.inputs && pred.inputs.minutesQuantiles, sd: pred.inputs && pred.inputs.minutesSd },
        rate: pred.rates[market],
        component: market,
        line,
      }).pOver;
    } else if (COMBO_MARKETS[market]) {
      pOver = forecastCombo({
        minutesShadow: { ok: true, projMinutes: pred.projMinutes, quantiles: pred.inputs && pred.inputs.minutesQuantiles, sd: pred.inputs && pred.inputs.minutesSd },
        rates: pred.rates,
        market,
        line,
      }).pOver;
    }
  }
  return {
    shadow: true,
    ok: true,
    version: pred.version,
    capturedAt: pred.capturedAt,
    projMinutes: pred.projMinutes,
    projection: row ? row.projection : null,
    median: row ? row.median : null,
    pOver,
    rate: market && pred.rates ? (pred.rates[market] ?? (row && row.rate) ?? null) : null,
    components: pred.components ? {
      points: pred.components.points && { rate: pred.components.points.rate, opportunity: pred.components.points.opportunity, conversion: pred.components.points.conversion },
      rebounds: pred.components.rebounds && { rate: pred.components.rebounds.rate, opportunity: pred.components.rebounds.opportunity, conversion: pred.components.rebounds.conversion, proxy: true },
      assists: pred.components.assists && { rate: pred.components.assists.rate, opportunity: pred.components.assists.opportunity, conversion: pred.components.assists.conversion, proxy: true },
    } : null,
    inputs: pred.inputs || null,
  };
}

export function attachShadowPerMinuteToSlate(merged, {
  snapshot = null,
  rosterIndex = null,
  capturedAt = null,
  priors = null,
  envByEvent = null,
} = {}) {
  const stamp = capturedAt || (snapshot && snapshot.capturedAt) || new Date().toISOString();
  for (const m of merged || []) {
    if (!m) continue;
    try {
      m.perMinuteShadow = projectShadowPerMinute({
        playerId: m.id,
        pos: m.pos,
        gameLog: m.gameLog || [],
        tipoff: m.tipoff || null,
        slateDate: m.date || null,
        gameId: m.gameId || null,
        isHome: m.isHome,
        matchup: m.matchup || null,
        minutesShadow: m.minutesShadow || null,
        teammates: teammatesForShadow({ player: m, merged, snapshot, rosterIndex }),
        role: m.minutesShadow && m.minutesShadow.inputs ? m.minutesShadow.inputs.role : null,
        priors,
        envByEvent,
        capturedAt: stamp,
      });
    } catch (_) {
      m.perMinuteShadow = {
        ok: false, shadow: true, version: SHADOW_PER_MINUTE_VERSION, reason: 'shadow per-minute failed', capturedAt: stamp,
      };
    }
  }
  return merged;
}

// Decompose actual = minutes × opportunity × conversion against the forecast.
// Residual is leftover after the three multiplicative pieces (combo rounding,
// or a night whose box identity does not match the proxy definition).
export function attributeForecastError({
  market,
  actual,
  actualMinutes,
  forecastMinutes,
  actualComponents = {},
  forecastComponents = {},
  line = null,
  side = null,
  p10 = null,
  p90 = null,
  predictableFlags = [],
} = {}) {
  const comps = COMBO_MARKETS[market] || (COMPONENT_MARKETS.includes(market) ? [market] : []);
  const parts = { minutes: 0, opportunity: 0, conversion: 0, residual: 0 };
  const detail = {};
  for (const c of comps) {
    const f = forecastComponents[c] || {};
    const a = actualComponents[c] || {};
    const mHat = asNum(forecastMinutes);
    const m = asNum(actualMinutes);
    const oHat = asNum(f.opportunity);
    const cHat = asNum(f.conversion);
    const o = asNum(a.opportunity);
    const cv = asNum(a.conversion);
    if ([mHat, m, oHat, cHat].some((v) => v == null)) continue;
    const minutesErr = (m - mHat) * oHat * cHat;
    const oppErr = (o != null ? m * (o - oHat) * cHat : 0);
    const convErr = (o != null && cv != null ? m * o * (cv - cHat) : 0);
    const recon = (o != null && cv != null) ? m * o * cv : null;
    const actualC = asNum(a.stat);
    const residual = actualC != null && recon != null ? actualC - recon : 0;
    parts.minutes += minutesErr;
    parts.opportunity += oppErr;
    parts.conversion += convErr;
    parts.residual += residual;
    detail[c] = {
      minutes: round2(minutesErr),
      opportunity: round2(oppErr),
      conversion: round2(convErr),
      residual: round2(residual),
      actualOpportunity: round4(o),
      actualConversion: round4(cv),
      forecastOpportunity: round4(oHat),
      forecastConversion: round4(cHat),
    };
  }
  const forecastStat = comps.reduce((s, c) => {
    const f = forecastComponents[c] || {};
    const rate = (asNum(f.opportunity) || 0) * (asNum(f.conversion) || 0);
    return s + (asNum(forecastMinutes) || 0) * rate;
  }, 0);
  const totalErr = actual != null ? Number(actual) - forecastStat : null;
  const explained = parts.minutes + parts.opportunity + parts.conversion + parts.residual;
  if (totalErr != null) parts.residual += totalErr - explained;

  const ranked = ['minutes', 'opportunity', 'conversion', 'residual']
    .map((k) => ({ driver: k, abs: Math.abs(parts[k] || 0) }))
    .sort((a, b) => b.abs - a.abs);
  const dominant = ranked[0] && ranked[0].abs > 0 ? ranked[0].driver : 'residual';
  const flags = predictableFlags || [];
  const matchingFlag = (
    (dominant === 'minutes' && flags.some((f) => ['blowout_spread', 'back_to_back', 'role_change', 'known_teammate_absence'].includes(f)))
    || (dominant === 'opportunity' && flags.some((f) => ['known_teammate_absence', 'role_change'].includes(f)))
  );
  // Conversion nights are mostly shooting / finishing variance. A pregame flag
  // does not make that miss preventable unless minutes or opportunity moved.
  const unavoidable = dominant === 'conversion' || dominant === 'residual';
  const predictable = matchingFlag && !unavoidable;
  let miss = null;
  if (side && line != null && actual != null) {
    const wentOver = Number(actual) > Number(line);
    const win = (side === 'over' && wentOver) || (side === 'under' && Number(actual) < Number(line));
    miss = Number(actual) === Number(line) ? 'push' : (win ? 'hit' : 'miss');
  }
  return {
    forecast: round2(forecastStat),
    actual: actual != null ? Number(actual) : null,
    error: totalErr != null ? round2(totalErr) : null,
    minutes: round2(parts.minutes),
    opportunity: round2(parts.opportunity),
    conversion: round2(parts.conversion),
    residual: round2(parts.residual),
    dominant,
    unavoidable,
    predictable,
    predictableFlags: flags,
    miss,
    detail,
  };
}

export function buildPriorsFromGames(playerGames, { beforeDate = null } = {}) {
  const buckets = {
    points: { G: [], F: [], C: [], default: [] },
    rebounds: { G: [], F: [], C: [], default: [] },
    assists: { G: [], F: [], C: [], default: [] },
  };
  for (const g of playerGames || []) {
    if (!g || !(asNum(g.min) > 0)) continue;
    if (beforeDate && g.date && String(g.date).slice(0, 10) >= String(beforeDate).slice(0, 10)) continue;
    const group = posGroup(g.pos) || 'default';
    for (const component of COMPONENT_MARKETS) {
      const row = gameOpportunityConversion(g, component, g._env || null);
      if (!row) continue;
      buckets[component][group].push(row);
      buckets[component].default.push(row);
    }
  }
  const priors = {};
  for (const component of COMPONENT_MARKETS) {
    priors[component] = {};
    for (const group of ['G', 'F', 'C', 'default']) {
      const rows = buckets[component][group];
      const fallback = DEFAULT_PRIORS[component][group] || DEFAULT_PRIORS[component].default;
      if (rows.length < 20) {
        priors[component][group] = { ...fallback };
        continue;
      }
      priors[component][group] = {
        opportunity: mean(rows.map((r) => r.opportunity)) ?? fallback.opportunity,
        conversion: mean(rows.map((r) => r.conversion)) ?? fallback.conversion,
      };
    }
  }
  return priors;
}

export default {
  SHADOW_PER_MINUTE_VERSION,
  projectShadowPerMinute,
  attachShadowPerMinuteToSlate,
  compactPerMinuteShadow,
  shrinkRate,
  componentRates,
  forecastComponent,
  forecastCombo,
  attributeForecastError,
  playedPriorGames,
};
