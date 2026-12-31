// api/_lib/discord/nbaResults.js
// -----------------------------------------------------------------------------
// Pure helpers for the morning Discord NBA results wrap-up
// (api/cron/post-nba-results.js): Chicago clock, result-date math, W-L-P
// tallying, embed formatting with Discord length limits, and copy guardrails.
// Nothing here touches the network.
// -----------------------------------------------------------------------------

export const MARKET_LABEL = {
  points: 'PTS', rebounds: 'REB', assists: 'AST', pra: 'PRA',
  pts_rebs: 'P+R', pts_asts: 'P+A', rebs_asts: 'R+A', threes: '3PT',
};

export const POST_HOUR = 6;        // 6 AM Central
export const CATCHUP_UNTIL = 9;    // last Central hour a late run may still post

export const FOOTER_TEXT = 'No locks. We post the misses too. • 21+ | Bet responsibly. • lyrid.app';
export const DISCORD_DESC_LIMIT = 4096;
const SAFE_DESC_LIMIT = 4000;      // headroom under Discord's 4096
const COLOR = 6740200;             // same platinum as the daily digest embed

// ---------- Chicago clock ----------
export function chicagoNow(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map(x => [x.type, x.value]));
  return { date: p.year + '-' + p.month + '-' + p.day, hour: parseInt(p.hour, 10) % 24, minute: parseInt(p.minute, 10) };
}

// 6:00 AM through 9:59 AM Chicago.
export function inPostWindow(hour) {
  return hour >= POST_HOUR && hour <= CATCHUP_UNTIL;
}

export function isValidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const [y, m, d] = String(s).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Calendar-day arithmetic on a YYYY-MM-DD string (no timezone involved).
export function shiftDate(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Yesterday's Chicago date, or the ?date= override when valid.
export function resultDate(chicagoToday, override) {
  if (override != null && override !== '') {
    if (!isValidDate(override)) return { ok: false, error: 'invalid_date' };
    return { ok: true, date: String(override), override: true };
  }
  return { ok: true, date: shiftDate(chicagoToday, -1), override: false };
}

// ---------- tally ----------
const RESULT_ORDER = { loss: 0, win: 1, push: 2 };
const RESULT_LABEL = { win: 'W', loss: 'L', push: 'Push' };

export function normalizeResult(r) {
  return String(r == null ? '' : r).trim().toLowerCase();
}

// Public record uses the locked pre-tip grade (`locked_result`, else `result`).
// Opening grades stay on `opening_result` for audit and are not mixed in here.
export function publicResult(r) {
  if (!r) return '';
  if (r.locked_result != null && String(r.locked_result).trim() !== '') return normalizeResult(r.locked_result);
  return normalizeResult(r.result);
}

export function openingResult(r) {
  if (!r) return '';
  return normalizeResult(r.opening_result);
}

// rows: nba_prop_log rows. win/loss/push are counted; void (DNP) is counted
// separately and never enters the record; null/other results are "pending".
export function tally(rows) {
  const t = { wins: 0, losses: 0, pushes: 0, voids: 0, pending: 0, graded: [], total: 0 };
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    t.total++;
    const res = publicResult(r);
    if (res === 'win') t.wins++;
    else if (res === 'loss') t.losses++;
    else if (res === 'push') t.pushes++;
    else if (res === 'void') { t.voids++; continue; }
    else { t.pending++; continue; }
    t.graded.push(r);
  }
  t.decided = t.wins + t.losses + t.pushes;
  t.record = formatRecord(t);
  t.winPct = winPct(t);
  return t;
}

export function formatRecord(t) {
  return t.pushes > 0 ? t.wins + '-' + t.losses + '-' + t.pushes : t.wins + '-' + t.losses;
}

// Win % over decided picks (pushes excluded). Null when nothing was decided.
export function winPct(t) {
  const n = t.wins + t.losses;
  if (!n) return null;
  return Math.round((t.wins / n) * 1000) / 10;
}

