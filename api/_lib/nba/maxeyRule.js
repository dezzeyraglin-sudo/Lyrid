// api/_lib/nba/maxeyRule.js
//
// Hard AVOID for points-including unders when usage or minutes can spike.
//
// Why the old flags missed Maxey / Reaves / Pritchard:
//   - usage-funnel beneficiary USG% stops at 28, so Maxey (29.4) never flagged
//   - funnel sources ignore Questionable, and Embiid was Questionable on Dec 27
//   - teammate-out guard needs 2+ Outs or a same-position Out; Hukporti is a C
//   - Reaves' TAKE row was logged before Luka showed Out on the same slate
//   - Pritchard's Dec 28 TAKE had a healthy Celtics roster and no minutes bump
//
// Live thresholds from the Dec 22-29 TAKE/LEAN under backtest:
//   primary/secondary = team top-2 usage OR USG% >= 26
//   risky teammate    = top-3 usage OR starter, and Out/Doubtful/Q/GTD/DTD
//                       or absent in either of the last two team games
//   bench bump        = not a starter, +6 projected minutes vs season MPG,
//                       and a teammate absence
//   sixth man         = not a starter with 28+ projected or season minutes
//
// Guards only downgrade. Funnel promotions are applied first, then this block.

import { sameNbaTeam, normalizeNbaTeam } from './teamAbbr.js';
import { nameKey } from './espnRoster.js';

export const POINTS_MARKETS = new Set(['points', 'pts_rebs', 'pts_asts', 'pra']);
export const USG_PRIMARY = 26;
export const TOP_USAGE_SELF = 2;
export const TOP_USAGE_TEAMMATE = 3;
export const STARTER_GS = 0.7;
export const STARTER_MPG = 28;
export const BENCH_MINUTES_BUMP = 6;
export const SIXTH_MAN_MINUTES = 28;
export const HIGH_TEAMMATE_USG = 24;

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export function isPointsMarket(market) {
  return POINTS_MARKETS.has(String(market || ''));
}

export function sideOf(row) {
  const s = String((row && (row.verdictSide || row.lean || row.side)) || '').toLowerCase();
  return s === 'over' || s === 'under' ? s : null;
}

export function isRiskStatus(status) {
  const s = String(status || '').trim().toLowerCase();
  if (!s || s === 'available' || s === 'probable') return false;
  return /out|doubt|question|gtd|game time|day-to-day|day to day|dtd/.test(s);
}

export function isFinalAvailable(status) {
  const s = String(status || '').trim().toLowerCase();
  return !s || s === 'available' || s === 'probable';
}

function lookupAdv(bbrefAdv, player) {
  if (!bbrefAdv || !player) return null;
  const keys = [player.nameKey, player.ppKey, player.name].filter(Boolean).map((k) => nameKey(k) || k);
  for (const k of keys) {
    const hit = bbrefAdv.get?.(k) || bbrefAdv[k];
    if (hit) return hit;
  }
  return null;
}

function gsRatioOf(adv, merged) {
  const role = merged && merged.rolePregame && merged.rolePregame.history;
  if (role && role.gsRatio != null) return num(role.gsRatio);
  const g = num(adv && adv.g);
  const gs = num(adv && adv.gs);
  if (g && gs != null) return gs / g;
  return null;
}

export function isStarterRole(player) {
  if (!player) return false;
  if (player.confirmedStarter === true) return true;
  if (player.estimatedRole === 'starter') return true;
  const gs = num(player.gsRatio);
  if (gs != null && gs >= STARTER_GS) return true;
  const mpg = num(player.mpg);
  if (mpg != null && mpg >= STARTER_MPG) return true;
  return false;
}

export function isBenchRole(player) {
  if (!player) return false;
  if (player.confirmedStarter === true) return false;
  if (player.confirmedStarter === false) return true;
  if (player.estimatedRole === 'bench' || player.estimatedRole === 'mixed') return true;
  const gs = num(player.gsRatio);
  if (gs != null && gs < STARTER_GS) return true;
  return false;
}

function statusFromSnapshot(snapshot, id) {
  const row = snapshot && snapshot.byPlayerId ? snapshot.byPlayerId[String(id)] : null;
  if (!row) return null;
  return row.status || (row.unavailable ? 'Out' : 'Available');
}

