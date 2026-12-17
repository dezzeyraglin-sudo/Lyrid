// api/nfl/slate.js  — Lyrid NFL slate endpoint (Vercel serverless, Node 20 ESM)
// GET /api/nfl/slate?date=YYYY-MM-DD
//
// v4 — RUNS THE REAL ENGINE. Instead of a thin inline path, this builds a full
// ctx for each prop and calls analyzeProp() (nflAnalyze.js), which runs EVERY
// feature module — volume security, game-script risk, scheme matchup, suppression,
// per-position coverage, environment, efficiency leakage, pressure dynamics,
// player-vs-opp, injury impact, comp kNN, classifier, prop routing (the blitz ×
// checkdown override), narrative + probable coverage, and the QB outlook — and
// assembles the card. The endpoint's only job is to gather inputs and shape ctx.
//
// Why this resolves the "volume scale" question: volumeSecurity() computes the
// 0-1 floor the classifier's filter wants from trailing GAME rows, while the
// feature-vector's z-score volume_floor stays purely a kNN distance feature. Two
// different numbers, each correct in its place — no logistic reconciliation needed.
//
// ROBUSTNESS: the engine module graph is imported DYNAMICALLY inside the handler
// and wrapped in try/catch. If any lib module is missing from the deploy bundle,
// or nflEnvironment can't read data/nfl/stadiums.json, we degrade to LINES mode
// (PP lines, no tiers) instead of a 500. (This is the failure that bit us before.)
//
// Degrades honestly everywhere: no Supabase -> LINES; no ESPN -> no odds/opponent/
// availability enrichment (those modules just return neutral); any single table
// empty -> that module is skipped and reported in `missing` / dataCompleteness.

import { paywall } from '../_lib/paywall.js';
import { nflPlaysFromSlate } from '../_lib/digest/serverDigest.js';
import {
  parsePrizePicks, normalizeLines, getUnmappedStats, clearUnmappedStats,
  getAltLinesDropped, clearAltLinesDropped,
} from '../../lib/nfl/nflLineAdapters.js';

// Engine revision stamped on every pick so graded history never mixes projections from different
// engine versions. Bump this whenever projection math changes.
//   r2026.10.08  — removed the asymmetric pass-game recalibration (receiving/passing medians change).
//   r2026.10.08b — removed the coverage-quality adjustment (receiving, rush+rec) and limited the
//                  defense-archetype shave to rushing. Receiving/passing medians are now the raw comp median.
const ENGINE_REV = 'r2026.10.08b';
// Rule promotion. true = force on, false = force off, 'auto' = on only while it passes the frozen
// promotion test on the shared graded record in Supabase (re-checked every 10 minutes).
const PROMOTED_RULES = { matchup_read: 'auto' };
let PROMO_LIVE = { matchup_read: false, status: null, at: 0 };

const PP_URL = 'https://partner-api.prizepicks.com/projections?league_id=9&per_page=1000';
const PROP_LABEL = {
  passing_yards: 'Passing Yards', rushing_yards: 'Rushing Yards',
  receiving_yards: 'Receiving Yards', rush_rec_yards: 'Rush + Rec Yards',
  pass_rush_yards: 'Pass + Rush Yards',
};
const FAM_TO_POS = { passing_yards: 'QB', rushing_yards: 'RB', receiving_yards: 'WR', pass_rush_yards: 'QBC', rush_rec_yards: 'RBC' };  // QBC/RBC = combo pools
// ESPN scoreboard uses a few abbreviations the aggregate tables don't. Normalize.
const ESPN_ABBR = { WSH: 'WAS', JAC: 'JAX', LA: 'LAR', OAK: 'LV', SD: 'LAC', STL: 'LAR' };
const fixAbbr = a => (a ? (ESPN_ABBR[a] || a) : a);

function pendingVerdict(line, pick, reason) {
  return {
    pick: pick || 'higher', line, tier_candidate: 'none',
    filters: { softLine: false, volumeSecure: false, scriptClear: false },
    pOver: null, pOverAdjusted: null, edge: null, reasons: [],
    blocked: [reason || 'analysis pending — slate data still loading'],
    provisional: true,
  };
}

