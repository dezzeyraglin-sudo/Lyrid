// api/nba/analyze.js
//
// Slate orchestration: PrizePicks standard lines -> merged players -> minutes ->
// ranked best bets -> History candidates. The pure core `analyzeSlate` takes its
// fetchers injected so it can be unit-tested without network; the default export
// is the Vercel handler that wires the real clients + env.

import { paywall } from '../_lib/paywall.js';
import { nbaPlaysFromAnalysis } from '../_lib/digest/serverDigest.js';
import * as espn from '../_lib/nba/espnClient.js';
import { fetchPlayerAdvanced, fetchTeamContext } from '../_lib/nba/bbrefClient.js';
import { fetchNbaProps } from '../_lib/nba/prizepicks.js';
import { buildRosterIndex, fetchTeamsMap } from '../_lib/nba/espnRoster.js';
import { readProfile } from '../_lib/nba/profileStore.js';
import { logPicks, readGradedHistory, readProjectionCalibrationHistory, slateLogPicks } from '../_lib/nba/propLog.js';
import { mergePlayer } from '../_lib/nba/normalizeMerge.js';
import { projectMinutes } from '../_lib/nba/minutesModel.js';
import { evaluateSlate, rankBestBets, toCandidates, buildKeyReads } from '../_lib/nba/nbaBestBets.js';
import { assignArchetype } from '../_lib/nba/nbaArchetype.js';
import { playerShotProfile, teamAllowedProfile, openZoneRead, lastNGameShots } from '../_lib/nba/nbaShotZone.js';
import { recentForm } from '../_lib/nba/recentForm.js';
import { adjustProfile } from '../_lib/nba/opponentAdjust.js';
import { projectSlateTotals } from '../_lib/nba/gameTotals.js';
import { CONFIGS } from '../_lib/nba/leagueConfig.js';
import { buildCalibration, gradeTier } from '../_lib/nba/calibration.js';
import { tagRegime } from '../_lib/nba/regime.js';
import { withVerdicts, buildVerdictBoard } from '../_lib/nba/propVerdict.js';
import { buildPlayerCardInfo, hitRatesForLine } from '../_lib/nba/playerCardInfo.js';
import { normalizeNbaTeam, sameNbaTeam, getByNbaTeam, canonicalizeNbaMatchup, dedupeNbaPropRows } from '../_lib/nba/teamAbbr.js';
import { chicagoDateISO } from '../_lib/nba/chicagoDate.js';
import { applyAccuracyGuards, dedupeBestPerPlayer } from '../_lib/nba/accuracyGuards.js';
import { buildNbaFunnelTeam, detectNbaUsageFunnel, attachNbaUsageFunnel, ratesFromGameLog } from '../_lib/nba/usageFunnel.js';
import { pregameRoleSnapshot, fetchConfirmedStarters } from '../_lib/nba/roleLog.js';
import {
  buildInjurySnapshot,
  teammatesOutFromSnapshot,
  teammatesOutCountFromSnapshot,
  persistInjurySnapshot,
  snapshotStamp,
} from '../_lib/nba/injurySnapshot.js';
import { buildVariantReads, LIVE_VARIANT } from '../_lib/nba/variantReads.js';
import { MARKET_CALIBRATION_VERSION, NBA_LIVE_MARKET_CALIBRATION } from '../_lib/nba/nbaMarketCalibration.config.js';
import {
  applyFunnelPromotions,
  evaluateDemotion,
  readPromotionHistory,
  readOpeningLines,
} from '../_lib/nba/funnelPromotion.js';
import { applyMaxeyRule, buildMaxeyTeams, readRecentAbsences } from '../_lib/nba/maxeyRule.js';
import { applyNukeTier, buildNukeSegments, readNukeHistory } from '../_lib/nba/nukeTier.js';
import { applyScratchRiskCap } from '../_lib/nba/scratchRiskCap.js';
import { fitRollingMedianCalibration, applyLiveMarketCalibration, stampShadowMarketCalibration } from '../_lib/nba/marketCalibration.js';
import { fitSuspiciousEdgeThresholds, applySuspiciousEdgeCheckToRows } from '../_lib/nba/suspiciousEdge.js';
import { attachAvoidBoardShadowTagsToRows } from '../_lib/nba/avoidBoardShadow.js';
import { attachShadowMinutesToSlate, compactMinutesShadow } from '../_lib/nba/shadowMinutesModel.js';
import { attachShadowPerMinuteToSlate, compactPerMinuteShadow } from '../_lib/nba/shadowPerMinuteModel.js';
import {
  attachAbsenceRedistributionToSlate,
  compactAbsenceRedistribution,
  collectAbsenceLogs,
  ABSENCE_SHADOW_TAG,
} from '../_lib/nba/absenceRedistribution.js';

// America/Chicago calendar date (UTC rolls to tomorrow at 6 PM CT).
export function todayISO(now = new Date()) { return chicagoDateISO(now); }
function yyyymmdd(iso) { return iso.replace(/-/g, ''); }

// index the schedule by team abbr -> { opponent, spread, gameId, date, isHome }
function gamesByTeam(schedule) {
  const idx = {};
  for (const g of schedule || []) {
    const home = normalizeNbaTeam(g.home && g.home.abbr);
    const away = normalizeNbaTeam(g.away && g.away.abbr);
    const fav = normalizeNbaTeam(g.favAbbr);
    const homeSpread = fav && home && fav === home ? g.spread : (fav && away && fav === away ? -g.spread : null);
    const base = { gameId: g.eventId, date: g.date, status: g.status || null, total: g.total ?? null, home, away };
    idx[home] = { ...base, opponent: away, isHome: true, spread: homeSpread };
    idx[away] = { ...base, opponent: home, isHome: false, spread: homeSpread == null ? null : -homeSpread };
  }
  return idx;
}

// count a player's OUT rotation teammates from the injury index (usage funnel)
function teammatesOutFor(teamAbbr, rosterIndex, injuryIdx, snapshot = null) {
  if (snapshot) return teammatesOutCountFromSnapshot(snapshot, teamAbbr);
  if (!rosterIndex?.byId) return 0;
  let n = 0;
  for (const id of Object.keys(rosterIndex.byId)) {
    const p = rosterIndex.byId[id];
    if (!sameNbaTeam(p.team, teamAbbr)) continue;
    const inj = injuryIdx?.[id];
    if (inj && inj.available === false) n++;
  }
  return n;
}

// Names of a team's OUT teammates (display only, for the player card).
function teammatesOutNames(teamAbbr, rosterIndex, injuryIdx, selfId, snapshot = null) {
  if (snapshot) return teammatesOutFromSnapshot(snapshot, teamAbbr, selfId);
  if (!rosterIndex?.byId) return [];
  const out = [];
  for (const id of Object.keys(rosterIndex.byId)) {
    const p = rosterIndex.byId[id];
    if (!sameNbaTeam(p.team, teamAbbr) || String(id) === String(selfId)) continue;
    const inj = injuryIdx?.[id];
    if (inj && inj.available === false) out.push({ name: p.name || inj.name || null, status: inj.status || 'Out', pos: p.pos || null });
  }
  return out.filter((x) => x.name);
}

