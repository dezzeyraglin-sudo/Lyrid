// test/seoLandingPages.test.js
//
// Phase 2 SEO landing pages: /nba-player-props and /results (server-rendered by
// api/seo-page.js via vercel.json rewrites), sitemap, internal links, routing,
// and /results record states (empty, <30 decided, >=30 decided).
// Run: node --test test/seoLandingPages.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import handler, { resolvePage, renderSeoPage } from '../api/seo-page.js';
import sitemapHandler, { renderSitemap } from '../api/sitemap.js';
import { CACHE_CONTROL, CDN_CACHE_CONTROL, DAILY_CDN_CACHE_CONTROL } from '../api/_lib/seoPages.js';
import { fetchNbaSlateForDate, SLATE_TIMEOUT_MS } from '../api/_lib/nbaSlateSeo.js';
import {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  chicagoDate,
  NBA_FAQ,
  renderDailySlatePage,
  formatMonthDayYear,
  renderMlbPlayerPropsPage,
  renderWnbaPlayerPropsPage,
  renderSeasonalSportPage,
} from '../api/_lib/seoPages.js';
import { summarizeFreeSampleRows, HIT_RATE_MIN_DECIDED } from '../api/_lib/freeSampleLog.js';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');

const decode = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const esc = (k) => k.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');

function headOf(html) { return html.slice(0, html.indexOf('</head>')); }
function meta(html, attr, key) {
  const re = new RegExp('<meta\\s+' + attr + '="' + esc(key) + '"\\s+content="([^"]*)"', 'g');
  return [...headOf(html).matchAll(re)].map((m) => decode(m[1]));
}
function one(html, attr, key) {
  const all = meta(html, attr, key);
  assert.equal(all.length, 1, 'expected exactly one <meta ' + attr + '="' + key + '">, found ' + all.length);
  return all[0];
}
function titleOf(html) {
  const t = [...headOf(html).matchAll(/<title>([^<]*)<\/title>/g)].map((m) => decode(m[1]));
  assert.equal(t.length, 1);
  return t[0];
}
function jsonLdOf(html) {
  const blocks = [...headOf(html).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(blocks.length, 1, 'expected one JSON-LD block');
  return JSON.parse(blocks[0]);
}
function visibleText(html) {
  return decode(html
    .replace(/<style>[\s\S]*?<\/style>/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
}

const BANNED = [/\blocks?\b/i, /guarantee/i];
const METHODOLOGY = [/\bweights?\b/i, /\bweighting\b/i, /\bformula/i, /\balgorithm/i, /\bregression\b/i, /\bcoefficients?\b/i, /\bminutes model\b/i, /\bbase[- ]rates?\b/i, /\bcalibration\b/i];

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; },
    end(b) { if (b !== undefined) this.body = b; return this; },
    json(b) { this.body = b; return this; },
  };
}

const nbaHtml = renderNbaPlayerPropsPage({ today: '2026-12-18' });
const resultsHtml = renderResultsPage({});
const PAGES = [
  { name: '/nba-player-props', path: '/nba-player-props', html: nbaHtml, types: ['WebPage', 'BreadcrumbList', 'FAQPage'] },
  { name: '/results', path: '/results', html: resultsHtml, types: ['WebPage', 'BreadcrumbList'] },
];

test('both pages are complete HTML documents', () => {
  for (const p of PAGES) {
    assert.match(p.html, /^<!DOCTYPE html>\n<html lang="en">/, p.name);
    assert.match(p.html, /<\/body>\n<\/html>\n$/, p.name);
    assert.equal((p.html.match(/<h1[\s>]/g) || []).length, 1, p.name + ' should have exactly one h1');
    assert.match(p.html, /<meta charset="UTF-8">/);
    assert.match(p.html, /name="viewport"/);
    assert.ok(visibleText(p.html).length > 1500, p.name + ' should have substantial crawlable copy');
  }
});

test('titles and descriptions are unique, keyword-rich, and well sized', () => {
  const titles = PAGES.map((p) => titleOf(p.html));
  const descs = PAGES.map((p) => one(p.html, 'name', 'description'));
  const home = read('public/index.html');
  const homeTitle = decode((home.match(/<title>([^<]*)<\/title>/) || [])[1]);
  assert.notEqual(titles[0], titles[1]);
  assert.notEqual(descs[0], descs[1]);
  for (const t of titles) { assert.notEqual(t, homeTitle); assert.ok(t.length <= 65, t); assert.match(t, /Lyrid/); }
  for (const d of descs) assert.ok(d.length >= 110 && d.length <= 160, 'description length ' + d.length + ': ' + d);
  assert.match(titles[0], /NBA Player Props Today/);
  assert.match(descs[0], /NBA player prop/i);
  assert.match(titles[1], /Verified NBA Player Prop Results/);
  assert.match(descs[1], /track record/i);
});

