// api/_lib/seoPages.js
//
// Server-rendered, crawlable SEO landing pages for lyrid.app (Phase 2):
//   /nba-player-props  -> renderNbaPlayerPropsPage()
//   /results           -> renderResultsPage()
//
// Both are pure HTML strings (no client JS required), styled with the Lyrid
// design tokens (/lyrid-tokens.css) so they match the app. Copy sells results,
// transparency and workflow only; no methodology, no outcome promises.

import { MARKET_LABEL, HIT_RATE_MIN_DECIDED } from './freeSampleLog.js';

export const SITE = 'https://lyrid.app';
export const RESPONSIBLE = '21+ | Bet responsibly.';
export const CACHE_CONTROL = 'public, s-maxage=300, stale-while-revalidate=600';

export function escapeHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function chicagoDate(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, x.value]));
  return p.year + '-' + p.month + '-' + p.day;
}

export function formatDateLabel(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return String(ymd || '');
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function marketLabel(market) {
  const k = String(market || '').toLowerCase();
  return MARKET_LABEL[k] || String(market || '').toUpperCase();
}

function sideLabel(side) {
  const s = String(side || '').toLowerCase();
  return s === 'under' ? 'Under' : s === 'over' ? 'Over' : '';
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : null;
}

const RESULT_LABEL = { win: 'Win', loss: 'Loss', push: 'Push', void: 'Void' };

function jsonLd(obj) {
  return '<script type="application/ld+json">' + JSON.stringify(obj).replace(/</g, '\\u003c') + '<\/script>';
}

const CSS = [
'.seo-header{position:sticky;top:0;z-index:100;background:var(--surface-card);border-bottom:0.5px solid var(--border-hairline);padding:14px 24px;display:flex;align-items:center;justify-content:space-between;gap:16px}',
'.seo-brand{display:flex;align-items:baseline;gap:10px}',
'.seo-wordmark{font-family:var(--font-serif);font-size:24px;font-weight:600;letter-spacing:-0.02em;color:var(--brand-primary);line-height:1;text-decoration:none}',
'.seo-tagline{font-family:var(--font-serif);font-style:italic;font-size:14px;color:var(--text-muted);line-height:1;white-space:nowrap}',
'.seo-nav{display:flex;align-items:center;gap:18px;flex-wrap:wrap}',
'.seo-nav a{color:var(--text-secondary);font-size:14px;text-decoration:none;padding:4px 0;border-bottom:1.5px solid transparent}',
'.seo-nav a:hover{color:var(--text-primary)}',
'.seo-nav a[aria-current="page"]{color:var(--brand-primary);border-bottom-color:var(--brand-secondary)}',
'.seo-nav a.seo-nav-cta{background:var(--brand-primary);color:var(--text-on-primary);padding:7px 14px;border-radius:var(--radius-md,8px);font-weight:500}',
'.seo-nav a.seo-nav-cta:hover{background:var(--brand-primary-hover);color:var(--text-on-primary)}',
'main.seo-main{max-width:880px;margin:0 auto;padding:32px 24px 48px}',
'.seo-crumbs{font-size:var(--size-caption,13px);color:var(--text-muted);margin-bottom:18px}',
'.seo-crumbs a{color:var(--text-secondary);text-decoration:none}',
'.seo-crumbs a:hover{text-decoration:underline}',
'.seo-eyebrow{font-size:var(--size-eyebrow,11px);letter-spacing:0.08em;text-transform:uppercase;color:var(--text-secondary);font-weight:500;margin-bottom:10px}',
'h1{font-family:var(--font-serif);font-weight:600;font-size:36px;line-height:1.15;letter-spacing:-0.01em;color:var(--text-primary);margin:0 0 14px}',
'h2{font-family:var(--font-serif);font-weight:600;font-size:24px;line-height:1.3;color:var(--text-primary);margin:0 0 12px}',
'h3{font-family:var(--font-sans);font-weight:500;font-size:16px;line-height:1.4;color:var(--text-primary);margin:0 0 6px}',
'.seo-lede{font-size:18px;line-height:1.55;color:var(--text-secondary);margin:0 0 22px;max-width:720px}',
'p{margin:0 0 12px;color:var(--text-secondary);line-height:1.6}',
'section{margin-top:40px}',
'a{color:var(--brand-primary)}',
'.seo-actions{display:flex;gap:10px;flex-wrap:wrap;margin:6px 0 4px}',
'.seo-btn{display:inline-block;padding:10px 18px;border-radius:var(--radius-md,8px);font-size:15px;font-weight:500;text-decoration:none;border:1px solid var(--brand-primary)}',
'.seo-btn-primary{background:var(--brand-primary);color:var(--text-on-primary)}',
'.seo-btn-primary:hover{background:var(--brand-primary-hover)}',
'.seo-btn-secondary{background:transparent;color:var(--brand-primary)}',
'.seo-btn-secondary:hover{background:var(--brand-tint)}',
'.seo-card{background:var(--surface-card);border:0.5px solid var(--border-hairline);border-radius:var(--radius-lg,12px);padding:20px 22px}',
'.seo-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}',
'.seo-feature{background:var(--surface-card);border:0.5px solid var(--border-hairline);border-radius:var(--radius-lg,12px);padding:18px 20px}',
'.seo-feature p{font-size:14px;margin:0}',
'.seo-state{background:var(--surface-muted);border:0.5px solid var(--border-hairline);border-radius:var(--radius-md,8px);padding:16px 18px;color:var(--text-secondary);font-size:15px}',
'.seo-state strong{color:var(--text-primary);font-weight:500}',
'.seo-card-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:12px}',
'.seo-card-title{font-size:var(--size-eyebrow,11px);letter-spacing:0.08em;text-transform:uppercase;color:var(--text-secondary);font-weight:500}',
'.seo-card-meta{font-size:13px;color:var(--text-muted)}',
'ul.seo-picks{list-style:none;margin:0;padding:0}',
'ul.seo-picks li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-top:0.5px solid var(--border-hairline)}',
'ul.seo-picks li:first-child{border-top:none;padding-top:2px}',
'.seo-pick-player{font-weight:500;color:var(--text-primary)}',
'.seo-pick-detail{font-family:var(--font-mono);font-size:13px;color:var(--text-secondary);margin-left:6px}',
'.seo-badge{font-family:var(--font-mono);font-size:12px;padding:3px 9px;border-radius:999px;white-space:nowrap;background:var(--surface-muted);color:var(--text-secondary)}',
'.seo-badge.is-win{background:var(--data-positive-surface);color:var(--data-positive)}',
'.seo-badge.is-loss{background:var(--data-negative-surface);color:var(--data-negative)}',
'.seo-badge.is-pending{background:var(--data-live-surface);color:var(--data-live)}',
'.seo-badge.is-preview{background:var(--brand-tint);color:var(--brand-primary)}',
'.seo-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:14px}',
'.seo-stat{background:var(--surface-card);border:0.5px solid var(--border-hairline);border-radius:var(--radius-lg,12px);padding:16px 18px}',
'.seo-stat-lbl{font-size:var(--size-eyebrow,11px);letter-spacing:0.08em;text-transform:uppercase;color:var(--text-secondary);font-weight:500}',
'.seo-stat-val{font-family:var(--font-mono);font-size:28px;color:var(--text-primary);margin-top:6px;line-height:1.1}',
'.seo-stat-note{font-size:12px;color:var(--text-muted);margin-top:6px}',
'.seo-steps{list-style:none;counter-reset:s;margin:0;padding:0;display:grid;gap:12px}',
'.seo-steps li{counter-increment:s;background:var(--surface-card);border:0.5px solid var(--border-hairline);border-radius:var(--radius-lg,12px);padding:16px 18px 16px 56px;position:relative}',
'.seo-steps li::before{content:counter(s);position:absolute;left:18px;top:16px;width:26px;height:26px;border-radius:50%;background:var(--brand-tint);color:var(--brand-primary);font-family:var(--font-mono);font-size:13px;display:flex;align-items:center;justify-content:center}',
'.seo-steps p{font-size:14px;margin:0}',
'.seo-table-wrap{overflow-x:auto;background:var(--surface-card);border:0.5px solid var(--border-hairline);border-radius:var(--radius-lg,12px)}',
'table.seo-table{width:100%;border-collapse:collapse;font-size:14px}',
'table.seo-table caption{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}',
'table.seo-table th{font-size:var(--size-eyebrow,11px);letter-spacing:0.06em;text-transform:uppercase;color:var(--text-secondary);font-weight:500;text-align:left;padding:12px 14px;border-bottom:0.5px solid var(--border-hairline);white-space:nowrap}',
'table.seo-table td{padding:11px 14px;border-bottom:0.5px solid var(--border-hairline);color:var(--text-primary);vertical-align:middle}',
'table.seo-table tr:last-child td{border-bottom:none}',
'table.seo-table td.mono{font-family:var(--font-mono);font-size:13px;color:var(--text-secondary);white-space:nowrap}',
'.seo-faq details{background:var(--surface-card);border:0.5px solid var(--border-hairline);border-radius:var(--radius-md,8px);padding:14px 18px;margin-bottom:10px}',
'.seo-faq summary{cursor:pointer;font-weight:500;color:var(--text-primary)}',
'.seo-faq details p{margin:10px 0 0;font-size:15px}',
'.seo-links{display:flex;gap:18px;flex-wrap:wrap}',
'.seo-links a{color:var(--brand-primary);text-decoration:none;font-weight:500}',
'.seo-links a:hover{text-decoration:underline}',
'footer.seo-footer{border-top:0.5px solid var(--border-hairline);background:var(--surface-card);padding:24px;margin-top:24px}',
'.seo-footer-inner{max-width:880px;margin:0 auto;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;font-size:13px;color:var(--text-secondary)}',
'.seo-footer nav{display:flex;gap:16px;flex-wrap:wrap}',
'.seo-footer a{color:var(--text-secondary);text-decoration:none}',
'.seo-footer a:hover{color:var(--text-primary);text-decoration:underline}',
'.seo-legal{color:var(--text-muted)}',
'@media (max-width:640px){',
'  .seo-header{padding:12px 16px;gap:10px}',
  '.seo-nav{gap:12px;flex-wrap:nowrap}',
  '.seo-nav a{font-size:13px;white-space:nowrap}',
  '.seo-nav a.seo-nav-cta{padding:6px 10px}',
'  .seo-tagline{display:none}',
'  .seo-nav{gap:14px}',
'  main.seo-main{padding:24px 16px 36px}',
'  h1{font-size:30px}',
'  h2{font-size:21px}',
'  .seo-lede{font-size:16px}',
'  .seo-grid{grid-template-columns:1fr}',
'  .seo-stats{grid-template-columns:1fr 1fr}',
'  .seo-stats .seo-stat:last-child{grid-column:1 / -1}',
'}',
].join('\n');

function layout({ path, title, description, ogTitle, ogDescription, current, breadcrumb, body, structured }) {
  const url = SITE + path;
  const e = escapeHtml;
  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
    '<meta charset="UTF-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">\n' +
    '<title>' + e(title) + '</title>\n' +
    '<meta name="description" content="' + e(description) + '">\n' +
    '<link rel="canonical" href="' + url + '">\n' +
    '<meta name="robots" content="index, follow">\n' +
    '<meta name="theme-color" content="#1B3A5B">\n' +
    '<link rel="icon" href="/icons/favicon-32.png" sizes="32x32" type="image/png">\n' +
    '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">\n' +
    '<meta property="og:type" content="website">\n' +
    '<meta property="og:site_name" content="Lyrid">\n' +
    '<meta property="og:url" content="' + url + '">\n' +
    '<meta property="og:title" content="' + e(ogTitle || title) + '">\n' +
    '<meta property="og:description" content="' + e(ogDescription || description) + '">\n' +
    '<meta property="og:image" content="' + SITE + '/icons/icon-512.png">\n' +
    '<meta property="og:image:width" content="512">\n' +
    '<meta property="og:image:height" content="512">\n' +
    '<meta property="og:image:alt" content="Lyrid logo">\n' +
    '<meta property="og:locale" content="en_US">\n' +
    '<meta name="twitter:card" content="summary">\n' +
    '<meta name="twitter:site" content="@LyridAnalytics">\n' +
    '<meta name="twitter:title" content="' + e(ogTitle || title) + '">\n' +
    '<meta name="twitter:description" content="' + e(ogDescription || description) + '">\n' +
    '<meta name="twitter:image" content="' + SITE + '/icons/icon-512.png">\n' +
    '<meta name="twitter:image:alt" content="Lyrid logo">\n' +
    jsonLd(structured) + '\n' +
    '<link rel="preconnect" href="https://fonts.googleapis.com">\n' +
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link href="https://fonts.googleapis.com/css2?family=Source+Serif+Pro:ital,wght@0,400;0,600;1,400&family=Inter:wght@400;500&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">\n' +
    '<link rel="stylesheet" href="/lyrid-tokens.css">\n' +
    '<style>' + CSS + '</style>\n' +
    '</head>\n<body>\n' +
    '<header class="seo-header" role="banner">\n' +
    '  <div class="seo-brand"><a href="/" class="seo-wordmark" aria-label="Lyrid home">Lyrid</a><span class="seo-tagline">A clear signal</span></div>\n' +
    '  <nav class="seo-nav" aria-label="Main">\n' +
    '    <a href="/nba-player-props"' + (current === 'nba' ? ' aria-current="page"' : '') + '>NBA props</a>\n' +
    '    <a href="/results"' + (current === 'results' ? ' aria-current="page"' : '') + '>Results</a>\n' +
    '    <a href="/" class="seo-nav-cta">Open the app</a>\n' +
    '  </nav>\n' +
    '</header>\n' +
    '<main class="seo-main">\n' +
    '<nav class="seo-crumbs" aria-label="Breadcrumb"><a href="/">Lyrid</a> <span aria-hidden="true">/</span> <span>' + e(breadcrumb) + '</span></nav>\n' +
    body +
    '</main>\n' +
    '<footer class="seo-footer" role="contentinfo">\n' +
    '  <div class="seo-footer-inner">\n' +
    '    <nav aria-label="Footer"><a href="/">Lyrid app</a><a href="/nba-player-props">NBA player props</a><a href="/results">Verified results</a><a href="https://x.com/LyridAnalytics" rel="noopener">@LyridAnalytics on X</a></nav>\n' +
    '    <p class="seo-legal" style="margin:0">' + RESPONSIBLE + ' Lyrid provides analytics for informational purposes only.</p>\n' +
    '  </div>\n' +
    '</footer>\n' +
    '</body>\n</html>\n';
}

function breadcrumbLd(path, name) {
  return {
    '@type': 'BreadcrumbList',
    '@id': SITE + path + '#breadcrumb',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Lyrid', item: SITE + '/' },
      { '@type': 'ListItem', position: 2, name, item: SITE + path },
    ],
  };
}

