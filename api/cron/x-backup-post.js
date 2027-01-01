// api/cron/x-backup-post.js
// -----------------------------------------------------------------------------
// BACKUP automatic X post for the daily NBA top picks.
//
// Only used when the owner has not posted by late morning. Scheduled in
// vercel.json at 17:30 and 18:30 UTC; it acts only when the America/Chicago
// time is between 11:30 AM and 1:59 PM, so daylight saving time does not
// matter. The second run is a retry if the first was skipped or failed.
//
// Safety:
//   - OFF by default. Does nothing unless X_AUTOPOST_ENABLED === 'true'.
//   - Checks @PeeWopProps' own original posts since midnight Chicago. If any
//     exist, the owner already posted and nothing happens. If that check fails
//     (error, 429, permissions), nothing is posted (fail safe).
//   - Needs at least 2 TAKE picks; otherwise nothing is posted.
//   - One post per day via published_insights row x-backup-<date>. If the post
//     call fails, the row is removed so a later run can retry.
//   - If the dedup table is unavailable, nothing is posted (fail safe).
//
// Picks: today's TAKE picks from the live NBA board (verdictBoard.take, ranked
// by edge), one per player, top 3. If the board cannot be built, falls back to
// today's nba_prop_log rows.
//
// Manual checks (need the CRON_SECRET bearer):
//   ?dry=1    build the text, run the already-posted check if X keys exist,
//             return what it would post. Posts nothing and writes nothing.
//   ?force=1  ignore the time window (still respects X_AUTOPOST_ENABLED, never
//             posts twice, and still skips if the owner already posted).
// -----------------------------------------------------------------------------

import { createClient } from '@supabase/supabase-js';
import {
  chicagoNow, inPostWindow, chicagoMidnightUtc, selectFromVerdictBoard, selectFromPropLog,
  composePost, hasBannedWords, oauthHeader,
} from '../_lib/x/backupPost.js';

const X_API = 'https://api.x.com/2';

// Test seam: lets tests stub the clock and the NBA board. Unused in production.
export const _test = { now: null, loadVerdictBoard: null };

function log(event, data = {}) {
  console.log('[x-backup-post]', JSON.stringify({ event, ...data }));
}

function readEnv() {
  return {
    cronSecret: process.env.CRON_SECRET,
    enabled: process.env.X_AUTOPOST_ENABLED === 'true',
    apiKey: process.env.X_API_KEY,
    apiSecret: process.env.X_API_SECRET,
    accessToken: process.env.X_ACCESS_TOKEN,
    accessTokenSecret: process.env.X_ACCESS_TOKEN_SECRET,
    userId: process.env.X_USER_ID || '1496807894',
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY,
  };
}

export function xCredsConfigured(E) {
  return !!(E.apiKey && E.apiSecret && E.accessToken && E.accessTokenSecret);
}

async function fetchWithTimeout(url, opts = {}, ms = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); }
  finally { clearTimeout(t); }
}

// Has the account posted anything original since midnight Chicago?
// Returns { ok: true, posted: boolean, count } or { ok: false, error }.
export async function checkAlreadyPosted(E, date) {
  const url = X_API + '/users/' + encodeURIComponent(E.userId) + '/tweets';
  const query = {
    start_time: chicagoMidnightUtc(date).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    exclude: 'replies,retweets',
    max_results: '5',
  };
  const qs = Object.keys(query).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(query[k])).join('&');
  try {
    const auth = oauthHeader({ method: 'GET', url, query, creds: E });
    const r = await fetchWithTimeout(url + '?' + qs, { headers: { Authorization: auth } });
    if (!r.ok) return { ok: false, error: 'x_timeline_' + r.status };
    const body = await r.json().catch(() => null);
    if (!body || typeof body !== 'object') return { ok: false, error: 'x_timeline_bad_json' };
    if (Array.isArray(body.errors) && body.errors.length && !Array.isArray(body.data)) {
      return { ok: false, error: 'x_timeline_errors' };
    }
    const data = Array.isArray(body.data) ? body.data : [];
    const count = body.meta && typeof body.meta.result_count === 'number' ? body.meta.result_count : data.length;
    return { ok: true, posted: data.length > 0 || count > 0, count: Math.max(count, data.length) };
  } catch (e) {
    return { ok: false, error: 'x_timeline_' + String(e && e.name === 'AbortError' ? 'timeout' : (e && e.message) || e).slice(0, 120) };
  }
}

async function postTweet(E, text) {
  const url = X_API + '/tweets';
  const auth = oauthHeader({ method: 'POST', url, creds: E });
  const r = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error('x_post_' + r.status);
  const id = body && body.data && body.data.id;
  if (!id) throw new Error('x_post_no_id');
  return String(id);
}

// Minimal in-process call of the NBA analyze endpoint (same approach as
// api/_lib/digest/serverDigest.js).
async function loadVerdictBoard(date) {
  const mod = await import('../../nba/analyze.js');
  const out = { status: 200, body: null };
  const res = {
    status(c) { out.status = c; return res; },
    json(b) { out.body = b; return res; },
    send(b) { out.body = b; return res; },
    setHeader() { return res; },
    getHeader() { return undefined; },
    end() { return res; },
  };
  await mod.default({ method: 'GET', query: { date }, headers: {}, body: {}, __lyridInternal: true }, res);
  if (out.status >= 400) throw new Error('nba_analyze_' + out.status);
  if (!out.body || !out.body.verdictBoard) throw new Error('nba_analyze_no_verdict_board');
  return out.body.verdictBoard;
}