test('canonical, robots, Open Graph and X card tags are set per page', () => {
  for (const p of PAGES) {
    const canon = [...headOf(p.html).matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(canon, ['https://lyrid.app' + p.path], p.name);
    assert.equal(one(p.html, 'name', 'robots'), 'index, follow', p.name);
    assert.equal(one(p.html, 'property', 'og:type'), 'website');
    assert.equal(one(p.html, 'property', 'og:site_name'), 'Lyrid');
    assert.equal(one(p.html, 'property', 'og:url'), 'https://lyrid.app' + p.path);
    assert.ok(one(p.html, 'property', 'og:title').length > 10);
    assert.ok(one(p.html, 'property', 'og:description').length > 40);
    assert.equal(one(p.html, 'property', 'og:image'), 'https://lyrid.app/icons/icon-512.png');
    assert.equal(one(p.html, 'name', 'twitter:card'), 'summary');
    assert.equal(one(p.html, 'name', 'twitter:site'), '@LyridAnalytics');
    assert.ok(one(p.html, 'name', 'twitter:title').length > 10);
    assert.ok(one(p.html, 'name', 'twitter:description').length > 40);
    assert.equal(one(p.html, 'name', 'twitter:image'), 'https://lyrid.app/icons/icon-512.png');
  }
});

test('JSON-LD has the required schema types, valid breadcrumbs, and matching FAQ', () => {
  for (const p of PAGES) {
    const data = jsonLdOf(p.html);
    assert.equal(data['@context'], 'https://schema.org');
    const types = data['@graph'].map((n) => n['@type']);
    assert.deepEqual(types, p.types, p.name);
    const wp = data['@graph'].find((n) => n['@type'] === 'WebPage');
    assert.equal(wp.url, 'https://lyrid.app' + p.path);
    const bc = data['@graph'].find((n) => n['@type'] === 'BreadcrumbList');
    assert.equal(bc.itemListElement[0].item, 'https://lyrid.app/');
    assert.equal(bc.itemListElement[1].item, 'https://lyrid.app' + p.path);
    const raw = JSON.stringify(data);
    assert.ok(!/aggregateRating|ratingValue|"offers"/i.test(raw));
  }
  const faq = jsonLdOf(nbaHtml)['@graph'].find((n) => n['@type'] === 'FAQPage');
  assert.equal(faq.mainEntity.length, NBA_FAQ.length);
  const text = visibleText(nbaHtml);
  for (const q of faq.mainEntity) {
    assert.equal(q['@type'], 'Question');
    assert.ok(text.includes(q.name), 'FAQ question not visible: ' + q.name);
    assert.ok(text.includes(q.acceptedAnswer.text), 'FAQ answer not visible: ' + q.name);
  }
});

test('both pages carry the 21+ | Bet responsibly. disclaimer and link to /, /nba-player-props and /results', () => {
  for (const p of PAGES) {
    const footer = p.html.slice(p.html.indexOf('<footer'));
    assert.ok(footer.includes('21+ | Bet responsibly.'), p.name + ' footer missing disclaimer');
    for (const href of ['/', '/nba-player-props', '/results']) {
      assert.ok(p.html.includes('href="' + href + '"'), p.name + ' missing link to ' + href);
    }
    assert.match(p.html, /href="\/lyrid-tokens\.css"/, 'should use Lyrid design tokens');
  }
});

test('copy has no banned words ("lock", "guaranteed") and no methodology leaks', () => {
  for (const p of PAGES) {
    const text = visibleText(p.html) + ' ' + JSON.stringify(jsonLdOf(p.html));
    for (const re of BANNED) assert.ok(!re.test(text), p.name + ' contains banned wording ' + re);
    for (const re of METHODOLOGY) assert.ok(!re.test(text), p.name + ' may leak methodology ' + re);
  }
});

test('/nba-player-props explains the tracked markets and shows a clean pending state with no snapshot yet', () => {
  const text = visibleText(nbaHtml);
  for (const phrase of ['Points, rebounds and assists', 'Three-pointers made (3PM)', 'PRA and combo props', 'Line movement', 'Injury context', 'Graded pick history']) {
    assert.ok(text.includes(phrase), 'missing ' + phrase);
  }
  assert.match(nbaHtml, /id="todays-free-picks" data-state="pending"/);
  assert.match(text, /daily noon CT snapshot/);
});

test("/nba-player-props renders today's saved Free preview picks, and an unavailable state on read failure", () => {
  const html = renderNbaPlayerPropsPage({
    today: '2026-12-19',
    todayRows: [
      { date: '2026-12-19', rank: 2, player: 'Sample Player B', market: 'rebounds', side: 'under', line: 11.5, result: null },
      { date: '2026-12-19', rank: 1, player: 'Sample <Player> A', market: 'points', side: 'over', line: 24.5, result: null },
    ],
  });
  assert.match(html, /id="todays-free-picks" data-state="picks"/);
  assert.ok(html.indexOf('Sample &lt;Player&gt; A') < html.indexOf('Sample Player B'), 'sorted by rank, escaped');
  assert.match(visibleText(html), /Over 24\.5 PTS/);
  assert.match(visibleText(html), /Under 11\.5 REB/);
  assert.match(html, /Sat, Dec 19, 2026/);
  const un = renderNbaPlayerPropsPage({ today: '2026-12-19', todayOk: false });
  assert.match(un, /id="todays-free-picks" data-state="unavailable"/);
});

// ---- /results states -------------------------------------------------------

function rowsFor(results) {
  return results.map((result, i) => ({
    date: '2026-11-' + String(1 + Math.floor(i / 2)).padStart(2, '0'),
    rank: (i % 2) + 1,
    player: 'Sample Player ' + (i + 1),
    market: ['points', 'rebounds', 'assists', 'threes'][i % 4],
    side: i % 2 ? 'under' : 'over',
    line: 10.5 + i,
    actual: result === 'void' ? null : 12 + i,
    result,
  }));
}

test('/results with 0 graded rows shows the honest "Tracking live" state and full verification copy', () => {
  const html = renderResultsPage({ record: summarizeFreeSampleRows([]), recentRows: [] });
  assert.match(html, /id="record-state" data-state="empty"/);
  assert.ok(visibleText(html).includes('Tracking live — first daily noon CT snapshot grades at 2:00 AM CT.'));
  const text = visibleText(html);
  assert.ok(text.includes('How results are verified'));
  assert.ok(text.includes('Saved at noon CT'));
  assert.ok(text.includes('Graded from final box scores'));
  assert.ok(!/<table/.test(html));
  assert.ok(!/\d+(\.\d+)?%/.test(text), 'no percentage on an empty record');
  const un = renderResultsPage({ record: { available: false, totalGraded: 0 }, recentRows: [] });
  assert.match(un, /data-state="empty"/);
});

test('/results under 30 decided picks shows W-L but no hit-rate %', () => {
  assert.equal(HIT_RATE_MIN_DECIDED, 30);
  const rows = rowsFor(['win', 'loss', 'win', 'win', 'loss', 'push', 'void', 'win']);
  const record = summarizeFreeSampleRows(rows);
  const html = renderResultsPage({ record, recentRows: rows });
  assert.match(html, /id="record-state" data-state="small-sample"/);
  const text = visibleText(html);
  assert.ok(text.includes('4-2-1'), 'W-L-P record');
  assert.ok(text.includes('After 30 decided'));
  assert.ok(!/\d+(\.\d+)?%/.test(text), 'no hit-rate percentage before 30 decided picks');
  assert.ok(text.includes('Win') && text.includes('Loss'), 'wins and losses both listed');
});

test('/results at 29 decided picks still hides %, at 30 it shows % plus wins and losses', () => {
  const r29 = rowsFor([...Array(18).fill('win'), ...Array(11).fill('loss')]);
  const h29 = renderResultsPage({ record: summarizeFreeSampleRows(r29), recentRows: r29 });
  assert.match(h29, /data-state="small-sample"/);
  assert.ok(!/\d+(\.\d+)?%/.test(visibleText(h29)));

  const r30 = rowsFor([...Array(18).fill('win'), ...Array(12).fill('loss')]);
  const rec30 = summarizeFreeSampleRows(r30);
  assert.equal(rec30.decided, 30);
  const h30 = renderResultsPage({ record: rec30, recentRows: r30 });
  assert.match(h30, /id="record-state" data-state="hit-rate"/);
  const text = visibleText(h30);
  assert.ok(text.includes('18-12'));
  assert.ok(text.includes('60.0%'), 'hit rate shown at 30 decided');
  assert.equal((h30.match(/seo-badge is-win/g) || []).length, 18);
  assert.equal((h30.match(/seo-badge is-loss/g) || []).length, 12);
});

// ---- handler ---------------------------------------------------------------

function assertSeoCache(res, page) {
  assert.equal(res.headers['cache-control'], CACHE_CONTROL, page);
  assert.equal(res.headers['cdn-cache-control'], page === 'nba-player-props-today' ? DAILY_CDN_CACHE_CONTROL : CDN_CACHE_CONTROL, page);
  assert.equal(res.headers['vercel-cdn-cache-control'], page === 'nba-player-props-today' ? DAILY_CDN_CACHE_CONTROL : CDN_CACHE_CONTROL, page);
  assert.equal(res.headers['x-robots-tag'], 'index, follow', page);
}

test('handler serves both pages as 200 text/html with edge caching', async () => {
  for (const page of ['nba-player-props', 'results']) {
    const res = mockRes();
    await handler({ method: 'GET', query: { page }, url: '/api/seo-page?page=' + page }, res);
    assert.equal(res.statusCode, 200, page);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8', page);
    assertSeoCache(res, page);
    assert.match(res.body, /^<!DOCTYPE html>/);
  }
  const head = mockRes();
  await handler({ method: 'HEAD', query: { page: 'results' }, url: '/api/seo-page?page=results' }, head);
  assert.equal(head.statusCode, 200);
  assert.equal(head.body, undefined);

  const post = mockRes();
  await handler({ method: 'POST', query: { page: 'results' }, url: '/api/seo-page' }, post);
  assert.equal(post.statusCode, 405);

  const nope = mockRes();
  await handler({ method: 'GET', query: { page: 'other' }, url: '/api/seo-page?page=other' }, nope);
  assert.equal(nope.statusCode, 404);
});

test('resolvePage falls back to the request path', () => {
  assert.equal(resolvePage({ url: '/results/' }), 'results');
  assert.equal(resolvePage({ url: '/nba-player-props?x=1' }), 'nba-player-props');
  assert.equal(resolvePage({ query: { page: 'RESULTS' } }), 'results');
  assert.equal(resolvePage({ url: '/api/seo-page' }), null);
});

test('renderSeoPage uses injected readers and survives reader failures', async () => {
  const rows = rowsFor(['win', 'loss']);
  const html = await renderSeoPage('results', {
    readFreeSampleRecord: async () => summarizeFreeSampleRows(rows),
    readRecentGradedFreeSamples: async () => ({ ok: true, rows }),
  });
  assert.match(html, /data-state="small-sample"/);
  assert.ok(visibleText(html).includes('1-1'));

  const boom = async () => { throw new Error('db down'); };
  const r = await renderSeoPage('results', { readFreeSampleRecord: boom, readRecentGradedFreeSamples: boom });
  assert.match(r, /data-state="empty"/);
  const n = await renderSeoPage('nba-player-props', { readFreeSamplesForDate: boom, now: new Date('2026-12-19T06:00:00Z') });
  assert.match(n, /data-state="unavailable"/);

  let asked = null;
  const withPicks = await renderSeoPage('nba-player-props', {
    now: new Date('2026-12-19T05:30:00Z'), // 11:30 PM CT on Dec 18
    readFreeSamplesForDate: async ({ date }) => { asked = date; return { ok: true, rows: rowsFor(['win']) }; },
  });
  assert.equal(asked, '2026-12-18', 'uses the Central-time date');
  assert.match(withPicks, /data-state="picks"/);
});

test('chicagoDate uses America/Chicago', () => {
  assert.equal(chicagoDate(new Date('2026-12-19T05:59:00Z')), '2026-12-18');
  assert.equal(chicagoDate(new Date('2026-12-19T06:01:00Z')), '2026-12-19');
});

// ---- sitemap, routing, links, parity --------------------------------------

test('sitemap.xml lists /, /nba-player-props, /nba-player-props/today, /results, /mlb-player-props and /wnba-player-props', () => {
  const locs = [...renderSitemap(new Date('2026-12-26T18:00:00Z')).matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, ['https://lyrid.app/', 'https://lyrid.app/nba-player-props/today', 'https://lyrid.app/nba-player-props', 'https://lyrid.app/results', 'https://lyrid.app/mlb-player-props', 'https://lyrid.app/wnba-player-props']);
});

test('vercel.json routes the SEO paths to api/seo-page without touching existing routes', () => {
  const cfg = JSON.parse(read('vercel.json'));
  assert.equal(cfg.outputDirectory, 'public');
  const map = Object.fromEntries((cfg.rewrites || []).map((r) => [r.source, r.destination]));
  assert.equal(map['/'], '/index.html');
  assert.equal(map['/sitemap.xml'], '/api/sitemap');
  assert.equal(map['/nba-player-props'], '/api/seo-page?page=nba-player-props');
  assert.equal(map['/results'], '/api/seo-page?page=results');
  assert.equal(map['/nba-player-props/today'], '/api/seo-page?page=nba-player-props-today');
  for (const s of ['/mlb-player-props', '/wnba-player-props']) {
    assert.equal(map[s], '/api/seo-page?page=' + s.slice(1));
  }
  assert.equal(cfg.rewrites.length, 7, 'no extra/catch-all rewrites');
  for (const rw of cfg.rewrites) {
    assert.ok(!/robots|google|\(\.\*\)|\.\*|^\/api/.test(rw.source), 'rewrite ' + rw.source + ' could swallow static files or API routes');
  }
  const redirects = Object.fromEntries((cfg.redirects || []).map((r) => [r.source, r.destination]));
  for (const s of ['/nba-player-props', '/nba-player-props/today', '/results', '/mlb-player-props', '/wnba-player-props']) {
    assert.equal(redirects[s + '/'], s, 'trailing slash should 308 to ' + s);
  }
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'api/seo-page.js')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'api/sitemap.js')));
  for (const f of ['public/robots.txt', 'public/google104f3a1f5a61a4b9.html', 'public/index.html', 'public/lyrid-tokens.css']) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), f + ' missing');
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'public/sitemap.xml')), false);
});

