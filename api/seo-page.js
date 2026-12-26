// api/seo-page.js
//
// Server-rendered SEO landing pages (Phase 2 + Phase 3 + Phase 4), reached through vercel.json rewrites:
//   /nba-player-props        -> /api/seo-page?page=nba-player-props
//   /results                 -> /api/seo-page?page=results
//   /nba-player-props/today  -> /api/seo-page?page=nba-player-props-today
//   /mlb-player-props        -> /api/seo-page?page=mlb-player-props
//   /wnba-player-props       -> /api/seo-page?page=wnba-player-props
// Trailing-slash variants 308 to the canonical path in vercel.json.
//
// Returns full HTML on first response so Googlebot and visitors see real content
// and live Free-sample data without JavaScript. Browsers and social crawlers
// revalidate every request; the Vercel CDN caches briefly (30s on the daily
// slate page, 60s elsewhere) so dated titles and OG tags cannot go stale by days.
// Always returns 200 HTML: if the data read fails, the page shows a clean
// pending/unavailable state instead of an error.

import {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  renderDailySlatePage,
  renderMlbPlayerPropsPage,
  renderWnbaPlayerPropsPage,
  chicagoDate,
  seoCacheHeaders,
} from './_lib/seoPages.js';
import {
  readFreeSampleRecord,
  readRecentGradedFreeSamples,
  readFreeSamplesForDate,
  readFreeSampleDetailsForDate,
} from './_lib/freeSampleLog.js';
import { fetchNbaSlateForDate } from './_lib/nbaSlateSeo.js';

export const SEO_PAGES = ['nba-player-props', 'results', 'nba-player-props-today', 'mlb-player-props', 'wnba-player-props'];
export const SEASONAL_PAGE_SPORT = { 'mlb-player-props': 'mlb', 'wnba-player-props': 'wnba' };
export const DATA_TIMEOUT_MS = 4000;

export function resolvePage(req) {
  const q = (req && req.query) || {};
  let page = Array.isArray(q.page) ? q.page[0] : q.page;
  if (!page && req && req.url) {
    const path = String(req.url).split('?')[0].replace(/\/+$/, '');
    if (/\/nba-player-props\/today$/.test(path)) return 'nba-player-props-today';
    page = path.split('/').pop();
  }
  page = String(page || '').toLowerCase();
  return SEO_PAGES.includes(page) ? page : null;
}

async function safe(promise, fallback) {
  try {
    return await promise;
  } catch (_) {
    return fallback;
  }
}

// Resolve with fallback if the promise rejects or takes longer than ms.
export function withTimeout(promise, ms, fallback) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([safe(Promise.resolve(promise), fallback), timeout]).finally(() => clearTimeout(timer));
}

export async function renderSeoPage(page, deps = {}) {
  const readRecord = deps.readFreeSampleRecord || readFreeSampleRecord;
  const readRecent = deps.readRecentGradedFreeSamples || readRecentGradedFreeSamples;
  const readForDate = deps.readFreeSamplesForDate || readFreeSamplesForDate;
  const now = deps.now || new Date();

  if (page === 'nba-player-props-today') {
    const readDetails = deps.readFreeSampleDetailsForDate || readFreeSampleDetailsForDate;
    const readSlate = deps.fetchNbaSlateForDate || fetchNbaSlateForDate;
    const ms = deps.timeoutMs || DATA_TIMEOUT_MS;
    const today = chicagoDate(now);
    const [slate, picks, record] = await Promise.all([
      withTimeout(Promise.resolve().then(() => readSlate({ date: today })), ms, { ok: false, games: [] }),
      withTimeout(Promise.resolve().then(() => readDetails({ date: today, sport: 'nba' })), ms, { ok: false, rows: [] }),
      withTimeout(Promise.resolve().then(() => readRecord({ sport: 'nba' })), ms, null),
    ]);
    return renderDailySlatePage({
      today,
      now,
      games: slate && Array.isArray(slate.games) ? slate.games : [],
      slateOk: Boolean(slate && slate.ok),
      todayRows: picks && Array.isArray(picks.rows) ? picks.rows : [],
      todayOk: Boolean(picks && picks.ok),
      record,
    });
  }

  if (SEASONAL_PAGE_SPORT[page]) {
    const sport = SEASONAL_PAGE_SPORT[page];
    const render = sport === 'mlb' ? renderMlbPlayerPropsPage : renderWnbaPlayerPropsPage;
    const today = chicagoDate(now);
    const ms = deps.timeoutMs || DATA_TIMEOUT_MS;
    const [todayData, record, recent] = await Promise.all([
      withTimeout(Promise.resolve().then(() => readForDate({ date: today, sport })), ms, { ok: false, rows: [] }),
      withTimeout(Promise.resolve().then(() => readRecord({ sport })), ms, null),
      withTimeout(Promise.resolve().then(() => readRecent({ sport, limit: 40 })), ms, { ok: false, rows: [] }),
    ]);
    return render({
      today,
      todayRows: todayData && Array.isArray(todayData.rows) ? todayData.rows : [],
      todayOk: Boolean(todayData && todayData.ok),
      record,
      recentRows: recent && Array.isArray(recent.rows) ? recent.rows : [],
      recentOk: Boolean(recent && recent.ok),
    });
  }

  if (page === 'nba-player-props') {
    const today = chicagoDate(now);
    const todayData = await safe(readForDate({ date: today, sport: 'nba' }), { ok: false, rows: [] });
    return renderNbaPlayerPropsPage({
      today,
      todayRows: todayData && Array.isArray(todayData.rows) ? todayData.rows : [],
      todayOk: Boolean(todayData && todayData.ok),
    });
  }

  const [record, recent] = await Promise.all([
    safe(readRecord({ sport: 'nba' }), null),
    safe(readRecent({ sport: 'nba', limit: 40 }), { ok: false, rows: [] }),
  ]);
  return renderResultsPage({
    record,
    recentRows: recent && Array.isArray(recent.rows) ? recent.rows : [],
  });
}

export default async function handler(req, res) {
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  const page = resolvePage(req);
  if (!page) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(404).send('Not found');
  }

  let html;
  try {
    html = await renderSeoPage(page);
  } catch (e) {
    console.error('[seo-page] render failed', (e && e.message) || e);
    html = SEASONAL_PAGE_SPORT[page]
      ? (page === 'mlb-player-props' ? renderMlbPlayerPropsPage : renderWnbaPlayerPropsPage)({ todayOk: false, recentOk: false })
      : page === 'results'
      ? renderResultsPage({})
      : page === 'nba-player-props-today'
        ? renderDailySlatePage({ slateOk: false, todayOk: false })
        : renderNbaPlayerPropsPage({ todayOk: false });
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const cache = seoCacheHeaders(page);
  for (const [key, value] of Object.entries(cache)) res.setHeader(key, value);
  res.setHeader('X-Robots-Tag', 'index, follow');
  if (req.method === 'HEAD') return res.status(200).end();
  return res.status(200).send(html);
}
