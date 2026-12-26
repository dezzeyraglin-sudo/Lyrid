// test/seoFoundation.test.js
//
// Phase 1 SEO foundation: multi-sport <head> metadata (title, description,
// canonical, robots, Open Graph, X/Twitter card, JSON-LD), robots.txt,
// sitemap.xml, and public/index.html === index.html parity.
// Run: node --test test/seoFoundation.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');

const pub = read('public/index.html');
const head = pub.slice(0, pub.indexOf('</head>'));

const decode = (s) => s
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'");

const esc = (k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function meta(attr, key) {
  const re = new RegExp('<meta\\s+' + attr + '="' + esc(key) + '"\\s+content="([^"]*)"', 'g');
  return [...head.matchAll(re)].map((m) => decode(m[1]));
}
function one(attr, key) {
  const all = meta(attr, key);
  assert.equal(all.length, 1, 'expected exactly one <meta ' + attr + '="' + key + '">, found ' + all.length);
  return all[0];
}

const BANNED = [/\blocks?\b/i, /guarantee/i];
function assertNoBanned(label, text) {
  for (const re of BANNED) assert.ok(!re.test(text), label + ' contains banned wording ' + re + ': "' + text + '"');
}

test('public/index.html and root index.html are byte-for-byte identical', () => {
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'))
    .equals(fs.readFileSync(path.join(REPO_ROOT, 'index.html'))));
});

test('<title> is keyword-rich, multi-sport with NBA leading, and <= 60 chars', () => {
  const titles = [...head.matchAll(/<title>([^<]*)<\/title>/g)].map((m) => decode(m[1]));
  assert.equal(titles.length, 1);
  const t = titles[0];
  assert.match(t, /Lyrid/);
  for (const sport of ['NBA', 'WNBA', 'MLB']) assert.ok(t.includes(sport), 'title missing ' + sport);
  assert.match(t, /player prop/i);
  assert.ok(t.indexOf('NBA') < t.indexOf('WNBA') && t.indexOf('WNBA') < t.indexOf('MLB'), 'NBA should lead');
  assert.ok(t.length <= 60, 'title is ' + t.length + ' chars: ' + t);
  assert.ok(!/clear signal/i.test(t));
  assertNoBanned('title', t);
});

test('meta description is multi-sport (NBA, not MLB-only) and 120-160 chars', () => {
  const d = one('name', 'description');
  for (const sport of ['NBA', 'WNBA', 'MLB']) assert.ok(d.includes(sport), 'description missing ' + sport);
  assert.ok(!/MLB analytics/i.test(d), 'description is still MLB-only');
  assert.match(d, /prop/i);
  assert.ok(d.length >= 120 && d.length <= 160, 'description is ' + d.length + ' chars');
  assertNoBanned('description', d);
});

test('canonical URL and robots meta are set', () => {
  const canon = [...head.matchAll(/<link\s+rel="canonical"\s+href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(canon, ['https://lyrid.app/']);
  assert.match(one('name', 'robots'), /index/i);
  assert.doesNotMatch(one('name', 'robots'), /noindex/i);
});

test('Open Graph tags use absolute https://lyrid.app URLs', () => {
  assert.equal(one('property', 'og:type'), 'website');
  assert.equal(one('property', 'og:site_name'), 'Lyrid');
  assert.equal(one('property', 'og:url'), 'https://lyrid.app/');
  const title = one('property', 'og:title');
  const desc = one('property', 'og:description');
  assert.match(title, /NBA/);
  assert.match(desc, /NBA/);
  assert.ok(!/MLB analytics/i.test(desc));
  assert.equal(one('property', 'og:image'), 'https://lyrid.app/icons/icon-512.png');
  assertNoBanned('og:title', title);
  assertNoBanned('og:description', desc);
});

test('X / Twitter card tags are present with an absolute image', () => {
  assert.equal(one('name', 'twitter:card'), 'summary');
  assert.match(one('name', 'twitter:title'), /NBA/);
  assert.match(one('name', 'twitter:description'), /NBA/);
  assert.equal(one('name', 'twitter:image'), 'https://lyrid.app/icons/icon-512.png');
  assertNoBanned('twitter:title', one('name', 'twitter:title'));
  assertNoBanned('twitter:description', one('name', 'twitter:description'));
});

test('JSON-LD parses and describes WebSite + SoftwareApplication without fabricated ratings', () => {
  const blocks = [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(blocks.length, 1, 'expected one JSON-LD block closed by a real </script> tag');
  const data = JSON.parse(blocks[0]);
  const nodes = data['@graph'] || [data];
  const site = nodes.find((n) => n['@type'] === 'WebSite');
  const app = nodes.find((n) => n['@type'] === 'SoftwareApplication');
  assert.ok(site, 'WebSite node missing');
  assert.ok(app, 'SoftwareApplication node missing');
  assert.equal(site.name, 'Lyrid');
  assert.equal(site.url, 'https://lyrid.app/');
  assert.equal(app.name, 'Lyrid');
  assert.equal(app.url, 'https://lyrid.app/');
  assert.equal(app.applicationCategory, 'SportsApplication');
  assert.ok(app.description && app.description.length > 20);
  const raw = JSON.stringify(data);
  assert.ok(!/aggregateRating|"review"|ratingValue/i.test(raw), 'JSON-LD must not include fabricated ratings/reviews');
  assert.ok(!/"offers"/i.test(raw), 'JSON-LD should not claim pricing');
  assertNoBanned('JSON-LD', raw);
});

test('og:image / twitter:image asset exists in public/icons', () => {
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'public/icons/icon-512.png')));
});

