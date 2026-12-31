// api/cron/post-nba-results.js
// -----------------------------------------------------------------------------
// Morning cron: posts "Lyrid — NBA Top Signals Wrap-Up (YYYY-MM-DD)" for
// YESTERDAY's top signals only — the plays in yesterday's noon Discord
// "Today's Top Signals" digest — with how each one did and their record.
// The exact posted plays come from discord_digest_posts (written by
// api/cron/post-digest.js); when that record is missing the top signals are
// recomputed from nba_prop_log with the digest's ranking and labelled.
// Full-board grading (nba_prop_log, settled by api/cron/nba-grade at 08:00 UTC)
// is untouched, and the full-board record stays in this cron's JSON / logs.
//
// Timing: scheduled in vercel.json at 11:30 and 12:30 UTC. It posts when the
// America/Chicago hour is 6 (6:30 AM CT). In CST only the 12:30 UTC run is
// 6:30 AM CT (11:30 UTC is 5:30 AM CT and is skipped); in CDT the 11:30 UTC run
// is 6:30 AM CT. If a run lands late (Chicago hour 7-9) and the wrap-up has not
// gone out yet, it posts then as a catch-up. One post per result date is
// enforced by inserting `nba-results-<date>` into published_insights (unique
// insight_id), the same table the daily digest uses. If Discord fails, that
// dedup row is removed so a later run can retry. If the dedup table cannot be
// used, nothing is posted (fail safe, like the X backup post).
//
// Webhook: DISCORD_RESULTS_WEBHOOK if set, otherwise DISCORD_PUBLISH_WEBHOOK.
//
// Nothing is posted when yesterday's published NBA top signals have no graded
// (win/loss/push) results. TAKE-only board stats stay in the JSON audit and
// must not hide a day whose digest posted LEAN signals.
//
// Manual checks (need the CRON_SECRET bearer when CRON_SECRET is set):
//   ?dry=1              build the wrap-up and return the Discord payload; posts
//                       nothing and writes nothing.
//   ?force=1            ignore the time window (still respects the dedup).
//   ?date=YYYY-MM-DD    use this result date instead of yesterday (Chicago).
// -----------------------------------------------------------------------------

import { createClient } from '@supabase/supabase-js';
import { readRowsForDate, readSettledThrough, logConfigured, tallyByVerdict, tallyByOpeningVerdict, isBetLogRow, openingGrade } from '../_lib/nba/propLog.js';
import {
  chicagoNow, inPostWindow, resultDate, tally, buildTopSignalsEmbed, tallySignals, bannedCopyHits, payloadText, POST_HOUR,
} from '../_lib/discord/nbaResults.js';
import { resolveTopSignals } from '../_lib/discord/topSignals.js';

// Test seam: lets tests stub the clock. Unused in production.
export const _test = { now: null };

function env() {
  return {
    cronSecret: process.env.CRON_SECRET,
    discord: process.env.DISCORD_RESULTS_WEBHOOK || process.env.DISCORD_PUBLISH_WEBHOOK,
    resultsWebhookSet: !!process.env.DISCORD_RESULTS_WEBHOOK,
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY,
  };
}

function log(event, data = {}) {
  console.log('[post-nba-results]', JSON.stringify({ event, ...data }));
}

const truthy = (v) => v === '1' || v === 'true';

async function postDiscord(url, payload) {
  const { _shown, ...body } = payload;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: ctl.signal,
    });
    if (!r.ok) throw new Error(`discord ${r.status}`);
    return true;
  } finally { clearTimeout(t); }
}

