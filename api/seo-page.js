// api/seo-page.js
//
// Server-rendered SEO landing pages (Phase 2), reached through vercel.json rewrites:
//   /nba-player-props, /nba-player-props/  -> /api/seo-page?page=nba-player-props
//   /results, /results/                    -> /api/seo-page?page=results
//
// Returns full HTML on first response so Googlebot and visitors see real content
// and live Free-sample data without JavaScript. Cached at the edge for 5 minutes.
// Always returns 200 HTML: if the data read fails, the page shows a clean
// pending/unavailable state instead of an error.

import {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  chicagoDate,
  CACHE_CONTROL,
} from './_lib/seoPages.js';
import {
  readFreeSampleRecord,
  readRecentGradedFreeSamples,
  readFreeSamplesForDate,
} from './_lib/freeSampleLog.js';

export const SEO_PAGES = ['nba-player-props', 'results'];

export function resolvePage(req) {
  const q = (req && req.query) || {};
  let page = Array.isArray(q.page) ? q.page[0] : q.page;
  if (!page && req && req.url) {
    const path = String(req.url).split('?')[0].replace(/\/+$/, '');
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

export async function renderSeoPage(page, deps = {}) {
  const readRecord = deps.readFreeSampleRecord || readFreeSampleRecord;
  const readRecent = deps.readRecentGradedFreeSamples || readRecentGradedFreeSamples;
  const readForDate = deps.readFreeSamplesForDate || readFreeSamplesForDate;
  const now = deps.now || new Date();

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
    html = page === 'results'
      ? renderResultsPage({})
      : renderNbaPlayerPropsPage({ todayOk: false });
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', CACHE_CONTROL);
  if (req.method === 'HEAD') return res.status(200).end();
  return res.status(200).send(html);
}
