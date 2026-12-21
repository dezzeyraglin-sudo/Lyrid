// GA4 tracking + multi-sport SEO refresh.
// Run: node --test test/ga4AnalyticsSeo.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyticsConfig } from '../api/_lib/access-config.js';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf8');

test('analyticsConfig reads GA4_MEASUREMENT_ID, falls back to NEXT_PUBLIC_GA_MEASUREMENT_ID, validates G- format', () => {
  assert.deepEqual(analyticsConfig({}), { gaMeasurementId: null });
  assert.deepEqual(analyticsConfig({ GA4_MEASUREMENT_ID: 'G-ABC123XYZ' }), { gaMeasurementId: 'G-ABC123XYZ' });
  assert.deepEqual(analyticsConfig({ GA4_MEASUREMENT_ID: ' g-abc123 ' }), { gaMeasurementId: 'G-ABC123' });
  assert.deepEqual(analyticsConfig({ NEXT_PUBLIC_GA_MEASUREMENT_ID: 'G-NEXT1' }), { gaMeasurementId: 'G-NEXT1' });
  assert.deepEqual(analyticsConfig({ GA4_MEASUREMENT_ID: 'UA-12345-1' }), { gaMeasurementId: null });
  assert.deepEqual(analyticsConfig({ GA4_MEASUREMENT_ID: 'G-<script>' }), { gaMeasurementId: null });
});

test('/api/access adds analytics without dropping existing fields', () => {
  const src = read('api/access.js');
  assert.match(src, /\.\.\.accessFor\(user\), analytics: analyticsConfig\(\)/);
});

test('client tracker is syntactically valid and wired into app, landing and SEO pages', () => {
  execFileSync(process.execPath, ['--check', path.join(REPO_ROOT, 'public/lyrid-analytics.js')]);
  const js = read('public/lyrid-analytics.js');
  for (const ev of ['checkout_click', 'trial_click', 'results_view', 'sport_board_view', 'discord_click', 'sign_in_click']) {
    assert.ok(js.includes("'" + ev + "'"), 'missing event ' + ev);
  }
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) assert.ok(js.includes(k), 'missing ' + k);
  assert.match(js, /sessionStorage/);
  for (const f of ['index.html', 'public/index.html', 'public/landing.html']) {
    assert.match(read(f), /<script src="\/lyrid-analytics\.js" defer><\/script>/, f + ' does not load the tracker');
  }
  assert.match(read('api/_lib/seoPages.js'), /<script src="\/lyrid-analytics\.js" defer><\/script>/);
});

test('homepage metadata is multi-sport and index copies stay identical', () => {
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'index.html')).equals(fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'))));
  const head = read('index.html').split('</head>')[0];
  for (const sport of ['NBA', 'NFL', 'WNBA', 'MLB', 'Tennis', 'CS2']) {
    assert.ok(head.includes(sport), 'homepage head missing ' + sport);
  }
  assert.ok(!/MLB analytics/i.test(head));
});

test('manifest and landing.html no longer carry MLB-only / Mismatch Finder branding', () => {
  const m = JSON.parse(read('public/manifest.webmanifest'));
  assert.ok(!/MLB analytics/i.test(m.description));
  for (const sport of ['NBA', 'NFL', 'WNBA', 'MLB', 'Tennis', 'CS2']) assert.ok(m.description.includes(sport));
  const l = read('public/landing.html');
  assert.ok(!/mismatch/i.test(l), 'landing.html still mentions Mismatch Finder');
  assert.match(l, /<title>Lyrid/);
  assert.match(l, /\$24\/mo/);
  assert.match(l, /\$44\/mo/);
  assert.match(l, /7-day free trial/);
  assert.match(l, /30-day free trial/);
  assert.match(l, /21\+ \| Bet responsibly\./);
  assert.ok(!/\b\d+-\d+\b(?!px)/.test(l.replace(/<style>[\s\S]*?<\/style>/, '')), 'landing.html should not show win-loss records');
});
