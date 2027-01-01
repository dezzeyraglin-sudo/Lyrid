// api/_lib/x/backupPost.js
// -----------------------------------------------------------------------------
// Pure helpers for the BACKUP automatic X post (api/cron/x-backup-post.js):
// pick selection, post text, banned-word check, Chicago clock helpers and
// OAuth 1.0a request signing (node crypto, no extra dependencies).
// -----------------------------------------------------------------------------
import crypto from 'node:crypto';
import { normalizeNbaTeam } from '../nba/teamAbbr.js';

export const MARKET_LABEL = {
  points: 'PTS', rebounds: 'REB', assists: 'AST', pra: 'PRA',
  pts_rebs: 'P+R', pts_asts: 'P+A', rebs_asts: 'R+A', threes: '3PT',
};

export const FOOTER = 'No locks. We post the misses too.\nFull NBA board + Discord: lyrid.app\n\n21+ | Bet responsibly.';

// Same banned list as the Discord digest. Our standard copy contains the exact
// phrase "No locks.", which is allowed; every other use of lock/guarantee blocks.
const BANNED = /\b(guarantee[sd]?|locks?)\b/i;
export function hasBannedWords(text) {
  const stripped = String(text || '').replace(/\bNo locks\.(?=\s|$)/g, '');
  return BANNED.test(stripped);
}

// ---------- Chicago clock ----------
export function chicagoNow(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map(x => [x.type, x.value]));
  return { date: p.year + '-' + p.month + '-' + p.day, hour: parseInt(p.hour, 10) % 24, minute: parseInt(p.minute, 10) };
}

// 11:30 AM through 1:59 PM Chicago.
export function inPostWindow(hour, minute) {
  const m = hour * 60 + minute;
  return m >= 11 * 60 + 30 && m <= 13 * 60 + 59;
}

// UTC instant of midnight Chicago on the given Chicago date (DST-safe).
export function chicagoMidnightUtc(date) {
  const [y, m, d] = date.split('-').map(Number);
  let t = Date.UTC(y, m - 1, d, 6, 0, 0); // 00:00 CST
  for (let i = 0; i < 3; i++) {
    const c = chicagoNow(new Date(t));
    const [cy, cm, cd] = c.date.split('-').map(Number);
    const localAsUtc = Date.UTC(cy, cm - 1, cd, c.hour, c.minute);
    const diff = localAsUtc - Date.UTC(y, m - 1, d, 0, 0);
    if (diff === 0) break;
    t -= diff;
  }
  return new Date(t);
}

// ---------- pick selection ----------
const num = (v) => (v == null || v === '' ? null : Number(v));
const playerKey = (p) => String(p.playerId != null && p.playerId !== '' ? 'id:' + p.playerId : 'n:' + String(p.player || '').toLowerCase().trim());

function normalizeSide(s) {
  const x = String(s || '').toLowerCase();
  return x === 'over' || x === 'under' ? x : null;
}

// Live board (api/nba/analyze.js, in-process): verdictBoard.take is already
// ranked strongest first (by edge). Keep TAKE only, one pick per player, top 3.
export function selectFromVerdictBoard(board) {
  const take = Array.isArray(board && board.take) ? board.take : [];
  const out = [];
  const seen = new Set();
  for (const t of take) {
    if (!t || String(t.verdict || 'TAKE').toUpperCase() !== 'TAKE') continue;
    if (t.scratchRiskCap && t.scratchRiskCap.cap) continue;
    const side = normalizeSide(t.verdictSide || t.side);
    if (!t.player || !side || num(t.line) == null || !MARKET_LABEL[String(t.market || '').toLowerCase()]) continue;
    const k = playerKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ player: String(t.player).trim(), playerId: t.playerId, market: String(t.market).toLowerCase(), side, line: num(t.line), team: normalizeNbaTeam(t.team) || t.team || null, opponent: normalizeNbaTeam(t.opponent) || t.opponent || null });
    if (out.length >= 3) break;
  }
  return out;
}

