// api/cron/nba-rescan.js
// Pre-tip NBA rescan: re-run the live board so logged verdicts stay current
// after injury news and line moves, then correct the noon Discord digest if a
// posted TAKE dropped out. Does not depend on anyone opening lyrid.app.
//
// Analyze already writes nba_prop_log. This cron exists so that write happens
// between the noon snapshot and tip-off even when the board is never opened.
// Free-sample locks stay on the noon snapshot (ignore-duplicates); this job
// never rewrites free_sample_log.
//
// Timing: every 30 minutes from 18:00 UTC through 04:30 UTC. That covers
// ~12:00/1:00 PM CT through late tip-offs in both CST and CDT. Extra
// 15:00–17:30 UTC slots cover early tips in both offsets (10:00/11:00 AM CT).
// Those early runs execute only when the first tip is soon enough that 12:30 CT
// is less than an hour before tip-off, they never publish Discord, and they
// never run in the 12:00 PM CT digest slot (CST or CDT).
//
// Auth: CRON_SECRET bearer, same pattern as the other NBA crons.
// Manual: ?dry=1 rebuilds the board + digest payload and writes nothing to Discord.
//         ?force=1 runs outside the clock window.

import { chicagoDateISO } from '../_lib/nba/chicagoDate.js';
import { chicagoNow } from '../_lib/discord/nbaResults.js';
import { buildServerDigest } from '../_lib/digest/serverDigest.js';
import { refreshPostedDigest } from '../_lib/discord/digestRefresh.js';
import { loadScheduleForDate } from '../_lib/nba/tipFreeze.js';

export const _test = { now: null, buildDigest: null, refreshDigest: null, loadSchedule: null };

export const EARLY_RESCAN_LEAD_MS = 60 * 60 * 1000;
export const NORMAL_RESCAN_START_MIN = 12 * 60 + 30;

function log(event, data = {}) {
  console.log('[nba-rescan]', JSON.stringify({ event, ...data }));
}

function authorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  return (req.headers?.authorization || '') === `Bearer ${secret}`;
}

function chicagoMinutes(hour, minute = 0) {
  return Number(hour) * 60 + Number(minute || 0);
}

export function firstScheduleTipMs(schedule) {
  let min = null;
  for (const g of schedule || []) {
    const t = Date.parse(g && (g.date || g.tipoff || g.startTime || g.tipAt));
    if (!Number.isFinite(t)) continue;
    if (min == null || t < min) min = t;
  }
  return min;
}

// Noon CT is hour 12. Rescans start at 12:30 CT so they do not race the digest
// post, and stop after 23:59 CT once West Coast games are underway / final.
export function inRescanWindow(hour, minute = 0) {
  if (hour > 12 && hour <= 23) return true;
  if (hour === 12 && minute >= 30) return true;
  return false;
}

// The noon digest posts at 12:00 CT. Early-tip rescans must not share that slot
// in CST or CDT: a full board rebuild takes ~33s and the digest 20–35s, and
// both Vercel functions time out at 60s when they overlap.
export function inDigestPostSlot(hour, minute = 0) {
  return Number(hour) === 12 && Number(minute || 0) < 30;
}

// Days whose first tip is before 1:30 PM CT do not get a full hour of coverage
// from the 12:30 window. Allow automatic rescans from one hour before that tip
// until noon CT. America/Chicago handles CST and CDT. 11:00 and 11:30 still run.
export function inEarlyTipRescanWindow(now, schedule) {
  const clock = chicagoNow(now);
  if (inRescanWindow(clock.hour, clock.minute || 0)) return false;
  if (inDigestPostSlot(clock.hour, clock.minute || 0)) return false;
  const first = firstScheduleTipMs(schedule);
  if (first == null) return false;
  const tipClock = chicagoNow(new Date(first));
  const tipMin = chicagoMinutes(tipClock.hour, tipClock.minute);
  if (tipMin >= NORMAL_RESCAN_START_MIN + 60) return false;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!Number.isFinite(nowMs) || nowMs < first - EARLY_RESCAN_LEAD_MS) return false;
  return chicagoMinutes(clock.hour, clock.minute) < 12 * 60;
}

export function shouldSkipDiscordRefresh(hour, minute = 0) {
  return !inRescanWindow(hour, minute);
}

export default async function handler(req, res) {
  if (!authorized(req)) {
    return res.status(401).json({ error: 'unauthorized', cron_secret_set: !!process.env.CRON_SECRET });
  }
  const q = req.query || {};
  const dry = q.dry === '1' || q.dry === 'true';
  const force = q.force === '1' || q.force === 'true';
  const now = _test.now || new Date();
  const clock = chicagoNow(now);
  const date = (q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date)) ? q.date : chicagoDateISO(now);
  const loadSchedule = _test.loadSchedule || loadScheduleForDate;
  const normalWindow = inRescanWindow(clock.hour, clock.minute || 0);

  let schedule = [];
  if (!normalWindow || !dry) {
    try {
      schedule = await loadSchedule(date);
    } catch (_) {
      schedule = [];
    }
  }
  const earlyWindow = !normalWindow && inEarlyTipRescanWindow(now, schedule);

  if (!force && !dry && !normalWindow && !earlyWindow) {
    log('skipped_outside_window', { date, central_hour: clock.hour, central_minute: clock.minute || 0 });
    return res.status(200).json({ skipped: 'outside_rescan_window', date, central_hour: clock.hour });
  }

  const started = Date.now();
  let digest;
  try {
    const build = _test.buildDigest || buildServerDigest;
    digest = await build({ date });
  } catch (e) {
    log('analyze_failed', { date, error: String(e?.message || e) });
    return res.status(500).json({ error: 'nba_rescan_analyze_failed', detail: String(e?.message || e), date });
  }

  // Analyze (via buildServerDigest) already called logPicks, which now rewrites
  // live verdicts. Rebuild the published TAKE list from that same board.
  const plays = Array.isArray(digest.plays) ? digest.plays : [];
  let refresh = { skipped: dry ? 'dry_run' : 'not_attempted' };
  if (!dry) {
    if (shouldSkipDiscordRefresh(clock.hour, clock.minute || 0)) {
      refresh = { skipped: 'early_rescan_no_discord' };
      log('early_rescan_no_discord', { date, central_hour: clock.hour, central_minute: clock.minute || 0 });
    } else {
      try {
        const runRefresh = _test.refreshDigest || refreshPostedDigest;
        if (!schedule.length) schedule = await loadSchedule(date);
        refresh = await runRefresh({ date, plays, schedule, now });
      } catch (e) {
        refresh = { ok: false, error: String(e?.message || e) };
        log('digest_refresh_failed', { date, error: refresh.error });
      }
    }
  }

  const elapsed_ms = Date.now() - started;
  log('done', { date, plays: plays.length, refresh, elapsed_ms, dry, early: earlyWindow || undefined });
  return res.status(200).json({
    ok: true,
    date,
    dry_run: dry || undefined,
    plays: plays.length,
    sports: digest.sports,
    digest_refresh: refresh,
    elapsed_ms,
    rescore: 'logPicks',
    early_rescan: earlyWindow || undefined,
  });
}