function webPageLd({ path, title, description }) {
  return {
    '@type': 'WebPage',
    '@id': SITE + path + '#webpage',
    url: SITE + path,
    name: title,
    description,
    inLanguage: 'en-US',
    isPartOf: { '@id': SITE + '/#website' },
    breadcrumb: { '@id': SITE + path + '#breadcrumb' },
    publisher: { '@type': 'Organization', name: 'Lyrid', url: SITE + '/' },
  };
}

function pickLine(p) {
  return [sideLabel(p.side), num(p.line), marketLabel(p.market)].filter(Boolean).join(' ');
}

function resultBadge(result) {
  const r = String(result || '').toLowerCase();
  if (!RESULT_LABEL[r]) return '<span class="seo-badge is-pending">Pending</span>';
  return '<span class="seo-badge is-' + r + '">' + RESULT_LABEL[r] + '</span>';
}

function normalizePick(r) {
  return {
    date: r.date || null,
    rank: Number(r.rank) || 0,
    player: r.player || 'Player',
    market: r.market,
    side: r.side,
    line: r.line,
    actual: r.actual,
    result: r.result ? String(r.result).toLowerCase() : null,
  };
}

// ---------------------------------------------------------------- /nba-player-props

export const NBA_FAQ = [
  {
    q: 'What are NBA player props?',
    a: 'NBA player props are markets on an individual player\u2019s stat line, such as points, rebounds, assists, three-pointers made, or combinations like points + rebounds + assists (PRA). Lyrid publishes a daily projection and a Take, Lean or Avoid call for props across the NBA slate.',
  },
  {
    q: 'Does Lyrid offer free NBA player prop picks?',
    a: 'Yes. Every day Lyrid shows a Free preview of its top NBA picks. The preview is saved at the daily noon CT snapshot, so the picks and lines visitors saw can be checked later against the final box scores.',
  },
  {
    q: 'How are Lyrid\u2019s NBA picks graded?',
    a: 'After games finish, each saved Free pick is graded automatically against official box-score stats using the line and side that were saved. Wins and losses are both recorded, and players who did not play are marked void.',
  },
  {
    q: 'Where can I see Lyrid\u2019s verified results?',
    a: 'The public results page at lyrid.app/results shows the running win-loss record of graded Free picks, with recent wins and losses listed together.',
  },
  {
    q: 'Does Lyrid cover other sports?',
    a: 'Yes. Alongside NBA player props, Lyrid covers WNBA and MLB player props, plus NFL, CS2 and tennis boards inside the app.',
  },
];

