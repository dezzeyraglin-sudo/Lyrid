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
import {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  chicagoDate,
  NBA_FAQ,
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
  assert.ok(visibleText(html).includes('Tracking live — first daily noon CT snapshot grades at 5:00 AM CT.'));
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

test('handler serves both pages as 200 text/html with edge caching', async () => {
  for (const page of ['nba-player-props', 'results']) {
    const res = mockRes();
    await handler({ method: 'GET', query: { page }, url: '/api/seo-page?page=' + page }, res);
    assert.equal(res.statusCode, 200, page);
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8', page);
    assert.equal(res.headers['cache-control'], 'public, s-maxage=300, stale-while-revalidate=600', page);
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

test('sitemap.xml lists /, /nba-player-props and /results', () => {
  const locs = [...read('public/sitemap.xml').matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, ['https://lyrid.app/', 'https://lyrid.app/nba-player-props', 'https://lyrid.app/results']);
});

test('vercel.json routes the four SEO paths to api/seo-page without touching existing routes', () => {
  const cfg = JSON.parse(read('vercel.json'));
  assert.equal(cfg.outputDirectory, 'public');
  const map = Object.fromEntries((cfg.rewrites || []).map((r) => [r.source, r.destination]));
  assert.equal(map['/'], '/index.html');
  assert.equal(map['/nba-player-props'], '/api/seo-page?page=nba-player-props');
  assert.equal(map['/nba-player-props/'], '/api/seo-page?page=nba-player-props');
  assert.equal(map['/results'], '/api/seo-page?page=results');
  assert.equal(map['/results/'], '/api/seo-page?page=results');
  assert.equal(cfg.rewrites.length, 5, 'no extra/catch-all rewrites');
  for (const rw of cfg.rewrites) {
    assert.ok(!/robots|sitemap|google|\(\.\*\)|\.\*|^\/api/.test(rw.source), 'rewrite ' + rw.source + ' could swallow static files or API routes');
  }
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'api/seo-page.js')));
  for (const f of ['public/robots.txt', 'public/sitemap.xml', 'public/google104f3a1f5a61a4b9.html', 'public/index.html', 'public/lyrid-tokens.css']) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), f + ' missing');
  }
  assert.ok(!cfg.redirects, 'no redirects added');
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
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'public/index.html')).equals(fs.readFileSync(path.join(REPO_ROOT, 'index.html'))));
});