// Build the shot-zone cache from a set of ESPN game summaries. Run this in a cron
// (like the roster index) and cache the result — it fetches many summaries, so it
// must NOT run on the analyze hot path. Returns { byPlayer:{id->profile},
// teamAllowed:{ABBR->profile} }.
export function buildShotZoneIndex(gameSummaries) {
  const { idToAbbr } = fetchTeamsMap();
  const allShots = [];
  for (const sm of gameSummaries || []) {
    const shots = sm.shots || [];
    const teams = [...new Set(shots.map((s) => s.teamId).filter(Boolean))];
    for (const s of shots) allShots.push({ ...s, defTeamId: teams.find((t) => t !== s.teamId), gameDate: sm.date || null });
  }
  const byPlayer = {}; const teamAllowed = {};
  for (const pid of new Set(allShots.map((s) => s.shooterId).filter(Boolean))) {
    const pShots = allShots.filter((s) => String(s.shooterId) === String(pid));
    byPlayer[String(pid)] = {
      season: playerShotProfile(allShots, pid),
      l10: playerShotProfile(lastNGameShots(pShots, 10), pid),  // recency window
    };
  }
  for (const tid of new Set(allShots.map((s) => s.defTeamId).filter(Boolean))) {
    const abbr = idToAbbr[String(tid)] || String(tid);
    teamAllowed[abbr] = teamAllowedProfile(allShots, tid);
  }
  return { byPlayer, teamAllowed };
}

// Decision labels for UI — never show FAVORABLE when final lean is under/pass.
// Raw proj vs line is still exposed as projEdge for transparency.
function propDecisionLabels(r) {
  const lean = (r.lean || r.side || '').toLowerCase();
  const proj = r.projection ?? r.proj ?? null;
  const line = r.line;
  const projEdge = (proj != null && line != null) ? +(proj - line).toFixed(1) : null;
  const flags = r.schemeFlags || r.flags || {};
  const score = r.schemeScore != null ? r.schemeScore : 50;

  // Raw math only (for debugging / secondary text)
  const rawAbove = projEdge != null && projEdge > 0;
  const rawBelow = projEdge != null && projEdge < 0;

  // Final decision tags — gated on lean, not raw proj
  let decisionTag = null;       // primary UI badge
  let decisionSub = null;       // secondary reason line
  let matchupTag = null;        // FAVORABLE only when lean supports over

  if (lean === 'over') {
    decisionTag = 'LEAN OVER';
    if (flags.highVolumePreferred && score >= 68 && !flags.highFloorPtsBlocked) {
      matchupTag = 'FAVORABLE';
      decisionSub = r.preferredProfile
        ? `preferred profile (${r.preferredProfile})`
        : 'clears high-floor checklist';
    } else if (rawAbove) {
      matchupTag = 'LEAN OVER';
      decisionSub = projEdge != null ? `proj ${proj} vs line ${line} (+${projEdge})` : null;
    } else {
      decisionSub = 'edge after risk filters';
    }
  } else if (lean === 'under') {
    decisionTag = 'PROJECTED SHORT';
    // Never FAVORABLE on an under lean
    matchupTag = null;
    if (flags.returnRisk) decisionSub = 'return / minutes risk';
    else if (flags.minutesRisk) decisionSub = 'minutes risk';
    else if (flags.h2hThin) decisionSub = 'H2H at/under line';
    else if (flags.adviseUnder) decisionSub = r.weakestStat ? `risk on ${r.weakestStat}` : 'elevated underperform risk';
    else if (rawBelow) decisionSub = projEdge != null ? `proj ${proj} vs line ${line} (${projEdge})` : 'projects under line';
    else decisionSub = 'final lean under after filters';
  } else {
    decisionTag = 'PASS';
    matchupTag = null;
    if (flags.forcedPass) decisionSub = r.weakestStat ? `forced pass (${r.weakestStat})` : 'failed high-floor stress test';
    else if (flags.highFloorPtsBlocked) decisionSub = 'PTS hard filters blocked high-floor';
    else decisionSub = 'no edge after risk filters';
  }

  // Soft matchup context (informational only — does not override decisionTag)
  if (matchupTag == null && lean === 'over' && rawAbove) {
    matchupTag = 'EDGE';
  }

  return {
    decisionTag,
    decisionSub,
    matchupTag,
    projEdge,
    rawAbove,
    rawBelow,
  };
}

// Group the evaluated slate into ONE card per player, carrying the player-level
// archetype + recent form and every prop's projection/line/lean. Cards and props are
// sorted by edge so the strongest reads surface first.
export function buildPlayerCards(rows) {
  const MKT = { points: 'PTS', rebounds: 'REB', assists: 'AST', pra: 'PRA', pts_rebs: 'P+R', pts_asts: 'P+A', rebs_asts: 'R+A', threes: '3PT' };
  const byKey = {};
  for (const r of rows || []) {
    const key = String(r.playerId || r.player);
    if (!byKey[key]) byKey[key] = {
      playerId: r.playerId, player: r.player,
      team: normalizeNbaTeam(r.team) || r.team, opponent: normalizeNbaTeam(r.opponent) || r.opponent,
      home: normalizeNbaTeam(r.home) || r.home || null, away: normalizeNbaTeam(r.away) || r.away || null,
      isHome: r.isHome != null ? r.isHome : (r.cardInfo && r.cardInfo.isHome != null ? r.cardInfo.isHome : null),
      gameId: r.gameId, date: r.date, archetype: r.archetype || null, recentForm: r.recentForm || null,
      matchup: r.matchup || null, oppAdj: r.oppAdj || null, regime: r.regime || null,
      cardInfo: r.cardInfo || null,
      teammatesOut: r.teammatesOut || (r.cardInfo && r.cardInfo.teammatesOut) || [],
      pos: r.pos || null,
      props: [],
    };

    const labels = propDecisionLabels(r);

    byKey[key].props.push({
      market: r.market,
      marketLabel: MKT[r.market] || String(r.market || '').toUpperCase(),
      side: r.side,
      lean: r.lean || r.side,
      line: r.line,
      projection: r.projection,
      floor: r.floor,
      ceiling: r.ceiling,
      prob: r.cashRate,
      edge: r.edge,
      tier: r.tier,
      isBet: r.isBet != null ? r.isBet : (r.tier !== 'PASS' && r.tier !== 'PROVISIONAL'),
      liveRate: r.calibration ? r.calibration.liveRate : null,
      gradedN: r.calibration ? r.calibration.n : 0,
      provisional: r.calibration ? r.calibration.provisional : true,
      why: r.why,
      schemeScore: r.schemeScore != null ? r.schemeScore : 50,
      schemeFlags: r.schemeFlags || (r.flags || {}),
      schemeUnderFactors: r.schemeUnderFactors || 0,
      preferredProfile: r.preferredProfile || null,
      weakestStat: r.weakestStat || r.market,
      riskExplanation: r.riskExplanation || '',
      // plain-language TAKE / LEAN / AVOID verdict (propVerdict.js)
      verdict: r.verdict || null,
      verdictSide: r.verdictSide || null,
      verdictReason: r.verdictReason || null,
      nuke: !!r.nuke,
      maxeyRule: r.maxeyRule || null,
      // accuracy guards (teammate-out UNDER risk, 30%+ market gap, OVER bar)
      teammatesOut: r.teammatesOut || [],
      teammateOutRisk: !!r.teammateOutRisk,
      teammateOutReason: r.teammateOutReason || null,
      extremeEdgeWarning: !!r.extremeEdgeWarning,
      overGuard: !!r.overGuard,
      // UI decision labels (FAVORABLE only when lean is over + filters clear)
      decisionTag: labels.decisionTag,
      decisionSub: labels.decisionSub,
      matchupTag: labels.matchupTag,
      projEdge: labels.projEdge,
    });
    // past results vs today's line (from the card's recent game log)
    if (byKey[key].cardInfo && byKey[key].cardInfo.log) {
      const hr = hitRatesForLine(byKey[key].cardInfo.log, r.market, r.line);
      if (hr) byKey[key].props[byKey[key].props.length - 1].hitRates = hr;
    }
  }
  const cards = Object.values(byKey);
  for (const c of cards) {
    c.props = dedupeNbaPropRows(c.props);
    c.props.sort((a, b) => (b.edge || 0) - (a.edge || 0));
    c.topEdge = c.props.length ? (c.props[0].edge || 0) : 0;
    c.bets = c.props.filter((p) => p.isBet).length;
    c.teammateOutRisk = c.props.some((p) => p.teammateOutRisk);
    c.teammateOutReason = (c.props.find((p) => p.teammateOutRisk) || {}).teammateOutReason || null;
  }
  cards.sort((a, b) => b.topEdge - a.topEdge);
  return cards;
}