export function renderTodayFreePicks({ today, todayRows = [], todayOk = true } = {}) {
  const e = escapeHtml;
  const rows = (Array.isArray(todayRows) ? todayRows : []).filter((r) => r && r.player).map(normalizePick).sort((a, b) => a.rank - b.rank);
  const dateLbl = formatDateLabel(today);
  let inner;
  if (rows.length) {
    inner = '<ul class="seo-picks">' + rows.map((p) =>
      '<li><span><span class="seo-pick-player">' + e(p.player) + '</span><span class="seo-pick-detail">' + e(pickLine(p)) + '</span></span>' +
      (p.result ? resultBadge(p.result) : '<span class="seo-badge is-preview">Free preview</span>') + '</li>'
    ).join('') + '</ul>';
  } else if (!todayOk) {
    inner = '<div class="seo-state"><strong>Today\u2019s Free preview is in the app.</strong> Live preview data could not be loaded on this page right now. Open the Lyrid app to see today\u2019s NBA Free picks.</div>';
  } else {
    inner = '<div class="seo-state"><strong>Today\u2019s Free preview posts with the daily noon CT snapshot.</strong> If there are no NBA games today, or the preview has not posted yet, check back later or open the Lyrid app for the live NBA board.</div>';
  }
  return '<div class="seo-card" id="todays-free-picks" data-state="' + (rows.length ? 'picks' : (todayOk ? 'pending' : 'unavailable')) + '">' +
    '<div class="seo-card-head"><span class="seo-card-title">Today\u2019s Free NBA preview</span><span class="seo-card-meta">' + e(dateLbl) + '</span></div>' +
    inner +
    '<p style="font-size:13px;margin:14px 0 0">Free picks are shown as saved at the daily snapshot. See how past Free picks graded on the <a href="/results">verified results page</a>.</p>' +
    '</div>';
}

