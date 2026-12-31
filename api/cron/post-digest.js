// api/cron/post-digest.js
// -----------------------------------------------------------------------------
// Daily cron: posts "Lyrid — Today's Top Signals" to Discord at NOON CENTRAL.
//
// Source of plays:
//   1. digest_cache row for today's Chicago date, if the app cached one (the
//      founder's browser writes it while the app is open). Used as before.
//   2. Otherwise the server builds the digest itself (api/_lib/digest/
//      serverDigest.js) from the same NBA / NFL endpoints the boards use, so
//      the post goes out even when nobody opens lyrid.app. NFL is omitted
//      from published plays while NFL_PUBLISHED_SIGNALS is false.
//   If neither has qualifying plays, nothing is posted (no junk posts).
//
// Timing: scheduled in vercel.json at 17:00 and 18:00 UTC for the noon CT post,
// plus catch-up slots at 17:15/17:45/18:15/18:45 and 19:00/20:00/21:00 UTC so
// both CST and CDT get retries after a timeout. It posts when the
// America/Chicago hour is 12. If a run lands late (after 12:00 CT through
// Chicago hour 15) and today's digest has not gone out yet, it posts then as a
// catch-up, so one delayed or skipped run does not lose the day. Catch-up
// builds plays from each remaining game's last pre-tip read and leaves out
// games that have already started. One post per day is enforced by inserting
// `digest-<date>` into published_insights (unique insight_id). If every channel
// fails, that dedup row is removed so a later run can retry.
//
// Manual checks (need the CRON_SECRET bearer):
//   ?dry=1    build the digest and return the Discord payload, post nothing.
//   ?force=1  ignore the time window (still respects the once-a-day dedup).
// -----------------------------------------------------------------------------

import { createClient } from '@supabase/supabase-js';
import { buildServerDigest } from '../_lib/digest/serverDigest.js';
import { filterPublishedPlays } from '../_lib/digest/publishedSports.js';
import { isPublishedDigestPlay } from '../_lib/digest/serverDigest.js';
import { lockFreeSamples } from '../_lib/freeSampleLog.js';
import { recordDigestPost } from '../_lib/discord/topSignals.js';
import { buildDigestPlaysFromPretipRows, filterUnstartedDigestPlays, scheduleReady } from '../_lib/digest/pretipDigest.js';
import { loadScheduleForDate } from '../_lib/nba/tipFreeze.js';
import { readRowsForDate } from '../_lib/nba/propLog.js';

export const _test = { now: null, buildDigest: null, loadSchedule: null, readRows: null };

const TIER_COLOR = { elite: 16742973, platinum: 6740200, gold: 13041469, verified: 6740200 };
const POST_HOUR = 12;      // noon Central
const CATCHUP_UNTIL = 15;  // last Central hour a late run may still post
const BANNED = /\b(guarantee[sd]?|locks?)\b/i;

function env() {
  return {
    cronSecret: process.env.CRON_SECRET,
    zap: process.env.ZAPIER_PUBLISH_HOOK,
    discord: process.env.DISCORD_PUBLISH_WEBHOOK,
    supabaseUrl: process.env.SUPABASE_URL,
    // accept either name; other Lyrid modules use SUPABASE_SERVICE_KEY
    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY,
  };
}

function log(event, data = {}) {
  console.log('[post-digest]', JSON.stringify({ event, ...data }));
}

export function digestEmbed(plays, dateStr, opts = {}) {
  const fields = filterPublishedPlays(plays).filter(isPublishedDigestPlay).slice(0, 8).map(p => {
    const tier = String(p.tier || '').toLowerCase();
    const hit = (p.confidence != null && p.confidence !== '')
      ? `${p.confidence}%${p.sample_n ? ` (n=${p.sample_n})` : ''}` : '';
    const head = [p.sport, p.market].filter(Boolean).join(' · ') || 'Signal';
    const body = [
      `**${p.lean || ''}** — ${p.matchup || ''}`.trim(),
      [tier ? tier.toUpperCase() : '', hit].filter(Boolean).join(' · ')
    ].filter(Boolean).join('\n');
    return { name: head, value: body || '—', inline: false };
  });
  return {
    username: 'Lyrid Signals',
    embeds: [{
      title: `${opts.titlePrefix || ''}Lyrid — Today's Top Signals${dateStr ? ` · ${dateStr}` : ''}`,
      description: opts.description || 'The strongest plays our models are surfacing right now.',
      url: 'https://lyrid.app',
      color: TIER_COLOR.platinum,
      fields,
      footer: { text: 'Lyrid • analytics, not advice • full board at lyrid.app' },
      timestamp: new Date().toISOString()
    }]
  };
}