// PrizePicks, the roster index (standard codes: GSW/NOP/NYK/SAS/UTA/WAS) and the ESPN
// schedule (GS/NO/NY/SA/UTAH/WSH) disagree on a few team codes. Canonicalize every
// abbreviation before comparing so players on those teams aren't dropped.
function ppTeamToEspn(t) { return normalizeNbaTeam(t); }
function lastKey(nk) { const p = String(nk || '').trim().split(' '); return p[p.length - 1]; }

// Resolve a PP line to a roster entry: exact nameKey first, then a last-name (+team)
// fallback so name-form differences (Jr/Sr, initials, nicknames) don't drop players.
function resolveRoster(pl, rosterIndex) {
  if (!rosterIndex) return null;
  const exact = rosterIndex.byNameKey?.[pl.playerKey];
  if (exact) return exact;
  if (rosterIndex.byId) {
    const last = lastKey(pl.playerKey);
    if (last && last.length >= 3) {
      const cands = Object.values(rosterIndex.byId).filter((x) => lastKey(x.nameKey) === last);
      if (cands.length === 1) return cands[0];
      const t = ppTeamToEspn(pl.team);
      const tm = cands.filter((x) => t && sameNbaTeam(x.team, t));
      if (tm.length === 1) return tm[0];
    }
  }
  return null;
}

