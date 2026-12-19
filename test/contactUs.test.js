// test/contactUs.test.js
//
// Contact Us: support links to LyridAnalytics@outlook.com render in the app
// (Settings → Help & Support, app footer) and in the shared SEO page footer,
// and public/index.html stays identical to root index.html.
// Run: node --test test/contactUs.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  renderDailySlatePage,
  renderMlbPlayerPropsPage,
  renderWnbaPlayerPropsPage,
} from '../api/_lib/seoPages.js';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p));

const MAILTO = 'href="mailto:LyridAnalytics@outlook.com?subject=Lyrid%20Support"';

test('public/index.html and root index.html are byte-for-byte identical', () => {
  assert.ok(read('public/index.html').equals(read('index.html')), 'public/index.html and index.html differ');
});

test('Settings tab has a Help & Support section with Contact Us and Copy email', () => {
  const html = read('public/index.html').toString('utf8');
  const start = html.indexOf('id="settings-panel"');
  const end = html.indexOf('<!-- PICK MODAL -->');
  assert.ok(start > -1 && end > start, 'settings panel not found');
  const settings = html.slice(start, end);
  assert.match(settings, /<h2>Help &amp; Support<\/h2>/);
  assert.ok(settings.includes(`<a class="lyrid-btn primary" ${MAILTO}`), 'Contact Us button missing in Settings');
  assert.ok(settings.includes('LyridAnalytics@outlook.com</span>'), 'support email text missing in Settings');
  assert.match(settings, /id="lyridCopySupportEmail"[^>]*onclick="lyridCopySupportEmail\(this\)"/);
  assert.match(html, /navigator\.clipboard\.writeText/);
});

test('app footer has a Need help? Contact Us link', () => {
  const html = read('public/index.html').toString('utf8');
  const footer = html.slice(html.lastIndexOf('<footer class="lyrid-seo-links"'), html.lastIndexOf('</footer>'));
  assert.ok(footer.includes('Need help?'), 'Need help? note missing in footer');
  assert.ok(footer.includes(`<a ${MAILTO}`) && footer.includes('>Contact Us</a>'), 'Contact Us footer link missing');
});

test('shared SEO footer nav links to Contact us on every public SEO page', () => {
  const pages = {
    nba: renderNbaPlayerPropsPage({}),
    results: renderResultsPage({}),
    slate: renderDailySlatePage({}),
    mlb: renderMlbPlayerPropsPage({}),
    wnba: renderWnbaPlayerPropsPage({}),
  };
  for (const [name, html] of Object.entries(pages)) {
    const navStart = html.indexOf('<nav aria-label="Footer">');
    assert.ok(navStart > -1, `${name}: footer nav missing`);
    const nav = html.slice(navStart, html.indexOf('</nav>', navStart));
    assert.ok(nav.includes(`<a ${MAILTO}>Contact us</a>`), `${name}: Contact us link missing from footer nav`);
  }
});