export function renderNbaPlayerPropsPage({ today = chicagoDate(), todayRows = [], todayOk = true } = {}) {
  const path = '/nba-player-props';
  const title = 'NBA Player Props Today: Projections & Free Picks | Lyrid';
  const description = 'NBA player prop projections for points, rebounds, assists, 3PM and PRA, with a daily Free preview and a verified, graded pick history. See today\u2019s NBA props.';
  const structured = {
    '@context': 'https://schema.org',
    '@graph': [
      webPageLd({ path, title, description }),
      breadcrumbLd(path, 'NBA player props'),
      {
        '@type': 'FAQPage',
        '@id': SITE + path + '#faq',
        mainEntity: NBA_FAQ.map((f) => ({
          '@type': 'Question',
          name: f.q,
          acceptedAnswer: { '@type': 'Answer', text: f.a },
        })),
      },
    ],
  };

  const features = [
    ['Points, rebounds and assists', 'Daily projections and calls for the core NBA player prop markets: points, rebounds and assists.'],
    ['Three-pointers made (3PM)', 'Three-point props are tracked alongside the core markets for players across the slate.'],
    ['PRA and combo props', 'Combination markets such as PRA (points + rebounds + assists), P+R, P+A and R+A are covered too.'],
    ['Line movement', 'Saved Free picks keep the line shown at the daily snapshot, so results are graded against the line visitors actually saw.'],
    ['Injury context', 'Injury reports are reflected on the NBA board, and players ruled out are flagged rather than featured.'],
    ['Graded pick history', 'Every saved Free pick is graded from final box scores, and the history of wins and losses is public.'],
  ];

  const body =
    '<p class="seo-eyebrow">NBA player prop analytics</p>\n' +
    '<h1>NBA Player Props Today: Projections, Free Picks &amp; Verified Results</h1>\n' +
    '<p class="seo-lede">Lyrid is an NBA player prop analytics platform. Each game day it publishes projections and clear Take, Lean or Avoid calls across the NBA slate, gives everyone a Free preview of the top picks, and grades those Free picks publicly so you can judge the track record for yourself.</p>\n' +
    '<div class="seo-actions"><a class="seo-btn seo-btn-primary" href="/">See today\u2019s NBA board in the app</a><a class="seo-btn seo-btn-secondary" href="/results">View verified results</a></div>\n' +
    '<section aria-labelledby="today-h">\n<h2 id="today-h">Today\u2019s Free NBA player prop picks</h2>\n' +
    renderTodayFreePicks({ today, todayRows, todayOk }) +
    '\n</section>\n' +
    '<section aria-labelledby="tracks-h">\n<h2 id="tracks-h">What Lyrid tracks for NBA player props</h2>\n' +
    '<div class="seo-grid">' + features.map(([h, p]) => '<div class="seo-feature"><h3>' + h + '</h3><p>' + p + '</p></div>').join('') + '</div>\n' +
    '</section>\n' +
    '<section aria-labelledby="how-h">\n<h2 id="how-h">How the daily Free preview works</h2>\n' +
    '<ol class="seo-steps">' +
    '<li><h3>Daily noon CT snapshot</h3><p>Each day at noon Central, Lyrid saves the Free preview picks and the lines shown at that moment, so the record reflects exactly what Free visitors saw.</p></li>' +
    '<li><h3>Games are played</h3><p>Props settle on official final box-score stats. Picks stay pending until the relevant games are final.</p></li>' +
    '<li><h3>Automated grading at 5:00 AM CT</h3><p>The next morning, saved Free picks are graded automatically as wins, losses, pushes or voids, and the results are added to the public record.</p></li>' +
    '<li><h3>Transparent track record</h3><p>Wins and losses are both listed on the <a href="/results">results page</a>. A hit rate is only shown once at least ' + HIT_RATE_MIN_DECIDED + ' picks have been decided.</p></li>' +
    '</ol>\n</section>\n' +
    '<section class="seo-faq" aria-labelledby="faq-h">\n<h2 id="faq-h">NBA player props FAQ</h2>\n' +
    NBA_FAQ.map((f) => '<details open><summary>' + escapeHtml(f.q) + '</summary><p>' + escapeHtml(f.a) + '</p></details>').join('\n') +
    '\n</section>\n' +
    '<section aria-labelledby="more-h">\n<h2 id="more-h">Keep exploring</h2>\n' +
    '<div class="seo-links"><a href="/">Open the Lyrid app</a><a href="/results">Verified NBA prop results</a><a href="https://x.com/LyridAnalytics" rel="noopener">Daily picks on X</a></div>\n' +
    '</section>\n';

  return layout({ path, title, description, current: 'nba', breadcrumb: 'NBA player props', body, structured });
}