// One team's usage / role / injury picture. Includes rostered players who have
// no PrizePicks line so a star ruled Out still counts.
export function buildMaxeyTeam({
  teamAbbr,
  rosterIndex,
  snapshot,
  bbrefAdv,
  slatePlayers = [],
  recentAbsences = null,
} = {}) {
  const team = normalizeNbaTeam(teamAbbr) || teamAbbr;
  const slateById = {};
  for (const p of slatePlayers || []) {
    if (p && p.id != null) slateById[String(p.id)] = p;
  }
  const absent = recentAbsences || { ids: new Set(), names: new Set() };
  const roster = [];
  const byId = rosterIndex && rosterIndex.byId ? rosterIndex.byId : {};
  const seen = new Set();

  const pushPlayer = (raw) => {
    if (!raw || raw.id == null) return;
    const id = String(raw.id);
    if (seen.has(id)) return;
    seen.add(id);
    const slate = slateById[id] || {};
    const adv = lookupAdv(bbrefAdv, { ...raw, ...slate });
    const status = statusFromSnapshot(snapshot, id)
      || slate.injuryStatus
      || raw.status
      || 'Available';
    const advMp = num(adv && adv.mp);
    const advG = num(adv && adv.g);
    // bbref advanced MP is a season total. Test fixtures sometimes pass a
    // per-game value in the same field, which is never above 48.
    const bbrefMpg = advMp == null ? null : (advG && advMp > 48 ? advMp / advG : advMp);
    const mpg = num(slate.seasonMpg) ?? num(raw.seasonMpg) ?? bbrefMpg;
    const minL10 = num(slate.rolePregame && slate.rolePregame.recentMinutes && slate.rolePregame.recentMinutes.minL10)
      ?? num(slate.minL10) ?? num(raw.minL10);
    const games = num(slate.rolePregame && slate.rolePregame.history && slate.rolePregame.history.g)
      ?? num(adv && adv.g);
    const usgPct = num(slate.usgPct) ?? num(slate.drivers && slate.drivers.usgPct) ?? num(adv && adv.usgPct);
    const gsRatio = gsRatioOf(adv, slate);
    const estimatedRole = (slate.rolePregame && slate.rolePregame.history && slate.rolePregame.history.estimatedRole)
      || (gsRatio == null ? null : (gsRatio >= STARTER_GS ? 'starter' : (gsRatio <= 0.3 ? 'bench' : 'mixed')));
    const confirmed = slate.rolePregame && slate.rolePregame.confirmed
      ? slate.rolePregame.confirmed.starter
      : (slate.confirmedStarter != null ? slate.confirmedStarter : null);
    const name = raw.name || slate.name || null;
    const recentOut = absent.ids.has(id) || (name && absent.names.has(String(name).toLowerCase()));
    roster.push({
      id,
      name,
      team,
      pos: raw.pos || slate.pos || null,
      status,
      usgPct,
      mpg,
      minL10,
      games,
      gsRatio,
      estimatedRole,
      confirmedStarter: confirmed === true || confirmed === false ? confirmed : null,
      projMinutes: num(slate.projMinutes),
      recentAbsence: !!recentOut,
      risk: isRiskStatus(status) || !!recentOut,
    });
  };

  for (const id of Object.keys(byId)) {
    const p = byId[id];
    if (!p || !sameNbaTeam(p.team, team)) continue;
    pushPlayer(p);
  }
  for (const p of slatePlayers || []) {
    if (!p || !sameNbaTeam(p.currentTeam || p.team, team)) continue;
    pushPlayer({ id: p.id, name: p.name, pos: p.pos, team });
  }
  if (snapshot && Array.isArray(snapshot.players)) {
    for (const p of snapshot.players) {
      if (!p || !sameNbaTeam(p.team, team)) continue;
      pushPlayer(p);
    }
  }

  const ranked = roster
    .filter((p) => p.usgPct != null)
    .slice()
    .sort((a, b) => b.usgPct - a.usgPct);
  const rankById = {};
  ranked.forEach((p, i) => { rankById[p.id] = i + 1; });

  return { team, roster, ranked, rankById };
}