export default async function handler(req, res) {
  const date = (req.query && req.query.date) || new Date().toISOString().slice(0, 10);
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
  // Paywall (also switches caching to private/no-store so the CDN never hands a
  // paid board to a free visitor).
  const gate = await paywall(req, res, 'nfl.board', {
    teaser: (b) => ({ picks: nflPlaysFromSlate(b).plays, total: Array.isArray(b.picks) ? b.picks.length : null }),
  });
  if (gate.done) return;

  // 1) PrizePicks NFL projections (best-effort)
  let ppJson = null;
  try {
    const r = await fetch(PP_URL, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (Lyrid analytics)' } });
    if (r.ok) ppJson = await r.json();
  } catch (_) {}
  if (!ppJson) {
    return res.status(200).json({ source: 'unavailable', date, picks: [],
      note: 'PrizePicks lines could not be fetched (rate-limited or offline). Use the manual tracker, or retry.' });
  }

  // 2) normalize + filter to the requested ET date
  clearUnmappedStats();
  clearAltLinesDropped();
  let lines = normalizeLines(parsePrizePicks(ppJson));
  lines = lines.map(l => {
    const st = l._start_time || l.start_time || null;
    let etDate = l.game_date;
    try {
      if (l.raw_start || st) {
        const d = new Date(l.raw_start || st);
        if (!isNaN(d)) etDate = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
      }
    } catch (_) {}
    return { ...l, game_date: etDate };
  });
  const datesSeen = Array.from(new Set(lines.map(l => l.game_date).filter(Boolean))).sort();
  if (date) lines = lines.filter(l => !l.game_date || l.game_date === date);
  if (!lines.length) {
    return res.status(200).json({ source: 'prizepicks', date, picks: [],
      note: 'No PrizePicks yardage lines for this date yet.',
      diagnostics: { unmappedStatTypes: getUnmappedStats(), datesSeen: datesSeen.slice(0, 12) } });
  }

  // 2b) LINE-HISTORY CAPTURE (best-effort) — bank every distinct line we see so a real
  // archive builds going forward (no free historical prop-line source exists). One row per
  // distinct (player, prop, date, line); ignore-duplicates preserves first-seen, so
  // re-fetches are no-ops and genuine line moves append. Never blocks the response.
  try {
    const SBU = (process.env.SUPABASE_URL || '').replace(/\/$/, ''), SBK = process.env.SUPABASE_SERVICE_KEY;
    if (SBU && SBK) {
      const rows = lines.map(l => ({
        player_key: l.player_name, player_name: l.player_name, team: l.team || null,
        prop_type: l.prop_type, game_date: l.game_date || date, line: Number(l.line),
        captured_at: new Date().toISOString(),
      })).filter(r => Number.isFinite(r.line));
      if (rows.length) {
        await fetch(`${SBU}/rest/v1/nfl_line_history?on_conflict=player_key,prop_type,game_date,line`, {
          method: 'POST',
          headers: { apikey: SBK, Authorization: `Bearer ${SBK}`, 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify(rows),
        });
      }
    }
  } catch (_) {}

  // 3) dynamically load the engine (degrade to LINES if any module/data is missing)
  let analyzeProp = null, analyzeTotal = null, fetchAvailability = null, playerStatus = null, engineError = null;
  try {
    ({ analyzeProp } = await import('../../lib/nfl/nflAnalyze.js'));
    try { ({ analyzeTotal } = await import('../../lib/nfl/nflTotalAnalysis.js')); } catch (_) { analyzeTotal = null; }
    try { ({ fetchAvailability, playerStatus } = await import('../../lib/nfl/nflInactives.js')); } catch (_) { fetchAvailability = null; }
  } catch (e) { engineError = String((e && e.message) || e); analyzeProp = null; }

  // 4) gather all engine inputs (Supabase + ESPN). null => LINES mode.
  try { await refreshPromotion(); } catch (_) {}
  let E = null;
  if (analyzeProp) {
    try { E = await loadEngineData(lines, date, fetchAvailability); } catch (e) { E = null; engineError = engineError || String(e); }
  }
  const ready = !!(analyzeProp && E && E.ready);

  // ---- GAME TOTALS up front: computed BEFORE props so the projected total feeds each
  // pick's game-script (projected shootout lifts receiving/passing overs and fades rushing;
  // a projected slog does the reverse) ----
  const _norm = s => String(s || '').toLowerCase().replace(/[.'`]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
  const qbNameByTeam = {};
  if (ready && E.posByName) for (const nm of Object.keys(E.posByName)) { if (E.posByName[nm] === 'QB' && E.nameToTeam[nm] && !qbNameByTeam[E.nameToTeam[nm]]) qbNameByTeam[E.nameToTeam[nm]] = nm; }
  function gameInjuryAdj(home, away) {
    const inj = (E && E.injuryByName) || {}, imp = (E && E.defImpByTeam) || {};
    const factors = []; let hp = 0, ap = 0;
    for (const team of [home, away]) {                              // QB out (offense) -> team scores less
      const qb = qbNameByTeam[team]; if (!qb) continue;
      const r = inj[_norm(qb)]; if (!r || r.status === 'active') continue;
      const pen = r.status === 'out' ? -7 : -3.5;
      if (team === home) hp += pen; else ap += pen;
      factors.push({ label: 'QB ' + (r.status === 'out' ? 'OUT' : 'Q'), pts: pen, dir: 'under', note: qb + ' (' + team + ')' });
    }
    for (const team of [home, away]) {                             // key defender out (defense) -> OPPONENT scores more
      const opp = team === home ? away : home;
      let dp = 0; const who = [];
      for (const d of (imp[team] || [])) {
        const r = inj[_norm(d.player_name)]; if (!r || r.status === 'active') continue;
        const sev = r.status === 'out' ? 1 : 0.5;
        const c = Math.max(0, Math.min(4, (Number(d.impact_score) || 0) * (Number(d.snap_share) || 0.5) * 1.5 * sev));
        if (c >= 0.5) { dp += c; who.push(d.player_name + ' \u00b7 ' + d.impact_type); }
      }
      dp = Math.min(6, dp);
      if (dp >= 0.5) { if (opp === home) hp += dp; else ap += dp; factors.push({ label: 'Defense out', pts: +dp.toFixed(1), dir: 'over', note: team + ' missing ' + who.slice(0, 2).join(', ') + ' \u2192 ' + opp + ' +' + dp.toFixed(1) }); }
    }
    return { delta: +(hp + ap).toFixed(1), factors };
  }

  // per-team DEFENSIVE WEAKNESS by type (impact-weighted sum of OUT/doubtful defenders).
  // Summing naturally captures BOTH corners (CB1 + CB2) when both are out. Feeds each prop:
  // an opposing defense weak in coverage/pass-rush lifts receiving/passing; weak in run
  // lifts rushing. (Residual to the season-level suppression channel — these are OUT NOW.)
  const defWeaknessByTeam = {};
  if (ready) for (const team of Object.keys(E.defImpByTeam || {})) {
    const w = { pass_rush: 0, coverage: 0, run: 0, out: [] };
    for (const d of (E.defImpByTeam[team] || [])) {
      const r = (E.injuryByName || {})[_norm(d.player_name)]; if (!r || r.status === 'active') continue;
      const sev = r.status === 'out' ? 1 : 0.5;
      const c = Math.max(0, (Number(d.impact_score) || 0) * (Number(d.snap_share) || 0.5) * sev);
      if (c >= 0.4) { w[d.impact_type] = (w[d.impact_type] || 0) + c; w.out.push(d.player_name + ' \u00b7 ' + d.impact_type); }
    }
    if (w.out.length) defWeaknessByTeam[team] = w;
  }
  if (ready) E.defWeaknessByTeam = defWeaknessByTeam;

  // QB competency per team — a backup (starter out) or unproven QB (rookie / no passing
  // baseline) sinks the whole receiving corps (Cam Ward -> Loveland 0 targets; Cooper Rush ->
  // Pitts). WR featuring is gated on this.
  const qbCompetentByTeam = {};
  if (ready) for (const team of Object.keys(qbNameByTeam)) {
    const qb = qbNameByTeam[team];
    const key = E.resolveKey ? E.resolveKey(qb, 'passing_yards', team) : (E.nameToKey && E.nameToKey[qb]);
    const inj = (E.injuryByName || {})[_norm(qb)];
    const isOut = !!(inj && inj.status === 'out');
    const hasHistory = !!(key && E.featByKeyFam[key] && E.featByKeyFam[key]['passing_yards']);
    const form = (E.qbFormByName || {})[_norm(qb)];
    // QB_FORM_MIN — recent-form skill floor. Below it, the QB is playing at backup/washed level
    // (Brissett ~0.27, late Rodgers ~0.43) regardless of tenure/volume -> gate the whole corps.
    const QB_FORM_MIN = 0.45;
    qbCompetentByTeam[team] = isOut ? { competent: false, reason: 'starter out (backup at QB)', qb }
      : !hasHistory ? { competent: false, reason: 'unproven QB (rookie / no passing baseline)', qb }
      : (form && form.form != null && form.form < QB_FORM_MIN) ? { competent: false, reason: 'poor recent QB form (' + form.form.toFixed(2) + ')', qb, form: form.form }
      : { competent: true, qb, form: form ? form.form : null };
  }
  if (ready) E.qbCompetentByTeam = qbCompetentByTeam;

  // Starting cornerbacks per team (from the depth chart), ranked by coverage impact — for the
  // WR-vs-shadow estimate. WR1 -> opp's best outside corner; slot WR -> nickel; WR2 -> 2nd corner.
  const cornersByTeam = {};
  if (ready) {
    const cov = E.coverageByName || {};
    const acc = {};
    for (const nm of Object.keys(E.roleByName || {})) {
      const r = E.roleByName[nm];
      if (!r || (r.posGroup !== 'CB' && r.posGroup !== 'SLOT') || (r.rank || 9) > 1) continue;  // starters only
      const cq = cov[nm] || null;
      (acc[r.team] ||= []).push({ name: nm, display: (cq && cq.name) || nm, slot: r.posGroup === 'SLOT', score: cq ? cq.score : null, rating: cq ? cq.rating : null });
    }
    for (const tm of Object.keys(acc)) cornersByTeam[tm] = {
      outside: acc[tm].filter(c => !c.slot).sort((a, b) => (b.score || 0) - (a.score || 0)),  // best coverage first
      slot: acc[tm].find(c => c.slot) || null,
    };
    E.cornersByTeam = cornersByTeam;
  }

  let totals = [];
  if (ready && analyzeTotal && E.scoringByTeam) {
    const seen = new Set(); const projectedTotalByTeam = {};
    for (const home of Object.values(E.homeByTeam || {})) {
      if (!home || seen.has(home)) continue; seen.add(home);
      const away = E.oppByTeam[home]; if (!away) continue;
      const od = E.oddsByTeam[home] || {};
      try {
        const ia = gameInjuryAdj(home, away);
        const tt = analyzeTotal({ line: od.total != null && isFinite(od.total) ? od.total : null,
          homeTeam: home, awayTeam: away, scoringByTeam: E.scoringByTeam, suppressionByTeam: E.supByTeam,
          spread: od.spread, roof: null, weather: null, injuryDelta: ia.delta, injuryFactors: ia.factors });
        totals.push(tt);
        if (tt.projected != null) { projectedTotalByTeam[home] = tt.projected; projectedTotalByTeam[away] = tt.projected; }
      } catch (_) {}
    }
    const tr = { GUARANTEED: 3, PLATINUM: 2, GOLD: 1, none: 0 };
    totals.sort((a, b) => (tr[b.tier_candidate] - tr[a.tier_candidate]) || (Math.abs(b.softness || 0) - Math.abs(a.softness || 0)));
    E.projectedTotalByTeam = projectedTotalByTeam;
  }

  // 5) build picks
  const picks = lines.map(l => {
    const propLabel = PROP_LABEL[l.prop_type] || l.raw_stat || l.prop_type;
    const team = (ready && E.nameToTeam[l.player_name]) || l.team || null;
    const opponent = (ready && team && E.oppByTeam[team]) || l.opponent || null;
    const base = {
      player: l.player_name, player_key: l.player_key || l.player_name,
      team, _origTeam: l.team || null,   // PP's raw posted team, before any resolution/override
      position: l.position || (ready ? E.posByName[l.player_name] : null) || null,
      opponent, propLabel,
    };
    if (!ready) return { ...base, verdict: pendingVerdict(l.line, 'higher') };

    const ctx = buildCtx(E, l, base);
    if (!ctx) { const _r = base._pend || 'no prior-season baseline (rookie or insufficient history)'; delete base._pend; return { ...base, verdict: pendingVerdict(l.line, 'higher', _r), note: _r }; }

    let result;
    try { result = analyzeProp(ctx); }
    catch (e) { return { ...base, verdict: pendingVerdict(l.line, 'higher'), note: 'engine error: ' + String((e && e.message) || e) }; }

    // per-game directional lean for the game-first UI chip (from the spread)
    const od = E.oddsByTeam[team];
    if (od && od.spread != null) {
      const s = od.spread;
      result.verdict.scriptLean = Math.abs(s) < 3 ? 'neutral_script' : (s < 0 ? 'run_script' : 'pass_script');
      result.verdict.scriptMargin = -s;
    }

    // ---- NEAR-MEDIAN GUARD: an edge smaller than the model's own resolution is a coin
    // flip, not an edge — the #1 way narrow-miss legs die (Kamara 72 vs 73.5, Darnold
    // 213 vs 223.5). Force no-play when the line sits within a family-scaled noise floor
    // of the projected median. Direction-agnostic, so it protects unders when they ship.
    {
      const c = result.comp || {};
      const ln = result.verdict && result.verdict.line;
      if (c.median != null && ln != null) {
        const NM_FLOOR = { receiving_yards: 5, rushing_yards: 5, rush_rec_yards: 6, passing_yards: 14, pass_rush_yards: 16 };
        const margin = Math.abs(Number(c.median) - Number(ln));
        const floor = NM_FLOOR[l.prop_type] || 5;
        if (margin < floor && result.verdict) {
          const v = result.verdict;
          if (v.tier_candidate && v.tier_candidate !== 'none') {
            v.nearMedianOverride = { demotedFrom: v.tier_candidate, margin: +margin.toFixed(1), floor };
            v.tier_candidate = 'none';
            v.blocked = [`near-median coin flip — proj ${Number(c.median).toFixed(0)} vs line ${Number(ln)} within model noise (${margin.toFixed(1)} < ${floor} yds)`, ...(v.blocked || [])];
          }
          v.nearMedian = true;
        }
      }
    }

    // ---- STALENESS GATE: cap the tier when the read rests on a role that changed ----
    // A new team, a depth-chart demotion, or a non-starter QB means the historical
    // baseline no longer describes this player's situation — cap it, never GUARANTEED.
    const stale = computeStaleness(base, l, E);
    if (stale.severity !== 'none' && result.verdict) {
      const ORD = { GUARANTEED: 3, PLATINUM: 2, GOLD: 1, none: 0 };
      const v = result.verdict, cap = stale.capTier;
      if (ORD[v.tier_candidate] > ORD[cap]) {
        v.stalenessOverride = { demotedFrom: v.tier_candidate, to: cap };
        v.tier_candidate = cap;
        v.blocked = ['stale role \u2014 ' + (stale.reasons[0] || 'situation changed'), ...(v.blocked || [])];
      }
      v.stale = { severity: stale.severity, teamChanged: stale.teamChanged, roleNote: stale.roleNote, reasons: stale.reasons };
    }

    // ---- INJURY / RETURN-RISK: surface status + ESPN blurb, and cap the tier for a
    // questionable/doubtful player. A soft line on an injured player is usually the market
    // pricing reduced volume (Kittle back from injury at 39.5), not a free edge — so a
    // real injury designation can't carry a top tier. A listed-but-active player gets an
    // informational tag only (no cap): the model can't see rust, but you should.
    let injury = null;
    if (playerStatus && E.availability && E.availability.ok) {
      const s = playerStatus(E.availability, base.player);
      if (s && s.status && s.status !== 'unknown') {
        injury = { status: s.status, statusRaw: s.statusRaw || null, detail: s.detail || null, blurb: s.blurb || null, side: s.side || null };
        if (s.status === 'doubtful' && result.verdict) {   // 'doubtful' bucket = questionable OR doubtful
          const ORD = { GUARANTEED: 3, PLATINUM: 2, GOLD: 1, none: 0 };
          const v = result.verdict;
          if (ORD[v.tier_candidate] > ORD['GOLD']) {
            v.injuryOverride = { demotedFrom: v.tier_candidate, to: 'GOLD', status: s.statusRaw };
            v.tier_candidate = 'GOLD';
            v.blocked = [`injury risk — listed ${s.statusRaw || 'questionable'}; soft line likely prices reduced volume`, ...(v.blocked || [])];
          }
        }
      }
    }

    // UNDER CANDIDATE — mirror of the soft-line: model median comfortably BELOW the line.
    // The classifier is over-only, so it won't tier an under; we FLAG the strongest ones so
    // they're visible and the audit can slice their graded hit-rate — building the evidence
    // to validate an unders model before ever recommending one. (Already logged via lean.)
    {
      const c = result.comp || {}, ln = result.verdict && result.verdict.line;
      if (c.median != null && ln != null) {
        const underSoft = +(Number(ln) - Number(c.median)).toFixed(1);
        const FL = { receiving_yards: 5, rushing_yards: 5, rush_rec_yards: 6, passing_yards: 14, pass_rush_yards: 16 };
        const floor = FL[l.prop_type] || 5;
        if (underSoft >= floor && result.verdict) {
          const pUnder = result.verdict.pOverAdjusted != null ? +(1 - result.verdict.pOverAdjusted).toFixed(4) : null;
          const strong = underSoft >= floor * 2;
          result.verdict.underCandidate = { softnessUnder: underSoft, pUnder, strength: strong ? 'strong' : 'moderate' };
          // UNDER recommendation PULLED — Week 1 graded at 42% on under leans (anti-predictive).
          // We keep the underCandidate flag + UNDER WATCH record to LEARN which picks actually go
          // under, but we no longer surface 'take the under' until that record earns it.
        }
      }
    }

    const featured = computeFeatured(result, ctx);

    return {
      ...base,
      propType: l.prop_type,
      verdict: result.verdict,
      featured,
      oppCoverage: ctx.oppCoverage || null,   // exposed for shadow-gate diagnosis
      role: ctx.role || null,                 // current depth-chart role (posGroup/rank)
      matchupDelta: ctx.matchupDelta || null,
      oppPosCoverage: ctx.oppPosCoverage || null,
      oppPace: ctx.oppPace || null,
      snapshot: ctx.snapshot || null,
      engineRev: ENGINE_REV,
      matchupNotes: ctx.matchupNotes || null,
      matchupReport: ctx.matchupReport || null,
      roleMatchup: ctx.roleMatchup || null,
      directionalEdge: ctx.directionalEdge || null,
      qbReliable: ctx.qbReliable || null,
      oppDefTier: ctx.oppDefTier || null,
      oppDefForm: ctx.oppDefForm || null,
      gameEnv: ctx.gameEnv || null,
      stale: (result.verdict && result.verdict.stale) || null,
      injury,
      outlook: result.outlook || null,
      comp: result.comp || null,
      defInjury: result.defInjury || null,
      cappedOpportunity: result.cappedOpportunity || null,
      card: result.card || null,
      routing: result.routing || null,
      dataCompleteness: result.dataCompleteness ?? null,
    };
  });

  // ---- COMBO CONSISTENCY GUARD ----
  // A combo can't credibly project ABOVE the sum of its component projections — that's the
  // Purdy/Bucky over-projection (combo pool reads high while the parts read low). Cap the
  // combo median at (component1 + component2), recompute line-softness, and if it no longer
  // clears the soft-line bar, demote it and pull it from featured.
  const medByPF = {};
  for (const p of picks) { const c = p.comp; if (c && c.median != null && p.propType) (medByPF[p.player_key] ||= {})[p.propType] = c.median; }
  const COMBO = { pass_rush_yards: ['passing_yards', 'rushing_yards'], rush_rec_yards: ['rushing_yards', 'receiving_yards'] };
  for (const p of picks) {
    const comps = COMBO[p.propType]; if (!comps || !p.comp || p.comp.median == null) continue;
    const fm = medByPF[p.player_key] || {}, m1 = fm[comps[0]], m2 = fm[comps[1]];
    if (m1 == null || m2 == null) continue;
    const sum = +(m1 + m2).toFixed(1);
    if (p.comp.median > sum + 0.5) {
      p.comp.medianRaw = p.comp.median; p.comp.median = sum; p.comp.comboCapped = true;
      const ln = p.verdict && p.verdict.line;
      if (ln != null) {
        p.comp.lineSoftness = +(sum - ln).toFixed(1);
        p.verdict.comboCap = { from: p.comp.medianRaw, to: sum, components: comps };
        if (p.comp.lineSoftness < 3 && p.verdict.tier_candidate && p.verdict.tier_candidate !== 'none') {
          p.verdict.tier_candidate = 'none';
          p.verdict.blocked = ['combo capped at components (' + Math.round(m1) + '+' + Math.round(m2) + '=' + Math.round(sum) + ') \u2014 not soft vs line ' + ln, ...(p.verdict.blocked || [])];
          if (p.featured && p.featured.ok) p.featured = { ok: false, why: 'combo capped below soft-line bar' };
        }
      }
    }
  }

  // ---- COMBO FALLBACK ----
  // No combo vector but both components projected? Project the combo = sum of components
  // (reuses the consistency principle) instead of stranding it as 'pending'. Conservative:
  // tiers only when the summed line is soft AND both parts are volume-secure + script-clear.
  for (const p of picks) {
    const comps = COMBO[p.propType]; if (!comps) continue;
    const isPend = (!p.comp || p.comp.median == null) && p.verdict && Array.isArray(p.verdict.blocked) &&
      p.verdict.blocked.some(b => /has vectors .* but not/.test(String(b)));
    if (!isPend) continue;
    const c1 = picks.find(x => x.player_key === p.player_key && x.propType === comps[0] && x.comp && x.comp.median != null);
    const c2 = picks.find(x => x.player_key === p.player_key && x.propType === comps[1] && x.comp && x.comp.median != null);
    if (!c1 || !c2) continue;
    const median = +(c1.comp.median + c2.comp.median).toFixed(1);
    const ln = p.verdict.line, soft = ln != null ? +(median - ln).toFixed(1) : null;
    p.comp = {
      median,
      p25: (c1.comp.p25 != null && c2.comp.p25 != null) ? +(c1.comp.p25 + c2.comp.p25).toFixed(1) : null,
      p75: (c1.comp.p75 != null && c2.comp.p75 != null) ? +(c1.comp.p75 + c2.comp.p75).toFixed(1) : null,
      lineSoftness: soft, fromComponents: true,
    };
    const bothSecure = !!((c1.verdict && c1.verdict.filters && c1.verdict.filters.volumeSecure) && (c2.verdict && c2.verdict.filters && c2.verdict.filters.volumeSecure));
    const scriptClear = !!(c1.verdict && c1.verdict.filters && c1.verdict.filters.scriptClear);
    const v = {
      pick: 'higher', line: ln, tier_candidate: 'none',
      filters: { softLine: soft != null && soft >= 3, volumeSecure: bothSecure, scriptClear },
      pOver: null, pOverAdjusted: null, edge: null,
      reasons: ['projected from components (' + Math.round(c1.comp.median) + ' + ' + Math.round(c2.comp.median) + ' = ' + Math.round(median) + ')'],
      blocked: [], provisional: true, fromComponents: true,
    };
    if (soft != null && soft >= 3 && bothSecure && scriptClear) v.tier_candidate = 'GOLD';
    p.verdict = v;
    p.featured = { ok: false, why: 'combo projected from components' };
  }

  // ---- LINE-SANITY GUARD (PrizePicks drops/placeholders) ----
  // PP sometimes posts placeholder lines (Kyren 3.5 rush, Stafford 3.5 pass) while a board fills
  // or when a game is dropped. Those generate FAKE massive edges (proj 66 vs a 3.5 line = fake
  // GUARANTEED). Hold any impossible line, and if a whole game's board looks dropped (its QB line
  // is impossible, or several lines are), hold EVERY pick in that game — no fake edges, no bets.
  const lineInsane = (fam, ln) => {
    if (ln == null || !isFinite(ln)) return false;
    if (fam === 'passing_yards' || fam === 'pass_rush_yards') return ln < 100;   // no QB line is under ~150
    if (fam === 'rushing_yards') return ln < 6;
    if (fam === 'receiving_yards') return ln < 6;
    if (fam === 'rush_rec_yards') return ln < 10;
    return false;
  };
  // Hold ONLY the individual pick with an impossible line — never cascade to a whole game. A single
  // placeholder (e.g. a 3rd-stringer at 3.5) must not nuke every real prop in that game.
  for (const p of picks) {
    if (lineInsane(p.propType, p.verdict && p.verdict.line)) {
      p.verdict = { pick: 'higher', line: (p.verdict && p.verdict.line) || null, tier_candidate: 'none',
        filters: { softLine: false, volumeSecure: false, scriptClear: false },
        pOver: null, pOverAdjusted: null, edge: null, reasons: [],
        blocked: ['line unavailable — PrizePicks placeholder (not a real line)'],
        provisional: true };
      p.comp = null; p.featured = { ok: false, why: 'placeholder line — not a real number' };
    }
  }

  const rank = { GUARANTEED: 3, PLATINUM: 2, GOLD: 1, none: 0 };
  picks.sort((a, b) =>
    (rank[b.verdict.tier_candidate] - rank[a.verdict.tier_candidate]) ||
    ((b.verdict.edge || 0) - (a.verdict.edge || 0)));

  let gameReports = {}; try { if (ready) gameReports = buildGameReports(E, picks); } catch (e) { gameReports = { error: String((e && e.message) || e) }; }
  // every prop scored on its overall matchup advantage (sorted by the board)
  if (ready) for (const p of picks) {
    try { p.advantage = scoreAdvantage(E, p, gameReports[[p.team, p.opponent].sort().join('@')] || gameReports[`${p.opponent}@${p.team}`] || gameReports[`${p.team}@${p.opponent}`]); } catch (_) { p.advantage = null; }
  }
  const historyLog = await logHistoryToSupabase(picks, totals, date);
  return res.status(200).json({
    gameReports, historyLog, promotion: { matchup_read: PROMO_LIVE.matchup_read, mode: PROMOTED_RULES.matchup_read, status: PROMO_LIVE.status },
    source: ready ? 'prizepicks+engine' : 'prizepicks',
    date, count: picks.length, picks, totals,
    // DEFENSE-VS-POSITION report (descriptive context for the game view — NOT a gate signal).
    // Keyed by team: what THAT team's defense has allowed to WR/TE/RB over last 3/5/10, + who did it.
    teamProfiles: (function () {
      if (!ready || !E.teamProfile) return {};
      const out = {}; for (const p of picks) for (const t of [p.team, p.opponent]) if (t && E.teamProfile[t]) out[t] = E.teamProfile[t];
      return out;
    })(),
    defenseReports: (function () {
      if (!ready || !E.defVsPosByTeam) return {};
      const teams = new Set(picks.map(p => p.team).concat(picks.map(p => p.opponent)).filter(Boolean));
      const out = {};
      for (const t of teams) { if (E.defVsPosByTeam[t]) out[t] = E.defVsPosByTeam[t]; }
      return out;
    })(),
    dataFreshness: (ready && E.dataFreshness) || null,
    warnings: (function () {
      const f = (ready && E.dataFreshness) || {}, out = [];
      const label = { defenseForm: 'defense form', qbForm: 'QB form', injuries: 'injuries' };
      for (const k of Object.keys(label)) {
        const s = f[k];
        if (s && s.missing) out.push(`${label[k]} data missing — the game-day build has not populated it`);
        else if (s && s.stale) out.push(`${label[k]} is ${s.ageDays}d stale — the game-day build may have failed; reads use last week\u2019s data`);
      }
      const st = f.seasonTiers;
      const fvx = f.featureVectors;
      if (fvx && fvx.missing) out.push('player projection inputs (feature vectors) are missing');
      else if (fvx && fvx.stale) out.push(`player projection inputs are through ${fvx.season} wk${fvx.week}${fvx.refSeason ? `, but games are through ${fvx.refSeason} wk${fvx.refWeek}` : ''} — projections are using stale player data`);
      if (st && st.missing) out.push('defense tiers missing — the season build has not populated them');
      else if (st && st.stale) out.push(`defense tiers are a season behind (built on ${st.season}, current is ${st.currentSeason}) — the weekly season build may have failed`);
      return out;
    })(),
    diagnostics: {
      unmappedStatTypes: getUnmappedStats(),
      altLinesDropped: getAltLinesDropped(),
      propFamilies: Array.from(new Set(lines.map(l => l.prop_type))),
      baselineResolved: ready ? Object.keys(E.featByKey).length : 0,
      availabilityOk: ready ? !!(E.availability && E.availability.ok) : false,
      availabilitySources: (ready && E.availability && E.availability.sources) || [],
      injuryCount: (ready && E.availability && E.availability.injuryCount) || 0,
      availabilityError: (ready && E.availability && (E.availability.leagueError || E.availability.error)) || null,
      engineError: engineError || undefined,
    },
    note: ready ? undefined
      : (engineError ? 'Showing PrizePicks lines (engine unavailable — see diagnostics).'
        : 'Showing PrizePicks lines. Tier analysis activates once the nflverse baseline is loaded.'),
  });
}

// ===========================================================================
// buildCtx — shape one analyzeProp() context from the loaded lookups
// ===========================================================================
// Crash-isolation for optional per-pick enrichments: a bug in one (matchup, position-split, form)
// degrades THAT feature to null instead of 500-ing the entire slate. Hard-won from the 'ready is
// not defined' outage — one bad line in one feature must never take down the board on game day.
function safe(fn, label) {
  try { return fn(); }
  catch (e) { try { console.error('ctx-enrichment failed [' + label + ']:', (e && e.message) || e); } catch (_) {} return null; }
}
function buildCtx(E, l, base) {
  const gsis = (E.resolveKey && E.resolveKey(l.player_name, l.prop_type, l.team)) || E.nameToKey[l.player_name];
  if (!gsis) { base._pend = 'name did not resolve to a key'; return null; }
  const fam = l.prop_type;
  const perFam = E.featByKeyFam[gsis];
  const famRow = perFam && perFam[fam];
  if (!famRow) {
    base._pend = perFam
      ? ('resolved key ' + gsis + ' has vectors [' + Object.keys(perFam).join(',') + '] but not ' + fam)
      : ('resolved key ' + gsis + ' not in fetched vectors (in nameToKey values: ' + (Object.values(E.nameToKey).includes(gsis)) + ')');
    return null;
  }

  // poolPos = which family-partitioned comp pool to search (passing→QB pool,
  // rushing→RB pool, receiving→WR pool). rosterPos = the player's actual position,
  // used for receiverType/archetype (a QB's rushing prop searches the RB pool but
  // is NOT a running back).
  const poolPos = FAM_TO_POS[fam] || 'WR';
  const rosterPos = E.posByKey[gsis] || E.posByName[l.player_name] || poolPos;
  // ROSTER-TEAM OVERRIDE — PP can post a stale team for an offseason mover (Wan'Dale NYG->TEN,
  // Cousins, etc.). The live depth chart (roleByName.team) is current truth. When it disagrees
  // AND that team is on this slate, rebuild team + opponent around the ACTUAL team so the whole
  // matchup (env, QB, defense, coverage, total) is computed for his real game — not last year's.
  // His skill history travels with his player key regardless; only the team CONTEXT is corrected.
  let team = base.team, opp = base.opponent;
  const _rt = E.roleByName && E.roleByName[_norm(l.player_name)];
  const _roleTeam = _rt && _rt.team ? fixAbbr(_rt.team) : null;
  if (_roleTeam && _roleTeam !== team && E.oppByTeam && E.oppByTeam[_roleTeam]) {
    const _prev = team;
    team = _roleTeam;
    opp = E.oppByTeam[_roleTeam];
    base.team = team; base.opponent = opp;                         // correct the DISPLAYED matchup
    base.teamOverride = { from: _prev, ppPosted: base._origTeam || l.team || null, to: team, source: 'depth-chart' };
  }
  const od = team ? E.oddsByTeam[team] : null;

  // receiverType (approx; slot-rate data would refine WR into deep/possession)
  const receiverType = rosterPos === 'RB' ? 'RB' : rosterPos === 'TE' ? 'TE'
    : rosterPos === 'WR' ? 'deep_WR' : null;
  const posGroup = rosterPos === 'RB' ? 'RB' : (rosterPos === 'TE' ? 'TE' : 'WR');

  // QB pressure profile: the player himself for a QB prop, else his team's QB
  const qbKey = fam === 'passing_yards' ? gsis : (team ? E.teamQbKey[team] : null);
  const qbPressure = qbKey ? E.qbPressByKey[qbKey] : null;
  const qbCpoe = qbKey ? E.cpoeByKey[qbKey] : null;

  // opponent per-position coverage table -> { WR, TE, RB }
  const defCoverageByPos = opp ? E.coverageByTeam[opp] || null : null;
  const rq = E.recQualByKey[gsis] || null;

  return {
    player: base.player, propFamily: fam, line: l.line, structure: 'standard_3', pick: 'higher',
    position: poolPos,  // compProject target.position must match the pool rows' label
    injuryPlayerProfile: { position: rosterPos },
    // volume + archetype
    trailingGames: E.trailingByKey[gsis] || null,
    seasonTotals: E.seasonByKey[gsis] || null,
    receiverType,
    // matchup
    defScheme: opp ? E.schemeByTeam[opp] || null : null,
    defSuppression: opp ? E.supByTeam[opp] || null : null,
    defCoverageByPos,
    teamTendency: team ? E.tendByTeam[team] || null : null,
    oppName: opp,
    // pressure
    qbPressure,
    teamPressure: opp ? E.teamPressByTeam[opp] || null : null,   // opponent pass rush (defense)
    offense: team ? E.teamPressByTeam[team] || null : null,      // own protection
    qb: qbCpoe != null ? { cpoe: qbCpoe } : null,
    // efficiency leakage
    teamPenalty: team ? E.penByTeam[team] || null : null,
    resilience: rq && rq.rec_cpoe != null ? { recCpoe: Number(rq.rec_cpoe), position: rosterPos, targets: famRow.recentTargets ?? 40 } : null,
    snap: rq && rq.offense_pct_mean != null ? { offense_pct_mean: Number(rq.offense_pct_mean), offense_pct_sd: Number(rq.offense_pct_sd) } : null,
    // script + environment
    spread: od ? od.spread : null,
    gameTotal: od ? od.total : null,
    projectedTotal: (E.projectedTotalByTeam && E.projectedTotalByTeam[team]) || null,
    oppDefWeakness: (E.defWeaknessByTeam && team && E.oppByTeam[team] && E.defWeaknessByTeam[E.oppByTeam[team]]) || null,
    position: (E.posByName && E.posByName[base.player]) || l.position || null,
    qbCompetent: (E.qbCompetentByTeam && team && E.qbCompetentByTeam[team]) || null,
    role: (E.roleByName && E.roleByName[_norm(l.player_name)]) || null,
    oppDefTier: (E.defenseArchetypeByTeam && opp && E.defenseArchetypeByTeam[opp]) || null,
    oppDefForm: (E.defFormByTeam && opp && E.defFormByTeam[opp]) || null,
    oppPace: (E.defPaceByTeam && opp && E.defPaceByTeam[opp]) || null,
    matchupReport: safe(function () {
      // The structured matchup report for this prop: team unit vs opponent unit, with league ranks,
      // plus the player's own usage/efficiency. And a MATCHUP READ: how many ranked factors favor the
      // over vs the under. Context + a tracked lean — never a verdict (only proven rules are).
      if (!E.teamProfile) return null;
      const T = E.teamProfile[team] || {}, O = E.teamProfile[opp] || {};
      const P = (E.playerProfile && E.playerProfile[_norm(base.player)]) || {};
      const fam = l.prop_type;
      const isRush = fam === 'rushing_yards' || fam === 'rush_rec_yards';
      const isPass = fam === 'receiving_yards' || fam === 'passing_yards' || fam === 'pass_rush_yards' || fam === 'rush_rec_yards';
      // factor: [label, metric object, 'over' if a GOOD rank for this unit helps the over, else 'under']
      const F = [];
      const add = (label, m, goodHelps) => { if (m && m.rank) F.push({ label, v: m.v, rank: m.rank, of: m.of, goodHelps }); };
      if (isRush) {
        add(`${team} OL run blocking (yds before contact/carry)`, (T.ol_run || {}).ybc_per_carry, 'over');
        add(`${team} OL stuffed-run rate`, (T.ol_run || {}).stuffed_rate, 'over');
        add(`${opp} run D: YPC allowed`, (O.dl_run || {}).ypc_allowed, 'under');
        add(`${opp} run D: stuff rate`, (O.dl_run || {}).stuff_rate, 'under');
        add(`${opp} run D: yds before contact allowed`, (O.dl_run || {}).ybc_allowed, 'under');
      }
      if (isPass) {
        add(`${team} OL pressure allowed`, (T.ol_pass || {}).pressure_rate_allowed, 'over');
        add(`${opp} pass rush: pressure rate`, (O.dl_pass || {}).pressure_rate, 'under');
        add(`${opp} secondary: yds/att allowed`, (O.secondary || {}).ypa_allowed, 'under');
        add(`${opp} secondary: explosive passes allowed`, (O.secondary || {}).explosive_pass_allowed, 'under');
        add(`${team} pass rate`, (T.offense || {}).pass_rate, fam === 'rush_rec_yards' ? null : 'over');
      }
      add(`${team} plays per game`, (T.offense || {}).plays_pg, 'over');
      let over = 0, under = 0;
      for (const f of F) {
        if (!f.goodHelps) { f.side = 'neutral'; continue; }
        const good = f.rank <= f.of / 3, bad = f.rank > (2 * f.of) / 3;
        f.side = good ? f.goodHelps : (bad ? (f.goodHelps === 'over' ? 'under' : 'over') : 'neutral');
        if (f.side === 'over') over++; else if (f.side === 'under') under++;
      }
      const lean = over - under >= 2 ? 'OVER' : (under - over >= 2 ? 'UNDER' : 'MIXED');
      return { read: { lean, over, under, n: F.length }, factors: F,
               player: { snap_share: P.snap_share ?? null, target_share: P.target_share ?? null, receiving: P.receiving || null, rushing: P.rushing || null, passing: P.passing || null },
               oppCorners: isPass ? (O.corners || []) : [] };
    }, 'matchupReport'),
    matchupNotes: safe(function () {
      const fam = l.prop_type, notes = {};
      if ((fam === 'rushing_yards' || fam === 'rush_rec_yards') && E.ypcByTeam && opp) notes.oppYpc = E.ypcByTeam[opp] || null;
      if ((fam === 'receiving_yards' || fam === 'passing_yards' || fam === 'pass_rush_yards' || fam === 'rush_rec_yards') && E.secondaryInjByTeam && opp)
        notes.oppSecondary = E.secondaryInjByTeam[opp] || [];
      return notes;
    }, 'matchupNotes'),
    snapshot: safe(function () {
      // What was KNOWN when this pick was captured — recorded so it can be tested against results.
      const own = E.injuryByName ? (E.injuryByName[_norm(base.player)] || E.injuryByName[base.player_key]) : null;
      const pk = _norm(base.player);
      const mates = ((E.injuriesByTeam && E.injuriesByTeam[team]) || []).filter(x => _norm(x.name) !== pk)
        .map(x => ({ name: x.name, pos: x.pos, status: x.status }));
      const od = (E.oddsByTeam && team) ? E.oddsByTeam[team] : null;
      // The player's own recent level in THIS family, frozen at capture (calibration #2: does Lyrid
      // under-project players it puts below their own average?). Raw pieces kept; baseline defined at analysis.
      const pf = (gsis && E.featByKeyFam && E.featByKeyFam[gsis]) ? E.featByKeyFam[gsis][l.prop_type] : null;
      const baseline = pf ? { trailing6: pf.trailing, games: pf.trailingGames, lastGame: pf.lastGame, asOfSeason: pf.fvSeason, asOfWeek: pf.fvWeek } : null;
      return { status: own ? own.status : 'active', teamInjuries: mates,
               spread: od && od.spread != null ? Number(od.spread) : null, total: od && od.total != null ? Number(od.total) : null,
               baseline };
    }, 'snapshot'),
    directionalEdge: safe(function () {
      // THE ALIGNMENT ENGINE (from the hand analysis): does the player's DIRECTION line up with
      // where the defense bleeds? A boundary WR (94% outside) vs a D soft OUTSIDE = edge. A slot WR
      // vs that same D = NO edge. An inside RB vs a D soft INSIDE = edge; vs its stout inside = fade.
      if (!E.defDirByTeam || !E.plrDirByKey || !opp || !gsis) return null;
      const dd = E.defDirByTeam[opp]; if (!dd) return null;
      const pk = _norm(base.player);
      const pd = E.plrDirByKey[pk] || (gsis ? E.plrDirByKey[gsis] : null);
      const fam = l.prop_type;
      if ((fam === 'receiving_yards') && pd && pd.pos === 'WR' && pd.sample >= 6) {
        const boundary = pd.outPct >= 0.65, slot = pd.inPct >= 0.5;
        // consistency-gated: soft in >=2/games, not one blowup
        const softOut = dd.wrOut != null && dd.wrOutSoft >= Math.max(2, dd.games - 1);
        const softIn  = dd.wrIn  != null && dd.wrInSoft  >= Math.max(2, dd.games - 1);
        if (boundary && softOut) return { edge: 'aligned', side: 'outside', playerPct: pd.outPct, defAllows: dd.wrOut, note: `boundary WR (${Math.round(pd.outPct*100)}% outside) vs a D soft outside (${dd.wrOut}/g, ${dd.wrOutSoft}/${dd.games})` };
        if (slot && softIn)      return { edge: 'aligned', side: 'inside',  playerPct: pd.inPct,  defAllows: dd.wrIn,  note: `slot WR (${Math.round(pd.inPct*100)}% inside) vs a D soft inside (${dd.wrIn}/g)` };
        if (boundary && dd.wrOut != null && dd.wrOut < 90) return { edge: 'mismatch', side: 'outside', note: `boundary WR but this D holds up outside (${dd.wrOut}/g) — no directional edge` };
        return { edge: 'neutral', note: 'no clear directional alignment' };
      }
      if ((fam === 'rushing_yards' || fam === 'rush_rec_yards') && pd && pd.pos === 'RB' && pd.sample >= 8) {
        const inside = pd.inPct >= 0.6, outside = pd.outPct >= 0.5;
        const LG_YPC = 4.3;
        if (inside && dd.rbInYpc != null && dd.rbInYpc >= 4.6) return { edge: 'aligned', side: 'inside', playerPct: pd.inPct, defAllows: dd.rbInYpc, note: `inside runner (${Math.round(pd.inPct*100)}%) vs a D soft inside (${dd.rbInYpc} YPC vs ${LG_YPC} lg)` };
        if (outside && dd.rbOutYpc != null && dd.rbOutYpc >= 4.8) return { edge: 'aligned', side: 'outside', playerPct: pd.outPct, defAllows: dd.rbOutYpc, note: `outside runner vs a D soft outside (${dd.rbOutYpc} YPC)` };
        if (inside && dd.rbInYpc != null && dd.rbInYpc <= 3.7) return { edge: 'mismatch', side: 'inside', note: `inside runner but this D is stout inside (${dd.rbInYpc} YPC) — fade the direction` };
        return { edge: 'neutral', note: 'no clear directional alignment' };
      }
      return null;
    }, 'directionalEdge'),
    qbReliable: safe(function () {
      // "Are their QBs reliable?" — a hard gate on pass-side picks. Uses qb_form (dakota/CPOE recency).
      const teamQb = (E.teamQbKey && base.team) ? E.teamQbKey[base.team] : null;
      const qk = teamQb ? _norm((E.qbNameByKey && E.qbNameByKey[teamQb]) || '') : null;
      const form = qk && E.qbFormByName ? E.qbFormByName[qk] : null;
      if (!form) return null;
      return { form: form.form, tier: form.tier, reliable: form.form >= 0.45 };
    }, 'qbReliable'),
    roleMatchup: safe(function () {
      // The WR1-vs-room fix: is THIS player his team's WR1/WR2/TE1/RB1, and is the opponent
      // CONSISTENTLY soft to that role (not just blowup-inflated on average)?
      if (!E.defVsRoleByTeam || !opp) return null;
      const pg = String((E.posByName && (E.posByName[base.player] || E.posByName[l.player_name])) || l.position || '').toUpperCase();
      const teamRoles = (E.roleLeadersByTeam && E.roleLeadersByTeam[base.team]) || null;
      // role of this player (WR1/WR2/TE1/RB1) — from the role-leaders map if present, else infer by position
      let role = teamRoles && teamRoles[base.player] ? teamRoles[base.player] : null;
      if (!role) return null;   // only judge players we can rank
      const allow = (E.defVsRoleByTeam[opp] || {})[role];
      if (!allow || !allow.games) return null;
      // CONSISTENCY is the signal: soft in ALL games = real; blowup-inflated (1 of N) = trap
      const verdict = allow.consistency >= 0.75 ? 'soft'
                    : (allow.consistency <= 0.34 ? 'blowup_inflated'
                    : 'mixed');
      return { role, avg: allow.avg, games: allow.games, soft: allow.soft, consistency: allow.consistency, vals: allow.vals, verdict };
    }, 'roleMatchup'),
    gameEnv: safe(function () {
      // #4 ROOF (static, free): a dome/closed roof is mildly pass-friendly (no wind); outdoor is
      // neutral here. LIVE WIND is a separate forecast-API integration (see nflGameEnv note) — not
      // wired yet, so we only apply the deterministic roof signal, never a guessed wind number.
      const roofTeam = (E.homeByTeam && base.team && E.homeByTeam[base.team]) || base.team;  // home stadium determines roof
      const roof = (E.ROOF_BY_TEAM && E.ROOF_BY_TEAM[roofTeam]) || 'outdoor';
      return { roof, pass_friendly: (roof === 'dome' || roof === 'closed'), wind: null /* forecast API TODO */ };
    }, 'gameEnv'),
    oppPosCoverage: safe(function () {
      // opponent's coverage tier vs THIS receiver's position group (WR/TE/RB)
      if (!E.posDefTierByTeam || !opp) return null;
      const pg = String((E.posByName && (E.posByName[base.player] || E.posByName[l.player_name])) || l.position || '').toUpperCase();
      const grp = (pg === 'FB') ? 'RB' : pg;
      return (E.posDefTierByTeam[opp] || {})[grp] || null;
    }, 'oppPosCoverage'),
    matchupDelta: safe(function () {
      // how THIS player does vs the KIND of defense the opponent is (archetype split, large sample)
      if (!E.matchupByKey || !E.defenseArchetypeByTeam || !gsis || !opp) return null;
      const fam = l.prop_type;
      const axis = (fam === 'rushing_yards') ? 'run_d' : ((fam === 'passing_yards' || fam === 'receiving_yards') ? 'pass_d' : null);
      if (!axis) return null;
      const bucket = (E.defenseArchetypeByTeam[opp] || {})[axis];
      const mk = ((E.matchupByKey[gsis] || {})[fam] || {})[axis];
      const hit = mk && bucket ? mk[bucket] : null;
      return (hit && hit.games >= 4) ? { delta: hit.delta, games: hit.games, bucket, axis } : null;
    }, 'matchupDelta'),
    oppCoverage: (function () {
      if (!E.cornersByTeam || !team || !E.oppByTeam) return null;
      const oc = E.cornersByTeam[E.oppByTeam[team]]; if (!oc) return null;
      const rl = E.roleByName && E.roleByName[_norm(l.player_name)];
      if (!rl || rl.posGroup !== 'WR') return null;
      let c = null;
      if ((rl.rank || 9) <= 1) c = oc.outside[0] || null;              // WR1 -> best outside corner
      else if (rl.rank === 2) c = oc.outside[1] || oc.outside[0] || null; // WR2 -> 2nd corner
      else c = oc.slot || oc.outside[1] || oc.outside[0] || null;      // slot -> nickel
      return c ? { name: c.display, shadow_score: c.score, rating_allowed: c.rating, elite: (c.score != null && c.score >= 0.78) } : null;
    })(),
    homeTeam: team ? E.homeByTeam[team] || null : null,
    weather: null, roofStatus: null,
    // comp
    compPool: E.compPoolByPos[poolPos] || [],
    features: (() => {
      const skill = famRow.features || {};
      const envTeam = (team && E.curTeamEnvZ && E.curTeamEnvZ[team]) || {};
      const envQbKey = (fam === 'passing_yards' || fam === 'pass_rush_yards') ? gsis : (team ? E.teamQbKey[team] : null);
      const envQb = (envQbKey && E.curQbEnvZ && E.curQbEnvZ[envQbKey]) || {};
      const ms = (E.milestoneByKey && E.milestoneByKey[gsis] && E.milestoneByKey[gsis][fam]) || 0;
      return { ...skill, ...envTeam, ...envQb, milestone_pull: ms };  // player's OWN skill + TONIGHT'S environment
    })(),
    // explosive / chunk-play inputs
    receiverExpl: fam === 'receiving_yards' ? (E.recExplByKey[gsis] || null) : null,
    qbDeep: qbKey ? (E.qbDeepByKey[qbKey] || null) : null,
    oppExplAllowed: opp ? ((E.explByTeam[opp] && E.explByTeam[opp][posGroup]) || null) : null,
    // availability gate (kills OUT players)
    availability: E.availability || null,
    // opponent context
    opponent: opp, season: E.season || null,
  };
}

// ===========================================================================
// loadEngineData — one place to fetch every engine input
// ===========================================================================
async function loadEngineData(lines, date, fetchAvailability) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY
    || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_ANON_KEY;
  if (!url || !key) return null;

  const b = url.replace(/\/$/, '');
  let cumByKey = {}, playedWeeks = {}, milestoneByKey = {};
  const CURY = Number(String(date).slice(0, 4)) || 0;
  const H = { apikey: key, Authorization: `Bearer ${key}` };
  const q = async (path) => { const r = await fetch(`${b}/rest/v1/${path}`, { headers: H }); if (!r.ok) throw new Error(`supabase ${r.status} on ${path}`); return r.json(); };
  const qSafe = async (path) => { try { return await q(path); } catch (_) { return []; } };
  const enc = s => encodeURIComponent(String(s));
  const inList = arr => arr.map(k => `"${String(k).replace(/"/g, '')}"`).join(',');
  const firstBy = (rows, kf) => { const m = {}; for (const r of rows) { const k = kf(r); if (!(k in m)) m[k] = r; } return m; };

  // ---- ESPN scoreboard: opponent + spread + total + home team ----
  const oddsByTeam = {}, oppByTeam = {}, homeByTeam = {}, espnIdByAbbr = {};
  try {
    const ymd = String(date).replace(/-/g, '');
    const sb = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?dates=${ymd}`).then(r => r.ok ? r.json() : null);
    for (const ev of (sb?.events || [])) {
      const comp = ev.competitions?.[0]; if (!comp) continue;
      const home = comp.competitors?.find(c => c.homeAway === 'home');
      const away = comp.competitors?.find(c => c.homeAway === 'away');
      const ha = fixAbbr(home?.team?.abbreviation), aa = fixAbbr(away?.team?.abbreviation);
      const odds = comp.odds?.[0] || {};
      const total = Number(odds.overUnder);
      const absSpread = Math.abs(Number(odds.spread) || 0);
      const homeFav = odds.homeTeamOdds?.favorite === true;
      if (ha && aa) {
        oppByTeam[ha] = aa; oppByTeam[aa] = ha;
        homeByTeam[ha] = ha; homeByTeam[aa] = ha;
        if (home?.team?.id) espnIdByAbbr[ha] = home.team.id;
        if (away?.team?.id) espnIdByAbbr[aa] = away.team.id;
        oddsByTeam[ha] = { spread: homeFav ? -absSpread : absSpread, total };
        oddsByTeam[aa] = { spread: homeFav ? absSpread : -absSpread, total };
      }
    }
  } catch (_) {}

  // ---- ESPN depth charts: current role + team (the staleness cross-reference) ----
  const seasonYear = Number(String(date).slice(0, 4)) || new Date().getFullYear();
  const liveTeams = [...new Set(lines.map(l => fixAbbr(l.team)).filter(Boolean))];
  let roleByName = {};
  try { roleByName = await fetchDepthChartRoles(liveTeams, espnIdByAbbr, seasonYear); } catch (_) {}

  // ---- day-of availability (best-effort; kills OUT players via gateProp) ----
  let availability = null;
  if (typeof fetchAvailability === 'function') { try { availability = await fetchAvailability(date); } catch (_) { availability = null; } }

  // ---- resolve names -> key/team/position + trailing game rows ----
  const names = [...new Set(lines.map(l => l.player_name).filter(Boolean))];
  const nameToKey = {}, nameToTeam = {}, posByName = {}, posByKey = {}, cpoeByKey = {};
  const candsByNorm = {};   // normalized name -> { key -> {key, position} } for suffix/collision-safe resolution
  const candsByLast = {};   // last name -> [{key, position, team}] — fallback when the full name doesn't match
  const normName = s => String(s || '').toLowerCase().replace(/[.'`]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
  const trailingByKey = {}, seasonByKey = {}, recentTargetsByKey = {};
  let latestSeason = 0;
  if (names.length) {
    // Fetch BOTH the exact PP name AND its suffix-stripped form — the DB stores clean base
    // names ('Aaron Jones') while PP sends 'Aaron Jones Sr.', so the exact query alone never
    // loads the row and the resolver has nothing to match. Add the stripped variant here.
    const nameVariants = new Set();
    for (const n of names) {
      nameVariants.add(n);
      const stripped = String(n).replace(/\s+(jr|sr|ii|iii|iv|v)\.?$/i, '').trim();
      if (stripped && stripped !== n) nameVariants.add(stripped);
    }
    const orExpr = [...nameVariants].map(n => `player_name.eq.${enc(n)}`).join(',');
    // PAGED — limit=8000 is silently capped at 1000, stranding players past the cap as pending.
    let rows = [];
    for (let start = 0; start < 40000; start += 1000) {
      let chunk = [];
      try {
        chunk = await fetch(`${b}/rest/v1/nfl_player_games?or=(${orExpr})&order=player_name.asc,season.desc,week.desc&select=player_key,player_name,team_abbr,position,season,week,passing_yards,rushing_yards,receiving_yards,pass_attempts,rush_attempts,targets,receptions,target_share,air_yards_share,cpoe`, {
          headers: { ...H, 'Range-Unit': 'items', Range: `${start}-${start + 999}` },
        }).then(r => r.ok ? r.json() : []);
      } catch (_) { chunk = []; }
      if (!Array.isArray(chunk) || !chunk.length) break;
      rows = rows.concat(chunk);
      if (chunk.length < 1000) break;
    }
    const cpoeAccum = {};
    for (const r of rows) {
      const k = r.player_key;
      latestSeason = Math.max(latestSeason, Number(r.season) || 0);
      if (Number(r.season) === CURY) {
        const cb = (cumByKey[k] ||= { passing_yards: 0, rushing_yards: 0, receiving_yards: 0 });
        cb.passing_yards += num(r.passing_yards) || 0; cb.rushing_yards += num(r.rushing_yards) || 0; cb.receiving_yards += num(r.receiving_yards) || 0;
        (playedWeeks[k] ||= new Set()).add(Number(r.week));
      }
      if (!nameToKey[r.player_name]) {
        nameToKey[r.player_name] = k;
        if (r.team_abbr) nameToTeam[r.player_name] = fixAbbr(r.team_abbr);
        if (r.position) posByName[r.player_name] = r.position;
      }
      if (!posByKey[k] && r.position) posByKey[k] = r.position;
      const _nn = normName(r.player_name);
      const _cb = (candsByNorm[_nn] ||= {});
      if (!_cb[k]) _cb[k] = { key: k, position: r.position || posByKey[k] || null };
      const _last = _nn.split(' ').pop();
      if (_last && _last.length >= 3) { const _lst = (candsByLast[_last] ||= []); if (!_lst.some(c => c.key === k)) _lst.push({ key: k, position: r.position || posByKey[k] || null, team: r.team_abbr }); }
      // trailing games for volumeSecurity (map carries->rush_attempts already named)
      (trailingByKey[k] ||= []).push({
        targets: num(r.targets), target_share: num(r.target_share), air_yards_share: num(r.air_yards_share),
        rush_attempts: num(r.rush_attempts), pass_attempts: num(r.pass_attempts), receptions: num(r.receptions),
      });
      // cpoe rolling (QB accuracy)
      const c = num(r.cpoe); if (c != null) { (cpoeAccum[k] ||= []).push(c); }
    }
    for (const [k, arr] of Object.entries(cpoeAccum)) cpoeByKey[k] = arr.slice(0, 8).reduce((a, x) => a + x, 0) / Math.min(arr.length, 8);
    for (const [k, arr] of Object.entries(trailingByKey)) {
      trailingByKey[k] = arr.slice(0, 8);
      const t = arr.slice(0, 6).map(g => g.targets).filter(Number.isFinite);
      recentTargetsByKey[k] = t.length ? Math.round(t.reduce((a, x) => a + x, 0) / t.length) : null;
    }
    // current-season cumulative -> milestone pull per family (context-conditioning channel)
    for (const k of Object.keys(cumByKey)) {
      const played = (playedWeeks[k] && playedWeeks[k].size) || 0;
      const gl = Math.max(0, 17 - played);
      milestoneByKey[k] = {
        receiving_yards: milestonePull(cumByKey[k].receiving_yards, gl, 'receiving_yards'),
        rushing_yards: milestonePull(cumByKey[k].rushing_yards, gl, 'rushing_yards'),
        passing_yards: 0,
      };
    }
    // season totals (latest season only) for archetype
    const bySeasonKey = {};
    for (const r of rows) {
      if (Number(r.season) !== latestSeason) continue;
      const k = r.player_key;
      const s = (bySeasonKey[k] ||= { position: r.position, games: 0, rushing_yards: 0, receiving_yards: 0, passing_yards: 0, targets: 0, carries: 0 });
      s.games += 1;
      s.rushing_yards += num(r.rushing_yards) || 0;
      s.receiving_yards += num(r.receiving_yards) || 0;
      s.passing_yards += num(r.passing_yards) || 0;
      s.targets += num(r.targets) || 0;
      s.carries += num(r.rush_attempts) || 0;
    }
    Object.assign(seasonByKey, bySeasonKey);
  }
  const slateKeys = [...new Set(Object.values(nameToKey))];
  if (!slateKeys.length) return null;

  // ---- team -> primary QB (for receiver checkdown routing + team QB cpoe) ----
  const slateTeams = [...new Set(Object.values(nameToTeam))];
  const oppTeams = [...new Set(slateTeams.map(t => oppByTeam[t]).filter(Boolean))];
  const allTeams = [...new Set([...slateTeams, ...oppTeams])];
  const teamFilter = allTeams.length ? `&team_abbr=in.(${inList(allTeams)})` : '';
  const teamQbKey = {};
  if (slateTeams.length) {
    const qbRows = await qSafe(`nfl_player_games?position=eq.QB&team_abbr=in.(${inList(slateTeams)})&order=season.desc,week.desc&select=player_key,team_abbr,pass_attempts,cpoe&limit=4000`);
    const attByTeamKey = {};
    for (const r of qbRows) {
      const t = fixAbbr(r.team_abbr); if (!t) continue;
      const acc = (attByTeamKey[t] ||= {});
      acc[r.player_key] = (acc[r.player_key] || 0) + (num(r.pass_attempts) || 0);
      if (cpoeByKey[r.player_key] == null && num(r.cpoe) != null) cpoeByKey[r.player_key] = num(r.cpoe);
    }
    for (const [t, acc] of Object.entries(attByTeamKey)) {
      teamQbKey[t] = Object.entries(acc).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    }
  }
  const qbKeys = [...new Set(Object.values(teamQbKey).filter(Boolean))];

  // ---- CURRENT environment (trailed to now) + norms — the context-conditioned target ----
  // z-score TONIGHT'S env with the IDENTICAL norms the pool build persisted, else the
  // distance metric is comparing different scales. env = mean of the last <=6 weekly rows.
  let normsByMetric = {}, curTeamEnvZ = {}, curQbEnvZ = {};
  try {
    for (const r of await qSafe(`nfl_env_norms?select=metric,mean,sd`)) normsByMetric[r.metric] = { mean: num(r.mean), sd: num(r.sd) };
    const zf = (v, metric) => { const n = normsByMetric[metric]; if (!n || n.sd == null || v == null) return null; return +(((v - n.mean) / n.sd)).toFixed(4); };
    const avgLast6 = (arr, key) => { const xs = arr.slice(0, 6).map(x => num(x[key])).filter(Number.isFinite); return xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null; };
    const twe = allTeams.length ? await qSafe(`nfl_team_week_env?team_abbr=in.(${inList(allTeams)})&order=season.desc,week.desc&select=team_abbr,season,week,proe,plays,sack_rate_allowed`) : [];
    const twByTeam = {}; for (const r of twe) (twByTeam[r.team_abbr] ||= []).push(r);
    for (const [t, arr] of Object.entries(twByTeam)) {
      const sackZ = zf(avgLast6(arr, 'sack_rate_allowed'), 'sack');
      curTeamEnvZ[t] = { env_proe: zf(avgLast6(arr, 'proe'), 'proe'), env_pace: zf(avgLast6(arr, 'plays'), 'pace'), env_passblock: sackZ == null ? null : +(-sackZ).toFixed(4) };
    }
    const qkeys = [...new Set([...slateKeys, ...qbKeys])];
    const qwe = qkeys.length ? await qSafe(`nfl_qb_week_env?player_key=in.(${inList(qkeys)})&order=season.desc,week.desc&select=player_key,season,week,adot,deep_comp_pct,cpoe`) : [];
    const qwByKey = {}; for (const r of qwe) (qwByKey[r.player_key] ||= []).push(r);
    for (const [k, arr] of Object.entries(qwByKey)) {
      curQbEnvZ[k] = { env_qb_adot: zf(avgLast6(arr, 'adot'), 'qb_adot'), env_qb_deepconnect: zf(avgLast6(arr, 'deep_comp_pct'), 'qb_deep'), env_qb_cpoe: zf(avgLast6(arr, 'cpoe'), 'qb_cpoe') };
    }
  } catch (_) {}


  // ---- feature rows for the slate players (target features; position) ----
  // PAGED — a single request caps at 1000 rows, which silently dropped players whose
  // vectors sorted past the cap and made them read 'baseline pending' despite having data.
  // Page fully (ordered by player_key so each player's rows group; season/week desc so the
  // FIRST row per player+family below is the most recent).
  let feats = [];
  for (let start = 0; start < 40000; start += 1000) {
    let chunk = [];
    try {
      chunk = await fetch(`${b}/rest/v1/nfl_feature_vectors?player_key=in.(${inList(slateKeys)})&order=player_key.asc,season.desc,week.desc&select=player_key,prop_type,season,week,volume_floor_score,feature_json`, {
        headers: { ...H, 'Range-Unit': 'items', Range: `${start}-${start + 999}` },
      }).then(r => r.ok ? r.json() : []);
    } catch (_) { chunk = []; }
    if (!Array.isArray(chunk) || !chunk.length) break;
    feats = feats.concat(chunk);
    if (chunk.length < 1000) break;
  }
  // Keep the most-recent row PER (player, family). A QB has both passing and
  // rushing vectors; his passing prop must search the passing pool with his
  // passing features, his rushing prop the rushing pool — not one shared row.
  const featByKeyFam = {};   // player_key -> { prop_type -> { features, recentTargets } }
  const featByKey = {};      // player_key -> any row (for the resolved-count diagnostic only)
  for (const r of feats) {
    const fam = r.prop_type;
    const perFam = (featByKeyFam[r.player_key] ||= {});
    if (perFam[fam]) continue; // first = most recent for THIS family
    const fj = r.feature_json || {};
    perFam[fam] = {
      features: { volume_floor: num(r.volume_floor_score), recent_form: num(fj.recent_form), skill_tshare: num(fj.skill_tshare), skill_ays: num(fj.skill_ays), skill_carry: num(fj.skill_carry) },
      recentTargets: recentTargetsByKey[r.player_key] ?? null,
      // raw baseline pieces for the snapshot: 6-game trailing average BEFORE his latest game, plus that game
      trailing: num(fj.trailing_yards), trailingGames: num(fj.trailing_games), lastGame: num(fj.outcome_yards), fvSeason: r.season ?? null, fvWeek: r.week ?? null,
    };
    if (!featByKey[r.player_key]) featByKey[r.player_key] = perFam[fam];
  }
  if (!Object.keys(featByKeyFam).length) return null;

  // ---- aggregate tables (scoped), plus player-level pressure/quality ----
  const [tendRows, covRows, supRows, schemeRows, penRows, teamPressRows, recQualRows, qbPressRows] = await Promise.all([
    qSafe(`nfl_team_tendencies?select=team_abbr,season,proe_pct,plays_per_game,identity&order=season.desc${teamFilter}`),
    qSafe(`nfl_defense_coverage_by_pos?select=team_abbr,season,pos_group,yards_per_target,catch_rate_allowed&order=season.desc${teamFilter}`),
    qSafe(`nfl_defense_suppression?select=team_abbr,season,pass_epa_allowed,pass_success_allowed,sack_rate,qb_hit_rate,rush_epa_allowed,rush_success_allowed,ypc_allowed&order=season.desc${teamFilter}`),
    qSafe(`nfl_defense_scheme?select=team_abbr,season,man_rate,zone_rate,blitz_rate,heavy_box_rate,pressure_rate,cover1_share,cover2_share,cover3_share,cover4_share&order=season.desc${teamFilter}`),
    qSafe(`nfl_team_penalty_drag?select=team_abbr,season,nullify_pct,top_penalty&order=season.desc${teamFilter}`),
    qSafe(`nfl_team_pressure?select=team_abbr,season,pressure_rate,sack_rate,sack_pct_allowed&order=season.desc${teamFilter}`),
    qSafe(`nfl_receiver_quality?player_key=in.(${inList(slateKeys)})&order=season.desc&select=player_key,position,rec_cpoe,offense_pct_mean,offense_pct_sd`),
    qSafe(`nfl_qb_pressure_profile?player_key=in.(${inList([...new Set([...slateKeys, ...qbKeys])])})&order=season.desc&select=player_key,te_share_clean,te_share_pressured,adot_clean,adot_pressured,sack_per_pressure,pressure_rate,times_sacked,times_pressured,attempts`),
  ]);

  const tendByTeam = firstBy(tendRows, r => r.team_abbr);
  const supByTeam = firstBy(supRows, r => r.team_abbr);
  const scoringRows = await qSafe(`nfl_team_scoring?select=team_abbr,season,points_for_pg,points_against_pg,off_epa_play,plays_pg&order=season.desc${teamFilter}`);
  const scoringByTeam = firstBy(scoringRows, r => r.team_abbr);
  // injuries (server-side, from the ingest — ESPN 403s Vercel directly) + defender impact
  const injRows = await qSafe(`nfl_injuries?select=player_key,player_name,team_abbr,position,status,status_raw,detail,updated_at&order=updated_at.desc`);
  const injuryByName = {}; for (const r of injRows) injuryByName[r.player_key] = r;
  // For the pick snapshot: who on each offense is on the injury report RIGHT NOW. This is the
  // information that can't be rebuilt later (statuses change hourly), so it's recorded at capture.
  const injuriesByTeam = {};
  for (const r of injRows) {
    const pos = String(r.position || '').toUpperCase();
    if (!['QB', 'WR', 'TE', 'RB', 'FB'].includes(pos) || !r.status || r.status === 'active') continue;
    (injuriesByTeam[fixAbbr(r.team_abbr)] ||= []).push({ name: r.player_name, key: r.player_key, pos, status: r.status, raw: r.status_raw || null });
  }
  const defImpRows = allTeams.length ? await qSafe(`nfl_defender_impact?team=in.(${inList(allTeams)})&order=season.desc,impact_score.desc&select=player_id,player_name,team,pos_group,season,snap_share,impact_score,impact_type`) : [];
  // REAL coverage quality (PFR advanced def: passer-rating/yds-per-target allowed when thrown at).
  // Replaces the inverted event-based coverage score for the shadow gate. Keep the latest season
  // per player (shadow_score 0..1; ~0.80+ = lockdown).
  const covQualRows = await qSafe(`nfl_coverage_quality?order=season.desc&select=player_key,player_name,shadow_score,shadow_tier,rating_allowed`);
  const coverageByName = {};
  for (const r of covQualRows) if (!coverageByName[r.player_key]) coverageByName[r.player_key] = { name: r.player_name, score: Number(r.shadow_score) || 0, tier: r.shadow_tier, rating: r.rating_allowed };
  // QB recent-form skill score (rolling last-8 dakota/EPA) — 'is he playing well NOW', not tenure
  const qbFormRows = await qSafe(`nfl_qb_form?select=player_key,player_name,qb_form,tier,updated_at&order=updated_at.desc`);
  const qbFormByName = {};
  for (const r of qbFormRows) qbFormByName[r.player_key] = { form: Number(r.qb_form), tier: r.tier };
  // MATCHUP HISTORY — how each player does vs a KIND of defense (large-sample archetype splits).
  // matchupByKey[player_key][prop_family][axis][bucket] = { delta, games }
  const mhRows = slateKeys.length ? await qSafe(`nfl_matchup_history?player_key=in.(${inList(slateKeys)})&select=player_key,prop_family,axis,bucket,games,delta_vs_self`) : [];
  const matchupByKey = {};
  for (const r of mhRows) { (((matchupByKey[r.player_key] ||= {})[r.prop_family] ||= {})[r.axis] ||= {})[r.bucket] = { delta: Number(r.delta_vs_self), games: r.games }; }
  // Classify each team's DEFENSE into archetype buckets from LEAGUE-WIDE suppression + pressure
  // (latest season), tiered by 33/67 percentile — mirrors build_matchup_history exactly so the
  // slate looks up the right bucket. Pull all teams (not just slate) so percentiles are real.
  const defDirRows = await qSafe(`nfl_defense_directional?select=team_abbr,games,wr_outside_pg,wr_outside_soft_games,wr_inside_pg,wr_inside_soft_games,rb_inside_ypc,rb_inside_att,rb_outside_ypc,rb_outside_att`);
  const defDirByTeam = {};
  for (const r of defDirRows) defDirByTeam[fixAbbr(r.team_abbr)] = { games: r.games, wrOut: num(r.wr_outside_pg), wrOutSoft: r.wr_outside_soft_games, wrIn: num(r.wr_inside_pg), wrInSoft: r.wr_inside_soft_games, rbInYpc: num(r.rb_inside_ypc), rbInAtt: r.rb_inside_att, rbOutYpc: num(r.rb_outside_ypc), rbOutAtt: r.rb_outside_att };
  const plrDirRows = await qSafe(`nfl_player_direction?select=player_key,position,outside_pct,inside_pct,sample`);
  const plrDirByKey = {};
  for (const r of plrDirRows) plrDirByKey[r.player_key] = { pos: r.position, outPct: num(r.outside_pct), inPct: num(r.inside_pct), sample: r.sample };
  const defVsRoleRows = await qSafe(`nfl_defense_vs_role?select=team_abbr,role_rank,avg_yds,games,soft_games,consistency,top_games`);
  const defVsRoleByTeam = {};
  for (const r of defVsRoleRows) {
    let vals = []; try { vals = typeof r.top_games === 'string' ? JSON.parse(r.top_games) : (r.top_games || []); } catch (_) {}
    ((defVsRoleByTeam[fixAbbr(r.team_abbr)] ||= {})[r.role_rank] = { avg: num(r.avg_yds), games: r.games, soft: r.soft_games, consistency: num(r.consistency), vals });
  }
  const defVsPosRows = await qSafe(`nfl_defense_vs_pos?select=team_abbr,position,avg_w3,avg_w5,avg_w10,top_players`);
  const defVsPosByTeam = {};
  for (const r of defVsPosRows) {
    let top = []; try { top = typeof r.top_players === 'string' ? JSON.parse(r.top_players) : (r.top_players || []); } catch (_) {}
    ((defVsPosByTeam[fixAbbr(r.team_abbr)] ||= {})[r.position] = { w3: num(r.avg_w3), w5: num(r.avg_w5), w10: num(r.avg_w10), top });
  }
  const defPaceRows = await qSafe(`nfl_defense_pace?select=team_abbr,pass_att_pg,plays_pg,volume_tier`);
  const defPaceByTeam = {};
  for (const r of defPaceRows) defPaceByTeam[fixAbbr(r.team_abbr)] = { passAttPg: num(r.pass_att_pg), playsPg: num(r.plays_pg), volumeTier: r.volume_tier };
  const defFormRows = await qSafe(`nfl_defense_form?select=team_abbr,pass_form_tier,rush_form_tier,form_pass_epa_allowed,form_rush_epa_allowed,last_season,last_week,updated_at&order=updated_at.desc`);
  const defFormByTeam = {};
  for (const r of defFormRows) defFormByTeam[fixAbbr(r.team_abbr)] = { pass: r.pass_form_tier, rush: r.rush_form_tier, passEpa: num(r.form_pass_epa_allowed), rushEpa: num(r.form_rush_epa_allowed), week: r.last_week };
  // DATA FRESHNESS — a recency signal is only good if the game-day build actually landed. If a
  // table hasn't been written in over ~8 days, the automated build silently failed and the gate is
  // running on stale data. Measure it here so the app can WARN (observable automation).
  const _freshOf = (rows) => {
    const ts = rows && rows.length ? rows.map(r => Date.parse(r.updated_at)).filter(x => isFinite(x)) : [];
    if (!ts.length) return { updatedAt: null, ageDays: null, stale: true, missing: !rows || !rows.length };
    const newest = Math.max(...ts), ageDays = (Date.now() - newest) / 86400000;
    return { updatedAt: new Date(newest).toISOString(), ageDays: +ageDays.toFixed(1), stale: ageDays > 8, missing: false };
  };
  // Loaded BEFORE the freshness block reads it (reading a const before its declaration threw at runtime
  // and silently took the whole engine down: every pick showed 'analysis pending').
  const allSupp = await qSafe(`nfl_defense_suppression?order=season.desc&select=team_abbr,season,pass_epa_allowed,rush_epa_allowed,ypc_allowed`);
  // SEASON-TIER freshness: the suppression table carries a season. If its latest season is behind
  // the current NFL season, the pass_d/run_d tiers are stale (the 'built on 2025, never rebuilt for
  // 2026' bug). This is what makes the automation OBSERVABLE — a forgotten/failed Tuesday build shows.
  const _nflSeason = (function () { const d = new Date(); return d.getUTCMonth() >= 2 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; })();
  const _suppSeason = (allSupp && allSupp.length) ? Math.max(...allSupp.map(r => r.season)) : null;
  const dataFreshness = {
    defenseForm: _freshOf(defFormRows),
    qbForm: _freshOf(qbFormRows),
    injuries: _freshOf(injRows),
    seasonTiers: { season: _suppSeason, currentSeason: _nflSeason, stale: (_suppSeason != null && _suppSeason < _nflSeason), missing: _suppSeason == null },
    featureVectors: (function () {
      // The comp engine's player features. If these lag the games already played, every projection is
      // built on stale player data. Reference = newest week in defense form (rebuilt every game day).
      const fv = feats.reduce((m, r) => Math.max(m, (Number(r.season) || 0) * 100 + (Number(r.week) || 0)), 0);
      const ref = defFormRows.reduce((m, r) => Math.max(m, (Number(r.last_season) || 0) * 100 + (Number(r.last_week) || 0)), 0);
      if (!fv) return { missing: true, stale: true };
      const fvS = Math.floor(fv / 100), fvW = fv % 100, refS = Math.floor(ref / 100), refW = ref % 100;
      const stale = fvS < _nflSeason || (ref > 0 && fv < ref);
      return { season: fvS, week: fvW, refSeason: refS || null, refWeek: refW || null, stale, missing: false };
    })(),
  };
  // MATCHUP NOTES (context for the card, not a verdict input): opponent YPC allowed with league rank,
  // and the opponent's secondary on the injury report with coverage tier where known.
  const ypcByTeam = (function () {
    const latest = allSupp.length ? Math.max(...allSupp.map(r => r.season)) : null;
    const rows = allSupp.filter(r => r.season === latest && isFinite(Number(r.ypc_allowed)));
    const sorted = [...rows].sort((a, b) => Number(a.ypc_allowed) - Number(b.ypc_allowed));   // rank 1 = stingiest
    const lg = rows.length ? rows.reduce((s, r) => s + Number(r.ypc_allowed), 0) / rows.length : null;
    const out = {};
    sorted.forEach((r, i) => { out[fixAbbr(r.team_abbr)] = { ypc: +Number(r.ypc_allowed).toFixed(2), rank: i + 1, of: sorted.length, lg: lg != null ? +lg.toFixed(2) : null, season: latest }; });
    return out;
  })();
  const secondaryInjByTeam = {};
  for (const r of injRows) {
    const pos = String(r.position || '').toUpperCase();
    if (!['CB', 'S', 'FS', 'SS', 'DB', 'SAF', 'NB'].includes(pos) || !r.status || r.status === 'active') continue;
    const cq = coverageByName[_norm(r.player_name)] || null;
    (secondaryInjByTeam[fixAbbr(r.team_abbr)] ||= []).push({ name: r.player_name, pos, status: r.status, tier: cq ? cq.tier : null });
  }
  const profRows = await qSafe(`nfl_matchup_profile?select=kind,key,data`);
  const teamProfile = {}, playerProfile = {};
  let leagueMeta = null;
  for (const r of profRows) { if (r.kind === 'team') teamProfile[fixAbbr(r.key)] = r.data; else if (r.kind === 'player') playerProfile[r.key] = r.data; else if (r.kind === 'meta' && r.key === 'league') leagueMeta = r.data; }
  const allPress = await qSafe(`nfl_team_pressure?order=season.desc&select=team_abbr,season,pressure_rate`);
  const defenseArchetypeByTeam = (function () {
    const latest = allSupp.length ? Math.max(...allSupp.map(r => r.season)) : null;
    const supp = allSupp.filter(r => r.season === latest);
    const press = allPress.filter(r => r.season === (allPress.length ? Math.max(...allPress.map(x => x.season)) : null));
    const pct = (arr, p) => { const s = arr.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(p * (s.length - 1))] : null; };
    const passVals = supp.map(r => Number(r.pass_epa_allowed)).filter(v => isFinite(v));
    const rushVals = supp.map(r => Number(r.rush_epa_allowed)).filter(v => isFinite(v));
    const prsVals = press.map(r => Number(r.pressure_rate)).filter(v => isFinite(v));
    const pQ1 = pct(passVals, 0.33), pQ2 = pct(passVals, 0.67);
    const rQ1 = pct(rushVals, 0.33), rQ2 = pct(rushVals, 0.67);
    const gQ1 = pct(prsVals, 0.33), gQ2 = pct(prsVals, 0.67);
    const out = {};
    for (const r of supp) {
      const pe = Number(r.pass_epa_allowed), re = Number(r.rush_epa_allowed);
      const _ta = fixAbbr(r.team_abbr);
      (out[_ta] ||= {}).pass_d = !isFinite(pe) ? 'avg_pass_d' : (pe <= pQ1 ? 'elite_pass_d' : (pe >= pQ2 ? 'soft_pass_d' : 'avg_pass_d'));  // low EPA allowed = elite
      out[_ta].run_d = !isFinite(re) ? 'avg_run_d' : (re <= rQ1 ? 'stout_run_d' : (re >= rQ2 ? 'soft_run_d' : 'avg_run_d'));
    }
    for (const r of press) { const pr = Number(r.pressure_rate); (out[fixAbbr(r.team_abbr)] ||= {}).rush_pressure = !isFinite(pr) ? 'avg_rush' : (pr <= gQ1 ? 'low_rush' : (pr >= gQ2 ? 'high_rush' : 'avg_rush')); }
    return out;
  })();
  const defImpByTeam = {}; const _defSeen = new Set();
  for (const r of defImpRows) { if (_defSeen.has(r.player_id)) continue; _defSeen.add(r.player_id); if (!r.team) continue; (defImpByTeam[r.team] ||= []).push(r); }
  const schemeByTeam = firstBy(schemeRows, r => r.team_abbr);
  const penByTeam = firstBy(penRows, r => r.team_abbr);
  const teamPressByTeam = firstBy(teamPressRows, r => r.team_abbr);
  const recQualByKey = firstBy(recQualRows, r => r.player_key);
  const qbPressRaw = firstBy(qbPressRows, r => r.player_key);
  // normalize qb pressure fields to the shapes nflPressureDynamics expects
  const qbPressByKey = {};
  for (const [k, r] of Object.entries(qbPressRaw)) {
    qbPressByKey[k] = {
      te_share_clean: num(r.te_share_clean), te_share_pressured: num(r.te_share_pressured),
      adot_clean: num(r.adot_clean), adot_pressured: num(r.adot_pressured),
      sack_per_pressure: num(r.sack_per_pressure), pressure_rate: num(r.pressure_rate),
      times_sacked: num(r.times_sacked), times_pressured: num(r.times_pressured),
      dropbacks: num(r.attempts),
    };
  }
  // coverage -> { team: { WR, TE, RB } }
  // POSITION-SPLIT DEFENSE TIER — 'soft pass D' is too blunt: a defense can be elite vs outside WRs
  // and soft vs the slot/TE. Tier each team vs each pos_group (WR/TE/RB) by yards-per-target allowed,
  // percentiled across the league. This turns the gate from 'soft vs the pass' into 'soft vs THIS
  // receiver's position' — the free completion of a table already loaded.
  const posDefTierByTeam = (function () {
    const latest = covRows.length ? Math.max(...covRows.map(r => r.season)) : null;
    const rows = covRows.filter(r => r.season === latest);
    const pct = (arr, p) => { const s = arr.filter(x => x != null && isFinite(x)).sort((a, b) => a - b); return s.length ? s[Math.floor(p * (s.length - 1))] : null; };
    const out = {};
    for (const pg of ['WR', 'TE', 'RB']) {
      const grp = rows.filter(r => r.pos_group === pg);
      const vals = grp.map(r => num(r.yards_per_target)).filter(v => v != null && isFinite(v));
      const q1 = pct(vals, 0.33), q2 = pct(vals, 0.67);   // low ypt allowed = elite coverage vs that pos
      for (const r of grp) {
        const v = num(r.yards_per_target);
        const tier = (v == null || !isFinite(v)) ? 'avg' : (v <= q1 ? 'elite' : (v >= q2 ? 'soft' : 'avg'));
        ((out[fixAbbr(r.team_abbr)] ||= {})[pg] = { tier, ypt: v });
      }
    }
    return out;
  })();
  const coverageByTeam = {};
  for (const r of covRows) { const t = r.team_abbr; (coverageByTeam[t] ||= {}); if (!coverageByTeam[t][r.pos_group]) coverageByTeam[t][r.pos_group] = { yards_per_target: num(r.yards_per_target), catch_rate_allowed: num(r.catch_rate_allowed) }; }

  // ---- explosive / chunk-play tables ----
  const [recExplRows, qbDeepRows, defExplRows] = await Promise.all([
    qSafe(`nfl_receiver_explosive?player_key=in.(${inList(slateKeys)})&order=season.desc&select=player_key,pos_group,adot,deep_target_rate,explosive_catch_rate,breakaway_rate,yprc,explosiveness_score`),
    qSafe(`nfl_qb_deepball?player_key=in.(${inList([...new Set([...slateKeys, ...qbKeys])])})&order=season.desc&select=player_key,adot,deep_att_rate,deep_comp_pct,deep_ypa,deepball_score,deep_connect_score`),
    qSafe(`nfl_defense_explosive_allowed?select=team_abbr,season,pos_group,deep_target_rate_allowed,explosive_catch_rate_allowed&order=season.desc${teamFilter}`),
  ]);
  const recExplByKey = firstBy(recExplRows, r => r.player_key);
  const qbDeepByKey = firstBy(qbDeepRows, r => r.player_key);
  // defense explosive-allowed, with a league z per pos_group on explosive_catch_rate_allowed
  // (the matchup amplifier the tail model reads as oppAllowed._z)
  const explByTeam = {};
  {
    const byPos = { WR: [], TE: [], RB: [] };
    for (const r of defExplRows) if (byPos[r.pos_group]) byPos[r.pos_group].push(num(r.explosive_catch_rate_allowed));
    const stat = arr => { const xs = arr.filter(Number.isFinite); if (xs.length < 4) return null; const m = xs.reduce((a, x) => a + x, 0) / xs.length; const sd = Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length) || 1; return { m, sd }; };
    const st = { WR: stat(byPos.WR), TE: stat(byPos.TE), RB: stat(byPos.RB) };
    for (const r of defExplRows) {
      const t = r.team_abbr; (explByTeam[t] ||= {});
      if (!explByTeam[t][r.pos_group]) {
        const s = st[r.pos_group]; const v = num(r.explosive_catch_rate_allowed);
        explByTeam[t][r.pos_group] = {
          explosive_catch_rate_allowed: v,
          deep_target_rate_allowed: num(r.deep_target_rate_allowed),
          _z: (s && v != null) ? +(((v - s.m) / s.sd)).toFixed(3) : null,
        };
      }
    }
  }

  // ---- comp pool (deterministic full paging; 2D features + realized outcome) ----
  const compPoolByPos = { QB: [], RB: [], WR: [], TE: [], QBC: [], RBC: [] };
  for (const [fam, pos] of [['passing_yards', 'QB'], ['rushing_yards', 'RB'], ['receiving_yards', 'WR'], ['pass_rush_yards', 'QBC'], ['rush_rec_yards', 'RBC']]) {
    for (let start = 0; start < 60000; start += 1000) {
      let chunk = [];
      try {
        chunk = await fetch(`${b}/rest/v1/nfl_feature_vectors?prop_type=eq.${fam}&order=player_key.asc,season.asc,week.asc&select=volume_floor_score,feature_json`, {
          headers: { ...H, 'Range-Unit': 'items', Range: `${start}-${start + 999}` },
        }).then(r => r.ok ? r.json() : []);
      } catch (_) { chunk = []; }
      if (!chunk.length) break;
      for (const r of chunk) {
        const fj = r.feature_json || {};
        const outcome = Number(fj.outcome_yards ?? fj.trailing_yards);
        if (!Number.isFinite(outcome)) continue;
        compPoolByPos[pos].push({ position: pos, features: poolFeatures(r.volume_floor_score, fj), outcome });
      }
      if (chunk.length < 1000) break;
    }
  }
  compPoolByPos.TE = compPoolByPos.WR;
  if (!compPoolByPos.QB.length && !compPoolByPos.RB.length && !compPoolByPos.WR.length) return null;

  const _famPos = fam => (fam === 'passing_yards' || fam === 'pass_rush_yards') ? ['QB']
    : (fam === 'rushing_yards' || fam === 'rush_rec_yards') ? ['RB', 'FB', 'QB']
    : (fam === 'receiving_yards') ? ['WR', 'TE', 'RB', 'FB'] : [];
  // suffix- and collision-tolerant resolver: prefers the position the prop implies
  const resolveKey = (name, fam, team) => {
    const nn = normName(name);
    const cb = candsByNorm[nn];
    if (cb) {
      const arr = Object.values(cb); if (arr.length === 1) return arr[0].key;
      const want = _famPos(fam); const m = want.length ? arr.find(c => want.includes(c.position)) : null;
      return (m || arr[0]).key;
    }
    // FALLBACK — exact normalized name missed (PP spelling/nickname differs). Match on last name,
    // and ACCEPT only when position or team confirms it, so we recover real players (Germie
    // Bernard, Eli Raridon) without mis-resolving to the wrong same-last-name player.
    const parts = nn.split(' '); const last = parts[parts.length - 1];
    if (last && last.length >= 3 && candsByLast[last]) {
      const want = _famPos(fam); const tm = fixAbbr(team);
      const scored = candsByLast[last].map(c => ({ c, s: (tm && c.team === tm ? 2 : 0) + (want.includes(c.position) ? 1 : 0) }))
                                      .sort((a, b) => b.s - a.s);
      const best = scored[0];
      if (best && best.s >= 1) return best.c.key;   // require position OR team agreement
    }
    return null;
  };

  return {
    ready: true, season: latestSeason || null, resolveKey, dataFreshness, homeByTeam,
    // #4 static stadium roof (deterministic, free). dome = fixed indoor; closed = retractable
    // (usually shut in cold/heat). Everything else outdoor. Only used for the mild pass-friendly
    // (no-wind) signal; live wind is a forecast-API integration not yet wired.
    ROOF_BY_TEAM: { ATL:'dome', DET:'dome', MIN:'dome', NO:'dome', LV:'dome', ARI:'closed', DAL:'closed', HOU:'closed', IND:'closed', LAR:'closed' },
    nameToKey, nameToTeam, posByName, posByKey, cpoeByKey, teamQbKey,
    trailingByKey, seasonByKey, featByKey, featByKeyFam, recQualByKey, qbPressByKey,
    oddsByTeam, oppByTeam, homeByTeam, availability, milestoneByKey, curTeamEnvZ, curQbEnvZ, roleByName,
    tendByTeam, supByTeam, scoringByTeam, injuryByName, injuriesByTeam, ypcByTeam, secondaryInjByTeam, teamProfile, playerProfile, leagueMeta, defImpByTeam, coverageByName, qbFormByName, matchupByKey, defenseArchetypeByTeam, posDefTierByTeam, defFormByTeam, defPaceByTeam, defVsPosByTeam, defVsRoleByTeam, defDirByTeam, plrDirByKey, posByName, schemeByTeam, penByTeam, teamPressByTeam, coverageByTeam,
    recExplByKey, qbDeepByKey, explByTeam,
    compPoolByPos,
  };
}

// ---- name normalizer shared by the depth-chart + staleness helpers ----
function _norm(s) {
  return String(s || '').toLowerCase().replace(/[.'`]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
}

// ---- ESPN depth charts -> current role map: name -> { team, posGroup, rank } ----
// roster (site API: id->name) + depthcharts (core API: ordered $refs). Best-effort;
// a failed team is skipped and the gate falls back to the free team-change signal.
// CONFIRM the two endpoint shapes against a live response before trusting.
async function fetchDepthChartRoles(teams, idByAbbr, seasonYear) {
  const roleByName = {};
  const POSG = { qb: 'QB', rb: 'RB', wr: 'WR', te: 'TE', fb: 'RB', lcb: 'CB', rcb: 'CB', nb: 'SLOT' };
  const yr = seasonYear || new Date().getFullYear();
  await Promise.all((teams || []).map(async (abbr) => {
    const id = idByAbbr && idByAbbr[abbr];
    if (!id) return;
    try {
      const roster = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/${id}/roster`).then(r => r.ok ? r.json() : null);
      const idToName = {};
      for (const grp of (roster?.athletes || [])) for (const a of (grp.items || [])) { if (a && a.id) idToName[String(a.id)] = a.displayName || a.fullName || null; }
      const dc = await fetch(`https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/seasons/${yr}/teams/${id}/depthcharts?lang=en&region=us`).then(r => r.ok ? r.json() : null);
      for (const item of (dc?.items || [])) {
        const positions = item.positions || {};
        for (const posKey of Object.keys(positions)) {
          const pg = POSG[String(posKey).toLowerCase()];
          if (!pg) continue;
          const ats = (positions[posKey].athletes || []).slice().sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
          ats.forEach((entry, i) => {
            const ref = entry && entry.athlete && entry.athlete.$ref;
            const m = ref && String(ref).match(/athletes\/(\d+)/);
            const nm = m && idToName[m[1]];
            if (!nm) return;
            const key = _norm(nm);
            const rank = entry.rank != null ? entry.rank : (i + 1);
            if (!roleByName[key] || rank < roleByName[key].rank) roleByName[key] = { team: abbr, posGroup: pg, rank };
          });
        }
      }
    } catch (_) {}
  }));
  return roleByName;
}

// ---- FEATURED gate: which picks EARN a Tonight's-Card spot (stricter than the tier) ----
// Receivers: stable, high target share. RBs: steady carries (not committee) + a supportive
// script OR a favorable matchup. QBs: stand down on overs (they keep going under — unders
// model pending). Stale reads and thin data never feature. Everything still shows in the
// game cards; this only controls what gets PROMOTED.
// PROVEN EDGES — families validated ABOVE breakeven on the graded record. Only these earn the
// Proven Edge card. Everything else is analyzed + shown in the game cards but NOT promoted until it
// clears breakeven. GROW this set as families validate (currently: single-stat rushing overs,
// 53.7% over 147 graded; receiving/passing are ~breakeven and recalibrating — tracking, not proven).
// PROVEN EDGES are now MATCHUP-CONDITIONAL (from mining the graded record). The single biggest
// predictor of a yardage OVER is the OPPONENT'S DEFENSE TIER, not the player:
//   receiving/passing over -> hits vs SOFT pass D (CHI/ATL/IND ~70-83%), dies vs elite (NYJ/DEN 0-12%)
//   rushing over           -> hits vs soft/avg run D, fades vs a STOUT run D
// So a pass-game over only reaches the Proven Edge card in a SOFT pass-D matchup; a rushing over is
// held against a stout run D. This is the data-driven path to receiving/passing being profitable.
const COMBO_FAMS = new Set(['rush_rec_yards', 'pass_rush_yards']);

// RECENT-FORM BLEND — season tier says what a D is; recent form says what it's BEEN lately. When
// they DISAGREE (season-soft but tightened up, or season-elite but getting gashed), the matchup is
// no longer clean either way -> don't feature. When they AGREE, the read is stronger. Maps season
// buckets + form tiers onto a single decision.
function formBlend(seasonSoft, seasonElite, formTier) {
  // formTier: 'soft' | 'avg' | 'elite' | undefined
  if (!formTier) return seasonSoft ? 'feature' : (seasonElite ? 'fade' : 'neutral');
  if (seasonSoft && formTier === 'elite') return 'conflict';   // season-soft but locked-in lately
  if (seasonElite && formTier === 'soft') return 'conflict';   // season-elite but leaking lately
  if (seasonSoft && formTier !== 'elite') return 'feature';
  if (seasonElite && formTier !== 'soft') return 'fade';
  if (formTier === 'soft') return 'feature';                   // season-neutral but soft lately
  if (formTier === 'elite') return 'fade';
  return 'neutral';
}

// ============================================================================================
// PROVEN EDGE RULE (validated on 706 graded picks, weeks 1-4 of 2026).
//
// Investigation result: the market line is MORE accurate than the model on average (MAE 28.8 vs
// 31.5), and the model's disagreement with the line carries real information ONLY for rushing
// (corr +0.38). Receiving (corr -0.03) and combos carry none. So the card features exactly one
// segment — rushing UNDERS where the model sits 15+ yards below the line (standard lines only):
//
//   model 10+ below line  26-14 (65%)     model 15+ below line  18-6 (75%), 95% CI 55-88%
//   model 20+ below line  12-4  (75%)
// The two-way version looked like 28-12, but its OVER wins were discounted goblin lines (e.g.
// Saquon 20.5 vs a 78-yd average) that the live adapter drops; overs on standard lines are 0-1.
// Unders are clean by construction (PrizePicks only offers MORE on goblin/demon lines).
// Nearly all of the sample is weeks 1-2 — Week 5 is the rule's first true out-of-sample test.
//
// The gap is measured on the comp median BEFORE the matchup shave (comp.matchupAdj.from), because
// that is the exact quantity the rule was validated on — the shave was added after those games.
// Everything else (receiving, passing, combos, middle props) is held. Re-validate every week;
// widen or narrow only on graded evidence.
// ============================================================================================
// PROMOTED RULES — rules that have passed the frozen promotion test on NEW games (History shows
// "READY TO PROMOTE"). Flip a rule to true here to put its picks on the card as PLAY. One manual switch
// on purpose: graded history lives on the founder's device, not the server.
//   matchup_read: the side the ranked matchup factors favor (margin 2+). Backtest weeks 2-4 (mostly
//   1-game ranks): 82-93, 46.9%. NOT promoted. Grading live from Week 5 in History > WATCH.
// (PROMOTED_RULES / PROMO_LIVE are declared at the top of the file, next to ENGINE_REV.)

// The card gate: proven rule first; then any promoted rule; vetoes always win.
function computeFeatured(result, ctx) {
  const pr = computeProvenRule(result, ctx);
  if (pr.ok || pr.veto) return pr;
  const rd = ctx.matchupReport && ctx.matchupReport.read;
  const readOn = PROMOTED_RULES.matchup_read === true || (PROMOTED_RULES.matchup_read === 'auto' && PROMO_LIVE.matchup_read);
  if (readOn && rd && (rd.lean === 'OVER' || rd.lean === 'UNDER')) {
    const side = rd.lean === 'OVER' ? 'over' : 'under';
    return { ok: true, side, rule: 'matchup_read', gap: null,
             why: `matchup read ${rd.lean}: ${rd.over} factors for the over, ${rd.under} for the under — promoted rule` };
  }
  return pr;
}

// ---- GRADED HISTORY IN SUPABASE (nfl_prop_log) ----
const NFL_FLOOR = { passing_yards: 100, pass_rush_yards: 100, rushing_yards: 6, receiving_yards: 6, rush_rec_yards: 10 };
function sbCreds() {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SECRET_KEY;
  return url && key ? { url, H: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } } : null;
}
// Same record the browser used to keep (first capture wins; the SQL function locks it).
function nflLogRows(picks, totals, date) {
  const now = new Date().toISOString(), rows = [];
  for (const p of picks || []) {
    const v = p.verdict || {}, c = p.comp || {}, pt = p.propType;
    if (!NFL_FLOOR[pt] || c.median == null || v.line == null || Number(v.line) < NFL_FLOOR[pt]) continue;
    const proven = !!(p.featured && p.featured.ok === true);
    let lean = Number(c.median) >= Number(v.line) ? 'OVER' : 'UNDER';
    if (proven && p.featured.side) lean = p.featured.side === 'under' ? 'UNDER' : 'OVER';
    const tier = String(v.tier_candidate || 'none').toLowerCase();
    rows.push({ kind: 'prop', log_date: date, log_key: `${p.player_key || p.player}_${pt}`, prop_type: pt, entry: {
      date, player: p.player, team: p.team || null, opponent: p.opponent || null, market: p.propLabel, propType: pt,
      line: Number(v.line), projection: +Number(c.median).toFixed(1), p25: c.p25 ?? null, p75: c.p75 ?? null,
      edge: v.edge != null ? +Number(v.edge).toFixed(4) : null, lean, probOver: v.pOverAdjusted ?? v.pOver ?? null,
      tier, isBet: tier !== 'none', capped: !!p.cappedOpportunity,
      proven, provenRule: proven ? (p.featured.rule || null) : null, provenGap: proven ? (p.featured.gap ?? null) : null,
      reasonText: (p.card && p.card.summary) || '', dataCompleteness: p.dataCompleteness ?? null,
      lineSource: 'provided', capturedAt: now, snapshot: p.snapshot || null, engineRev: p.engineRev || null,
      matchupLean: (p.matchupReport && p.matchupReport.read) || null,
      advantage: p.advantage ? { score: p.advantage.score, side: p.advantage.side, strength: p.advantage.strength, n: p.advantage.n } : null,
      lineLatest: Number(v.line), lineLatestAt: now, snapshotLatest: p.snapshot || null,
      actual: null, result: null, error: null, graded: false } });
  }
  for (const t of totals || []) {
    if (!t || !t.homeTeam || !t.awayTeam || t.projected == null) continue;
    rows.push({ kind: 'total', log_date: date, log_key: [t.homeTeam, t.awayTeam].sort().join('@'), prop_type: 'game_total', entry: {
      date, home: t.homeTeam, away: t.awayTeam, projected: Number(t.projected), line: t.line != null ? Number(t.line) : null,
      lean: t.line != null ? (Number(t.projected) >= Number(t.line) ? 'OVER' : 'UNDER') : null,
      capturedAt: now, engineRev: ENGINE_REV, actual: null, error: null, result: null, graded: false } });
  }
  return rows;
}
async function logHistoryToSupabase(picks, totals, date) {
  const sb = sbCreds(); if (!sb) return { ok: false, why: 'no Supabase credentials' };
  const rows = nflLogRows(picks, totals, date); if (!rows.length) return { ok: true, n: 0 };
  try {
    const r = await fetch(`${sb.url}/rest/v1/rpc/nfl_log_upsert`, { method: 'POST', headers: sb.H, body: JSON.stringify({ rows }) });
    return r.ok ? { ok: true, n: rows.length } : { ok: false, why: `supabase ${r.status}` };
  } catch (e) { return { ok: false, why: String((e && e.message) || e) }; }   // never blocks the board
}
// The frozen promotion test, run on the shared graded record: n >= 40, Wilson 95% floor > 50%,
// and still > 50% with the single best week removed. Only Week 5+ picks (they carry a snapshot).
function promoTest(entries) {
  const n = entries.length, w = entries.filter(e => e.win).length;
  if (n < 40) return { pass: false, n, w, why: `testing (${n}/40)` };
  const p = w / n, z = 1.96, den = 1 + z * z / n, c = p + z * z / (2 * n), a = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)), lo = (c - a) / den;
  const wk = {}; for (const e of entries) { const k = Math.floor((Date.parse(e.date) / 86400000 - 5) / 7); (wk[k] ||= { w: 0, l: 0 }); e.win ? wk[k].w++ : wk[k].l++; }
  const best = Object.values(wk).reduce((b, x) => (x.w - x.l > b.w - b.l ? x : b), { w: 0, l: 0 });
  const rn = n - best.w - best.l, robust = rn > 0 && (w - best.w) / rn > 0.5;
  return { pass: lo > 0.5 && robust, n, w, rate: +p.toFixed(3), floor: +lo.toFixed(3), robust };
}
async function refreshPromotion() {
  if (Date.now() - PROMO_LIVE.at < 10 * 60 * 1000) return PROMO_LIVE;
  const sb = sbCreds(); if (!sb) return PROMO_LIVE;
  try {
    const sel = 'entry->>date,entry->>line,entry->>actual,entry->>excluded,entry->>propType,entry->matchupLean,entry->snapshot';
    const r = await fetch(`${sb.url}/rest/v1/nfl_prop_log?kind=eq.prop&graded=eq.true&select=${encodeURIComponent(sel)}&limit=20000`, { headers: sb.H });
    const rows = r.ok ? await r.json() : [];
    const es = rows.filter(x => x.snapshot && x.matchupLean && (x.matchupLean.lean === 'OVER' || x.matchupLean.lean === 'UNDER') && !x.excluded
        && x.actual != null && Number(x.line) >= (NFL_FLOOR[x.propType] || 0) && Number(x.actual) !== Number(x.line))
      .map(x => ({ date: x.date, win: x.matchupLean.lean === 'OVER' ? Number(x.actual) > Number(x.line) : Number(x.actual) < Number(x.line) }));
    const st = promoTest(es);
    PROMO_LIVE = { matchup_read: st.pass, status: st, at: Date.now() };
  } catch (_) { PROMO_LIVE.at = Date.now(); }
  return PROMO_LIVE;
}

// ---- GAME REPORT: one structured read of each game, built from measured stats ----
// Estimates (QB yards, TDs, big-run odds) are transparent formulas with their typical miss shown.
// Leans come from the tracked matchup read; only proven/promoted rules are labeled as bets.
function log5(a, b, lg) {
  if (![a, b, lg].every(x => x > 0 && x < 1)) return a;
  const x = (a * b) / lg, y = ((1 - a) * (1 - b)) / (1 - lg); return x / (x + y);
}
function buildGameReports(E, picks) {
  const T = E.teamProfile || {}, PP = E.playerProfile || {}, L = E.leagueMeta || {}, out = {};
  const byTeam = {}; for (const [k, p] of Object.entries(PP)) if (p.team) (byTeam[p.team] ||= []).push({ key: k, ...p });
  const seen = new Set();
  for (const home of Object.values(E.homeByTeam || {})) {
    if (!home || seen.has(home)) continue; seen.add(home);
    const away = E.oppByTeam[home]; if (!away) continue;
    const gk = [away, home].join('@'), od = E.oddsByTeam[home] || {}, total = Number(od.total), spH = Number(od.spread);
    const rep = { away, home, total: isFinite(total) ? total : null, teams: {} };
    const gp0 = (picks || []).filter(p => (p.team === home && p.opponent === away) || (p.team === away && p.opponent === home));
    for (const [team, opp, sp] of [[home, away, spH], [away, home, isFinite(spH) ? -spH : NaN]]) {
      const tp = T[team] || {}, op = T[opp] || {}, tr = {};
      // Available players only: skip anyone OUT / doubtful / on IR, and prefer players PrizePicks posted a
      // prop for in this game (they only post for players expected to play). Prevents an injured RB1/QB.
      const posted = new Set(gp0.filter(p => p.team === team).map(p => _norm(p.player)));
      const hurt = k => { const r = E.injuryByName && E.injuryByName[k]; return r && /out|doubtful|ir|reserve/i.test(String(r.status || '') + ' ' + String(r.status_raw || '')); };
      const avail = (byTeam[team] || []).filter(p => !hurt(p.key));
      const roster = avail.some(p => posted.has(p.key)) ? [...avail.filter(p => posted.has(p.key)), ...avail.filter(p => !posted.has(p.key) && !p.qb_model && p.position !== 'RB')] : avail;
      // implied points and touchdowns (book spread: negative = favored)
      if (isFinite(total) && isFinite(sp)) {
        tr.impliedPoints = +(total / 2 - sp / 2).toFixed(1);
        if (L.td_per_point) tr.estTouchdowns = +(tr.impliedPoints * L.td_per_point).toFixed(1);
      }
      // QB passing-yards estimate: attempts x yards/attempt (the model tested at ~58 yd typical miss)
      const qb = roster.filter(p => p.qb_model).sort((a, b) => (b.qb_model.starts - a.qb_model.starts) || (b.qb_model.att_own - a.qb_model.att_own))[0];
      if (qb && L.qb_att_coef && isFinite(total) && isFinite(sp)) {
        const c = L.qb_att_coef, q = qb.qb_model, trail = 0.5 * q.att_own + 0.5 * (q.team_att || q.att_own);
        const att = c[0] * trail + c[1] * (-sp) + c[2] * total + c[3];
        tr.qb = { name: qb.key, estAttempts: +att.toFixed(1), estPassYards: Math.round(att * q.ypa), typicalMiss: L.qb_typical_miss || 58 };
      }
      // RB1: holes and big-run odds (log5 of the back's rate vs the defense's allowed rate)
      const rb = roster.filter(p => p.position === 'RB' && p.rushing && p.rushing.carries).sort((a, b) => (b.rushing.carries_pg || 0) - (a.rushing.carries_pg || 0))[0];
      if (rb && L.run_20plus) {
        const r = rb.rushing, n = r.carries, cpg = r.carries_pg || 15;
        const shrink = (rate, lg) => (rate * n + lg * 50) / (n + 50);
        const allow20 = (((op.dl_run || {}).run_20plus_allowed || {}).v ?? L.run_20plus) * 0.5 + L.run_20plus * 0.5;
        const allow10 = (((op.dl_run || {}).run_10plus_allowed || {}).v ?? L.run_10plus) * 0.5 + L.run_10plus * 0.5;
        const stuffD = (((op.dl_run || {}).stuff_rate || {}).v ?? L.stuffed) * 0.5 + L.stuffed * 0.5;
        const p20 = log5(shrink(r.run_20plus_rate ?? L.run_20plus, L.run_20plus), allow20, L.run_20plus);
        const p10 = log5(shrink(r.run_10plus_rate ?? L.run_10plus, L.run_10plus), allow10, L.run_10plus);
        const pst = log5(shrink(r.stuffed_rate ?? L.stuffed, L.stuffed), stuffD, L.stuffed);
        tr.rb1 = { name: rb.key, carriesPg: cpg, stuffedPerCarry: +pst.toFixed(3), cleanHolePerCarry: +(1 - pst).toFixed(3),
                   tenPlusPerCarry: +p10.toFixed(3), chanceOf20PlusRun: +(1 - Math.pow(1 - p20, cpg)).toFixed(2),
                   yacPerCarry: r.yac_per_carry ?? null, ybcPerCarry: r.ybc_per_carry ?? null, leagueChance20: +(1 - Math.pow(1 - L.run_20plus, cpg)).toFixed(2) };
      }
      // Coverage fit (last season's splits vs this defense's man/zone mix)
      const cov = op.coverage;
      if (cov && cov.man_rate != null) {
        tr.coverageFaced = cov;
        tr.coverageFits = roster.filter(p => p.vs_coverage && (p.target_share || 0) >= 0.1).map(p => {
          const v = p.vs_coverage, own = (v.man_ypt * v.man_tgts + v.zone_ypt * v.zone_tgts) / (v.man_tgts + v.zone_tgts);
          const vsThis = cov.man_rate * v.man_ypt + (1 - cov.man_rate) * v.zone_ypt;
          return { name: p.key, manYpt: v.man_ypt, zoneYpt: v.zone_ypt, vsThisMix: +vsThis.toFixed(1), ownAvg: +own.toFixed(1), edge: +(vsThis - own).toFixed(1) };
        }).sort((a, b) => b.edge - a.edge).slice(0, 4);
      }
      // Blitz matchup: how this offense does vs the blitz, and how often the opponent sends it
      if (op.blitz && tp.style) tr.blitz = { oppBlitzRate: op.blitz.blitz_rate || null, oppSixPlus: op.blitz.six_plus_rushers || null,
        offenseVsBlitz: tp.style.epa_vs_blitz || null, offenseVsStandard: tp.style.epa_vs_standard_rush || null, oppAvgRushers: op.blitz.avg_pass_rushers || null };
      rep.teams[team] = tr;
    }
    // props in this game: plays (proven/promoted), strongest reads, most suppressed
    const gp = (picks || []).filter(p => (p.team === home && p.opponent === away) || (p.team === away && p.opponent === home));
    const readOf = p => (p.matchupReport && p.matchupReport.read) || null;
    rep.plays = gp.filter(p => p.featured && p.featured.ok).map(p => ({ player: p.player, prop: p.propLabel, line: p.verdict && p.verdict.line, side: p.featured.side, rule: p.featured.rule, why: p.featured.why }));
    rep.strongestReads = gp.filter(p => { const r = readOf(p); return r && Math.abs(r.over - r.under) >= 3; })
      .sort((a, b) => Math.abs(readOf(b).over - readOf(b).under) - Math.abs(readOf(a).over - readOf(a).under)).slice(0, 6)
      .map(p => ({ player: p.player, prop: p.propLabel, line: p.verdict && p.verdict.line, lean: readOf(p).lean, over: readOf(p).over, under: readOf(p).under,
                   history: p.matchupDelta || null }));
    rep.mostSuppressed = gp.filter(p => { const r = readOf(p); return r && r.under > r.over; })
      .sort((a, b) => (readOf(b).under - readOf(b).over) - (readOf(a).under - readOf(a).over)).slice(0, 4)
      .map(p => ({ player: p.player, prop: p.propLabel, line: p.verdict && p.verdict.line, under: readOf(p).under, over: readOf(p).over,
                   why: ((p.matchupReport && p.matchupReport.factors) || []).filter(f => f.side === 'under').map(f => `${f.label} (${f.rank} of ${f.of})`) }));
    out[gk] = rep;
  }
  return out;
}

// ---- MATCHUP ADVANTAGE SCORE: every prop, every available signal, one number ----
// Each signal becomes a contribution in [-1, +1] (+ favors the OVER). Score = mean of available signals,
// so a prop isn't ranked higher just for having more data. Strength: |score| >= 0.4 strong, >= 0.2 moderate.
// A TRACKED LEAN — logged and graded like everything else; not a bet until it passes promotion.
const clip = x => Math.max(-1, Math.min(1, x));
function scoreAdvantage(E, p, gr) {
  const PP = E.playerProfile || {}, T = E.teamProfile || {}, L = E.leagueMeta || {};
  const fam = p.propType, team = p.team, opp = p.opponent, me = PP[_norm(p.player)] || {}, op = T[opp] || {}, tp = T[team] || {};
  const line = p.verdict && p.verdict.line != null ? Number(p.verdict.line) : null;
  const C = [];
  const add = (label, contrib, detail) => { if (isFinite(contrib)) C.push({ label, c: +clip(contrib).toFixed(2), detail }); };
  const rd = p.matchupReport && p.matchupReport.read;
  if (rd && rd.n) add('Team-unit matchup factors', (rd.over - rd.under) / rd.n, `${rd.over} for over, ${rd.under} for under`);
  const md = p.matchupDelta;
  if (md && md.delta != null && line) add('History vs this defense type', md.delta / Math.max(0.3 * line, 8), `${md.delta > 0 ? '+' : ''}${md.delta} yds vs his norm vs ${String(md.bucket || '').replace(/_/g, ' ')} (${md.games} g)`);
  const isRush = fam === 'rushing_yards' || fam === 'rush_rec_yards', isRec = fam === 'receiving_yards' || fam === 'rush_rec_yards';
  if (isRush && me.rushing && me.rushing.carries && L.run_20plus) {
    const r = me.rushing, n = r.carries, sh = (rate, lg) => ((rate ?? lg) * n + lg * 50) / (n + 50);
    const a20 = (((op.dl_run || {}).run_20plus_allowed || {}).v ?? L.run_20plus) * 0.5 + L.run_20plus * 0.5;
    const st = (((op.dl_run || {}).stuff_rate || {}).v ?? L.stuffed) * 0.5 + L.stuffed * 0.5;
    const p20 = log5(sh(r.run_20plus_rate, L.run_20plus), a20, L.run_20plus), pst = log5(sh(r.stuffed_rate, L.stuffed), st, L.stuffed);
    add('Big-run chance vs avg back', (p20 / L.run_20plus - 1) / 1.5, `${(p20 * 100).toFixed(1)}% of carries go 20+ (league ${(L.run_20plus * 100).toFixed(1)}%)`);
    add('Clean holes vs league', (L.stuffed - pst) / 0.08, `stuffed on ${(pst * 100).toFixed(0)}% of carries (league ${(L.stuffed * 100).toFixed(0)}%)`);
    if (r.ryoe_per_att != null) add('Rush yards over expected', r.ryoe_per_att / 2, `${r.ryoe_per_att > 0 ? '+' : ''}${r.ryoe_per_att}/carry`);
  }
  if (isRec) {
    const v = me.vs_coverage, cov = op.coverage;
    if (v && cov && cov.man_rate != null) {
      const own = (v.man_ypt * v.man_tgts + v.zone_ypt * v.zone_tgts) / (v.man_tgts + v.zone_tgts), vs = cov.man_rate * v.man_ypt + (1 - cov.man_rate) * v.zone_ypt;
      add('Coverage fit (man/zone mix)', ((vs - own) / own) / 0.15, `${vs.toFixed(1)} yds/tgt vs ${opp}'s mix (own ${own.toFixed(1)}; ${cov.season})`);
    }
    if (me.receiving && me.receiving.separation != null) add('Separation (route running)', (me.receiving.separation - 3.0) / 0.8, `${me.receiving.separation} yds avg separation`);
  }
  if (isRec || fam === 'passing_yards' || fam === 'pass_rush_yards') {
    const br = op.blitz && op.blitz.blitz_rate, vb = tp.style && tp.style.epa_vs_blitz, vs = tp.style && tp.style.epa_vs_standard_rush;
    if (br && vb && vs) {
      const expd = br.v * vb.v + (1 - br.v) * vs.v, base = 0.3 * vb.v + 0.7 * vs.v;
      add('Blitz matchup', (expd - base) / 0.08, `${opp} blitzes ${(br.v * 100).toFixed(0)}%; ${team} EPA vs blitz ${vb.v}, vs standard ${vs.v}`);
    }
  }
  if (fam === 'passing_yards' && gr && line) {
    const q = ((gr.teams || {})[team] || {}).qb;
    if (q && q.name === _norm(p.player)) add('QB yardage estimate vs line', (q.estPassYards - line) / (q.typicalMiss || 58), `~${q.estPassYards} est vs line ${line}`);
  }
  if (!C.length) return null;
  const score = +(C.reduce((a, x) => a + x.c, 0) / C.length).toFixed(2);
  const strength = Math.abs(score) >= 0.4 ? 'strong' : (Math.abs(score) >= 0.2 ? 'moderate' : 'slight');
  return { score, side: score > 0 ? 'OVER' : (score < 0 ? 'UNDER' : null), strength, n: C.length, components: C };
}

const PROVEN_RULE = { family: 'rushing_yards', side: 'under', minGap: 15, record: '18-6 (75%)', id: 'rush_under15' };
const HELD_WHY = {
  receiving_yards: 'receiving — model adds no information over the line (4-wk test); not a proven edge',
  passing_yards: 'passing — not yet proven (small sample, model only partly informative)',
  rush_rec_yards: 'rush+rec combo — losing family, not featured',
  pass_rush_yards: 'pass+rush combo — losing family, not featured',
};

function computeProvenRule(result, ctx) {
  const v = result.verdict, c = result.comp || {}, fam = ctx.propFamily;
  if (!v || c.median == null || v.line == null) return { ok: false, why: 'no projection to compare with the line' };
  // hard data-quality vetoes only — not matchup filters (those were never part of the validated rule)
  const blocked = (v.blocked || []).join(' ');
  if (/is OUT|not expected to play|placeholder/i.test(blocked)) return { ok: false, veto: true, why: 'player out or line unavailable' };
  if (v.stale) return { ok: false, veto: true, why: 'stale role (team or role changed) — baseline not trustworthy' };
  const dc = result.dataCompleteness;
  if (dc != null && dc < 0.6) return { ok: false, veto: true, why: 'thin data — not featured' };
  if (fam !== PROVEN_RULE.family) return { ok: false, why: HELD_WHY[fam] || (fam + ' — not a proven edge') };
  const basis = (c.matchupAdj && c.matchupAdj.from != null) ? Number(c.matchupAdj.from) : Number(c.median);
  const gap = basis - Number(v.line);
  if (Math.abs(gap) < PROVEN_RULE.minGap) {
    return { ok: false, why: `rushing, but model (${basis}) and line (${v.line}) are only ${Math.abs(gap).toFixed(1)} yds apart — proven edge needs ${PROVEN_RULE.minGap}+` };
  }
  const side = gap > 0 ? 'over' : 'under';
  if (side !== PROVEN_RULE.side) {
    // The backtest's rushing-OVER wins came from discounted (goblin) lines that the live adapter now
    // drops. On standard lines the over side is unproven (0-1), so it is held until graded evidence.
    return { ok: false, why: `rushing OVER (model ${basis} vs line ${v.line}) — not proven on standard lines; only rushing unders are` };
  }
  return {
    ok: true, side, gap: +gap.toFixed(1), basis, rule: PROVEN_RULE.id,
    why: `rushing ${side.toUpperCase()}: model ${basis} vs line ${v.line} (${gap > 0 ? '+' : ''}${gap.toFixed(1)} yds) — rule record ${PROVEN_RULE.record}`,
  };
}

// (The previous matchup-tier gate, computeFeaturedLegacy, was removed 2026-10-08: never called,
//  and its filters were never validated against graded results. It remains in git history.)

// ---- staleness: does the historical baseline still describe this player's situation? ----
function computeStaleness(base, l, E) {
  const fam = l.prop_type, name = l.player_name;
  const reasons = [];
  let sev = 'none', teamChanged = false, roleNote = null;
  const baseTeam = (E.nameToTeam && E.nameToTeam[name]) || null;
  const role = (E.roleByName && E.roleByName[_norm(name)]) || null;
  const liveTeam = (role && role.team) || l.team || base.team || null;
  if (baseTeam && liveTeam && baseTeam !== liveTeam) {
    teamChanged = true;
    reasons.push(`new team (${baseTeam} \u2192 ${liveTeam}) \u2014 the baseline is last season's role and scheme`);
    sev = 'moderate';
  }
  if (role && role.rank != null) {
    if ((fam === 'passing_yards' || fam === 'pass_rush_yards') && role.posGroup === 'QB' && role.rank > 1) {
      reasons.unshift(`listed QB${role.rank} on the depth chart \u2014 not the current starter`); sev = 'high'; roleNote = 'non-starter QB';
    } else if ((fam === 'rushing_yards' || fam === 'rush_rec_yards') && role.posGroup === 'RB' && role.rank >= 2) {
      if (role.rank >= 3) { reasons.unshift(`listed RB${role.rank} \u2014 deep in the backfield now`); sev = 'high'; }
      else { reasons.unshift(`listed RB2 behind the current lead back \u2014 trailing carries reflect a larger role than he holds now`); if (sev !== 'high') sev = 'moderate'; }
      roleNote = 'backfield demotion';
    } else if (fam === 'receiving_yards' && ((role.posGroup === 'WR' && role.rank >= 4) || (role.posGroup === 'TE' && role.rank >= 3))) {
      reasons.push(`listed ${role.posGroup}${role.rank} \u2014 a reduced target role`); if (sev !== 'high') sev = 'moderate'; roleNote = 'target-share demotion';
    }
  }
  const capTier = sev === 'high' ? 'none' : (sev === 'moderate' ? 'GOLD' : 'none');
  return { severity: sev, capTier, reasons, teamChanged, roleNote };
}

// pool-row feature extraction — expose ALL context-conditioning channels (null keys
// are skipped by the distance metric, so pre-rebuild pools stay compatible).
function poolFeatures(volFloorScore, fj) {
  fj = fj || {};
  return {
    volume_floor: num(volFloorScore), recent_form: num(fj.recent_form),
    skill_tshare: num(fj.skill_tshare), skill_ays: num(fj.skill_ays), skill_carry: num(fj.skill_carry),
    env_proe: num(fj.env_proe), env_pace: num(fj.env_pace), env_passblock: num(fj.env_passblock),
    env_qb_adot: num(fj.env_qb_adot), env_qb_deepconnect: num(fj.env_qb_deepconnect), env_qb_cpoe: num(fj.env_qb_cpoe),
    milestone_pull: num(fj.milestone_pull),
  };
}

// milestone pull — mirrors build_feature_vectors.milestone_pull exactly (must stay in sync).
function milestonePull(cum, gamesLeft, fam) {
  if (fam === 'passing_yards') return 0;
  if (cum == null || gamesLeft == null || gamesLeft <= 0 || gamesLeft > 4) return 0;
  if (cum >= 1000) return 0;
  const per = (1000 - cum) / gamesLeft;
  if (per < 30 || per > 130) return 0;
  return +Math.max(0, Math.min(1, (1 - Math.abs(per - 80) / 80) * (1 - (gamesLeft - 1) / 4))).toFixed(3);
}

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
