// api/_lib/discord/digestRefresh.js
// After a pre-tip NBA rescan, keep the noon "Today's Top Signals" Discord post
// aligned with the live TAKE board. Edits the original webhook message when the
// message id was stored; otherwise posts a clear correction. Never throws.

import { digestEmbed } from '../../cron/post-digest.js';
import {
  readDigestPost, updateDigestPost, digestPlayKey, digestPlaySnapshot, DIGEST_MAX_PLAYS,
} from './topSignals.js';
import { isPublishedDigestPlay } from '../digest/serverDigest.js';
import { freezeDigestPlays, loadScheduleForDate } from '../nba/tipFreeze.js';

export const DIGEST_FOOTER = 'Lyrid • analytics, not advice • full board at lyrid.app';

function playLabel(p) {
  return [p && p.lean, p && p.matchup].filter(Boolean).join(' — ') || 'signal';
}

export function diffDigestPlays(prevPlays, nextPlays, reasonsByKey = {}) {
  const prev = (Array.isArray(prevPlays) ? prevPlays : []).filter(isPublishedDigestPlay);
  const next = (Array.isArray(nextPlays) ? nextPlays : []).filter(isPublishedDigestPlay).slice(0, DIGEST_MAX_PLAYS);
  const prevKeys = new Set(prev.map(digestPlayKey));
  const nextKeys = new Set(next.map(digestPlayKey));
  const pulled = prev.filter((p) => !nextKeys.has(digestPlayKey(p))).map((p) => ({
    play: p,
    reason: reasonsByKey[digestPlayKey(p)] || reasonsByKey[String(p.matchup || '').toLowerCase()] || 'no longer a current TAKE',
  }));
  const added = next.filter((p) => !prevKeys.has(digestPlayKey(p)));
  const changed = pulled.length > 0 || added.length > 0
    || prev.map(digestPlayKey).join('||') !== next.map(digestPlayKey).join('||');
  return { changed, pulled, added, next, prev };
}

export function correctionNote(diff, when = new Date()) {
  const stamp = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit',
  }).format(when);
  const bits = [`Updated ${stamp} CT after a live rescan.`];
  if (diff.pulled.length) {
    bits.push('Pulled: ' + diff.pulled.map((x) => `${playLabel(x.play)} (${x.reason})`).join('; ') + '.');
  }
  if (diff.added.length) {
    bits.push('Added: ' + diff.added.map(playLabel).join('; ') + '.');
  }
  if (!diff.next.length) bits.push('No TAKE-level signals remain on the current board.');
  return bits.join(' ');
}

export function correctionEmbed(plays, dateStr, diff, when = new Date()) {
  const payload = digestEmbed(plays, dateStr, {
    description: correctionNote(diff, when),
    titlePrefix: 'Updated · ',
  });
  return payload;
}

function webhookEditUrl(webhook, messageId) {
  const base = String(webhook || '').replace(/\?.*$/, '').replace(/\/$/, '');
  return `${base}/messages/${encodeURIComponent(messageId)}`;
}

function webhookPostUrl(webhook) {
  const u = String(webhook || '');
  if (!u) return u;
  return u.includes('?') ? `${u}&wait=true` : `${u}?wait=true`;
}

async function discordJson(url, method, payload) {
  const r = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await r.text().catch(() => '');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch (_) { body = null; }
  return { ok: r.ok, status: r.status, body, text };
}

export async function refreshPostedDigest({
  date,
  plays,
  reasonsByKey = {},
  webhook = process.env.DISCORD_PUBLISH_WEBHOOK,
  env = process.env,
  fetchImpl = fetch,
  now = new Date(),
  schedule = null,
} = {}) {
  const rec = await readDigestPost(date, { env, fetchImpl });
  if (!rec || rec.status !== 'recorded') {
    return { ok: true, skipped: rec && rec.status === 'none' ? 'digest_not_posted' : 'digest_record_unavailable', record: rec };
  }
  const slate = Array.isArray(schedule) ? schedule : await loadScheduleForDate(date);
  if (!Array.isArray(slate) || !slate.length) {
    return { ok: true, skipped: 'freeze_schedule_unavailable', plays: (rec.plays || []).length };
  }
  const frozenNext = freezeDigestPlays(rec.plays, plays, slate, now);
  const nextPlays = frozenNext.filter(isPublishedDigestPlay).slice(0, DIGEST_MAX_PLAYS);
  const diff = diffDigestPlays(rec.plays, nextPlays, reasonsByKey);
  if (!diff.changed) return { ok: true, skipped: 'unchanged', plays: nextPlays.length };

  const payload = correctionEmbed(nextPlays, date, diff, now);
  let edited = false;
  let postedCorrection = false;
  let discord = 'skipped';

  if (webhook && rec.messageId) {
    const edit = await discordJson(webhookEditUrl(webhook, rec.messageId), 'PATCH', payload);
    if (edit.ok) {
      edited = true;
      discord = 'edited';
    } else {
      discord = `edit_failed: ${edit.status}`;
    }
  }

  if (!edited && webhook) {
    const note = correctionNote(diff, now);
    const correctionPayload = {
      username: 'Lyrid Signals',
      embeds: [{
        title: `Lyrid — Top Signals correction · ${date}`,
        description: note + (nextPlays.length ? '\nCurrent TAKE board is on the updated list below.' : ''),
        color: 6740200,
        fields: digestEmbed(nextPlays, date).embeds[0].fields,
        footer: { text: DIGEST_FOOTER },
        timestamp: now.toISOString(),
      }],
    };
    const post = await discordJson(webhookPostUrl(webhook), 'POST', correctionPayload);
    if (post.ok) {
      postedCorrection = true;
      discord = discord.startsWith('edit_failed') ? `${discord}; correction_posted` : 'correction_posted';
    } else {
      return { ok: false, error: `discord ${post.status}`, discord, diff };
    }
  }

  const saved = await updateDigestPost({
    date,
    plays: nextPlays,
    correction: {
      at: now.toISOString(),
      pulled: diff.pulled.map((x) => ({ matchup: x.play.matchup, lean: x.play.lean, market: x.play.market, reason: x.reason })),
      added: diff.added.map((p) => ({ matchup: p.matchup, lean: p.lean, market: p.market })),
      edited,
      postedCorrection,
    },
    env,
    fetchImpl,
  });

  return {
    ok: true,
    edited,
    postedCorrection,
    discord,
    recorded: saved.ok,
    pulled: diff.pulled.length,
    added: diff.added.length,
    plays: digestPlaySnapshot(nextPlays),
  };
}