export default async function handler(req, res) {
  const E = env();
  const q = req.query || {};
  const dry = truthy(q.dry);
  const force = truthy(q.force);

  const auth = (req.headers && req.headers.authorization) || '';
  if (E.cronSecret && auth !== `Bearer ${E.cronSecret}`) {
    log('unauthorized', { auth_header_present: !!auth });
    return res.status(401).json({ error: 'unauthorized' });
  }

  const { date: today, hour } = chicagoNow(_test.now || new Date());
  const rd = resultDate(today, q.date);
  if (!rd.ok) return res.status(400).json({ error: rd.error, hint: 'use ?date=YYYY-MM-DD' });
  const date = rd.date;
  const clock = { date, chicago_today: today, central_hour: hour };

  if (!inPostWindow(hour) && !force && !dry) {
    log('skipped_outside_window', clock);
    return res.status(200).json({ ok: true, skipped: 'outside_post_window', ...clock });
  }

  if (!logConfigured()) {
    log('prop_log_not_configured', clock);
    return res.status(dry ? 200 : 500).json({ ok: false, error: 'prop_log_not_configured', ...clock });
  }

  const dayRead = await readRowsForDate(date);
  if (!dayRead.ok) {
    log('read_error', { ...clock, error: dayRead.error });
    return res.status(502).json({ ok: false, error: 'prop_log_read_failed', detail: dayRead.error, ...clock });
  }
  // Full-board TAKE / legacy audit stats. Calibration and betting records keep
  // using isBetLogRow; the Discord wrap-up is gated on published top signals.
  const dayBetRows = (dayRead.rows || []).filter(isBetLogRow);
  // Public full-board audit uses the locked pre-tip grade. Opening grades are
  // reported separately so a line move cannot collapse a push into a win.
  const day = tally(dayBetRows);
  const dayOpening = tally(dayBetRows.map((r) => ({ ...r, locked_result: null, result: openingGrade(r) })));

  // Discord post: ONLY yesterday's top signals (the noon "Today's Top Signals"
  // digest), including LEAN plays the digest actually published. Exact posted
  // plays when recorded; otherwise recomputed + labelled.
  const top = await resolveTopSignals({ date, rows: dayRead.rows });
  if (top.reason) log('top_signals_noon_list', { ...clock, reason: top.reason, mode: top.mode, count: top.signals.length });
  const topTally = tallySignals(top.signals);

  if (topTally.decided === 0) {
    log('skipped_no_graded_picks', {
      ...clock, rows: topTally.total, voids: topTally.voids, pending: topTally.pending,
      board_rows: day.total, top_mode: top.mode,
    });
    return res.status(200).json({
      ok: true, skipped: 'no_graded_picks', ...clock,
      rows: topTally.total, voids: topTally.voids, pending: topTally.pending,
      dry_run: dry || undefined,
    });
  }

  // Full-board rolling record through the result date: audit JSON / logs only.
  let rolling = null;
  const rollRead = await readSettledThrough(date);
  if (rollRead.ok) {
    const rollBetRows = (rollRead.rows || []).filter(isBetLogRow);
    rolling = tally(rollBetRows);
    const dates = rollBetRows.map(r => r.date).filter(Boolean).sort();
    rolling.firstDate = dates[0] || null;
    // sanity: the rolling record must contain at least the day's decided picks
    if (rolling.decided < day.decided) rolling = null;
  } else {
    log('rolling_unavailable', { ...clock, error: rollRead.error });
  }
  const payload = buildTopSignalsEmbed({
    date, signals: top.signals, mode: top.mode, otherSports: top.otherSports, now: _test.now || new Date(),
  });
  const hits = bannedCopyHits(payloadText(payload));
  const summary = {
    // Full-board audit stats (unchanged; the NBA audit uses these).
    record: day.record, win_pct: day.winPct, wins: day.wins, losses: day.losses, pushes: day.pushes,
    voids: day.voids, pending: day.pending,
    grade_basis: 'locked_pretip',
    opening_record: dayOpening.record,
    opening_wins: dayOpening.wins, opening_losses: dayOpening.losses, opening_pushes: dayOpening.pushes,
    rolling_record: rolling ? rolling.record : null,
    // Audit only (JSON response / logs): the day's record split by stored
    // TAKE / LEAN / AVOID verdict. Public split uses the locked pre-tip verdict
    // and locked_result. Opening split keeps the first-capture grade.
    by_verdict: Object.fromEntries(Object.entries(tallyByVerdict(dayRead.rows))
      .map(([v, t]) => [v, { record: t.record, total: t.total, voids: t.voids, pending: t.pending }])),
    opening_by_verdict: Object.fromEntries(Object.entries(tallyByOpeningVerdict(dayRead.rows))
      .map(([v, t]) => [v, { record: t.record, total: t.total, voids: t.voids, pending: t.pending }])),
    picks_shown: payload._shown,
    // What the Discord post covers.
    discord_scope: 'top_signals',
    top_signals: {
      mode: top.mode, reason: top.reason, count: top.signals.length,
      record: topTally.record, wins: topTally.wins, losses: topTally.losses, pushes: topTally.pushes,
      voids: topTally.voids, pending: topTally.pending, other_sports: top.otherSports.length,
      picks: top.signals.map(s => ({ player: s.player, market: s.market, side: s.side, line: s.line, actual: s.actual, result: s.result || 'pending', matched: s.matched })),
    },
  };
  const { _shown, ...publicPayload } = payload;

  let supabase = null;
  if (E.supabaseUrl && E.supabaseKey) supabase = createClient(E.supabaseUrl, E.supabaseKey);
  const dedupId = `nba-results-${date}`;

  if (dry) {
    let dedup = 'unknown';
    if (supabase) {
      const { data, error } = await supabase.from('published_insights').select('insight_id').eq('insight_id', dedupId).maybeSingle();
      dedup = error ? 'unavailable: ' + error.message : (data ? 'already_claimed' : 'not_claimed');
    } else dedup = 'unavailable: supabase_not_configured';
    return res.status(200).json({
      ok: true, dry_run: true, ...clock, ...summary,
      webhook_configured: !!E.discord, webhook: E.resultsWebhookSet ? 'DISCORD_RESULTS_WEBHOOK' : (E.discord ? 'DISCORD_PUBLISH_WEBHOOK' : null),
      dedup, copy_check: hits.length ? { blocked: true, hits } : { blocked: false },
      payload: publicPayload,
    });
  }

  if (hits.length) {
    log('skipped_banned_copy', { ...clock, hits });
    return res.status(200).json({ ok: true, skipped: 'banned_copy', hits, ...clock });
  }

  if (!E.discord) {
    log('no_webhook_configured', clock);
    return res.status(500).json({ ok: false, error: 'no_webhook_configured', need: ['DISCORD_RESULTS_WEBHOOK or DISCORD_PUBLISH_WEBHOOK'], ...clock });
  }

  if (!supabase) {
    log('skipped_dedup_unavailable', { ...clock, error: 'supabase_not_configured' });
    return res.status(200).json({ ok: true, skipped: 'dedup_unavailable', ...clock });
  }
  const { error: insErr } = await supabase.from('published_insights').insert({ insight_id: dedupId });
  if (insErr) {
    if (insErr.code === '23505') {
      log('skipped_already_posted', clock);
      return res.status(200).json({ ok: true, skipped: 'already_posted', ...clock });
    }
    log('skipped_dedup_unavailable', { ...clock, error: insErr.message });
    return res.status(200).json({ ok: true, skipped: 'dedup_unavailable', detail: insErr.message, ...clock });
  }

  try {
    await postDiscord(E.discord, payload);
  } catch (e) {
    const { error } = await supabase.from('published_insights').delete().eq('insight_id', dedupId);
    const dedup = error ? 'claimed (release failed: ' + error.message + ')' : 'released_after_failure';
    log('post_failed', { ...clock, error: String((e && e.message) || e), dedup });
    return res.status(502).json({ ok: false, posted: false, error: String((e && e.message) || e), dedup, ...clock });
  }

  log('posted', { ...clock, ...summary });
  return res.status(200).json({ ok: true, posted: true, ...clock, catch_up: hour !== POST_HOUR, ...summary, dedup: 'claimed' });
}