test('robots.txt still allows the landing pages (only /api/ disallowed)', () => {
  const r = read('public/robots.txt');
  assert.match(r, /^Allow:\s*\/\s*$/m);
  assert.doesNotMatch(r, /Disallow:\s*\/(nba-player-props|results)/);
});

test('homepage links to both landing pages and index copies stay identical', () => {
  const pub = read('public/index.html');
  assert.ok(pub.includes('href="/nba-player-props"'));
  assert.ok(pub.includes('href="/results"'));
  assert.ok(pub.includes('href="/nba-player-props/today"'));
  const crawl = pub.indexOf('class="lyrid-seo-crawl"');
  const footer = pub.indexOf('class="lyrid-seo-links"');
  assert.ok(crawl > 0 && crawl < footer, 'crawlable NBA nav should appear near the top, before the footer');
  assert.ok(pub.slice(crawl, crawl + 500).includes('href="/nba-player-props/today"'));
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'public/index.html')).equals(fs.readFileSync(path.join(REPO_ROOT, 'index.html'))));
});

// ---- Phase 3: daily /nba-player-props/today slate page --------------------

const games19 = [
  {
    id: '401910145', start: '2026-12-19T23:00Z', state: 'pre', statusName: 'STATUS_SCHEDULED', statusDetail: '12/19 - 6:00 PM EST', completed: false,
    home: { abbr: 'CHA', name: 'Charlotte Hornets', score: 0 }, away: { abbr: 'POR', name: 'Portland Trail Blazers', score: 0 },
    venue: 'Spectrum Center', city: 'Charlotte', region: 'NC',
  },
  {
    id: '401910146', start: '2026-12-20T01:00Z', state: 'in', statusName: 'STATUS_IN_PROGRESS', statusDetail: 'Q3 4:12', completed: false,
    home: { abbr: 'DAL', name: 'Dallas Mavericks', score: 70 }, away: { abbr: 'CHI', name: 'Chicago Bulls', score: 66 },
    venue: 'American Airlines Center', city: 'Dallas', region: 'TX',
  },
  {
    id: '401910147', start: '2026-12-19T22:00Z', state: 'post', statusName: 'STATUS_FINAL', statusDetail: 'Final', completed: true,
    home: { abbr: 'DEN', name: 'Denver Nuggets', score: 120 }, away: { abbr: 'LAL', name: 'Los Angeles Lakers', score: 111 },
    venue: 'Ball Arena', city: 'Denver', region: 'CO',
  },
];

