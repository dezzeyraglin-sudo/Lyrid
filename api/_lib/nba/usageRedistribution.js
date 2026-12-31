// api/_lib/nba/usageRedistribution.js
//
// When a teammate is Out / Doubtful on the game injury snapshot, remaining
// players inherit a capped share of the missing minutes, usage, shot attempts,
// potential assists, and rebound chances. Variant (b) applies this; the live
// baseline does not.
//
// Caps keep the adjustment small:
//   minutes  +3.5
//   usage    +3.0 percentage points
//   rate     x1.12
// High-usage starters (Maxey 29.4% on Dec 27) are included; the shadow funnel
// detector's 28% ceiling is not reused here.

import { sameNbaTeam } from './teamAbbr.js';
import { posGroup } from './usageFunnel.js';
import { snapshotPlayer } from './injurySnapshot.js';

export const REDIST = {
  rotationMpg: 12,
  minutesCap: 3.5,
  usageCap: 3.0,
  rateCap: 1.12,
  minutesShareSamePos: 0.55,
  minutesShareOther: 0.20,
  usageShareSamePos: 0.50,
  usageShareOther: 0.22,
  astShareCreatorOut: 0.18,
  rebShareBigOut: 0.16,
};

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const round2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function ratesOf(player, rosterRow) {
  return {
    mpg: num(player?.seasonMpg) ?? num(player?.mpg) ?? num(rosterRow?.mpg),
    usgPct: num(player?.usgPct) ?? num(player?.drivers?.usgPct) ?? num(rosterRow?.usgPct),
    astPct: num(player?.drivers?.astPct) ?? num(rosterRow?.astPct),
    trbPct: num(player?.drivers?.trbPct) ?? num(rosterRow?.trbPct),
    pos: player?.pos || rosterRow?.pos || null,
  };
}

function teamRoster(snapshot, teamAbbr, slatePlayers = []) {
  const slateById = {};
  for (const p of slatePlayers || []) {
    if (p && p.id != null) slateById[String(p.id)] = p;
  }
  const out = [];
  for (const row of snapshot?.players || []) {
    if (!sameNbaTeam(row.team, teamAbbr)) continue;
    const slate = slateById[String(row.id)] || {};
    const rates = ratesOf(slate, row);
    out.push({
      id: String(row.id),
      name: row.name || slate.name || null,
      pos: rates.pos || row.pos || null,
      unavailable: !!row.unavailable,
      mpg: rates.mpg,
      usgPct: rates.usgPct,
      astPct: rates.astPct,
      trbPct: rates.trbPct,
    });
  }
  return out;
}

function isRotationOut(p) {
  if (!p || !p.unavailable) return false;
  if (p.mpg != null) return p.mpg >= REDIST.rotationMpg;
  if (p.usgPct != null) return p.usgPct >= 16;
  return false;
}

function absorbShare(self, source, samePosWeight, otherWeight) {
  const same = posGroup(self.pos) && posGroup(self.pos) === posGroup(source.pos);
  return same ? samePosWeight : otherWeight;
}

function scaleRate(value, scale) {
  if (value == null || !Number.isFinite(Number(value))) return value;
  return Number(value) * scale;
}

export function scaleShotProfile(profile, scales = {}) {
  if (!profile || profile.insufficient) return profile;
  const shot = scales.shot != null ? scales.shot : 1;
  const reb = scales.reb != null ? scales.reb : 1;
  const ast = scales.ast != null ? scales.ast : 1;
  return {
    ...profile,
    twoPaPerMin: scaleRate(profile.twoPaPerMin, shot),
    threePaPerMin: scaleRate(profile.threePaPerMin, shot),
    ftaPerMin: scaleRate(profile.ftaPerMin, shot),
    rebPerMin: scaleRate(profile.rebPerMin, reb),
    astPerMin: scaleRate(profile.astPerMin, ast),
    fgaRecentPerMin: scaleRate(profile.fgaRecentPerMin, shot),
  };
}