// PURE CORE — inject fetchers/data so this is testable offline.
export async function analyzeSlate(io) {
  const {
    date = todayISO(), season, props, schedule, rosterIndex, injuryIdx,
    bbrefAdv, bbrefTeams, fetchGameLog, shotZoneIndex = null,
    gradedHistory = null, seasonStart = null, isPlayoffs = false,
    confirmedStarters = null, injurySnapshot = null,
    openingLines = null, promotionDemotion = null,
    recentAbsences = null, nukeHistory = null,
    calibrationHistory = null,
  } = io;

  const snapshot = injurySnapshot || buildInjurySnapshot({
    date, injuryIdx, rosterIndex, schedule,
  });
  const byTeam = gamesByTeam(schedule);
  const calibration = buildCalibration(gradedHistory, CONFIGS.NBA); // LIVE-rate guardrail (v4 §3)
  const rollingHistory = calibrationHistory || gradedHistory || [];
  const marketCalibration = fitRollingMedianCalibration(rollingHistory, { beforeDate: date });
  const suspiciousThresholds = fitSuspiciousEdgeThresholds(rollingHistory, {
    beforeDate: date,
    fitted: marketCalibration,
  });
  const ppIndex = {};
  // One slot per player|market. The feed now carries alt-priced (demon/goblin) lines
  // alongside standard; last-write-wins let an alt overwrite the standard line, and
  // evaluateSlate then skipped it as isStandard===false. Standard always wins the slot.
  for (const l of props.lines) {
    const k = `${l.playerKey}|${l.market}`;
    const cur = ppIndex[k];
    if (!cur || (cur.isStandard === false && l.isStandard !== false)) ppIndex[k] = l;
  }

  // unique players that have at least one standard line
  const seen = new Set();
  const players = props.lines.filter((l) => { const k = l.playerKey; if (seen.has(k)) return false; seen.add(k); return true; });

  const merged = [];
  const unresolved = [];
  for (const pl of players) {
    const roster = resolveRoster(pl, rosterIndex);
    const teamEspn = normalizeNbaTeam(roster?.team || ppTeamToEspn(pl.team) || null);
    const game = teamEspn ? byTeam[teamEspn] || null : null;
    if (!game) {
      unresolved.push({ player: pl.player, team: pl.team, reason: roster ? 'team not on slate' : 'no roster match' });
      continue;
    }

    const gameLog = roster?.id ? await fetchGameLog(roster.id).catch(() => []) : [];
    const m = await mergePlayer(
      { player: pl.player, market: pl.market, line: pl.line, side: null },
      { rosterIndex, roster, bbrefAdv, bbrefTeams, injuryIdx, opponentAbbr: game.opponent, gameLog },
    );
    if (!m.resolved) { unresolved.push({ player: pl.player, team: pl.team, reason: 'merge unresolved' }); continue; }
    m.ppKey = pl.playerKey;  // original PrizePicks key — line lookups use this, not the roster name
    m._gameLogN = Array.isArray(gameLog) ? gameLog.length : null; // probe: early-season log depth
    m.regime = tagRegime(game, { date, seasonStart, isPlayoffs }, CONFIGS.NBA).regime; // v4 §1

    // minutes model -> attach projMinutes + cv + flags
    const adv = bbrefAdv?.get?.(pl.playerKey);
    const mm = projectMinutes({
      gameLog, gameDate: game.date, spread: game.spread,
      age: adv?.age ?? null,
      gsRatio: adv && adv.g ? (adv.gs || 0) / adv.g : null,
      teammatesOut: teammatesOutFor(teamEspn, rosterIndex, injuryIdx, snapshot),
      roleUncertain: m.flags?.roleUncertain,
      designation: (roster?.id && injuryIdx?.[roster.id]?.status) || null,
      usgPct: adv?.usgPct ?? null,
    }, 'NBA');

    m.gameId = game.gameId; m.date = date; m.tipoff = game.date || null; m.gameStatus = game.status || null;
    m.spread = game.spread ?? null;
    m.currentTeam = teamEspn || normalizeNbaTeam(m.currentTeam) || m.currentTeam || null;
    m.opponent = normalizeNbaTeam(game.opponent || m.opponent) || game.opponent || m.opponent || null;
    m.home = game.home || null;
    m.away = game.away || null;
    m.isHome = game.isHome;
    if (mm.ok) { m.projMinutes = mm.projMinutes; m.minutesCV = mm.cv; m.minutes = { flags: mm.flags }; }
    else m._minutesFail = mm.reason || mm.error || 'minutes ok:false'; // probe
    // Shadow-funnel rates only. Live minutes / projections stay on the model above.
    const shadowRates = ratesFromGameLog(gameLog);
    m.gameLog = gameLog;
    m.seasonMpg = shadowRates.mpg;
    m.seasonPpg = shadowRates.ppg;
    m.usgPct = adv?.usgPct ?? m.drivers?.usgPct ?? null;
    // Shadow role snapshot for the prop log. Logging only — minutes and verdicts stay unchanged.
    try {
      const confirmed = confirmedStarters && m.id != null ? confirmedStarters[String(m.id)] : undefined;
      m.rolePregame = pregameRoleSnapshot({
        gameLog,
        tipoff: game.date || null,
        slateDate: date,
        gs: adv?.gs ?? null,
        g: adv?.g ?? null,
        seasonMpg: m.seasonMpg,
        projMinutes: m.projMinutes ?? null,
        confirmedStarter: confirmed === true || confirmed === false ? confirmed : null,
        confirmedSource: confirmed === true || confirmed === false ? 'espn_lineup' : null,
      });
    } catch (_) { m.rolePregame = null; }

    // --- opponent-defense adjustment on the shot profile (modest, capped) ---
    if (m.matchup && m.shotProfile) {
      m.shotProfile = adjustProfile(m.shotProfile, m.matchup, CONFIGS.NBA);
      m.oppAdj = m.shotProfile._oppAdj;
    }

    // --- recent-form panel (L5/L10 effectiveness from the game log) -> player card ---
    m.recentForm = recentForm(gameLog);

    // --- display-only card stats (game log, splits, rest, injury, game context) ---
    try {
      m.cardInfo = buildPlayerCardInfo(m, gameLog, game, mm.ok ? mm : null, {
        injury: (roster?.id && injuryIdx?.[roster.id]) || null,
        teammatesOut: teammatesOutNames(teamEspn, rosterIndex, injuryIdx, roster?.id, snapshot),
        drivers: m.drivers || null,
        scheduleTotal: game.total ?? null,
      });
    } catch (_) { m.cardInfo = null; }

    // --- shot-type archetype (bbref rates, sharpened by shot-zone if cached) -> player card ---
    const szEntry = (shotZoneIndex && roster?.id) ? shotZoneIndex.byPlayer?.[String(roster.id)] || null : null;
    const szProfile = szEntry
      ? ((szEntry.l10 && !szEntry.l10.insufficient) ? szEntry.l10 : (szEntry.season || szEntry.l10 || szEntry))
      : null;
    m.archetype = assignArchetype(
      { fg3aRate: adv?.fg3aRate, ftr: adv?.ftr, usgPct: adv?.usgPct, astPct: adv?.astPct, trbPct: adv?.trbPct, pos: m.pos },
      szProfile,
    );
    // --- shot-zone read vs opponent defense (shadow) -> verdict + card ---
    if (shotZoneIndex) {
      const allowed = getByNbaTeam(shotZoneIndex.teamAllowed, game.opponent);
      m.shotZone = { profile: szProfile, openZone: (szProfile && allowed) ? openZoneRead(szProfile, allowed) : null };
    }

    merged.push(m);
  }

  // Shadow minutes model. Live projMinutes, projections, and verdicts stay on
  // the existing minutes model above. This only attaches a logged distribution.
  try {
    attachShadowMinutesToSlate(merged, {
      snapshot,
      confirmedStarters,
      rosterIndex,
      capturedAt: snapshot && snapshot.capturedAt ? snapshot.capturedAt : new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[nba shadow-minutes] attach failed; live board unchanged:', (e && e.message) || e);
  }

  // Shadow per-minute production. Live projections and verdicts stay unchanged.
  try {
    attachShadowPerMinuteToSlate(merged, {
      snapshot,
      rosterIndex,
      capturedAt: snapshot && snapshot.capturedAt ? snapshot.capturedAt : new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[nba shadow-per-minute] attach failed; live board unchanged:', (e && e.message) || e);
  }

  // Shadow absence redistribution. Live projections and verdicts stay unchanged.
  try {
    const absenceLogs = await collectAbsenceLogs({
      merged, snapshot, rosterIndex, fetchGameLog,
    });
    attachAbsenceRedistributionToSlate(merged, {
      snapshot,
      rosterIndex,
      logsById: absenceLogs,
      capturedAt: snapshot && snapshot.capturedAt ? snapshot.capturedAt : new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[nba absence-redistribution] attach failed; live board unchanged:', (e && e.message) || e);
  }

  // Shadow usage-funnel read, computed after live minutes and before verdicts.
  // Attached only after TAKE / LEAN / AVOID so it cannot change a verdict.
  const funnelById = {};
  const funnelTeams = [...new Set(merged.map((m) => normalizeNbaTeam(m.currentTeam)).filter(Boolean))];
  for (const team of funnelTeams) {
    const teamCtx = buildNbaFunnelTeam({
      teamAbbr: team, rosterIndex, injuryIdx, bbrefAdv, slatePlayers: merged,
    });
    for (const m of merged) {
      if (!m.id || !sameNbaTeam(m.currentTeam, team)) continue;
      funnelById[String(m.id)] = detectNbaUsageFunnel(m, teamCtx);
    }
  }

  // Evaluate the whole slate ONCE; the board shows all players, logging uses the bets.
  const evalTrace = {};
  const allRows = evaluateSlate(merged, ppIndex, { league: 'NBA', trace: evalTrace });

  // Backfill card projection fields from engine distribution when missing.
  // This is what drives "proj" on the board — without mean/floor/ceiling the UI shows "proj –".
  for (const r of allRows) {
    const dist = r._v?.distribution || r.distribution || null;
    if (r.projection == null && dist?.mean != null) r.projection = dist.mean;
    if (r.floor == null && dist?.floor != null) r.floor = dist.floor;
    if (r.ceiling == null && dist?.ceiling != null) r.ceiling = dist.ceiling;
    if (r.cashRate == null && r.prob != null) r.cashRate = r.prob;
    if (r.proj == null && r.projection != null) r.proj = r.projection;
    // fallback: if engine never produced a distribution, surface projMinutes-based placeholder as null (UI stays honest)
  }

  const slatePlayers = toCandidates(allRows, { date });                 // full informational slate
  const ranked = allRows.filter((r) => r.isBet).sort((a, b) => b.edge - a.edge);
  const candidates = toCandidates(ranked, { date });                    // LEAN+ bets (logged)

  // Key Reads (broader version)
  const keyReads = buildKeyReads(allRows, { maxItems: 12 });

  // attach archetype + shot-zone read onto the output rows by player id (so the card
  // has them even though toCandidates doesn't know about them)
  const metaById = {};
  for (const m of merged) if (m.id) {
    const tm = teammatesOutNames(m.currentTeam, rosterIndex, injuryIdx, m.id, snapshot);
    metaById[String(m.id)] = {
      teammatesOut: tm, pos: m.pos || null, archetype: m.archetype, shotZone: m.shotZone || null,
      recentForm: m.recentForm || null, oppAdj: m.oppAdj || null, matchup: m.matchup || null,
      regime: m.regime || null, cardInfo: m.cardInfo || null,
      // Player context the prop log stores; already computed above, not used to retune verdicts.
      injuryStatus: m.injuryStatus || (m.availability && m.availability.status) || null,
      injuryAvailable: m.availability && typeof m.availability.available === 'boolean' ? m.availability.available : null,
      minutesFlags: (m.minutes && m.minutes.flags) || null,
      projMinutes: m.projMinutes ?? null,
      drivers: m.drivers || null,
      roleUncertain: !!(m.flags && m.flags.roleUncertain),
      rolePregame: m.rolePregame || null,
      minutesShadow: m.minutesShadow || null,
      perMinuteShadow: m.perMinuteShadow || null,
      absenceShadow: m.absenceShadow || null,
      spread: m.spread ?? null,
      team: normalizeNbaTeam(m.currentTeam) || m.currentTeam || null,
      home: m.home || null,
      away: m.away || null,
      isHome: m.isHome,
      usgPct: m.usgPct ?? (m.drivers && m.drivers.usgPct) ?? null,
      seasonMpg: m.seasonMpg ?? null,
    };
  }
  const attach = (arr) => (arr || []).map((c) => {
    const meta = c.playerId != null ? metaById[String(c.playerId)] : null;
    const regime = meta ? meta.regime : (c.regime || null);
    const engineIsBet = c.isBet != null ? c.isBet : (c.tier && c.tier !== 'PASS' && c.lean && c.lean !== 'pass');
    // LIVE-rate gate + base-rate demotion (WNBA 2026): badge from live cohort rate,
    // auto-PASS when tool rate is below market base rate or below 2-pick breakeven.
    // Always run gradeTier so research props get baseRate/lift context.
    const cg = gradeTier({ market: c.market, side: c.side, regime }, calibration, CONFIGS.NBA);
    const displayTier = engineIsBet ? cg.tier : (cg.demoted ? 'PASS' : (c.tier || 'PASS'));
    const base = meta ? {
      ...c, teammatesOut: meta.teammatesOut, pos: meta.pos, archetype: meta.archetype, shotZone: meta.shotZone,
      recentForm: meta.recentForm, oppAdj: meta.oppAdj, matchup: meta.matchup, cardInfo: meta.cardInfo,
      team: normalizeNbaTeam(c.team || meta.team) || c.team || meta.team || null,
      opponent: normalizeNbaTeam(c.opponent) || c.opponent || null,
      home: c.home || meta.home || null,
      away: c.away || meta.away || null,
      isHome: c.isHome != null ? c.isHome : (meta.isHome != null ? meta.isHome : null),
      usgPct: c.usgPct ?? meta.usgPct ?? null,
      seasonMpg: c.seasonMpg ?? meta.seasonMpg ?? null,
      injuryStatus: c.injuryStatus || meta.injuryStatus || null,
      injuryAvailable: c.injuryAvailable != null ? !!c.injuryAvailable : (meta.injuryAvailable != null ? !!meta.injuryAvailable : null),
      minutesFlags: c.minutesFlags || meta.minutesFlags || null,
      projMinutes: c.projMinutes ?? meta.projMinutes ?? null,
      drivers: c.drivers || meta.drivers || null,
      roleUncertain: c.roleUncertain != null ? !!c.roleUncertain : !!meta.roleUncertain,
      rolePregame: c.rolePregame || meta.rolePregame || null,
      minutesShadow: c.minutesShadow || meta.minutesShadow || null,
      perMinuteShadow: c.perMinuteShadow || meta.perMinuteShadow || null,
      absenceShadow: c.absenceShadow || meta.absenceShadow || null,
      spread: c.spread ?? meta.spread ?? null,
    } : canonicalizeNbaMatchup({ ...c });
    return {
      ...base,
      regime,
      engineTier: c.tier,
      tier: displayTier,
      calibration: cg,
      baseRate: cg.baseRate != null ? cg.baseRate : null,
      lift: cg.lift != null ? cg.lift : null,
      isBet: !!engineIsBet && !cg.demoted,
      // Explicit projection surface for playerCards / board
      projection: c.projection ?? c.proj ?? base.projection ?? null,
      floor: c.floor ?? base.floor ?? null,
      ceiling: c.ceiling ?? base.ceiling ?? null,
      cashRate: c.cashRate ?? c.prob ?? base.cashRate ?? null,
      proj: c.proj ?? c.projection ?? base.proj ?? null,
    };
  });

  // diagnostics: make an empty slate self-explanatory (which stage is empty?)
  const playersWithProps = new Set(allRows.map((r) => String(r.playerId || r.player))).size;

  // PROBE — splits "line lookup missed" from "engine returned ok:false"
  const linesByKey = {};
  for (const l of props.lines) (linesByKey[l.playerKey] ||= []).push(l.market);
  const tally = (arr) => arr.reduce((o, k) => { o[k] = (o[k] || 0) + 1; return o; }, {});
  const probe = {
    ppMarkets: [...new Set(props.lines.map((l) => l.market))],
    mergedWithLines: merged.filter((m) => linesByKey[m.ppKey]).length,
    minutesOk: merged.filter((m) => m.projMinutes != null).length,
    minutesFail: tally(merged.filter((m) => m._minutesFail).map((m) => String(m._minutesFail))),
    gameLogDepth: tally(merged.map((m) => String(m._gameLogN))),
    withShotProfile: merged.filter((m) => !!m.shotProfile).length,
    evalSkips: evalTrace,
    lineStandardness: tally(props.lines.map((l) => String(l.isStandard))),
    sample: merged.slice(0, 3).map((m) => ({
      ppKey: m.ppKey, id: m.id ?? null, markets: linesByKey[m.ppKey] || [],
      projMinutes: m.projMinutes ?? null, gameLogN: m._gameLogN,
      minutesFail: m._minutesFail || null, keys: Object.keys(m),
    })),
    rowsWithProjection: allRows.filter((r) => r.projection != null).length,
    rowsMissingProjection: allRows.filter((r) => r.projection == null).length,
    sampleRow: allRows[0] ? {
      player: allRows[0].player, market: allRows[0].market, line: allRows[0].line,
      projection: allRows[0].projection, floor: allRows[0].floor, ceiling: allRows[0].ceiling,
      has_v: !!allRows[0]._v, distMean: allRows[0]._v?.distribution?.mean ?? null,
      lean: allRows[0].lean, side: allRows[0].side, schemeScore: allRows[0].schemeScore,
    } : null,
  };
  const diagnostics = {
    scheduleGames: schedule.length,
    ppStandardLines: props.lines.length,
    playersWithLine: players.length,
    calibration: {
      gradedRows: calibration.n,
      cohorts: Object.keys(calibration.cohorts).length,
      posture: calibration.baseRateSummary ? calibration.baseRateSummary.posture : 'shadow',
      market: {
        version: marketCalibration.version,
        fittedThrough: marketCalibration.fittedThrough,
        trainN: marketCalibration.trainN,
        markets: marketCalibration.markets,
      },
    },
    merged: merged.length,
    evaluatedRows: allRows.length,
    playersWithProps,
    bets: candidates.length,
    pp: props._debug || null,
    unresolved: unresolved.slice(0, 40),
    probe,
  };
  const ppDbg = props._debug || {};
  let reason = null;
  if (candidates.length === 0) {
    if (!schedule.length) {
      reason = 'No games scheduled for this date (or the ESPN fetch failed — confirm espnClient UA is curl/8.5.0).';
    } else if (!props.lines.length) {
      if (!ppDbg.rawProjections) reason = `${schedule.length} game(s) scheduled, but the PrizePicks feed returned 0 projections — check PP_NBA_LEAGUE_ID (used ${ppDbg.leagueId}) and the partner base/key.`;
      else reason = `PrizePicks returned ${ppDbg.rawProjections} projections but 0 parsed as standard bettable lines — likely a stat_type/odds_type mapping mismatch. odds seen: [${(ppDbg.oddsTypesSeen||[]).join(', ')}]; unmapped stat_types: [${(ppDbg.unmappedStatTypes||[]).join(', ')}].`;
    } else if (!merged.length) {
      reason = `${props.lines.length} line(s) posted (${ppDbg.linesWithPlayer||0} with a player name), but none matched a rostered player on this slate — roster/name-match. Check buildRosterIndex + nameKey.`;
    } else if (allRows.length === 0) {
      reason = `${merged.length} player(s) merged, but 0 props evaluated — line lookup or engine returned ok:false (missing rates/profile). Check ppKey match and points/rebounds engines.`;
    } else {
      reason = `${merged.length} player(s) merged, ${playersWithProps} with props, ${allRows.length} prop rows — none cleared the LEAN edge threshold (all PASS). Full slate is still returned for research.`;
    }
  }

  const guard = (arr) => (arr || []).map((c) => applyAccuracyGuards(c, { teammatesOut: c.teammatesOut || [], pos: c.pos }));
  const candOutLive = attachNbaUsageFunnel(withVerdicts(guard(attach(candidates))), funnelById);
  const slateOutLive = attachNbaUsageFunnel(withVerdicts(guard(attach(slatePlayers))), funnelById);
  // Variants (a)(b)(c)(d) are scored from the uncalibrated baseline and logged
  // beside the live read. The live board then applies rolling median calibration.
  let candOut = candOutLive;
  let slateOut = slateOutLive;
  try {
    slateOut = buildVariantReads({
      baselineRows: slateOutLive,
      merged,
      ppIndex,
      snapshot,
      funnelById,
      metaById,
      calibration,
      date,
      marketCfg: marketCalibration,
    }).map((r) => {
      const shadow = compactMinutesShadow(r.minutesShadow, { market: r.market });
      const perMinute = compactPerMinuteShadow(r.perMinuteShadow, { market: r.market, line: r.line });
      const absence = compactAbsenceRedistribution(r.absenceShadow, { market: r.market, line: r.line });
      const tags = [...(r.shadowTags || [])];
      if (shadow && !tags.includes('minutes_shadow')) tags.push('minutes_shadow');
      if (perMinute && !tags.includes('per_minute_shadow')) tags.push('per_minute_shadow');
      if (absence && !tags.includes(ABSENCE_SHADOW_TAG)) tags.push(ABSENCE_SHADOW_TAG);
      return {
        ...r,
        minutesShadow: r.minutesShadow || null,
        perMinuteShadow: r.perMinuteShadow || null,
        absenceShadow: r.absenceShadow || null,
        shadowMinutes: shadow,
        shadowPerMinute: perMinute,
        shadowAbsence: absence,
        shadowStatProjection: shadow && shadow.projection != null ? shadow.projection : null,
        shadowTags: tags,
        variants: { ...(r.variants || {}), minutes: shadow, perMinute, absenceRedistribution: absence },
        injurySnapshotId: snapshot.id,
        injurySnapshotAt: snapshot.capturedAt,
      };
    });
    const variantByKey = {};
    for (const r of slateOut) variantByKey[`${r.playerId}|${r.market}|${r.side}|${r.line}`] = r;
    candOut = candOutLive.map((c) => {
      const hit = variantByKey[`${c.playerId}|${c.market}|${c.side}|${c.line}`];
      return hit ? { ...c, variants: hit.variants, liveVariant: LIVE_VARIANT, shadowTags: hit.shadowTags, minutesShadow: hit.minutesShadow || c.minutesShadow || null, perMinuteShadow: hit.perMinuteShadow || c.perMinuteShadow || null, absenceShadow: hit.absenceShadow || c.absenceShadow || null, shadowMinutes: hit.shadowMinutes || null, shadowPerMinute: hit.shadowPerMinute || null, shadowAbsence: hit.shadowAbsence || null, shadowStatProjection: hit.shadowStatProjection ?? null, injurySnapshotId: snapshot.id, injurySnapshotAt: snapshot.capturedAt } : c;
    });
  } catch (e) {
    console.warn('[nba variants] scoring failed; live board unchanged:', (e && e.message) || e);
    slateOut = slateOutLive.map((r) => {
      const shadow = compactMinutesShadow(r.minutesShadow, { market: r.market });
      const perMinute = compactPerMinuteShadow(r.perMinuteShadow, { market: r.market, line: r.line });
      const absence = compactAbsenceRedistribution(r.absenceShadow, { market: r.market, line: r.line });
      const tags = [...(r.shadowTags || [])];
      if (shadow && !tags.includes('minutes_shadow')) tags.push('minutes_shadow');
      if (perMinute && !tags.includes('per_minute_shadow')) tags.push('per_minute_shadow');
      if (absence && !tags.includes(ABSENCE_SHADOW_TAG)) tags.push(ABSENCE_SHADOW_TAG);
      return {
        ...r,
        liveVariant: LIVE_VARIANT,
        minutesShadow: r.minutesShadow || null,
        perMinuteShadow: r.perMinuteShadow || null,
        absenceShadow: r.absenceShadow || null,
        shadowMinutes: shadow,
        shadowPerMinute: perMinute,
        shadowAbsence: absence,
        shadowStatProjection: shadow && shadow.projection != null ? shadow.projection : null,
        shadowTags: tags,
        variants: { minutes: shadow, perMinute, absenceRedistribution: absence },
        injurySnapshotId: snapshot.id,
        injurySnapshotAt: snapshot.capturedAt,
      };
    });
  }
  const regradeCalibrated = (rows) => attachNbaUsageFunnel(withVerdicts(guard((rows || []).map((c) => {
    const meta = c.playerId != null ? metaById[String(c.playerId)] : null;
    const cg = gradeTier({ market: c.market, side: c.side, regime: meta ? meta.regime : c.regime }, calibration, CONFIGS.NBA);
    return {
      ...c,
      calibration: cg,
      isBet: !!c.isBet && !cg.demoted,
    };
  }))), funnelById);
  if (NBA_LIVE_MARKET_CALIBRATION) {
    slateOut = regradeCalibrated(applyLiveMarketCalibration(slateOut, marketCalibration));
    candOut = regradeCalibrated(applyLiveMarketCalibration(candOut, marketCalibration));
  } else {
    slateOut = stampShadowMarketCalibration(slateOut, marketCalibration);
    candOut = stampShadowMarketCalibration(candOut, marketCalibration);
  }
  const promotionOpts = {
    snapshot,
    openingLines: openingLines || {},
    demotion: promotionDemotion || { demoted: {} },
  };
  slateOut = applyFunnelPromotions(slateOut, promotionOpts);
  candOut = applyFunnelPromotions(candOut, promotionOpts);
  // Funnel TAKE promotions copy the uncalibrated variant-(b) projection.
  // Re-apply the live median factor so promoted rows stay on the calibrated board.
  const recalibratePromoted = (rows) => (rows || []).map((r) => {
    if (!r || !r.promotionReason) return r;
    const raw = r.projection;
    const [cal] = applyLiveMarketCalibration([{
      ...r,
      projection: raw,
      proj: raw,
      uncalibratedProjection: raw,
    }], marketCalibration);
    if (cal.side !== 'under') {
      return {
        ...r,
        verdict: r.promotedFrom || 'AVOID',
        isBet: false,
        promotionReason: null,
        verdictReason: 'Usage-funnel under did not survive market calibration',
      };
    }
    return { ...r, ...cal, verdict: 'TAKE', verdictSide: 'under', isBet: true, promotionReason: r.promotionReason, verdictReason: r.verdictReason };
  });
  if (NBA_LIVE_MARKET_CALIBRATION) {
    slateOut = recalibratePromoted(slateOut);
    candOut = recalibratePromoted(candOut);
  }
  const maxeyTeams = buildMaxeyTeams({
    rosterIndex,
    snapshot,
    bbrefAdv,
    slatePlayers: merged,
    recentAbsences: recentAbsences || { ids: new Set(), names: new Set() },
  });
  slateOut = applyMaxeyRule(slateOut, maxeyTeams);
  candOut = applyMaxeyRule(candOut, maxeyTeams);
  const nukeSegments = buildNukeSegments(nukeHistory || gradedHistory || []);
  const nukeOpts = { segments: nukeSegments, teamsByAbbr: maxeyTeams, openingLines: openingLines || {} };
  slateOut = applyNukeTier(slateOut, nukeOpts);
  candOut = applyNukeTier(candOut, nukeOpts);
  // Suspicious-edge depends on calibrated disagreement and used to demote
  // TAKE/NUKE. While live calibration is held off, log the flag only.
  const suspiciousOpts = { demote: NBA_LIVE_MARKET_CALIBRATION };
  slateOut = attachAvoidBoardShadowTagsToRows(applySuspiciousEdgeCheckToRows(slateOut, suspiciousThresholds, suspiciousOpts));
  candOut = attachAvoidBoardShadowTagsToRows(applySuspiciousEdgeCheckToRows(candOut, suspiciousThresholds, suspiciousOpts));
  // Last live gate: unresolved starter / top-usage scratches cannot stay TAKE,
  // including after a funnel promotion or a NUKE stamp. Rescans re-run this
  // path, so a prop cannot flip back to TAKE while the status is still open.
  slateOut = applyScratchRiskCap(slateOut, maxeyTeams, snapshot);
  candOut = applyScratchRiskCap(candOut, maxeyTeams, snapshot);
  const verdictBoard = buildVerdictBoard(slateOut);
  // One best market per player on the ranked board lists (playerCards keep every market).
  for (const k of ['nuke', 'take', 'lean']) {
    if (verdictBoard[k]) verdictBoard[k] = dedupeBestPerPlayer(verdictBoard[k]);
  }
  verdictBoard.counts = {
    NUKE: (verdictBoard.nuke || []).length,
    TAKE: verdictBoard.take.length,
    LEAN: verdictBoard.lean.length,
    AVOID: verdictBoard.avoid.length,
  };
  const bestBets = dedupeBestPerPlayer(candOut.filter((c) => c.isBet));
  const playerCards = buildPlayerCards(slateOut);
  // cardInfo lives on playerCards only — drop the per-row copies (~3x duplication)
  for (const r of slateOut) delete r.cardInfo;
  for (const r of candOut) delete r.cardInfo;
  const games = (schedule || []).map((g) => ({
    gameId: g.eventId != null ? String(g.eventId) : null,
    date: g.date || null,
    status: g.status || null,
    home: normalizeNbaTeam(g.home && g.home.abbr) || (g.home && g.home.abbr) || null,
    away: normalizeNbaTeam(g.away && g.away.abbr) || (g.away && g.away.abbr) || null,
  }));
  return {
    date,
    count: candidates.length,
    candidates: candOut,
    players: slateOut,
    playerCards,
    games,
    keyReads,
    verdictBoard,
    gameTotals: projectSlateTotals(schedule, { bbrefTeams, injuryIdx, rosterIndex, bbrefAdv }, CONFIGS.NBA),
    ranked,
    bestBets,
    mergedCount: merged.length,
    diagnostics,
    reason,
    // Base-rate cohort report (WNBA 2026 carry-forward) — board can render this panel
    baseRateSummary: calibration.baseRateSummary || null,
    baseRates: calibration.baseRates || null,
    lifts: calibration.lifts || null,
    injurySnapshot: snapshotStamp(snapshot),
    liveVariant: LIVE_VARIANT,
    marketCalibrationVersion: MARKET_CALIBRATION_VERSION,
    liveMarketCalibration: NBA_LIVE_MARKET_CALIBRATION,
    marketCalibration,
    suspiciousEdgeThresholds: suspiciousThresholds,
    promotionDemotion: promotionDemotion || { demoted: {} },
  };
}

// Vercel handler
export default async function handler(req, res) {
  // Paywall: Member+ get the full board; free visitors get the top picks only.
  const gate = await paywall(req, res, 'nba.board', {
    teaser: (b) => ({ picks: nbaPlaysFromAnalysis(b).plays, total: (b.candidates || []).filter((c) => c && c.isBet && String(c.verdict || c.action || '').trim().toUpperCase() !== 'AVOID').length }),
  });
  if (gate.done) return;
  try {
    const date = (req.query?.date) || todayISO();
    const season = Number(req.query?.season || process.env.NBA_SEASON || 2026); // bbref rate season (prior until new-season games accrue)
    const rosterSeason = Number(process.env.NBA_ROSTER_SEASON || 2027);

    // Cached profiles written nightly by api/cron/nba-profiles.js keep the ~540-call roster
    // build + the bbref team fetch OFF the hot path (the inline build was timing out and
    // dropping most of the slate). Fall back to inline only on a cache miss.
    const [cachedRoster, cachedTeams] = await Promise.all([
      readProfile('roster', rosterSeason).catch(() => null),
      readProfile('teams', season).catch(() => null),
    ]);
    const [schedule, props, advPack, teamPackInline, rosterInline, injuryIdx] = await Promise.all([
      espn.fetchSchedule(yyyymmdd(date)),
      fetchNbaProps(),
      fetchPlayerAdvanced(season),
      cachedTeams ? Promise.resolve(null) : fetchTeamContext(season),
      cachedRoster ? Promise.resolve(null) : buildRosterIndex(rosterSeason),
      espn.injuryIndex(),
    ]);
    const rosterIndex = cachedRoster
      ? { season: cachedRoster.season, byNameKey: cachedRoster.byNameKey, byId: cachedRoster.byId }
      : rosterInline;
    const bbrefTeams = cachedTeams ? cachedTeams.teams : (teamPackInline && teamPackInline.teams);
    const profileSource = { roster: cachedRoster ? 'cache' : 'inline', teams: cachedTeams ? 'cache' : 'inline' };

    // shot-zone cache is written by a cron (buildShotZoneIndex over recent summaries);
    // read it here when available. Null is fine — archetype falls back to bbref rates
    // and the shot-zone verdict reads stay dormant until the cache exists.
    const shotZoneIndex = null; // TODO: load from Supabase/KV (cron output)
    // graded history powers the self-calibration guardrail (v4). Frontend POSTs its graded
    // nbaPropHistory rows; absent it, tiers stay PROVISIONAL (nothing promoted on no data).
    // calibration feed: the server-side log is authoritative once it has graded rows; the
    // frontend's manual-upload POST is the fallback before the grader has run (additive, not a
    // replacement — your manual path still works).
    const postGraded = (req.body && req.body.gradedHistory) || [];
    const serverGraded = await readGradedHistory({}).catch(() => []);
    const gradedHistory = serverGraded.length ? serverGraded : (postGraded.length ? postGraded : null);
    const calibrationHistory = await readProjectionCalibrationHistory({ beforeDate: date }).catch(() => []);
    const seasonStart = process.env.NBA_SEASON_START || null;

    // Confirmed lineups are optional. ESPN leaves every starter flag false until
    // five starters are posted; a failed fetch leaves confirmed role unknown.
    let confirmedStarters = {};
    try { confirmedStarters = await fetchConfirmedStarters(schedule); }
    catch (e) { console.warn('[nba role-log] confirmed lineup fetch failed:', (e && e.message) || e); }

    const injurySnapshot = buildInjurySnapshot({
      date, injuryIdx, rosterIndex, schedule,
    });
    try {
      const saved = await persistInjurySnapshot(injurySnapshot);
      if (!saved.ok && saved.skipped !== 'not_configured') {
        console.warn('[nba injury-snapshot] persist skipped:', saved.body || saved.error || saved.status);
      }
    } catch (e) {
      console.warn('[nba injury-snapshot] persist skipped:', (e && e.message) || e);
    }

    const [openingLines, promotionHistory, recentAbsences, nukeHistory] = await Promise.all([
      readOpeningLines(date).catch(() => ({})),
      readPromotionHistory({}).catch(() => []),
      readRecentAbsences(date).catch(() => ({ ids: new Set(), names: new Set() })),
      readNukeHistory({ beforeDate: date }).catch(() => []),
    ]);
    const promotionDemotion = evaluateDemotion(promotionHistory);

    const out = await analyzeSlate({
      date, season, props, schedule, rosterIndex, injuryIdx,
      bbrefAdv: advPack.byKey, bbrefTeams,
      fetchGameLog: espn.fetchPlayerGameLog,
      shotZoneIndex, gradedHistory, seasonStart, confirmedStarters,
      injurySnapshot, openingLines, promotionDemotion, recentAbsences, nukeHistory,
      calibrationHistory,
    });

    // first-capture: log the full analyzed slate (TAKE / LEAN / AVOID) so the nightly
    // grader can settle every verdict. Calibration still reads TAKE + legacy bet rows
    // only. Await the write so a serverless freeze after the response cannot drop it.
    // Logging still never fails the board: a write error is warned and the analysis returns.
    try {
      const picks = slateLogPicks(out.players || [], date);
      if (picks.length) {
        const logged = await logPicks(picks, { schedule });
        console.log('[nba prop-log] wrote', logged, 'rows for', date);
      }
    } catch (e) {
      const detail = (e && e.cause && (e.cause.code || e.cause.message))
        ? `${(e && e.message) || e} (${e.cause.code || e.cause.message})`
        : ((e && e.message) || e);
      console.warn('[nba prop-log] write failed:', detail);
    }

    res.status(200).json({ ...out, profileSource, calibrationFeed: serverGraded.length ? 'server-log' : (postGraded.length ? 'manual-upload' : 'none') });
  } catch (e) {
    const msg = String(e && e.message || e);
    const stack = e && e.stack ? String(e.stack).split('\n').slice(0, 8) : [];
    console.error('[nba/analyze] 500', msg, stack);
    try {
      // Stack traces stay in the server log; only our own cron sees them in the body.
      res.status(500).json(req.__lyridInternal ? { error: msg, stack } : { error: 'NBA analysis failed. Try again shortly.' });
    } catch (_) {
      // last resort if headers already sent
    }
  }
}