export function buildMaxeyTeams(opts = {}) {
  const teams = [...new Set((opts.slatePlayers || [])
    .map((p) => normalizeNbaTeam(p.currentTeam || p.team))
    .filter(Boolean))];
  if (opts.snapshot && Array.isArray(opts.snapshot.players)) {
    for (const p of opts.snapshot.players) {
      const t = normalizeNbaTeam(p.team);
      if (t && !teams.includes(t)) teams.push(t);
    }
  }
  const out = {};
  for (const team of teams) {
    out[team] = buildMaxeyTeam({ ...opts, teamAbbr: team });
  }
  return out;
}

function lastName(name) {
  const p = String(name || '').trim().split(/\s+/);
  return p[p.length - 1] || name;
}

function riskyTeammates(teamCtx, selfId) {
  if (!teamCtx) return [];
  const topIds = new Set((teamCtx.ranked || []).slice(0, TOP_USAGE_TEAMMATE).map((p) => p.id));
  return (teamCtx.roster || []).filter((p) => {
    if (!p || p.id === String(selfId)) return false;
    const top = topIds.has(p.id) || (p.usgPct != null && p.usgPct >= HIGH_TEAMMATE_USG);
    const starter = isStarterRole(p);
    if (!top && !starter) return false;
    return !!p.risk;
  });
}

function teamHasAbsence(teamCtx, selfId) {
  return (teamCtx && teamCtx.roster || []).some((p) => p && p.id !== String(selfId) && p.risk);
}

export function maxeyRuleReason(evalResult) {
  if (!evalResult || !evalResult.block) return null;
  if (evalResult.code === 'usage_inheritance') {
    const names = (evalResult.risky || []).map((p) => lastName(p.name)).filter(Boolean);
    const shown = names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
    return `Usage spike risk: ${shown || 'a top teammate'} is out or uncertain — under blocked`;
  }
  if (evalResult.code === 'bench_minutes_bump') {
    return 'Bench minutes jump with teammates out — under blocked';
  }
  if (evalResult.code === 'sixth_man_minutes') {
    return 'High-minute bench role — under blocked';
  }
  return 'Situation too risky for this under';
}

export function evaluateMaxeyRule(row, teamCtx) {
  const empty = { block: false, code: null, reason: null, risky: [], primary: false };
  if (!row || !teamCtx) return empty;
  if (sideOf(row) !== 'under' || !isPointsMarket(row.market)) return empty;

  const selfId = row.playerId != null ? String(row.playerId) : null;
  const self = (teamCtx.roster || []).find((p) => p.id === selfId)
    || (teamCtx.roster || []).find((p) => p.name && row.player && p.name === row.player)
    || {};
  const usg = num(row.usgPct) ?? num(row.usg_pct) ?? num(self.usgPct)
    ?? num(row.drivers && row.drivers.usgPct);
  const rank = self.id ? teamCtx.rankById[self.id] : null;
  const proj = num(row.projMinutes) ?? num(self.projMinutes);
  const mpg = num(row.seasonMpg) ?? num(self.mpg);
  const primary = (rank != null && rank <= TOP_USAGE_SELF) || (usg != null && usg >= USG_PRIMARY);
  const risky = riskyTeammates(teamCtx, self.id || selfId);

  if (primary && risky.length) {
    const result = { block: true, code: 'usage_inheritance', risky, primary, rank, usg };
    result.reason = maxeyRuleReason(result);
    return result;
  }

  const bench = isBenchRole({
    ...self,
    confirmedStarter: row.confirmedStarter != null ? row.confirmedStarter : self.confirmedStarter,
    estimatedRole: (row.rolePregame && row.rolePregame.history && row.rolePregame.history.estimatedRole) || self.estimatedRole,
    gsRatio: self.gsRatio,
    mpg,
  });
  const confirmedStarterTonight = row.confirmedStarter === true
    || (row.rolePregame && row.rolePregame.confirmed && row.rolePregame.confirmed.starter === true);
  const bump = proj != null && mpg != null && (proj - mpg) >= BENCH_MINUTES_BUMP - 1e-9;
  if (bench && (bump || confirmedStarterTonight) && teamHasAbsence(teamCtx, self.id || selfId)) {
    const result = { block: true, code: 'bench_minutes_bump', risky, primary, rank, usg };
    result.reason = maxeyRuleReason(result);
    return result;
  }
  if (bench && ((proj != null && proj >= SIXTH_MAN_MINUTES) || (mpg != null && mpg >= SIXTH_MAN_MINUTES))) {
    const result = { block: true, code: 'sixth_man_minutes', risky, primary, rank, usg };
    result.reason = maxeyRuleReason(result);
    return result;
  }
  return { ...empty, primary, rank, usg, risky };
}

