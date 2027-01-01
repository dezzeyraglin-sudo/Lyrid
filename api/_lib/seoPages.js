// api/_lib/seoPages.js
//
// Server-rendered, crawlable SEO landing pages for lyrid.app (Phase 2):
//   /nba-player-props  -> renderNbaPlayerPropsPage()
//   /results           -> renderResultsPage()
//   /nba-player-props/today -> renderDailySlatePage() (Phase 3)
//   /mlb-player-props, /wnba-player-props -> renderSeasonalSportPage() (Phase 4)
//
// Both are pure HTML strings (no client JS required), styled with the Lyrid
// design tokens (/lyrid-tokens.css) so they match the app. Copy sells results,
// transparency and workflow only; no methodology, no outcome promises.

import { MARKET_LABEL, HIT_RATE_MIN_DECIDED } from './freeSampleLog.js';

export const SITE = 'https://lyrid.app';
export const RESPONSIBLE = '21+ | Bet responsibly.';
// Browser / social-crawler cache: always revalidate so dated titles and OG tags
// cannot stick around for days. Vercel CDN TTLs live on the targeted headers.
export const CACHE_CONTROL = 'public, max-age=0, must-revalidate';
export const CDN_CACHE_CONTROL = 'public, s-maxage=60, stale-while-revalidate=60';
export const DAILY_CDN_CACHE_CONTROL = 'public, s-maxage=30, stale-while-revalidate=30';

export function seoCacheHeaders(page) {
  const cdn = page === 'nba-player-props-today' ? DAILY_CDN_CACHE_CONTROL : CDN_CACHE_CONTROL;
  return {
    'Cache-Control': CACHE_CONTROL,
    'CDN-Cache-Control': cdn,
    'Vercel-CDN-Cache-Control': cdn,
  };
}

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
'ul.seo-slate{list-style:none;margin:0;padding:0}',
'ul.seo-slate li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-top:0.5px solid var(--border-hairline)}',
'ul.seo-slate li:first-child{border-top:none;padding-top:2px}',
'.seo-game-match{font-weight:500;color:var(--text-primary)}',
'.seo-game-venue{display:block;font-size:13px;color:var(--text-muted);margin-top:2px}',
'.seo-game-when{font-family:var(--font-mono);font-size:13px;color:var(--text-secondary);text-align:right;white-space:nowrap}',
'.seo-strip{display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap}',
'.seo-strip p{margin:0}',
'.seo-strip-record{font-family:var(--font-mono);font-size:22px;color:var(--text-primary)}',
'@media (max-width:640px){',
'  .seo-header{padding:12px 16px;gap:10px;flex-wrap:wrap}',
  '.seo-nav{gap:10px 12px;flex-wrap:wrap;justify-content:flex-end}',
  '.seo-nav a{font-size:13px;white-space:nowrap}',
  '.seo-nav a.seo-nav-cta{padding:6px 10px}',
'  .seo-tagline{display:none}',
'  main.seo-main{padding:24px 16px 36px}',
'  h1{font-size:30px}',
'  h2{font-size:21px}',
'  .seo-lede{font-size:16px}',
'  .seo-grid{grid-template-columns:1fr}',
'  .seo-stats{grid-template-columns:1fr 1fr}',
'  .seo-stats .seo-stat:last-child{grid-column:1 / -1}',
'}',
].join('\n');