// ---------------------------------------------------------------- /results

const SETTLED = ['win', 'loss', 'push', 'void'];

export function renderResultsRecord({ record = null, recentRows = [] } = {}) {
  const e = escapeHtml;
  const rec = record || {};
  const wins = Number(rec.wins) || 0;
  const losses = Number(rec.losses) || 0;
  const pushes = Number(rec.pushes) || 0;
  const voids = Number(rec.voids) || 0;
  const decided = rec.decided != null ? Number(rec.decided) || 0 : wins + losses;
  const totalGraded = rec.totalGraded != null ? Number(rec.totalGraded) || 0 : wins + losses + pushes;
  const minFor = Number(rec.minForHitRate) || HIT_RATE_MIN_DECIDED;
  // Same gate as the homepage record (PR #16): hit rate only at 30+ decided picks.
  const showPct = decided >= minFor && rec.hitRate != null && decided > 0;
  const settledRows = (Array.isArray(recentRows) ? recentRows : [])
    .filter((r) => r && SETTLED.includes(String(r.result || '').toLowerCase()))
    .map(normalizePick);

  if (!totalGraded && !settledRows.length) {
    return '<div class="seo-state" id="record-state" data-state="empty"><strong>Tracking live \u2014 first daily noon CT snapshot grades at 5:00 AM CT.</strong> No Free picks have been graded yet. Once grading begins, this page will list the running win-loss record and every graded Free pick, wins and losses alike.</div>';
  }

  const wl = wins + '-' + losses + (pushes ? '-' + pushes : '');
  const pct = showPct ? (Number(rec.hitRate) * 100).toFixed(1) + '%' : 'After ' + minFor + ' decided';
  const pctNote = showPct
    ? 'Wins \u00f7 decided picks (' + decided + ' decided)'
    : decided + ' of ' + minFor + ' decided picks so far';

  let html = '<div class="seo-stats" id="record-state" data-state="' + (showPct ? 'hit-rate' : 'small-sample') + '">' +
    '<div class="seo-stat"><div class="seo-stat-lbl">Free picks record</div><div class="seo-stat-val">' + e(wl) + '</div><div class="seo-stat-note">Wins-Losses' + (pushes ? '-Pushes' : '') + (voids ? ' \u00b7 ' + voids + ' void' : '') + '</div></div>' +
    '<div class="seo-stat"><div class="seo-stat-lbl">Graded picks</div><div class="seo-stat-val">' + e(totalGraded) + '</div><div class="seo-stat-note">Wins, losses and pushes</div></div>' +
    '<div class="seo-stat"><div class="seo-stat-lbl">Hit rate</div><div class="seo-stat-val"' + (showPct ? '' : ' style="font-size:16px;font-family:var(--font-sans);padding-top:8px"') + '>' + e(pct) + '</div><div class="seo-stat-note">' + e(pctNote) + '</div></div>' +
    '</div>';

  if (!showPct) {
    html += '<p style="font-size:14px">The hit-rate percentage appears once at least ' + minFor + ' Free picks have been decided, so a small early sample can\u2019t be misread.</p>';
  }

  html += '<h3 style="margin-top:18px">Recent graded Free picks</h3>';
  if (settledRows.length) {
    html += '<div class="seo-table-wrap"><table class="seo-table"><caption>Recent graded Free NBA picks, wins and losses</caption>' +
      '<thead><tr><th scope="col">Date</th><th scope="col">Pick</th><th scope="col">Line</th><th scope="col">Actual</th><th scope="col">Result</th></tr></thead><tbody>' +
      settledRows.map((p) => {
        const actual = num(p.actual) != null ? num(p.actual) : '\u2014';
        return '<tr><td class="mono">' + e(p.date || '') + '</td><td>' + e(p.player) + '</td><td class="mono">' + e(pickLine(p)) + '</td><td class="mono">' + e(actual) + '</td><td>' + resultBadge(p.result) + '</td></tr>';
      }).join('') +
      '</tbody></table></div>' +
      '<p style="font-size:13px;margin-top:10px">Showing the ' + settledRows.length + ' most recent graded Free picks across all dates, newest first.</p>';
  } else if (Array.isArray(rec.latestPicks) && rec.latestPicks.length) {
    html += '<ul class="seo-picks seo-card">' + rec.latestPicks.map(normalizePick).map((p) =>
      '<li><span><span class="seo-pick-player">' + e(p.player) + '</span><span class="seo-pick-detail">' + e(pickLine(p)) + '</span></span>' + resultBadge(p.result) + '</li>').join('') + '</ul>';
  } else {
    html += '<p style="font-size:14px">The graded pick list is temporarily unavailable. The record above is current.</p>';
  }
  return html;
}