export function applyMaxeyRuleToRow(row, teamCtx) {
  if (!row) return row;
  const ev = evaluateMaxeyRule(row, teamCtx);
  const next = {
    ...row,
    maxeyRule: {
      block: !!ev.block,
      code: ev.code,
      reason: ev.reason,
      primary: !!ev.primary,
      rank: ev.rank != null ? ev.rank : null,
      risky: (ev.risky || []).map((p) => ({ id: p.id, name: p.name, status: p.status, recentAbsence: !!p.recentAbsence })),
    },
  };
  if (!ev.block) return next;
  const tags = [...new Set([...(next.shadowTags || []), 'maxey_rule', ev.code].filter(Boolean))];
  return {
    ...next,
    verdict: 'AVOID',
    verdictSide: 'under',
    isBet: false,
    tier: 'PASS',
    nuke: false,
    verdictReason: ev.reason,
    shadowTags: tags,
    promotionReason: next.promotionReason || null,
  };
}

export function applyMaxeyRule(rows, teamsByAbbr) {
  return (rows || []).map((row) => {
    if (!row) return row;
    const team = normalizeNbaTeam(row.team || row.currentTeam);
    const ctx = team && teamsByAbbr ? teamsByAbbr[team] : null;
    return applyMaxeyRuleToRow(row, ctx);
  });
}

// Previous slates: a top teammate who was Out / Doubtful / DNP stays a return risk.
export async function readRecentAbsences(date, { lookbackDays = 4 } = {}) {
  const BASE = process.env.SUPABASE_URL || null;
  const KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || null;
  const empty = { ids: new Set(), names: new Set() };
  if (!BASE || !KEY || !date) return empty;
  const end = new Date(`${date}T00:00:00Z`);
  const start = new Date(end.getTime() - lookbackDays * 86400000).toISOString().slice(0, 10);
  try {
    let url = `${BASE}/rest/v1/nba_prop_log?select=date,player,player_id,injury_status,result,locked_result&date=gte.${start}&date=lt.${encodeURIComponent(date)}&limit=4000`;
    let res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
    if (!res.ok) {
      url = `${BASE}/rest/v1/nba_prop_log?select=date,player,player_id,injury_status,result&date=gte.${start}&date=lt.${encodeURIComponent(date)}&limit=4000`;
      res = await fetch(url, { headers: { apikey: KEY, Authorization: `Bearer ${KEY}` } });
      if (!res.ok) return empty;
    }
    const rows = await res.json().catch(() => []);
    // Keep only the two most recent prior dates that actually have rows.
    const dates = [...new Set((rows || []).map((r) => r.date).filter(Boolean))].sort();
    const keep = new Set(dates.slice(-2));
    const ids = new Set();
    const names = new Set();
    for (const r of rows || []) {
      if (!keep.has(r.date)) continue;
      const st = String(r.injury_status || '').toLowerCase();
      const dnp = String(r.locked_result || r.result || '').toLowerCase() === 'dnp';
      if (!(dnp || /\bout\b/.test(st) || /doubt/.test(st))) continue;
      if (r.player_id != null) ids.add(String(r.player_id));
      if (r.player) names.add(String(r.player).toLowerCase());
    }
    return { ids, names };
  } catch (_) {
    return empty;
  }
}

export default {
  buildMaxeyTeam,
  buildMaxeyTeams,
  evaluateMaxeyRule,
  applyMaxeyRule,
  applyMaxeyRuleToRow,
  readRecentAbsences,
  isRiskStatus,
  isPointsMarket,
};