function layout({ path, title, description, ogTitle, ogDescription, current, breadcrumb, crumbs, body, structured }) {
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
    '    <a href="/nba-player-props/today"' + (current === 'today' ? ' aria-current="page"' : '') + '>Today\u2019s slate</a>\n' +
    '    <a href="/results"' + (current === 'results' ? ' aria-current="page"' : '') + '>Results</a>\n' +
    '    <a href="/" class="seo-nav-cta">Open the app</a>\n' +
    '  </nav>\n' +
    '</header>\n' +
    '<main class="seo-main">\n' +
    '<nav class="seo-crumbs" aria-label="Breadcrumb">' + (Array.isArray(crumbs) && crumbs.length
      ? crumbs.map((c, i) => (i ? ' <span aria-hidden="true">/</span> ' : '') + (c.href ? '<a href="' + c.href + '">' + e(c.name) + '</a>' : '<span>' + e(c.name) + '</span>')).join('')
      : '<a href="/">Lyrid</a> <span aria-hidden="true">/</span> <span>' + e(breadcrumb) + '</span>') + '</nav>\n' +
    body +
    '</main>\n' +
    '<footer class="seo-footer" role="contentinfo">\n' +
    '  <div class="seo-footer-inner">\n' +
    '    <nav aria-label="Footer"><a href="/">Lyrid app</a><a href="/nba-player-props">NBA player props</a><a href="/nba-player-props/today">Today\u2019s NBA slate</a><a href="/results">Verified results</a><a href="/mlb-player-props">MLB player props</a><a href="/wnba-player-props">WNBA player props</a><a href="https://x.com/LyridAnalytics" rel="noopener">@LyridAnalytics on X</a><a href="mailto:LyridAnalytics@outlook.com?subject=Lyrid%20Support">Contact us</a></nav>\n' +
    '    <p class="seo-legal" style="margin:0">' + RESPONSIBLE + ' Lyrid provides analytics for informational purposes only.</p>\n' +
    '  </div>\n' +
    '</footer>\n' +
    '<script src="/lyrid-analytics.js" defer></script>\n' +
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
      { ...webPageLd({ path, title, description }), dateModified: today },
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
    '<div class="seo-actions"><a class="seo-btn seo-btn-primary" href="/">See today\u2019s NBA board in the app</a><a class="seo-btn seo-btn-secondary" href="/nba-player-props/today">Today\u2019s NBA slate &amp; Free picks</a><a class="seo-btn seo-btn-secondary" href="/results">View verified results</a></div>\n' +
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
    '<li><h3>Automated grading at 2:00 AM CT</h3><p>The next morning, saved Free picks are graded automatically as wins, losses, pushes or voids, and the results are added to the public record.</p></li>' +
    '<li><h3>Transparent track record</h3><p>Wins and losses are both listed on the <a href="/results">results page</a>. A hit rate is only shown once at least ' + HIT_RATE_MIN_DECIDED + ' picks have been decided.</p></li>' +
    '</ol>\n</section>\n' +
    '<section class="seo-faq" aria-labelledby="faq-h">\n<h2 id="faq-h">NBA player props FAQ</h2>\n' +
    NBA_FAQ.map((f) => '<details open><summary>' + escapeHtml(f.q) + '</summary><p>' + escapeHtml(f.a) + '</p></details>').join('\n') +
    '\n</section>\n' +
    '<section aria-labelledby="more-h">\n<h2 id="more-h">Keep exploring</h2>\n' +
    '<div class="seo-links"><a href="/nba-player-props/today">Today\u2019s NBA slate</a><a href="/">Open the Lyrid app</a><a href="/results">Verified NBA prop results</a><a href="/mlb-player-props">MLB player props</a><a href="/wnba-player-props">WNBA player props</a><a href="https://x.com/LyridAnalytics" rel="noopener">Daily picks on X</a></div>\n' +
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
    return '<div class="seo-state" id="record-state" data-state="empty"><strong>Tracking live \u2014 first daily noon CT snapshot grades at 2:00 AM CT.</strong> No Free picks have been graded yet. Once grading begins, this page will list the running win-loss record and every graded Free pick, wins and losses alike.</div>';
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

export function renderResultsPage({ record = null, recentRows = [], today = chicagoDate() } = {}) {
  const path = '/results';
  const title = 'Verified NBA Player Prop Results & Track Record | Lyrid';
  const description = 'Lyrid\u2019s verified NBA player prop track record: the running win-loss record of daily Free picks, graded from final box scores, with wins and losses shown.';
  const structured = {
    '@context': 'https://schema.org',
    '@graph': [
      { ...webPageLd({ path, title, description }), dateModified: today },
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
    '<li><h3>Graded from final box scores</h3><p>At 2:00 AM CT the next morning, an automated job grades each saved pick against official box-score stats, using the saved line and side. A pick that lands exactly on the line is a push; a player who did not play is a void.</p></li>' +
    '<li><h3>Wins and losses both count</h3><p>Every graded Free pick is added to the record. Losses are shown alongside wins, and voids are excluded from the win-loss totals.</p></li>' +
    '<li><h3>Hit rate only with a real sample</h3><p>A hit-rate percentage is displayed only after at least ' + HIT_RATE_MIN_DECIDED + ' decided picks (wins plus losses), so early results are not overstated.</p></li>' +
    '</ol>\n</section>\n' +
    '<section aria-labelledby="read-h">\n<h2 id="read-h">Reading the record</h2>\n' +
    '<p>The record covers the Free preview picks only, not every call on the full board. Past results describe what happened; they do not predict future outcomes. Use Lyrid\u2019s <a href="/nba-player-props">NBA player props</a> overview to learn what the platform tracks, or open the <a href="/">Lyrid app</a> for today\u2019s slate.</p>\n' +
    '</section>\n' +
    '<section aria-labelledby="more-h">\n<h2 id="more-h">Keep exploring</h2>\n' +
    '<div class="seo-links"><a href="/nba-player-props">NBA player props today</a><a href="/nba-player-props/today">Today\u2019s NBA slate</a><a href="/">Open the Lyrid app</a><a href="/mlb-player-props">MLB player props</a><a href="/wnba-player-props">WNBA player props</a><a href="https://x.com/LyridAnalytics" rel="noopener">Daily results on X</a></div>\n' +
    '</section>\n';

  return layout({ path, title, description, current: 'results', breadcrumb: 'Verified results', body, structured });
}


// ---------------------------------------------------------------- /nba-player-props/today (Phase 3)

export const DAILY_PATH = '/nba-player-props/today';

export function formatMonthDayYear(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return String(ymd || '');
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export function chicagoHour(now = new Date()) {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hourCycle: 'h23' })
    .formatToParts(now).find((x) => x.type === 'hour');
  return h ? Number(h.value) % 24 : 0;
}

export function formatTipoffCT(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 'Time TBD';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).format(new Date(t)) + ' CT';
}

function gameState(g) {
  const name = String(g.statusName || '').toUpperCase();
  if (/POSTPONED/.test(name)) return 'postponed';
  if (/CANCEL/.test(name)) return 'canceled';
  if (g.state === 'in') return 'live';
  if (g.state === 'post' || g.completed) return 'final';
  return 'scheduled';
}

function teamName(t) {
  return (t && (t.name || t.abbr)) || 'TBD';
}

function matchupText(g) {
  const away = (g.away && (g.away.abbr || g.away.name)) || teamName(g.away);
  const home = (g.home && (g.home.abbr || g.home.name)) || teamName(g.home);
  return away + ' @ ' + home;
}

function gameWhen(g) {
  const st = gameState(g);
  const a = g.away && g.away.score;
  const h = g.home && g.home.score;
  const score = a != null && h != null ? ' ' + a + '\u2013' + h : '';
  if (st === 'live') return 'Live' + score + (g.statusDetail ? ' \u00b7 ' + g.statusDetail : '');
  if (st === 'final') return (g.statusDetail && /OT/i.test(g.statusDetail) ? g.statusDetail : 'Final') + score;
  if (st === 'postponed') return 'Postponed';
  if (st === 'canceled') return 'Canceled';
  return formatTipoffCT(g.start);
}

export function renderDailySlate({ games = [], slateOk = true } = {}) {
  const e = escapeHtml;
  const list = Array.isArray(games) ? games.filter((g) => g && g.home && g.away) : [];
  let state;
  let inner;
  if (list.length) {
    state = 'games';
    inner = '<ul class="seo-slate">' + list.map((g) => {
      const venue = [g.venue, [g.city, g.region].filter(Boolean).join(', ')].filter(Boolean).join(' \u00b7 ');
      return '<li><span><span class="seo-game-match">' + e(teamName(g.away)) + ' <span style="color:var(--text-muted);font-weight:400">@</span> ' + e(teamName(g.home)) + '</span>' +
        (venue ? '<span class="seo-game-venue">' + e(venue) + '</span>' : '') + '</span>' +
        '<span class="seo-game-when">' + e(gameWhen(g)) + '</span></li>';
    }).join('') + '</ul>';
  } else if (!slateOk) {
    state = 'unavailable';
    inner = '<div class="seo-state"><strong>Today\u2019s NBA schedule is temporarily unavailable on this page.</strong> Open the Lyrid app to see today\u2019s NBA games and player prop board.</div>';
  } else {
    state = 'off-day';
    inner = '<div class="seo-state"><strong>No NBA games on the schedule today \u2014 check back tomorrow.</strong> The daily Free preview and the full NBA board return with the next slate.</div>';
  }
  const meta = list.length ? list.length + (list.length === 1 ? ' game' : ' games') + ' \u00b7 times in CT' : '';
  return '<div class="seo-card" id="todays-slate" data-state="' + state + '">' +
    '<div class="seo-card-head"><span class="seo-card-title">NBA games today</span>' + (meta ? '<span class="seo-card-meta">' + e(meta) + '</span>' : '') + '</div>' +
    inner + '</div>';
}

function matchupForGame(games, gameId) {
  if (gameId == null || gameId === '') return '';
  const g = (Array.isArray(games) ? games : []).find((x) => x && x.id != null && String(x.id) === String(gameId));
  return g ? matchupText(g) : '';
}

export function renderDailyFreePicks({ today, now = new Date(), todayRows = [], todayOk = true, games = [] } = {}) {
  const e = escapeHtml;
  const rows = (Array.isArray(todayRows) ? todayRows : []).filter((r) => r && r.player).map((r) => ({
    ...normalizePick(r),
    gameId: r.game_id != null ? r.game_id : r.gameId,
    projection: num(r.projection),
  })).sort((a, b) => a.rank - b.rank);
  const beforeNoon = chicagoHour(now) < 12;
  let state;
  let inner;
  if (rows.length) {
    state = 'picks';
    inner = '<div class="seo-table-wrap"><table class="seo-table"><caption>Today\u2019s saved Free NBA preview picks</caption>' +
      '<thead><tr><th scope="col">Player</th><th scope="col">Matchup</th><th scope="col">Pick</th><th scope="col">Projection</th><th scope="col">Result</th></tr></thead><tbody>' +
      rows.map((p) => {
        const matchup = matchupForGame(games, p.gameId) || '\u2014';
        return '<tr><td>' + e(p.player) + '</td><td class="mono">' + e(matchup) + '</td><td class="mono">' + e(pickLine(p)) + '</td><td class="mono">' + e(p.projection != null ? p.projection : '\u2014') + '</td><td>' +
          (p.result ? resultBadge(p.result) : '<span class="seo-badge is-preview">Free preview</span>') + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  } else if (!todayOk) {
    state = 'unavailable';
    inner = '<div class="seo-state"><strong>Today\u2019s Free preview is in the app.</strong> Live preview data could not be loaded on this page right now. Open the Lyrid app to see today\u2019s NBA Free picks.</div>';
  } else if (beforeNoon) {
    state = 'pre-noon';
    inner = '<div class="seo-state"><strong>Today\u2019s Free preview picks are saved with the noon CT snapshot \u2014 open Lyrid for the live board.</strong> Once saved, the picks and lines shown at that time appear here and are later graded from the final box scores.</div>';
  } else {
    state = 'pending';
    inner = '<div class="seo-state"><strong>No Free preview picks are saved for today yet.</strong> If there are no NBA games today, or the noon CT snapshot has not posted yet, check back later or open the Lyrid app for the live NBA board.</div>';
  }
  return '<div class="seo-card" id="todays-free-picks" data-state="' + state + '">' +
    '<div class="seo-card-head"><span class="seo-card-title">Today\u2019s Free preview picks</span><span class="seo-card-meta">' + e(formatDateLabel(today)) + '</span></div>' +
    inner +
    '<p style="font-size:13px;margin:14px 0 0">Free picks are shown as saved at the daily noon CT snapshot. Wins and losses are both listed on the <a href="/results">verified results page</a>.</p>' +
    '</div>';
}

export function renderResultsTeaser({ record = null } = {}) {
  const e = escapeHtml;
  const rec = record || {};
  const wins = Number(rec.wins) || 0;
  const losses = Number(rec.losses) || 0;
  const pushes = Number(rec.pushes) || 0;
  const decided = rec.decided != null ? Number(rec.decided) || 0 : wins + losses;
  const totalGraded = rec.totalGraded != null ? Number(rec.totalGraded) || 0 : wins + losses + pushes;
  const minFor = Number(rec.minForHitRate) || HIT_RATE_MIN_DECIDED;
  const showPct = decided >= minFor && rec.hitRate != null && decided > 0;
  let body;
  let state;
  if ((!rec.ok || rec.available === false) && !totalGraded) state = 'unavailable';
  if (!state && !totalGraded) {
    state = 'empty';
    body = '<p><strong style="color:var(--text-primary);font-weight:500">Tracking live.</strong> The first graded Free picks will appear on the results page after the daily 2:00 AM CT grading.</p>';
  } else if (!state) {
    state = showPct ? 'hit-rate' : 'small-sample';
    const wl = wins + '-' + losses + (pushes ? '-' + pushes : '');
    body = '<p><span class="seo-strip-record">' + e(wl) + '</span> <span style="font-size:13px;color:var(--text-muted)">Free picks, wins-losses' + (pushes ? '-pushes' : '') + '</span>' +
      (showPct
        ? '<br><span style="font-size:14px">Hit rate ' + e((Number(rec.hitRate) * 100).toFixed(1)) + '% across ' + e(decided) + ' decided picks.</span>'
        : '<br><span style="font-size:14px">Hit rate shown after ' + e(minFor) + ' decided picks (' + e(decided) + ' so far).</span>') + '</p>';
  } else {
    body = '<p>The running Free-pick record is on the verified results page.</p>';
  }
  return '<div class="seo-card seo-strip" id="results-teaser" data-state="' + state + '">' +
    '<div><div class="seo-card-title" style="margin-bottom:6px">Verified Free-pick record</div>' + body + '</div>' +
    '<a class="seo-btn seo-btn-secondary" href="/results">See verified results</a></div>';
}

function sportsEventLd(g, path) {
  const st = gameState(g);
  const status = st === 'postponed' ? 'https://schema.org/EventPostponed'
    : st === 'canceled' ? 'https://schema.org/EventCancelled'
    : 'https://schema.org/EventScheduled';
  const ev = {
    '@type': 'SportsEvent',
    name: teamName(g.away) + ' at ' + teamName(g.home),
    sport: 'Basketball',
    eventStatus: status,
    eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    url: SITE + path,
    awayTeam: { '@type': 'SportsTeam', name: teamName(g.away) },
    homeTeam: { '@type': 'SportsTeam', name: teamName(g.home) },
    competitor: [
      { '@type': 'SportsTeam', name: teamName(g.away) },
      { '@type': 'SportsTeam', name: teamName(g.home) },
    ],
  };
  const t = Date.parse(g.start || '');
  if (Number.isFinite(t)) ev.startDate = new Date(t).toISOString();
  if (g.venue || g.city) {
    ev.location = { '@type': 'Place', name: g.venue || g.city };
    if (g.city || g.region) {
      ev.location.address = { '@type': 'PostalAddress' };
      if (g.city) ev.location.address.addressLocality = g.city;
      if (g.region) ev.location.address.addressRegion = g.region;
    }
  }
  return ev;
}

export function renderDailySlatePage({
  today = chicagoDate(), now = new Date(), games = [], slateOk = true,
  todayRows = [], todayOk = true, record = null,
} = {}) {
  const path = DAILY_PATH;
  const label = formatMonthDayYear(today);
  const title = 'NBA Player Props Today (' + label + ') \u2014 Live Slate & Free Picks | Lyrid';
  const description = 'NBA player props today, ' + label + ': tonight\u2019s NBA slate with tipoff times in CT, Lyrid\u2019s daily Free preview picks, and verified results.';
  const list = Array.isArray(games) ? games.filter((g) => g && g.home && g.away) : [];

  const structured = {
    '@context': 'https://schema.org',
    '@graph': [
      { ...webPageLd({ path, title, description }), dateModified: today },
      {
        '@type': 'BreadcrumbList',
        '@id': SITE + path + '#breadcrumb',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: SITE + '/' },
          { '@type': 'ListItem', position: 2, name: 'NBA Player Props', item: SITE + '/nba-player-props' },
          { '@type': 'ListItem', position: 3, name: 'Today\u2019s Slate', item: SITE + path },
        ],
      },
      ...list.map((g) => sportsEventLd(g, path)),
    ],
  };

  const body =
    '<p class="seo-eyebrow">Daily NBA slate \u00b7 ' + escapeHtml(label) + '</p>\n' +
    '<h1>NBA Player Props Today \u2014 ' + escapeHtml(label) + '</h1>\n' +
    '<p class="seo-lede">Today\u2019s NBA games, Lyrid\u2019s daily Free preview picks, and the verified Free-pick record, all in one place. This page updates through the day as games start, finish and picks are graded. Open the Lyrid app for the full NBA player prop board.</p>\n' +
    '<div class="seo-actions"><a class="seo-btn seo-btn-primary" href="/">See today\u2019s NBA board in the app</a><a class="seo-btn seo-btn-secondary" href="/nba-player-props">NBA player props overview</a><a class="seo-btn seo-btn-secondary" href="/results">Verified results</a></div>\n' +
    '<section aria-labelledby="slate-h">\n<h2 id="slate-h">Today\u2019s NBA slate</h2>\n' +
    renderDailySlate({ games: list, slateOk }) +
    '\n</section>\n' +
    '<section aria-labelledby="free-h">\n<h2 id="free-h">Today\u2019s Free preview picks</h2>\n' +
    renderDailyFreePicks({ today, now, todayRows, todayOk, games: list }) +
    '\n</section>\n' +
    '<section aria-labelledby="rec-h">\n<h2 id="rec-h">Recent verified results</h2>\n' +
    renderResultsTeaser({ record }) +
    '\n</section>\n' +
    '<section aria-labelledby="daily-h">\n<h2 id="daily-h">How this daily page works</h2>\n' +
    '<p>The schedule lists every NBA game on today\u2019s slate in Central time. Each day at noon CT, Lyrid saves its Free preview picks and the lines shown at that moment. The next morning at 2:00 AM CT, those picks are graded automatically from official box scores, and wins and losses are both added to the public <a href="/results">results page</a>. Past results describe what happened; they do not predict future outcomes.</p>\n' +
    '</section>\n' +
    '<section aria-labelledby="more-h">\n<h2 id="more-h">Keep exploring</h2>\n' +
    '<div class="seo-links"><a href="/">Open the Lyrid app</a><a href="/nba-player-props">NBA player props</a><a href="/results">Verified NBA prop results</a><a href="/mlb-player-props">MLB player props</a><a href="/wnba-player-props">WNBA player props</a><a href="https://x.com/LyridAnalytics" rel="noopener">Daily picks on X</a></div>\n' +
    '</section>\n';

  return layout({
    path, title, description,
    ogTitle: 'NBA Player Props Today (' + label + ') \u2014 Live Slate & Free Picks',
    current: 'today',
    crumbs: [{ name: 'Lyrid', href: '/' }, { name: 'NBA player props', href: '/nba-player-props' }, { name: 'Today\u2019s slate' }],
    body, structured,
  });
}

// ---------------------------------------------------------------- seasonal sport pages (Phase 4)
// /mlb-player-props and /wnba-player-props.
// Historical figures are the graded records from the combined-snapshot analysis
// (segment_summary.csv, 2026-12-17). Sample sizes (graded picks) are always shown.

export const SEASONAL_SPORTS = {
  mlb: {
    key: 'mlb',
    path: '/mlb-player-props',
    sport: 'MLB',
    name: 'MLB player props',
    title: 'MLB Player Props: Hits Projections & Graded Record | Lyrid',
    description: 'MLB player prop projections with a graded 2026 track record: Hits 0.5 went 253-167 across 420 graded picks. Returning for the upcoming MLB season.',
    ogTitle: 'MLB Player Props \u2014 Hits Projections & Graded Record | Lyrid',
    h1: 'MLB Player Props: Hits Projections &amp; Graded Record',
    eyebrow: 'MLB player prop analytics',
    seasonPhrase: 'the upcoming MLB season',
    lede: 'Lyrid is a player prop analytics platform that covers MLB alongside NBA and WNBA. For MLB, Lyrid publishes projections and clear calls on hitter props, led by the Hits 0.5 market, and keeps a graded record of how those picks finished.',
    status: 'MLB is in its off-season right now. Lyrid\u2019s MLB player prop coverage returns for the upcoming MLB season.',
    history: [
      { label: 'Hits 0.5 props', record: '253-167', n: 420, pct: '60.2%', note: 'Wins-losses across 420 graded Hits 0.5 picks' },
      { label: 'GOLD-tier Hits 0.5', record: '55-24', n: 79, pct: '69.6%', note: 'Wins-losses across 79 graded GOLD-tier Hits 0.5 picks' },
    ],
    historyText: [
      'In the combined 2026 snapshot analysis, Lyrid\u2019s MLB Hits 0.5 hitter picks finished 253-167 across 420 graded picks, a 60.2% hit rate.',
      'Within that group, picks in the GOLD tier finished 55-24 across 79 graded picks, a 69.6% hit rate. The GOLD-tier picks are a subset of the 420 Hits 0.5 picks above, not extra picks.',
    ],
    features: [
      ['Hits 0.5 props', 'The core MLB hitter market on Lyrid: whether a batter records at least one hit in the game.'],
      ['MLB hits prop analytics', 'Hitter projections for the day\u2019s MLB slate, shown with the line and a clear call for each prop.'],
      ['Graded pick history', 'MLB picks are graded from official final box scores, and wins and losses are both kept in the record.'],
      ['Tier labels', 'Picks carry a tier label, so you can see which calls Lyrid rated most strongly and check how each tier graded.'],
    ],
    faq: [
      {
        q: 'What are MLB player props?',
        a: 'MLB player props are markets on an individual player\u2019s stat line in a game, such as whether a hitter records at least one hit. Lyrid publishes MLB hitter prop projections and calls, with Hits 0.5 as its core MLB market.',
      },
      {
        q: 'What is Lyrid\u2019s record on MLB Hits 0.5 props?',
        a: 'In the combined 2026 snapshot analysis, Lyrid\u2019s Hits 0.5 picks went 253-167 across 420 graded picks (60.2%). GOLD-tier Hits 0.5 picks went 55-24 across 79 graded picks (69.6%). Past results do not predict future outcomes.',
      },
      {
        q: 'Are MLB player props available on Lyrid right now?',
        a: 'MLB is in its off-season, and Lyrid\u2019s MLB player prop coverage returns for the upcoming MLB season. In the meantime, NBA player props run daily at lyrid.app/nba-player-props/today.',
      },
      {
        q: 'How are Lyrid\u2019s MLB picks graded?',
        a: 'Picks are graded against official final box-score stats using the side and line that were recorded. Wins and losses are both counted, so the record reflects every graded pick.',
      },
      {
        q: 'Will Lyrid show free MLB picks and results in-season?',
        a: 'Once MLB Free preview picks are saved and graded during the season, they will appear on this page automatically, with wins and losses listed together.',
      },
    ],
  },
  wnba: {
    key: 'wnba',
    path: '/wnba-player-props',
    sport: 'WNBA',
    name: 'WNBA player props',
    title: 'WNBA Player Props: Projections & Assists Record | Lyrid',
    description: 'WNBA player prop projections with a graded 2026 record: actionable picks went 371-277 across 648 graded picks, and assists Under picks went 67-30 of 97.',
    ogTitle: 'WNBA Player Props \u2014 Projections & Graded Record | Lyrid',
    h1: 'WNBA Player Props: Projections &amp; Graded Record',
    eyebrow: 'WNBA player prop analytics',
    seasonPhrase: 'the upcoming WNBA season',
    lede: 'Lyrid is a player prop analytics platform that covers WNBA alongside NBA and MLB. For WNBA, Lyrid publishes projections and clear calls on player props such as points, rebounds, assists and combos, and keeps a graded record of how those picks finished.',
    status: 'WNBA is in its off-season right now. Lyrid\u2019s WNBA player prop coverage returns for the upcoming WNBA season.',
    history: [
      { label: 'Actionable WNBA picks', record: '371-277', n: 648, pct: '57.3%', note: 'Wins-losses across 648 graded actionable picks' },
      { label: 'Assists Under picks', record: '67-30', n: 97, pct: '69.1%', note: 'Wins-losses across 97 graded actionable assists Under picks' },
    ],
    historyText: [
      'In the combined 2026 snapshot analysis, Lyrid\u2019s actionable WNBA picks (calls that were not marked Pass) finished 371-277 across 648 graded picks, a 57.3% hit rate.',
      'Within the actionable picks, assists Under picks finished 67-30 across 97 graded picks, a 69.1% hit rate.',
    ],
    features: [
      ['Points, rebounds and assists', 'Projections and calls for the core WNBA player prop markets across the slate.'],
      ['WNBA assists props', 'Assists props are tracked on their own, so you can see how assists calls, including Under calls, have graded.'],
      ['Combo props', 'Combination markets such as points + rebounds + assists are covered alongside the single-stat markets.'],
      ['Graded pick history', 'WNBA picks are graded from official final box scores, and wins and losses are both kept in the record.'],
    ],
    faq: [
      {
        q: 'What are WNBA player props?',
        a: 'WNBA player props are markets on an individual player\u2019s stat line, such as points, rebounds, assists, or combinations like points + rebounds + assists. Lyrid publishes WNBA player prop projections and calls for each slate.',
      },
      {
        q: 'What is Lyrid\u2019s record on WNBA player props?',
        a: 'In the combined 2026 snapshot analysis, Lyrid\u2019s actionable WNBA picks went 371-277 across 648 graded picks (57.3%). Actionable assists Under picks went 67-30 across 97 graded picks (69.1%). Past results do not predict future outcomes.',
      },
      {
        q: 'Are WNBA player props available on Lyrid right now?',
        a: 'WNBA is in its off-season, and Lyrid\u2019s WNBA player prop coverage returns for the upcoming WNBA season. In the meantime, NBA player props run daily at lyrid.app/nba-player-props/today.',
      },
      {
        q: 'How are Lyrid\u2019s WNBA picks graded?',
        a: 'Picks are graded against official final box-score stats using the side and line that were recorded. Wins and losses are both counted, so the record reflects every graded pick.',
      },
      {
        q: 'Will Lyrid show free WNBA picks and results in-season?',
        a: 'Once WNBA Free preview picks are saved and graded during the season, they will appear on this page automatically, with wins and losses listed together.',
      },
    ],
  },
};

const SEASONAL_MARKET_LABEL = {
  hits: 'Hits', h: 'Hits',
  points: 'PTS', rebounds: 'REB', assists: 'AST', threes: '3PT', pra: 'PRA',
  pts_rebs: 'P+R', pts_asts: 'P+A', rebs_asts: 'R+A',
  runs: 'Runs', rbis: 'RBI', total_bases: 'TB', strikeouts: 'K',
};

function seasonalPickLine(p) {
  const k = String(p.market || '').toLowerCase();
  const mk = SEASONAL_MARKET_LABEL[k] || marketLabel(p.market);
  return [sideLabel(p.side), num(p.line), mk].filter(Boolean).join(' ');
}

function seasonalPickList(rows, badge) {
  const e = escapeHtml;
  return '<ul class="seo-picks">' + rows.map(normalizePick).sort((a, b) => a.rank - b.rank).map((p) =>
    '<li><span><span class="seo-pick-player">' + e(p.player) + '</span><span class="seo-pick-detail">' + e(seasonalPickLine(p)) + '</span></span>' +
    (p.result ? resultBadge(p.result) : badge) + '</li>').join('') + '</ul>';
}

export function renderSeasonalFreeSection(sportKey, {
  today = chicagoDate(), todayRows = [], todayOk = true, record = null, recentRows = [], recentOk = true,
} = {}) {
  const cfg = SEASONAL_SPORTS[sportKey];
  const S = cfg.sport;
  const e = escapeHtml;
  const rows = (Array.isArray(todayRows) ? todayRows : []).filter((r) => r && r.player);
  const rec = record || {};
  const wins = Number(rec.wins) || 0;
  const losses = Number(rec.losses) || 0;
  const pushes = Number(rec.pushes) || 0;
  const voids = Number(rec.voids) || 0;
  const decided = rec.decided != null ? Number(rec.decided) || 0 : wins + losses;
  const totalGraded = rec.totalGraded != null ? Number(rec.totalGraded) || 0 : wins + losses + pushes;
  const minFor = Number(rec.minForHitRate) || HIT_RATE_MIN_DECIDED;
  const settled = (Array.isArray(recentRows) ? recentRows : []).filter((r) => r && SETTLED.includes(String(r.result || '').toLowerCase()));
  const latest = Array.isArray(rec.latestPicks) ? rec.latestPicks.filter((r) => r && SETTLED.includes(String(r.result || '').toLowerCase())) : [];
  const hasGraded = totalGraded > 0 || settled.length > 0 || latest.length > 0;
  const hasAny = rows.length > 0 || hasGraded;
  const readsOk = todayOk && recentOk;

  let html = '';
  if (!hasAny) {
    const state = readsOk ? 'offseason' : 'unavailable';
    const msg = readsOk
      ? '<strong>No ' + S + ' Free preview picks have been logged yet.</strong> When ' + S + ' Free preview picks start being saved and graded for ' + cfg.seasonPhrase + ', today\u2019s picks and the graded Free-pick record will appear here automatically, with wins and losses listed together.'
      : '<strong>' + S + ' Free preview data is not available on this page right now.</strong> Once ' + S + ' Free preview picks are saved and graded for ' + cfg.seasonPhrase + ', they will be listed here.';
    html += '<div class="seo-state" id="seasonal-free" data-state="' + state + '">' + msg + '</div>';
    return html;
  }

  html += '<div class="seo-card" id="seasonal-free" data-state="live">';
  html += '<div class="seo-card-head"><span class="seo-card-title">Today\u2019s Free ' + S + ' preview</span><span class="seo-card-meta">' + e(formatDateLabel(today)) + '</span></div>';
  if (rows.length) {
    html += seasonalPickList(rows, '<span class="seo-badge is-preview">Free preview</span>');
  } else {
    html += '<div class="seo-state">' + (todayOk
      ? 'No ' + S + ' Free preview picks are saved for today yet.'
      : 'Today\u2019s ' + S + ' Free preview could not be loaded on this page right now.') + '</div>';
  }
  html += '</div>';

  if (hasGraded) {
    const showPct = decided >= minFor && rec.hitRate != null && decided > 0;
    const wl = wins + '-' + losses + (pushes ? '-' + pushes : '');
    const pct = showPct ? (Number(rec.hitRate) * 100).toFixed(1) + '%' : 'After ' + minFor + ' decided';
    const pctNote = showPct ? 'Wins \u00f7 decided picks (' + decided + ' decided)' : decided + ' of ' + minFor + ' decided picks so far';
    html += '<div class="seo-stats" id="seasonal-record" data-state="' + (showPct ? 'hit-rate' : 'small-sample') + '" style="margin-top:14px">' +
      '<div class="seo-stat"><div class="seo-stat-lbl">Free ' + S + ' picks record</div><div class="seo-stat-val">' + e(wl) + '</div><div class="seo-stat-note">Wins-Losses' + (pushes ? '-Pushes' : '') + (voids ? ' \u00b7 ' + voids + ' void' : '') + '</div></div>' +
      '<div class="seo-stat"><div class="seo-stat-lbl">Graded picks</div><div class="seo-stat-val">' + e(totalGraded) + '</div><div class="seo-stat-note">Wins, losses and pushes</div></div>' +
      '<div class="seo-stat"><div class="seo-stat-lbl">Hit rate</div><div class="seo-stat-val"' + (showPct ? '' : ' style="font-size:16px;font-family:var(--font-sans);padding-top:8px"') + '>' + e(pct) + '</div><div class="seo-stat-note">' + e(pctNote) + '</div></div>' +
      '</div>';
    const list = settled.length ? settled : latest;
    if (list.length) {
      html += '<h3 style="margin-top:18px">Recent graded Free ' + S + ' picks</h3>' +
        '<div class="seo-table-wrap"><table class="seo-table"><caption>Recent graded Free ' + S + ' picks, wins and losses</caption>' +
        '<thead><tr><th scope="col">Date</th><th scope="col">Pick</th><th scope="col">Line</th><th scope="col">Actual</th><th scope="col">Result</th></tr></thead><tbody>' +
        list.map(normalizePick).map((p) => '<tr><td class="mono">' + e(p.date || '') + '</td><td>' + e(p.player) + '</td><td class="mono">' + e(seasonalPickLine(p)) + '</td><td class="mono">' + e(num(p.actual) != null ? num(p.actual) : '\u2014') + '</td><td>' + resultBadge(p.result) + '</td></tr>').join('') +
        '</tbody></table></div>';
    }
  }
  return html;
}

export function renderSeasonalSportPage(sportKey, opts = {}) {
  const cfg = SEASONAL_SPORTS[sportKey];
  if (!cfg) throw new Error('unknown seasonal sport: ' + sportKey);
  const path = cfg.path;
  const { title, description } = cfg;
  const e = escapeHtml;
  const structured = {
    '@context': 'https://schema.org',
    '@graph': [
      webPageLd({ path, title, description }),
      breadcrumbLd(path, cfg.name),
      {
        '@type': 'FAQPage',
        '@id': SITE + path + '#faq',
        mainEntity: cfg.faq.map((f) => ({
          '@type': 'Question',
          name: f.q,
          acceptedAnswer: { '@type': 'Answer', text: f.a },
        })),
      },
    ],
  };

  const other = sportKey === 'mlb' ? SEASONAL_SPORTS.wnba : SEASONAL_SPORTS.mlb;

  const body =
    '<p class="seo-eyebrow">' + cfg.eyebrow + '</p>\n' +
    '<h1>' + cfg.h1 + '</h1>\n' +
    '<p class="seo-lede">' + e(cfg.lede) + '</p>\n' +
    '<div class="seo-state" id="season-status" data-state="offseason"><strong>' + cfg.sport + ' season status: off-season.</strong> ' + e(cfg.status) +
    ' NBA player props are running daily right now: see <a href="/nba-player-props/today">today\u2019s NBA slate</a> and the <a href="/nba-player-props">NBA player props</a> overview.</div>\n' +
    '<div class="seo-actions" style="margin-top:16px"><a class="seo-btn seo-btn-primary" href="/nba-player-props/today">See today\u2019s NBA props</a><a class="seo-btn seo-btn-secondary" href="/">Open the Lyrid app</a></div>\n' +
    '<section aria-labelledby="hist-h">\n<h2 id="hist-h">' + cfg.sport + ' graded record from the 2026 season</h2>\n' +
    '<div class="seo-grid" id="historical-record">' + cfg.history.map((h) =>
      '<div class="seo-stat"><div class="seo-stat-lbl">' + e(h.label) + '</div><div class="seo-stat-val">' + e(h.record) + ' <span style="font-size:16px;color:var(--text-secondary)">(' + e(h.pct) + ')</span></div><div class="seo-stat-note">' + e(h.note) + '</div></div>').join('') + '</div>\n' +
    cfg.historyText.map((t) => '<p>' + e(t) + '</p>').join('\n') +
    '\n<p style="font-size:14px">Records are wins-losses from graded picks in Lyrid\u2019s combined 2026 data snapshots (through Dec 17, 2026). Past results describe what happened; they do not predict future outcomes.</p>\n' +
    '</section>\n' +
    '<section aria-labelledby="tracks-h">\n<h2 id="tracks-h">What Lyrid tracks for ' + cfg.name + '</h2>\n' +
    '<div class="seo-grid">' + cfg.features.map(([h, p]) => '<div class="seo-feature"><h3>' + e(h) + '</h3><p>' + e(p) + '</p></div>').join('') + '</div>\n' +
    '</section>\n' +
    '<section aria-labelledby="free-h">\n<h2 id="free-h">Free ' + cfg.sport + ' preview picks &amp; results</h2>\n' +
    renderSeasonalFreeSection(sportKey, opts) +
    '\n</section>\n' +
    '<section class="seo-faq" aria-labelledby="faq-h">\n<h2 id="faq-h">' + cfg.sport + ' player props FAQ</h2>\n' +
    cfg.faq.map((f) => '<details open><summary>' + e(f.q) + '</summary><p>' + e(f.a) + '</p></details>').join('\n') +
    '\n</section>\n' +
    '<section aria-labelledby="more-h">\n<h2 id="more-h">Keep exploring</h2>\n' +
    '<div class="seo-links"><a href="/nba-player-props">NBA player props</a><a href="/nba-player-props/today">Today\u2019s NBA slate</a><a href="/results">Verified NBA results</a><a href="' + other.path + '">' + other.sport + ' player props</a><a href="/">Open the Lyrid app</a><a href="https://x.com/LyridAnalytics" rel="noopener">Daily picks on X</a></div>\n' +
    '</section>\n';

  return layout({ path, title, description, ogTitle: cfg.ogTitle, current: sportKey, breadcrumb: cfg.name, body, structured });
}

export function renderMlbPlayerPropsPage(opts = {}) { return renderSeasonalSportPage('mlb', opts); }
export function renderWnbaPlayerPropsPage(opts = {}) { return renderSeasonalSportPage('wnba', opts); }

export default {
  renderNbaPlayerPropsPage,
  renderResultsPage,
  renderDailySlatePage,
  renderMlbPlayerPropsPage,
  renderWnbaPlayerPropsPage,
  renderResultsRecord,
  renderTodayFreePicks,
  chicagoDate,
  escapeHtml,
};