const todayPicks = [
  { date: '2026-12-19', rank: 1, game_id: '401910145', player: 'Sample Guard', market: 'points', side: 'over', line: 24.5, projection: 27.1, actual: null, result: null },
  { date: '2026-12-19', rank: 2, game_id: '401910147', player: 'Sample Forward', market: 'rebounds', side: 'under', line: 8.5, projection: 7.2, actual: 6, result: 'win' },
];

const PRE_NOON = new Date('2026-12-19T16:00:00Z'); // 10:00 AM CT
const AFTERNOON = new Date('2026-12-19T20:00:00Z'); // 2:00 PM CT

function dailyHtml(opts = {}) {
  return renderDailySlatePage({ today: '2026-12-19', now: AFTERNOON, games: games19, slateOk: true, ...opts });
}

function stateOf(html, id) {
  const m = html.match(new RegExp('id="' + id + '" data-state="([a-z-]+)"'));
  assert.ok(m, 'missing #' + id);
  return m[1];
}

function assertDailyHead(html, label) {
  assert.match(html, /^<!DOCTYPE html>\n<html lang="en">/);
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1);
  assert.equal(titleOf(html), 'NBA Player Props Today (' + label + ') \u2014 Live Slate & Free Picks | Lyrid');
  assert.match(html, new RegExp('<h1>NBA Player Props Today \u2014 ' + esc(label) + '</h1>'));
  assert.ok(one(html, 'name', 'description').includes(label), 'description carries the CT date');
  const canon = [...headOf(html).matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(canon, ['https://lyrid.app/nba-player-props/today']);
  assert.equal(one(html, 'name', 'robots'), 'index, follow');
  assert.equal(one(html, 'property', 'og:url'), 'https://lyrid.app/nba-player-props/today');
  assert.ok(one(html, 'property', 'og:title').includes(label));
  assert.ok(one(html, 'property', 'og:description').length > 40);
  assert.equal(one(html, 'name', 'twitter:site'), '@LyridAnalytics');
  assert.ok(one(html, 'name', 'twitter:title').includes(label));
  assert.ok(visibleText(html).includes('21+ | Bet responsibly.'));
  const text = visibleText(html);
  for (const re of BANNED) assert.ok(!re.test(text), 'daily page contains banned wording ' + re);
  for (const re of METHODOLOGY) assert.ok(!re.test(text), 'daily page may leak methodology ' + re);
  assert.ok(!/\blocks?\b/i.test(html.replace(/<style>[\s\S]*?<\/style>/g, ' ')), 'no "lock" anywhere in the markup');
  for (const href of ['href="/"', 'href="/nba-player-props"', 'href="/results"']) assert.ok(html.includes(href), href);
}