// Fallback: nba_prop_log rows for today. Every logged row is an engine bet
// (isBet, i.e. TAKE) at first capture. The log has no edge column, so rank by
// the relative gap between projection and line, largest first. One per player.
export function selectFromPropLog(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(r => r && r.player && normalizeSide(r.side) && num(r.line) != null
    && MARKET_LABEL[String(r.market || '').toLowerCase()]
    && (r.verdict == null || String(r.verdict).toUpperCase() === 'TAKE')
    && !(r.scratchRiskCap && r.scratchRiskCap.cap)
    && !(r.analysis_context && r.analysis_context.scratchRiskCap && r.analysis_context.scratchRiskCap.cap)
    && !(Array.isArray(r.shadow_tags) && r.shadow_tags.includes('scratch_risk_cap')));
  const strength = (r) => {
    const line = num(r.line), proj = num(r.projection);
    if (proj == null || !line) return 0;
    return Math.abs(proj - line) / Math.abs(line);
  };
  const sorted = list.slice().sort((a, b) => strength(b) - strength(a) || String(a.logged_at || '').localeCompare(String(b.logged_at || '')));
  const out = [];
  const seen = new Set();
  for (const r of sorted) {
    const k = playerKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    const ctx = r.analysis_context || r.analysisContext || {};
    out.push({ player: String(r.player).trim(), playerId: r.player_id, market: String(r.market).toLowerCase(), side: normalizeSide(r.side), line: num(r.line), team: normalizeNbaTeam(ctx.team || r.team) || ctx.team || r.team || null, opponent: normalizeNbaTeam(ctx.opponent || r.opponent) || ctx.opponent || r.opponent || null });
    if (out.length >= 3) break;
  }
  return out;
}

// ---------- text ----------
export function fmtLine(n) {
  const x = Number(n);
  return Number.isInteger(x) ? String(x) : String(Math.round(x * 10) / 10);
}

export function pickLine(p) {
  return p.player + ' ' + p.side.toUpperCase() + ' ' + fmtLine(p.line) + ' ' + (MARKET_LABEL[p.market] || String(p.market).toUpperCase());
}

export function headline(picks) {
  const n = picks.length;
  if (n && picks.every(p => p.side === 'under')) return n + ' unders we like tonight 🏀';
  if (n === 2) return '2 plays we like tonight 🏀';
  return "Tonight's top NBA plays 🏀";
}

export function buildPostText(picks) {
  return headline(picks) + '\n\n' + picks.map(pickLine).join('\n') + '\n\n' + FOOTER;
}

// X counts every emoji / non-Latin char as 2 and every URL as 23.
export function xLength(text) {
  let s = String(text || '');
  let urls = 0;
  s = s.replace(/\b(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?/gi, () => { urls++; return ''; });
  let n = urls * 23;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    n += (cp <= 4351 || (cp >= 8192 && cp <= 8205) || (cp >= 8208 && cp <= 8223) || (cp >= 8242 && cp <= 8247)) ? 1 : 2;
  }
  return n;
}

// Build the post; drop to 2 picks if 3 would exceed 280. Returns null if it
// still does not fit or trips the banned-word check.
export function composePost(picks, limit = 280) {
  for (const n of [3, 2]) {
    const chosen = picks.slice(0, n);
    if (chosen.length < 2) break;
    const text = buildPostText(chosen);
    if (xLength(text) <= limit && !hasBannedWords(text)) return { text, picks: chosen, length: xLength(text) };
  }
  return null;
}

// ---------- OAuth 1.0a ----------
export function pctEncode(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function oauthSignature({ method, url, params, consumerSecret, tokenSecret }) {
  const paramStr = Object.keys(params).sort()
    .map(k => pctEncode(k) + '=' + pctEncode(params[k])).join('&');
  const base = [method.toUpperCase(), pctEncode(url), pctEncode(paramStr)].join('&');
  const key = pctEncode(consumerSecret) + '&' + pctEncode(tokenSecret || '');
  return crypto.createHmac('sha1', key).update(base).digest('base64');
}

// query: object of query-string params that are part of the request (they are signed).
export function oauthHeader({ method, url, query = {}, creds, nonce, timestamp }) {
  const oauth = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: nonce || crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp || Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  };
  oauth.oauth_signature = oauthSignature({
    method, url, params: { ...query, ...oauth },
    consumerSecret: creds.apiSecret, tokenSecret: creds.accessTokenSecret,
  });
  return 'OAuth ' + Object.keys(oauth).sort().map(k => pctEncode(k) + '="' + pctEncode(oauth[k]) + '"').join(', ');
}