function fmtNum(v) {
  if (v == null || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(n);
}

export function marketLabel(m) {
  const k = String(m || '').toLowerCase();
  return MARKET_LABEL[k] || String(m || '').toUpperCase() || 'PROP';
}

export function pickLine(r) {
  const res = publicResult(r);
  const side = String(r.locked_verdict_side || r.verdict_side || r.side || '').toUpperCase();
  const name = String(r.player || 'Unknown player');
  const line = r.locked_line != null ? r.locked_line : (r.latest_line != null ? r.latest_line : r.line);
  return RESULT_LABEL[res] + ' · ' + name + ' ' + side + ' ' + fmtNum(line) + ' ' + marketLabel(r.market) + ' → ' + fmtNum(r.actual);
}

function sortedGraded(rows) {
  return rows.slice().sort((a, b) => {
    const ra = RESULT_ORDER[publicResult(a)] ?? 9;
    const rb = RESULT_ORDER[publicResult(b)] ?? 9;
    if (ra !== rb) return ra - rb;
    return String(a.player || '').localeCompare(String(b.player || ''));
  });
}

// ---------- copy guardrails ----------
// Same list as the X backup post: "No locks." in the footer is the only allowed
// use of lock. Plus the banned record / market strings from the house rules.
const BANNED_WORDS = /\b(guarantee[sd]?|locks?)\b/i;
const BANNED_STRINGS = ['19-7-1', '16-0', 'H+R+RBI', 'NRFI'];

export function bannedCopyHits(text) {
  const s = String(text || '');
  const hits = [];
  const stripped = s.replace(/\bNo locks\.(?=\s|$|•)/g, '');
  const m = stripped.match(BANNED_WORDS);
  if (m) hits.push(m[0]);
  for (const b of BANNED_STRINGS) if (s.toUpperCase().includes(b.toUpperCase())) hits.push(b);
  return hits;
}

export function payloadText(payload) {
  const parts = [];
  if (payload && payload.username) parts.push(payload.username);
  for (const e of (payload && payload.embeds) || []) {
    parts.push(e.title || '', e.description || '');
    for (const f of e.fields || []) parts.push(f.name || '', f.value || '');
    if (e.footer && e.footer.text) parts.push(e.footer.text);
  }
  return parts.join('\n');
}

// ---------- embed ----------
// day: tally() of the result date's rows. rolling: tally() of every settled row
// up to and including the result date, or null when it could not be read.
export function buildResultsEmbed({ date, day, rolling = null, now = new Date() }) {
  const head = [];
  const pct = day.winPct != null ? ' (' + day.winPct.toFixed(1) + '%)' : '';
  head.push('**Yesterday: ' + day.record + pct + '**');

  if (rolling && rolling.decided > 0) {
    const rp = rolling.winPct != null ? ' (' + rolling.winPct.toFixed(1) + '%)' : '';
    head.push('Season to date: ' + rolling.record + rp + (rolling.firstDate ? ' since ' + rolling.firstDate : ''));
  }

  const notes = [];
  if (day.voids > 0) notes.push(day.voids + ' void/DNP (not counted)');
  if (day.pending > 0) notes.push(day.pending + ' still pending at post time');
  if (notes.length) head.push(notes.join(' · '));
  head.push('');

  const lines = sortedGraded(day.graded).map(pickLine);
  const headText = head.join('\n');

  let shown = lines.length;
  let body = lines.join('\n');
  if (headText.length + body.length > SAFE_DESC_LIMIT) {
    shown = 0;
    let used = headText.length;
    for (const l of lines) {
      const more = '\n…and ' + (lines.length - shown - 1) + ' more — full results at lyrid.app';
      if (used + l.length + 1 + more.length > SAFE_DESC_LIMIT) break;
      used += l.length + 1;
      shown++;
    }
    body = lines.slice(0, shown).join('\n') + '\n…and ' + (lines.length - shown) + ' more — full results at lyrid.app';
  }

  let description = headText + body;
  if (description.length > DISCORD_DESC_LIMIT) description = description.slice(0, DISCORD_DESC_LIMIT - 1) + '…';

  return {
    username: 'Lyrid Signals',
    embeds: [{
      title: 'Lyrid — NBA Results Wrap-Up (' + date + ')',
      description,
      url: 'https://lyrid.app',
      color: COLOR,
      footer: { text: FOOTER_TEXT },
      timestamp: now.toISOString(),
    }],
    _shown: shown,
  };
}

// ---------- top-signals wrap-up ----------
// The Discord post covers ONLY yesterday's top signals (the noon digest's
// "Today's Top Signals"), each with how it did, in the order Discord showed
// them, wins and misses alike. signals: graded signal rows from
// api/_lib/discord/topSignals.js ({ player, market, side, line, actual, result }).
const SIGNAL_LABEL = { win: '✅ W', loss: '❌ L', push: '➖ Push', void: '⚪ DNP' };

export function signalLine(s, i) {
  const res = normalizeResult(s.result);
  const label = SIGNAL_LABEL[res] || '⏳ Pending';
  const side = String(s.side || '').toUpperCase();
  const tail = res === 'void' ? 'DNP / void (not counted)' : fmtNum(s.actual);
  return (i + 1) + '. ' + label + ' · ' + String(s.player || 'Unknown player') + ' ' + side + ' ' +
    fmtNum(s.line) + ' ' + marketLabel(s.market) + ' → ' + tail;
}

export function tallySignals(signals) {
  return tally((Array.isArray(signals) ? signals : []).map(s => ({ result: s && s.result })));
}

export function buildTopSignalsEmbed({ date, signals, mode = 'posted', otherSports = [], now = new Date() }) {
  const list = Array.isArray(signals) ? signals : [];
  const t = tallySignals(list);
  const lines = [];
  lines.push("**Yesterday's Top Signals: " + (t.decided ? t.record : 'no graded signals') +
    (t.winPct != null ? ' (' + t.winPct.toFixed(1) + '%)' : '') + '**');
  if (mode === 'recomputed') {
    lines.push('_Recomputed from the logged board with the digest ranking (the exact Discord post was not recorded for this date)._');
  }
  const notes = [];
  if (t.voids > 0) notes.push(t.voids + ' DNP/void (not counted)');
  if (t.pending > 0) notes.push(t.pending + ' not graded yet');
  if (notes.length) lines.push(notes.join(' · '));
  lines.push('');
  if (list.length) list.forEach((s, i) => lines.push(signalLine(s, i)));
  else lines.push('No NBA top signals were posted in Discord yesterday.');
  const others = (Array.isArray(otherSports) ? otherSports : []).filter(Boolean);
  if (others.length) {
    const sports = [...new Set(others.map(p => String(p.sport || 'Other').toUpperCase()))].join(', ');
    lines.push('', others.length + ' non-NBA top signal' + (others.length === 1 ? '' : 's') + ' (' + sports + ') not graded here.');
  }
  let description = lines.join('\n');
  if (description.length > DISCORD_DESC_LIMIT) description = description.slice(0, DISCORD_DESC_LIMIT - 1) + '…';
  return {
    username: 'Lyrid Signals',
    embeds: [{
      title: 'Lyrid — NBA Top Signals Wrap-Up (' + date + ')',
      description,
      url: 'https://lyrid.app',
      color: COLOR,
      footer: { text: FOOTER_TEXT },
      timestamp: now.toISOString(),
    }],
    _shown: list.length,
  };
}