test('daily page: dynamic CT date in title, h1 and description, canonical, OG/X tags, JSON-LD', () => {
  const html = dailyHtml({ todayRows: todayPicks });
  assertDailyHead(html, 'Dec 19, 2026');
  const data = jsonLdOf(html);
  assert.equal(data['@context'], 'https://schema.org');
  const types = data['@graph'].map((n) => n['@type']);
  assert.equal(types[0], 'WebPage');
  assert.equal(types[1], 'BreadcrumbList');
  assert.deepEqual(types.slice(2), ['SportsEvent', 'SportsEvent', 'SportsEvent']);
  const bc = data['@graph'][1].itemListElement;
  assert.deepEqual(bc.map((x) => x.item), ['https://lyrid.app/', 'https://lyrid.app/nba-player-props', 'https://lyrid.app/nba-player-props/today']);
  assert.deepEqual(bc.map((x) => x.position), [1, 2, 3]);
  assert.equal(bc[2].name, 'Today\u2019s Slate');
  const ev = data['@graph'][2];
  assert.equal(ev.name, 'Portland Trail Blazers at Charlotte Hornets');
  assert.equal(ev.startDate, '2026-12-19T23:00:00.000Z');
  assert.equal(ev.homeTeam.name, 'Charlotte Hornets');
  assert.equal(ev.location.name, 'Spectrum Center');
  assert.match(html, /<nav class="seo-crumbs"[\s\S]*?href="\/nba-player-props"/);
  // Date follows Central time, not UTC
  assert.equal(formatMonthDayYear(chicagoDate(new Date('2026-12-20T05:30:00Z'))), 'Dec 19, 2026');
  assert.equal(formatMonthDayYear(chicagoDate(new Date('2026-12-20T06:30:00Z'))), 'Dec 20, 2026');
});

test('daily page state: games + saved Free picks (with matchup, projection and graded result)', () => {
  const html = dailyHtml({ todayRows: todayPicks });
  assert.equal(stateOf(html, 'todays-slate'), 'games');
  assert.equal(stateOf(html, 'todays-free-picks'), 'picks');
  const text = visibleText(html);
  assert.ok(text.includes('Portland Trail Blazers @ Charlotte Hornets'));
  assert.ok(text.includes('5:00 PM CT'), 'tipoff shown in CT');
  assert.ok(text.includes('Live 66\u201370'));
  assert.ok(text.includes('Final 111\u2013120'));
  assert.ok(text.includes('Sample Guard'));
  assert.ok(text.includes('POR @ CHA'));
  assert.ok(text.includes('Over 24.5 PTS'));
  assert.ok(text.includes('27.1'));
  assert.ok(text.includes('Under 8.5 REB'));
  assert.match(html, /seo-badge is-win">Win/);
});

test('daily page state: games + pre-noon pending Free picks', () => {
  const html = dailyHtml({ now: PRE_NOON, todayRows: [] });
  assert.equal(stateOf(html, 'todays-slate'), 'games');
  assert.equal(stateOf(html, 'todays-free-picks'), 'pre-noon');
  assert.ok(visibleText(html).includes('noon CT snapshot'));
  const later = dailyHtml({ now: AFTERNOON, todayRows: [] });
  assert.equal(stateOf(later, 'todays-free-picks'), 'pending');
});

test('daily page state: off-day with 0 games shows a clean message and no SportsEvent', () => {
  const html = dailyHtml({ games: [], slateOk: true, todayRows: [] });
  assertDailyHead(html, 'Dec 19, 2026');
  assert.equal(stateOf(html, 'todays-slate'), 'off-day');
  assert.ok(visibleText(html).includes('No NBA games on the schedule today \u2014 check back tomorrow'));
  assert.ok(!jsonLdOf(html)['@graph'].some((n) => n['@type'] === 'SportsEvent'));
});

test('daily page state: upstream failures show fallback states', () => {
  const html = dailyHtml({ games: [], slateOk: false, todayRows: [], todayOk: false, record: null });
  assertDailyHead(html, 'Dec 19, 2026');
  assert.equal(stateOf(html, 'todays-slate'), 'unavailable');
  assert.equal(stateOf(html, 'todays-free-picks'), 'unavailable');
  assert.equal(stateOf(html, 'results-teaser'), 'unavailable');
  assert.ok(!visibleText(html).includes('No NBA games on the schedule today'), 'failure is not reported as an off-day');
});

test('daily page results teaser: running W-L, hit rate only at 30+ decided picks', () => {
  const empty = dailyHtml({ record: { ok: true, available: true, wins: 0, losses: 0, totalGraded: 0, decided: 0 } });
  assert.equal(stateOf(empty, 'results-teaser'), 'empty');
  const small = dailyHtml({ record: summarizeFreeSampleRows(rowsFor(Array.from({ length: 12 }, (_, i) => (i % 3 ? 'win' : 'loss')))) });
  assert.equal(stateOf(small, 'results-teaser'), 'small-sample');
  const strip = visibleText(small.slice(small.indexOf('id="results-teaser"'), small.indexOf('id="daily-h"')));
  assert.ok(strip.includes('8-4'), strip);
  assert.ok(!/\d+(\.\d+)?%/.test(strip), 'no % before 30 decided');
  const big = dailyHtml({ record: summarizeFreeSampleRows(rowsFor(Array.from({ length: 40 }, (_, i) => (i % 4 ? 'win' : 'loss')))) });
  assert.equal(stateOf(big, 'results-teaser'), 'hit-rate');
  assert.match(visibleText(big), /Hit rate \d+(\.\d+)?%/);
});

test('daily handler: 200 text/html with edge caching, even when every data source fails or hangs', async () => {
  const res = mockRes();
  await handler({ method: 'GET', query: { page: 'nba-player-props-today' }, url: '/api/seo-page?page=nba-player-props-today' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
  assertSeoCache(res, 'nba-player-props-today');
  assert.match(res.body, /^<!DOCTYPE html>/);

  const boom = async () => { throw new Error('upstream down'); };
  const failed = await renderSeoPage('nba-player-props-today', {
    now: AFTERNOON, fetchNbaSlateForDate: boom, readFreeSampleDetailsForDate: boom, readFreeSampleRecord: boom,
  });
  assertDailyHead(failed, 'Dec 19, 2026');
  assert.equal(stateOf(failed, 'todays-slate'), 'unavailable');

  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  const hung = await renderSeoPage('nba-player-props-today', {
    now: AFTERNOON, timeoutMs: 50, fetchNbaSlateForDate: hang, readFreeSampleDetailsForDate: hang, readFreeSampleRecord: hang,
  });
  assert.ok(Date.now() - t0 < 2000, 'hung sources are cut off by the timeout');
  assert.equal(stateOf(hung, 'todays-slate'), 'unavailable');

  let askedSlate = null;
  let askedPicks = null;
  const ok = await renderSeoPage('nba-player-props-today', {
    now: new Date('2026-12-20T05:30:00Z'), // 11:30 PM CT Dec 19
    fetchNbaSlateForDate: async ({ date }) => { askedSlate = date; return { ok: true, games: games19 }; },
    readFreeSampleDetailsForDate: async ({ date }) => { askedPicks = date; return { ok: true, rows: todayPicks }; },
    readFreeSampleRecord: async () => ({ ok: true, available: true, wins: 0, losses: 0, totalGraded: 0, decided: 0 }),
  });
  assert.equal(askedSlate, '2026-12-19');
  assert.equal(askedPicks, '2026-12-19');
  assert.equal(stateOf(ok, 'todays-free-picks'), 'picks');
  assertDailyHead(ok, 'Dec 19, 2026');
});

test('resolvePage recognises the daily page by query and by path', () => {
  assert.equal(resolvePage({ query: { page: 'nba-player-props-today' } }), 'nba-player-props-today');
  assert.equal(resolvePage({ url: '/nba-player-props/today' }), 'nba-player-props-today');
  assert.equal(resolvePage({ url: '/nba-player-props/today/?x=1' }), 'nba-player-props-today');
  assert.equal(resolvePage({ url: '/nba-player-props/' }), 'nba-player-props');
});

test('ESPN slate reader: normalizes the scoreboard, never throws, honours the short timeout', async () => {
  const sb = { events: [{
    id: '401910145', date: '2026-12-19T23:00Z',
    competitions: [{ status: { type: { state: 'pre', name: 'STATUS_SCHEDULED' } },
      competitors: [
        { homeAway: 'home', team: { abbreviation: 'CHA', displayName: 'Charlotte Hornets' }, score: '0' },
        { homeAway: 'away', team: { abbreviation: 'POR', displayName: 'Portland Trail Blazers' }, score: '0' },
      ],
      venue: { fullName: 'Spectrum Center', address: { city: 'Charlotte', state: 'NC' } } }],
  }] };
  let calledUrl = null;
  const ok = await fetchNbaSlateForDate({ date: '2026-12-19', fetchImpl: async (u) => { calledUrl = u; return { ok: true, json: async () => sb }; } });
  assert.match(calledUrl, /scoreboard\?dates=20261219$/);
  assert.equal(ok.ok, true);
  assert.equal(ok.games.length, 1);
  assert.equal(ok.games[0].home.name, 'Charlotte Hornets');
  assert.equal(ok.games[0].away.abbr, 'POR');

  const off = await fetchNbaSlateForDate({ date: '2026-12-19', fetchImpl: async () => ({ ok: true, json: async () => ({ events: [] }) }) });
  assert.deepEqual(off, { ok: true, games: [] });
  const bad = await fetchNbaSlateForDate({ date: '2026-12-19', fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.deepEqual(bad, { ok: false, games: [] });
  const thrown = await fetchNbaSlateForDate({ date: '2026-12-19', fetchImpl: async () => { throw new Error('network'); } });
  assert.deepEqual(thrown, { ok: false, games: [] });
  const slow = await fetchNbaSlateForDate({ date: '2026-12-19', timeoutMs: 30, fetchImpl: (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))) });
  assert.deepEqual(slow, { ok: false, games: [] });
  assert.ok(SLATE_TIMEOUT_MS <= 4000);
});

test('Phase 3 internal links: /nba-player-props, /results and both index footers link to the daily page', () => {
  assert.ok(renderNbaPlayerPropsPage({ today: '2026-12-19' }).includes('href="/nba-player-props/today"'));
  assert.ok(renderResultsPage({}).includes('href="/nba-player-props/today"'));
  for (const f of ['public/index.html', 'index.html']) assert.ok(read(f).includes('href="/nba-player-props/today"'), f);
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'public/index.html')).equals(fs.readFileSync(path.join(REPO_ROOT, 'index.html'))));
});