export async function loadPicks(date, supabase, deps = {}) {
  const board = deps.loadVerdictBoard || _test.loadVerdictBoard || loadVerdictBoard;
  try {
    const picks = selectFromVerdictBoard(await board(date));
    return { picks, source: 'nba_board' };
  } catch (e) {
    log('board_unavailable', { date, error: String(e && e.message || e) });
  }
  if (!supabase) return { picks: [], source: 'none' };
  const { data, error } = await supabase.from('nba_prop_log')
    .select('player,player_id,market,side,line,projection,logged_at,verdict,shadow_tags,analysis_context').eq('date', date).limit(2000);
  if (error) {
    log('prop_log_read_error', { date, error: error.message });
    return { picks: [], source: 'none' };
  }
  return { picks: selectFromPropLog(data), source: 'nba_prop_log' };
}

export default async function handler(req, res) {
  const E = readEnv();
  const q = req.query || {};
  const dry = q.dry === '1' || q.dry === 'true';
  const force = q.force === '1' || q.force === 'true';

  const auth = (req.headers && req.headers.authorization) || '';
  if (!E.cronSecret || auth !== 'Bearer ' + E.cronSecret) {
    log('unauthorized', { cron_secret_set: !!E.cronSecret });
    return res.status(401).json({ error: 'unauthorized' });
  }

  const { date, hour, minute } = chicagoNow(_test.now || new Date());
  const clock = { date, chicago_time: String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0') };

  if (!E.enabled && !dry) {
    log('skipped_disabled', clock);
    return res.status(200).json({ skipped: 'disabled', hint: 'set X_AUTOPOST_ENABLED=true to turn on', ...clock });
  }
  if (!inPostWindow(hour, minute) && !force && !dry) {
    log('skipped_outside_window', clock);
    return res.status(200).json({ skipped: 'outside_post_window', ...clock });
  }

  let supabase = null;
  if (E.supabaseUrl && E.supabaseKey) supabase = createClient(E.supabaseUrl, E.supabaseKey);

  const { picks, source } = await loadPicks(date, supabase);
  const composed = picks.length >= 2 ? composePost(picks) : null;
  const creds = xCredsConfigured(E);

  if (dry) {
    let already = { ok: false, error: 'x_keys_not_configured' };
    if (creds) already = await checkAlreadyPosted(E, date);
    let dedup = 'unknown';
    if (supabase) {
      const { data, error } = await supabase.from('published_insights').select('insight_id').eq('insight_id', 'x-backup-' + date).maybeSingle();
      dedup = error ? 'unavailable: ' + error.message : (data ? 'already_claimed' : 'not_claimed');
    }
    return res.status(200).json({
      dry_run: true, ...clock, enabled: E.enabled, x_keys_configured: creds, source,
      take_picks: picks.length, text: composed ? composed.text : null, length: composed ? composed.length : null,
      would_skip: picks.length < 2 ? 'too_few_take_picks' : !composed ? 'text_blocked_or_too_long'
        : !already.ok ? 'already_posted_check_failed' : already.posted ? 'owner_already_posted' : null,
      already_posted_check: already, dedup,
    });
  }

  if (picks.length < 2 || !composed) {
    const why = picks.length < 2 ? 'too_few_take_picks' : 'text_blocked_or_too_long';
    log('skipped_' + why, { ...clock, source, picks: picks.length });
    return res.status(200).json({ skipped: why, ...clock, source, take_picks: picks.length });
  }
  if (hasBannedWords(composed.text)) {
    log('skipped_banned_words', clock);
    return res.status(200).json({ skipped: 'banned_words', ...clock });
  }
  if (!creds) {
    log('skipped_x_keys_missing', clock);
    return res.status(200).json({ skipped: 'x_keys_not_configured', need: ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_TOKEN_SECRET'], ...clock });
  }

  // Did the owner already post today?
  const already = await checkAlreadyPosted(E, date);
  if (!already.ok) {
    log('skipped_check_failed', { ...clock, error: already.error });
    return res.status(200).json({ skipped: 'already_posted_check_failed', error: already.error, ...clock });
  }
  if (already.posted) {
    log('skipped_owner_already_posted', { ...clock, count: already.count });
    return res.status(200).json({ skipped: 'owner_already_posted', posts_today: already.count, ...clock });
  }

  // One backup post per day. Without the dedup table we cannot guarantee that, so stop.
  if (!supabase) {
    log('skipped_dedup_unavailable', { ...clock, error: 'supabase_not_configured' });
    return res.status(200).json({ skipped: 'dedup_unavailable', ...clock });
  }
  const dedupId = 'x-backup-' + date;
  const { error: insErr } = await supabase.from('published_insights').insert({ insight_id: dedupId });
  if (insErr) {
    if (insErr.code === '23505') {
      log('skipped_already_posted', clock);
      return res.status(200).json({ skipped: 'already_posted', ...clock });
    }
    log('skipped_dedup_unavailable', { ...clock, error: insErr.message });
    return res.status(200).json({ skipped: 'dedup_unavailable', ...clock });
  }

  try {
    const id = await postTweet(E, composed.text);
    log('posted', { ...clock, source, picks: composed.picks.length, tweet_id: id });
    return res.status(200).json({ posted: true, tweet_id: id, ...clock, source, picks: composed.picks.length, text: composed.text });
  } catch (e) {
    const { error } = await supabase.from('published_insights').delete().eq('insight_id', dedupId);
    const dedup = error ? 'claimed (release failed: ' + error.message + ')' : 'released_after_failure';
    log('post_failed', { ...clock, error: String(e && e.message || e), dedup });
    return res.status(502).json({ posted: false, error: String(e && e.message || e), dedup, ...clock });
  }
}