export function renderResultsPage({ record = null, recentRows = [] } = {}) {
  const path = '/results';
  const title = 'Verified NBA Player Prop Results & Track Record | Lyrid';
  const description = 'Lyrid\u2019s verified NBA player prop track record: the running win-loss record of daily Free picks, graded from final box scores, with wins and losses shown.';
  const structured = {
    '@context': 'https://schema.org',
    '@graph': [
      webPageLd({ path, title, description }),
      breadcrumbLd(path, 'Verified results'),
    ],
  };

  const body =
    '<p class="seo-eyebrow">Verified results</p>\n' +
    '<h1>Verified NBA Player Prop Results &amp; Track Record</h1>\n' +
    '<p class="seo-lede">This is Lyrid\u2019s public, verified record of its daily Free NBA player prop picks. Each day\u2019s Free preview is saved at a noon CT snapshot, graded automatically from official box scores, and listed here with wins and losses together. Nothing is removed after the fact.</p>\n' +
    '<section aria-labelledby="rec-h" style="margin-top:8px">\n<h2 id="rec-h">Free NBA picks record</h2>\n' +
    renderResultsRecord({ record, recentRows }) +
    '\n</section>\n' +
    '<section aria-labelledby="verify-h">\n<h2 id="verify-h">How results are verified</h2>\n' +
    '<ol class="seo-steps">' +
    '<li><h3>Saved at noon CT</h3><p>The daily Free preview (the top Free NBA picks) is saved once at the noon Central snapshot, including the player, market, side and line shown at that time.</p></li>' +
    '<li><h3>Graded from final box scores</h3><p>At 5:00 AM CT the next morning, an automated job grades each saved pick against official box-score stats, using the saved line and side. A pick that lands exactly on the line is a push; a player who did not play is a void.</p></li>' +
    '<li><h3>Wins and losses both count</h3><p>Every graded Free pick is added to the record. Losses are shown alongside wins, and voids are excluded from the win-loss totals.</p></li>' +
    '<li><h3>Hit rate only with a real sample</h3><p>A hit-rate percentage is displayed only after at least ' + HIT_RATE_MIN_DECIDED + ' decided picks (wins plus losses), so early results are not overstated.</p></li>' +
    '</ol>\n</section>\n' +
    '<section aria-labelledby="read-h">\n<h2 id="read-h">Reading the record</h2>\n' +
    '<p>The record covers the Free preview picks only, not every call on the full board. Past results describe what happened; they do not predict future outcomes. Use Lyrid\u2019s <a href="/nba-player-props">NBA player props</a> overview to learn what the platform tracks, or open the <a href="/">Lyrid app</a> for today\u2019s slate.</p>\n' +
    '</section>\n' +
    '<section aria-labelledby="more-h">\n<h2 id="more-h">Keep exploring</h2>\n' +
    '<div class="seo-links"><a href="/nba-player-props">NBA player props today</a><a href="/">Open the Lyrid app</a><a href="https://x.com/LyridAnalytics" rel="noopener">Daily results on X</a></div>\n' +
    '</section>\n';

  return layout({ path, title, description, current: 'results', breadcrumb: 'Verified results', body, structured });
}

export default {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  renderResultsRecord,
  renderTodayFreePicks,
  chicagoDate,
  escapeHtml,
};