// ---- Phase 4: seasonal /mlb-player-props and /wnba-player-props pages --------

const mlbHtml = renderMlbPlayerPropsPage({ today: '2026-12-18' });
const wnbaHtml = renderWnbaPlayerPropsPage({ today: '2026-12-18' });
const SEASONAL = [
  { name: '/mlb-player-props', path: '/mlb-player-props', page: 'mlb-player-props', sport: 'mlb', html: mlbHtml,
    stats: ['253-167', '420 graded', '60.2%', '55-24', '79 graded', '69.6%', 'GOLD-tier'], kw: /MLB player prop/i },
  { name: '/wnba-player-props', path: '/wnba-player-props', page: 'wnba-player-props', sport: 'wnba', html: wnbaHtml,
    stats: ['371-277', '648 graded', '57.3%', '67-30', '97 graded', '69.1%', 'assists Under'], kw: /WNBA player prop/i },
];
const PHASE4_FORBIDDEN = [/\blocks?\b/i, /guarantee/i, /\bNRFI\b/i, /H\+R\+RBI/i, /16-0/];

test('Phase 4: both seasonal pages are complete HTML documents with one h1 and crawlable copy', () => {
  for (const p of SEASONAL) {
    assert.match(p.html, /^<!DOCTYPE html>\n<html lang="en">/, p.name);
    assert.match(p.html, /<\/body>\n<\/html>\n$/, p.name);
    assert.equal((p.html.match(/<h1[\s>]/g) || []).length, 1, p.name);
    assert.ok(visibleText(p.html).length > 1500, p.name + ' should have substantial crawlable copy');
    assert.match(p.html, /href="\/lyrid-tokens\.css"/, p.name + ' uses the Lyrid design tokens');
  }
});

test('Phase 4: titles and descriptions are unique across all SEO pages, keyword-rich and well sized', () => {
  const all = [...PAGES.map((p) => p.html), renderDailySlatePage({ today: '2026-12-18' }), mlbHtml, wnbaHtml];
  const titles = all.map(titleOf);
  const descs = all.map((h) => one(h, 'name', 'description'));
  assert.equal(new Set(titles).size, titles.length, 'titles unique: ' + titles.join(' | '));
  assert.equal(new Set(descs).size, descs.length, 'descriptions unique');
  for (const p of SEASONAL) {
    const t = titleOf(p.html);
    const d = one(p.html, 'name', 'description');
    assert.ok(t.length <= 65, t + ' (' + t.length + ')');
    assert.match(t, /Lyrid/);
    assert.match(t, p.kw);
    assert.match(d, p.kw);
    assert.ok(d.length >= 110 && d.length <= 160, 'description length ' + d.length + ': ' + d);
  }
});