// Per-player redistribution from one game snapshot.
export function redistributePlayer(player, snapshot, { slatePlayers = [], teamAbbr = null } = {}) {
  const empty = {
    applied: false,
    minutesBump: 0,
    usageBump: 0,
    shotScale: 1,
    rebScale: 1,
    astScale: 1,
    sources: [],
    projMinutes: player?.projMinutes ?? null,
    usgPct: num(player?.usgPct) ?? num(player?.drivers?.usgPct),
    shotProfile: player?.shotProfile || null,
  };
  if (!player || !snapshot) return empty;

  const selfSnap = snapshotPlayer(snapshot, player.id);
  if (selfSnap && selfSnap.unavailable) return empty;

  const team = teamAbbr || player.currentTeam || player.team;
  const roster = teamRoster(snapshot, team, slatePlayers);
  const self = roster.find((p) => p.id === String(player.id)) || {
    id: String(player.id),
    pos: player.pos,
    mpg: num(player.seasonMpg),
    usgPct: num(player.usgPct) ?? num(player.drivers?.usgPct),
    astPct: num(player.drivers?.astPct),
    trbPct: num(player.drivers?.trbPct),
    unavailable: false,
  };
  const sources = roster.filter((p) => p.id !== self.id && isRotationOut(p));
  if (!sources.length) return empty;

  const available = roster.filter((p) => !p.unavailable && p.id !== self.id);
  const pool = [self, ...available];

  let minutesBump = 0;
  let usageBump = 0;
  let astBump = 0;
  let rebBump = 0;

  for (const src of sources) {
    const weights = pool.map((p) => absorbShare(p, src, REDIST.minutesShareSamePos, REDIST.minutesShareOther));
    const wSelf = absorbShare(self, src, REDIST.minutesShareSamePos, REDIST.minutesShareOther);
    const wSum = weights.reduce((s, w) => s + w, 0) || 1;
    const share = wSelf / wSum;
    minutesBump += (src.mpg || 18) * share;
    usageBump += (src.usgPct || 18) * absorbShare(self, src, REDIST.usageShareSamePos, REDIST.usageShareOther)
      / (pool.reduce((s, p) => s + absorbShare(p, src, REDIST.usageShareSamePos, REDIST.usageShareOther), 0) || 1);

    const creatorOut = (src.astPct != null && src.astPct >= 22) || posGroup(src.pos) === 'G';
    if (creatorOut) astBump += REDIST.astShareCreatorOut * share * 10;
    const bigOut = posGroup(src.pos) === 'C' || (src.trbPct != null && src.trbPct >= 12);
    if (bigOut && (posGroup(self.pos) === 'C' || posGroup(self.pos) === 'F')) {
      rebBump += REDIST.rebShareBigOut * share * 10;
    }
  }

  minutesBump = clamp(minutesBump, 0, REDIST.minutesCap);
  usageBump = clamp(usageBump, 0, REDIST.usageCap);

  const baseUsg = self.usgPct != null ? self.usgPct : 18;
  const shotScale = clamp(1 + usageBump / Math.max(baseUsg, 8), 1, REDIST.rateCap);
  const astScale = clamp(shotScale + astBump / 100, 1, REDIST.rateCap);
  const rebScale = clamp(1 + rebBump / 100, 1, REDIST.rateCap);

  const baseMinutes = num(player.projMinutes);
  const projMinutes = baseMinutes != null ? round1(baseMinutes + minutesBump) : null;
  const usgPct = self.usgPct != null ? round2(self.usgPct + usageBump) : null;

  return {
    applied: minutesBump > 0 || usageBump > 0 || shotScale > 1 || rebScale > 1 || astScale > 1,
    minutesBump: round1(minutesBump),
    usageBump: round2(usageBump),
    shotScale: round2(shotScale),
    rebScale: round2(rebScale),
    astScale: round2(astScale),
    sources: sources.map((s) => ({ id: s.id, name: s.name, status: 'Out', pos: s.pos, mpg: round1(s.mpg), usgPct: round1(s.usgPct) })),
    projMinutes,
    usgPct,
    shotProfile: scaleShotProfile(player.shotProfile, { shot: shotScale, reb: rebScale, ast: astScale }),
  };
}

export function applyRedistributionToMerged(merged, snapshot) {
  return (merged || []).map((m) => {
    const redist = redistributePlayer(m, snapshot, { slatePlayers: merged, teamAbbr: m.currentTeam });
    if (!redist.applied) {
      return { ...m, injuryRedistribution: redist };
    }
    return {
      ...m,
      projMinutes: redist.projMinutes != null ? redist.projMinutes : m.projMinutes,
      usgPct: redist.usgPct != null ? redist.usgPct : m.usgPct,
      drivers: m.drivers ? { ...m.drivers, usgPct: redist.usgPct != null ? redist.usgPct : m.drivers.usgPct } : m.drivers,
      shotProfile: redist.shotProfile || m.shotProfile,
      injuryRedistribution: redist,
      minutes: {
        ...(m.minutes || {}),
        flags: {
          ...((m.minutes && m.minutes.flags) || {}),
          injurySnapshotRedistribution: true,
          minutesBump: redist.minutesBump,
          usageBump: redist.usageBump,
        },
      },
    };
  });
}

export default { redistributePlayer, applyRedistributionToMerged, scaleShotProfile, REDIST };
