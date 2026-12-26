// api/sitemap.js
//
// Dynamic sitemap for lyrid.app. Served at /sitemap.xml via vercel.json rewrite.
// lastmod on the active NBA URLs is the current America/Chicago date so Google
// recrawls the daily slate. Off-season MLB/WNBA stay listed at lower priority
// so they do not compete with the in-season NBA pages for crawl attention.

import { SITE, chicagoDate, CACHE_CONTROL, CDN_CACHE_CONTROL } from './_lib/seoPages.js';

export const SITEMAP_URLS = [
  { path: '/', changefreq: 'daily', priority: '1.0', lastmod: 'today' },
  { path: '/nba-player-props/today', changefreq: 'daily', priority: '0.9', lastmod: 'today' },
  { path: '/nba-player-props', changefreq: 'daily', priority: '0.8', lastmod: 'today' },
  { path: '/results', changefreq: 'daily', priority: '0.8', lastmod: 'today' },
  { path: '/mlb-player-props', changefreq: 'monthly', priority: '0.3', lastmod: '2026-12-17' },
  { path: '/wnba-player-props', changefreq: 'monthly', priority: '0.3', lastmod: '2026-12-17' },
];

export function renderSitemap(now = new Date()) {
  const today = chicagoDate(now);
  const body = SITEMAP_URLS.map((u) => {
    const lastmod = u.lastmod === 'today' ? today : u.lastmod;
    return '  <url>\n' +
      '    <loc>' + SITE + u.path + '</loc>\n' +
      '    <lastmod>' + lastmod + '</lastmod>\n' +
      '    <changefreq>' + u.changefreq + '</changefreq>\n' +
      '    <priority>' + u.priority + '</priority>\n' +
      '  </url>';
  }).join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    body + '\n' +
    '</urlset>\n';
}

export default async function handler(req, res) {
  if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).send('Method not allowed');
  }
  const xml = renderSitemap();
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', CACHE_CONTROL);
  res.setHeader('CDN-Cache-Control', CDN_CACHE_CONTROL);
  res.setHeader('Vercel-CDN-Cache-Control', CDN_CACHE_CONTROL);
  if (req.method === 'HEAD') return res.status(200).end();
  return res.status(200).send(xml);
}