test('Phase 4: canonical, robots, Open Graph and X card tags are set per seasonal page', () => {
  for (const p of SEASONAL) {
    const canon = [...headOf(p.html).matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(canon, ['https://lyrid.app' + p.path], p.name);
    assert.equal(one(p.html, 'name', 'robots'), 'index, follow', p.name);
    assert.equal(one(p.html, 'property', 'og:type'), 'website');
    assert.equal(one(p.html, 'property', 'og:url'), 'https://lyrid.app' + p.path);
    assert.ok(one(p.html, 'property', 'og:title').length > 10);
    assert.ok(one(p.html, 'property', 'og:description').length > 40);
    assert.equal(one(p.html, 'name', 'twitter:card'), 'summary');
    assert.equal(one(p.html, 'name', 'twitter:site'), '@LyridAnalytics');
    assert.ok(one(p.html, 'name', 'twitter:title').length > 10);
    assert.ok(one(p.html, 'name', 'twitter:description').length > 40);
  }
});

test('Phase 4: JSON-LD has WebPage + BreadcrumbList + FAQPage, and FAQ matches visible copy', () => {
  for (const p of SEASONAL) {
    const data = jsonLdOf(p.html);
    assert.equal(data['@context'], 'https://schema.org');
    assert.deepEqual(data['@graph'].map((n) => n['@type']), ['WebPage', 'BreadcrumbList', 'FAQPage'], p.name);
    const wp = data['@graph'].find((n) => n['@type'] === 'WebPage');
    assert.equal(wp.url, 'https://lyrid.app' + p.path);
    const bc = data['@graph'].find((n) => n['@type'] === 'BreadcrumbList');
    assert.equal(bc.itemListElement.length, 2);
    assert.equal(bc.itemListElement[1].item, 'https://lyrid.app' + p.path);
    const faq = data['@graph'].find((n) => n['@type'] === 'FAQPage');
    assert.ok(faq.mainEntity.length >= 4 && faq.mainEntity.length <= 5, p.name + ' FAQ count');
    const text = visibleText(p.html);
    for (const q of faq.mainEntity) {
      assert.ok(text.includes(q.name), p.name + ' FAQ question not visible: ' + q.name);
      assert.ok(text.includes(q.acceptedAnswer.text), p.name + ' FAQ answer not visible: ' + q.name);
    }
    const raw = JSON.stringify(data);
    assert.ok(!/aggregateRating|ratingValue|"offers"/i.test(raw));
  }
});

test('Phase 4: verified historical records with sample sizes, off-season status, disclaimer', () => {
  for (const p of SEASONAL) {
    const text = visibleText(p.html);
    for (const s of p.stats) assert.ok(text.includes(s), p.name + ' missing verified stat ' + s);
    assert.match(p.html, /id="season-status" data-state="offseason"/);
    assert.match(text, /off-season/);
    assert.match(text, /upcoming (MLB|WNBA) season/);
    assert.ok(p.html.includes('href="/nba-player-props/today"') && p.html.includes('href="/nba-player-props"'));
    assert.match(p.html, /id="seasonal-free" data-state="offseason"/, 'clean off-season fallback with 0 Free rows');
    assert.match(text, /No (MLB|WNBA) Free preview picks have been logged yet/);
    assert.ok(text.includes('21+ | Bet responsibly.'), p.name);
    assert.match(text, /do not predict future outcomes/);
  }
});

test('Phase 4: no forbidden words (lock, guaranteed, NRFI, H+R+RBI, 16-0) and no methodology leaks', () => {
  for (const p of SEASONAL) {
    const text = visibleText(p.html);
    const markup = p.html.replace(/<style>[\s\S]*?<\/style>/g, ' ');
    for (const re of PHASE4_FORBIDDEN) {
      assert.ok(!re.test(markup), p.name + ' contains forbidden wording ' + re);
    }
    for (const re of METHODOLOGY) assert.ok(!re.test(text), p.name + ' may leak methodology ' + re);
  }
});

test('Phase 4: in-season Free samples render once free_sample_log has rows for the sport', () => {
  const todayRows = [
    { date: '2027-05-02', rank: 2, player: 'Sample <Two>', market: 'assists', side: 'under', line: 4.5, result: null },
    { date: '2027-05-02', rank: 1, player: 'Sample One', market: 'hits', side: 'over', line: 0.5, result: null },
  ];
  const recentRows = rowsFor(['win', 'loss', 'win']);
  const record = summarizeFreeSampleRows(recentRows);
  for (const p of SEASONAL) {
    const html = renderSeasonalSportPage(p.sport, { today: '2027-05-02', todayRows, record, recentRows });
    assert.match(html, /id="seasonal-free" data-state="live"/, p.name);
    assert.ok(html.indexOf('Sample One') < html.indexOf('Sample &lt;Two&gt;'), 'sorted by rank, escaped');
    assert.match(html, /id="seasonal-record" data-state="small-sample"/);
    assert.ok(!/\d+(\.\d+)?%/.test(visibleText(html).split('Free ' + p.sport.toUpperCase() + ' preview picks')[1].split('player props FAQ')[0]), 'no hit-rate % under 30 decided');
    assert.match(html, /<table class="seo-table">/);
    const big = rowsFor(Array.from({ length: 32 }, (_, i) => (i % 3 ? 'win' : 'loss')));
    const bigHtml = renderSeasonalSportPage(p.sport, { today: '2027-05-02', todayRows: [], record: summarizeFreeSampleRows(big), recentRows: big });
    assert.match(bigHtml, /id="seasonal-record" data-state="hit-rate"/);
  }
  const mlbLive = renderMlbPlayerPropsPage({ today: '2027-05-02', todayRows });
  assert.match(visibleText(mlbLive), /Over 0\.5 Hits/);
  const un = renderWnbaPlayerPropsPage({ todayOk: false, recentOk: false });
  assert.match(un, /id="seasonal-free" data-state="unavailable"/);
});

test('Phase 4: handler serves seasonal pages as 200 text/html with edge caching, reading the right sport', async () => {
  for (const p of SEASONAL) {
    const res = mockRes();
    await handler({ method: 'GET', query: { page: p.page }, url: '/api/seo-page?page=' + p.page }, res);
    assert.equal(res.statusCode, 200, p.name);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8', p.name);
    assertSeoCache(res, p.page);
    assert.match(res.body, /^<!DOCTYPE html>/);
    assert.ok(titleOf(res.body).includes(p.sport.toUpperCase() + ' Player Props'), titleOf(res.body));
  }
  const head = mockRes();
  await handler({ method: 'HEAD', query: { page: 'wnba-player-props' }, url: '/api/seo-page?page=wnba-player-props' }, head);
  assert.equal(head.statusCode, 200);

  const asked = [];
  const html = await renderSeoPage('mlb-player-props', {
    now: new Date('2026-12-19T05:30:00Z'),
    readFreeSamplesForDate: async ({ date, sport }) => { asked.push(['today', date, sport]); return { ok: true, rows: [] }; },
    readFreeSampleRecord: async ({ sport }) => { asked.push(['record', sport]); return null; },
    readRecentGradedFreeSamples: async ({ sport }) => { asked.push(['recent', sport]); return { ok: true, rows: [] }; },
  });
  assert.deepEqual(asked.sort(), [['recent', 'mlb'], ['record', 'mlb'], ['today', '2026-12-18', 'mlb']]);

  const boom = async () => { throw new Error('db down'); };
  const hang = () => new Promise(() => {});
  const failed = await renderSeoPage('wnba-player-props', { readFreeSamplesForDate: boom, readFreeSampleRecord: boom, readRecentGradedFreeSamples: boom });
  assert.match(failed, /id="seasonal-free" data-state="unavailable"/);
  const t0 = Date.now();
  const hung = await renderSeoPage('mlb-player-props', { timeoutMs: 50, readFreeSamplesForDate: hang, readFreeSampleRecord: hang, readRecentGradedFreeSamples: hang });
  assert.ok(Date.now() - t0 < 2000);
  assert.match(hung, /^<!DOCTYPE html>/);
  assert.match(html, /id="seasonal-free" data-state="offseason"/);
});

test('Phase 4: resolvePage recognises seasonal pages by query and by path', () => {
  assert.equal(resolvePage({ query: { page: 'mlb-player-props' } }), 'mlb-player-props');
  assert.equal(resolvePage({ query: { page: 'WNBA-PLAYER-PROPS' } }), 'wnba-player-props');
  assert.equal(resolvePage({ url: '/mlb-player-props/' }), 'mlb-player-props');
  assert.equal(resolvePage({ url: '/wnba-player-props?x=1' }), 'wnba-player-props');
  assert.equal(resolvePage({ url: '/nba-player-props/today' }), 'nba-player-props-today');
});

test('Phase 4: internal links to /mlb-player-props and /wnba-player-props across SEO pages and both index footers', () => {
  const pages = [renderNbaPlayerPropsPage({ today: '2026-12-18' }), renderResultsPage({}), renderDailySlatePage({ today: '2026-12-18' }), mlbHtml, wnbaHtml];
  for (const h of pages) {
    assert.ok(h.includes('href="/mlb-player-props"'), 'missing MLB link');
    assert.ok(h.includes('href="/wnba-player-props"'), 'missing WNBA link');
  }
  for (const f of ['public/index.html', 'index.html']) {
    assert.ok(read(f).includes('href="/mlb-player-props"'), f);
    assert.ok(read(f).includes('href="/wnba-player-props"'), f);
  }
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'public/index.html')).equals(fs.readFileSync(path.join(REPO_ROOT, 'index.html'))));
});