test('public/robots.txt allows /, disallows /api/, and points to the sitemap', () => {
  const r = read('public/robots.txt');
  assert.match(r, /^User-agent:\s*\*/m);
  assert.match(r, /^Allow:\s*\/\s*$/m);
  assert.match(r, /^Allow:\s*\/nba-player-props\s*$/m);
  assert.match(r, /^Allow:\s*\/nba-player-props\/today\s*$/m);
  assert.match(r, /^Allow:\s*\/results\s*$/m);
  assert.match(r, /^Disallow:\s*\/api\/\s*$/m);
  assert.match(r, /^Sitemap:\s*https:\/\/lyrid\.app\/sitemap\.xml\s*$/m);
});

test('dynamic sitemap is well-formed, lists active NBA URLs first, and lowers off-season priority', async () => {
  const { renderSitemap } = await import('../api/sitemap.js');
  const x = renderSitemap(new Date('2026-12-26T06:30:00Z'));
  assert.match(x, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(x, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.match(x, /<\/urlset>\s*$/);
  assert.equal((x.match(/<url>/g) || []).length, (x.match(/<\/url>/g) || []).length);
  const locs = [...x.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, ['https://lyrid.app/', 'https://lyrid.app/nba-player-props/today', 'https://lyrid.app/nba-player-props', 'https://lyrid.app/results', 'https://lyrid.app/mlb-player-props', 'https://lyrid.app/wnba-player-props']);
  assert.match(x, /<lastmod>2026-12-26<\/lastmod>/);
  assert.match(x, /<changefreq>daily<\/changefreq>/);
  assert.match(x, /<priority>1\.0<\/priority>/);
  assert.match(x, /<loc>https:\/\/lyrid\.app\/mlb-player-props<\/loc>\s*<lastmod>2026-12-17<\/lastmod>\s*<changefreq>monthly<\/changefreq>\s*<priority>0\.3<\/priority>/);
  assert.match(x, /<loc>https:\/\/lyrid\.app\/wnba-player-props<\/loc>\s*<lastmod>2026-12-17<\/lastmod>\s*<changefreq>monthly<\/changefreq>\s*<priority>0\.3<\/priority>/);
  const stack = [];
  for (const m of x.matchAll(/<(\/?)([A-Za-z][\w:-]*)[^>]*?(\/?)>/g)) {
    if (m[0].startsWith('<?')) continue;
    if (m[3] === '/') continue;
    if (m[1] === '/') assert.equal(stack.pop(), m[2], 'mismatched </' + m[2] + '>');
    else stack.push(m[2]);
  }
  assert.deepEqual(stack, []);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'public/sitemap.xml')), false, 'static sitemap would shadow the dynamic rewrite');
});

test('vercel.json rewrites /sitemap.xml to the dynamic handler and keeps robots.txt static', () => {
  const cfg = JSON.parse(read('vercel.json'));
  assert.equal(cfg.outputDirectory, 'public');
  const map = Object.fromEntries((cfg.rewrites || []).map((r) => [r.source, r.destination]));
  assert.equal(map['/sitemap.xml'], '/api/sitemap');
  for (const rw of cfg.rewrites || []) {
    assert.ok(!/robots|\(\.\*\)|\.\*/.test(rw.source), 'rewrite ' + rw.source + ' could swallow robots or catch-all');
  }
});