async function postDiscord(url, plays, date) {
  const waitUrl = String(url).includes('?') ? `${url}&wait=true` : `${url}?wait=true`;
  const r = await fetch(waitUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(digestEmbed(plays, date))
  });
  if (!r.ok) throw new Error(`discord ${r.status}`);
  const body = await r.json().catch(() => null);
  return { ok: true, messageId: body && body.id ? String(body.id) : null };
}
async function postZapier(url, plays, date) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'digest', date, plays, sent_at: new Date().toISOString() })
  });
  if (!r.ok) throw new Error(`zapier ${r.status}`);
  return true;
}

export function chicagoNow(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10) % 24, minute: parseInt(p.minute, 10) };
}

export function isDigestCatchup(hour, minute = 0) {
  if (hour > POST_HOUR && hour <= CATCHUP_UNTIL) return true;
  if (hour === POST_HOUR && Number(minute || 0) >= 15) return true;
  return false;
}

function sanitizeCached(plays) {
  return filterPublishedPlays(plays).filter(p => p && p.matchup && p.lean &&
    isPublishedDigestPlay(p) &&
    !BANNED.test([p.lean, p.matchup, p.tier, p.market].filter(Boolean).join(' ')));
}

export default async function handler(req, res) {
  const E = env();
  const q = req.query || {};
  const dry = q.dry === '1' || q.dry === 'true';
  const force = q.force === '1' || q.force === 'true';

  const auth = req.headers?.authorization || '';
  if (!E.cronSecret || auth !== `Bearer ${E.cronSecret}`) {
    log('unauthorized', { cron_secret_set: !!E.cronSecret, auth_header_present: !!auth });
    return res.status(401).json({ error: 'unauthorized', cron_secret_set: !!E.cronSecret });
  }

  const now = _test.now || new Date();
  const { date, hour, minute } = chicagoNow(now);
  const catchUp = isDigestCatchup(hour, minute);
  const inWindow = hour === POST_HOUR || (hour > POST_HOUR && hour <= CATCHUP_UNTIL);
  if (!inWindow && !force && !dry) {
    log('skipped_outside_window', { date, central_hour: hour, central_minute: minute });
    return res.status(200).json({ skipped: 'outside_post_window', date, central_hour: hour });
  }

  let supabase = null;
  if (E.supabaseUrl && E.supabaseKey) supabase = createClient(E.supabaseUrl, E.supabaseKey);
  const db = { configured: !!supabase };
  const loadSchedule = _test.loadSchedule || loadScheduleForDate;

  let plays = [];
  let source = 'none';
  let generated = null;
  let sports;
  let catchupFreeSamples = [];

  if (catchUp) {
    let schedule = [];
    try { schedule = await loadSchedule(date); } catch (_) { schedule = []; }
    if (!scheduleReady(schedule)) {
      log('skipped_catchup_schedule_unavailable', { date, central_hour: hour, central_minute: minute });
      return res.status(200).json({ skipped: 'catchup_schedule_unavailable', date, central_hour: hour, catch_up: true });
    }
    try {
      const readRows = _test.readRows || readRowsForDate;
      const day = await readRows(date);
      const built = buildDigestPlaysFromPretipRows(day && day.ok ? day.rows : [], {
        schedule, now, excludeStarted: true,
      });
      plays = built.plays;
      catchupFreeSamples = built.freeSamples;
      if (plays.length) source = 'pretip_catchup';
      sports = { nba: { plays: plays.length, source: 'pretip_catchup' } };
    } catch (e) {
      generated = { error: String(e?.message || e), sports: {} };
      log('catchup_generation_error', { date, error: generated.error });
    }
  } else {
    // 1. Client-cached digest (unchanged behaviour when present)
    if (supabase) {
      const { data, error } = await supabase.from('digest_cache').select('plays').eq('date', date).maybeSingle();
      if (error) {
        db.digest_cache_error = error.message;
        log('digest_cache_read_error', { date, error: error.message });
      } else if (data) {
        plays = sanitizeCached(data.plays);
        if (plays.length) source = 'cached';
        else if (Array.isArray(data.plays) && data.plays.length) {
          log('digest_cache_unpublished_only', { date, cached: data.plays.length });
        }
      }
    }

    // 2. Server-side generation when nothing was cached today
    if (!plays.length) {
      try {
        const build = _test.buildDigest || buildServerDigest;
        generated = await build({ date });
        plays = filterPublishedPlays(generated.plays).filter(isPublishedDigestPlay);
        if (plays.length) source = 'generated';
      } catch (e) {
        generated = { error: String(e?.message || e), sports: {} };
        log('generation_error', { date, error: generated.error });
      }
    }
    sports = generated ? generated.sports : undefined;
    try {
      const schedule = await loadSchedule(date);
      if (scheduleReady(schedule)) {
        const filtered = filterUnstartedDigestPlays(plays, schedule, now);
        if (filtered.ok) plays = filtered.plays;
      }
    } catch (_) { /* noon post still goes out if the schedule lookup fails */ }
  }

  let freeSamplesLocked = 0;
  const freeNba = catchUp
    ? catchupFreeSamples
    : (generated && generated.freeSamples && Array.isArray(generated.freeSamples.nba) ? generated.freeSamples.nba : []);
  if (!dry && freeNba.length) {
    try {
      freeSamplesLocked = await lockFreeSamples({ date, sport: 'nba', picks: freeNba });
    } catch (e) {
      log('free_sample_lock_error', { date, error: String(e?.message || e) });
    }
  }
  log('digest_built', { date, central_hour: hour, central_minute: minute, catch_up: catchUp, source, plays: plays.length, free_samples_locked: freeSamplesLocked, sports, db });

  if (dry) {
    return res.status(200).json({
      dry_run: true, date, central_hour: hour, central_minute: minute, catch_up: catchUp, source, plays: plays.length, sports, db,
      channels_configured: { discord: !!E.discord, zapier: !!E.zap },
      payload: plays.length ? digestEmbed(plays, date) : null,
    });
  }

  if (!plays.length) {
    log('skipped_no_plays', { date, sports });
    return res.status(200).json({ skipped: 'no_qualifying_plays', date, source, sports, db });
  }

  if (!E.discord && !E.zap) {
    log('no_channel_configured', { date });
    return res.status(500).json({ error: 'no_channel_configured', need: ['DISCORD_PUBLISH_WEBHOOK'], date, source, plays: plays.length });
  }

  // 3. One post per day
  const dedupId = `digest-${date}`;
  let dedup = 'none';
  if (supabase) {
    const { error: insErr } = await supabase.from('published_insights').insert({ insight_id: dedupId });
    if (insErr) {
      if (insErr.code === '23505') {
        log('skipped_already_posted', { date });
        return res.status(200).json({ skipped: 'already_posted', date, source });
      }
      dedup = `unavailable: ${insErr.message}`;
      log('dedup_unavailable', { date, error: insErr.message });
    } else dedup = 'claimed';
  } else {
    dedup = 'unavailable: supabase_not_configured';
  }

  const jobs = [];
  if (E.discord) jobs.push(['discord', postDiscord(E.discord, plays, date)]);
  if (E.zap)     jobs.push(['facebook', postZapier(E.zap, plays, date)]);
  const settled = await Promise.allSettled(jobs.map(([, p]) => p));
  const channels = {};
  let discordMessageId = null;
  settled.forEach((s, i) => {
    channels[jobs[i][0]] = s.status === 'fulfilled' ? 'sent' : `failed: ${s.reason?.message || 'error'}`;
    if (jobs[i][0] === 'discord' && s.status === 'fulfilled' && s.value && s.value.messageId) {
      discordMessageId = s.value.messageId;
    }
  });

  const anySent = Object.values(channels).some(v => v === 'sent');
  if (!anySent && dedup === 'claimed') {
    // release the day so the catch-up run can retry
    const { error } = await supabase.from('published_insights').delete().eq('insight_id', dedupId);
    dedup = error ? `claimed (release failed: ${error.message})` : 'released_after_failure';
  }

  // Record exactly which top signals Discord showed, so tomorrow's 6:30 AM CT
  // results wrap-up can grade these exact plays. Best-effort: never affects the post.
  let digestRecorded = null;
  if (channels.discord === 'sent') {
    const rec = await recordDigestPost({ date, source, plays, messageId: discordMessageId });
    digestRecorded = rec.ok ? true : false;
    if (!rec.ok) log('digest_record_failed', { date, error: rec.error, table_missing: rec.missing || undefined });
  }

  log(anySent ? 'posted' : 'post_failed', { date, source, plays: plays.length, channels, dedup, digest_recorded: digestRecorded });
  return res.status(anySent ? 200 : 502).json({
    date, central_hour: hour, central_minute: minute, catch_up: catchUp, source, plays: plays.length, free_samples_locked: freeSamplesLocked, sports, channels, dedup, digest_recorded: digestRecorded, db,
  });
}