test('daily page title, description, OG and Twitter tags follow the injected Central date', async () => {
  const dec19 = await renderSeoPage('nba-player-props-today', {
    now: new Date('2026-12-19T20:00:00Z'),
    fetchNbaSlateForDate: async () => ({ ok: true, games: [] }),
    readFreeSampleDetailsForDate: async () => ({ ok: true, rows: [] }),
    readFreeSampleRecord: async () => null,
  });
  const dec26 = await renderSeoPage('nba-player-props-today', {
    now: new Date('2026-12-26T18:00:00Z'),
    fetchNbaSlateForDate: async () => ({ ok: true, games: [] }),
    readFreeSampleDetailsForDate: async () => ({ ok: true, rows: [] }),
    readFreeSampleRecord: async () => null,
  });
  assertDailyHead(dec19, 'Dec 19, 2026');
  assertDailyHead(dec26, 'Dec 26, 2026');
  assert.equal(one(dec26, 'property', 'og:title'), 'NBA Player Props Today (Dec 26, 2026) \u2014 Live Slate & Free Picks');
  assert.equal(one(dec26, 'name', 'twitter:title'), one(dec26, 'property', 'og:title'));
  assert.equal(one(dec26, 'property', 'og:description'), one(dec26, 'name', 'description'));
  assert.equal(one(dec26, 'name', 'twitter:description'), one(dec26, 'name', 'description'));
  assert.ok(one(dec26, 'name', 'description').includes('Dec 26, 2026'));
  assert.ok(!one(dec26, 'property', 'og:title').includes('Dec 19, 2026'));
  assert.match(dec26, /<a href="\/nba-player-props\/today" aria-current="page">Today\u2019s slate<\/a>/);
  assert.match(dec26, /\.seo-nav\{gap:10px 12px;flex-wrap:wrap/);
});

test('sitemap handler serves current Chicago lastmod with short CDN caching', async () => {
  const res = mockRes();
  await sitemapHandler({ method: 'GET' }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(res.headers['cache-control'], CACHE_CONTROL);
  assert.equal(res.headers['cdn-cache-control'], CDN_CACHE_CONTROL);
  assert.match(res.body, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  const xml = renderSitemap(new Date('2026-12-20T05:30:00Z')); // 11:30 PM CT Dec 19
  assert.match(xml, /<loc>https:\/\/lyrid\.app\/nba-player-props\/today<\/loc>\s*<lastmod>2026-12-19<\/lastmod>/);
});
