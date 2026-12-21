// public/lyrid-analytics.js
//
// Lyrid GA4 + conversion tracking (optional, off until configured).
//
// Activation: set the Vercel env var GA4_MEASUREMENT_ID (or
// NEXT_PUBLIC_GA_MEASUREMENT_ID) to your GA4 Measurement ID (G-XXXXXXXXXX).
// /api/access then returns analytics.gaMeasurementId and this script loads
// gtag.js. Fallbacks if /api/access is unavailable:
//   <meta name="lyrid-ga4-id" content="G-XXXXXXXXXX">
//   window.LYRID_ANALYTICS = { gaMeasurementId: 'G-XXXXXXXXXX' }
//
// With no valid ID the script does nothing: no gtag load, no console output.
//
// Funnel events (sent to GA4 once active):
//   checkout_click    any whop.com link (params: plan_tier, link_url, UTMs)
//   trial_click       whop link whose text mentions a trial, or a plan checkout
//   results_view      /results page, or the in-app Track tab (graded results)
//   sport_board_view  switching sport boards (params: sport)
//   discord_click     Discord invite link (discord.gg / discord.com/invite)
//   sign_in_click     Sign in / Manage subscription
//
// utm_source/medium/campaign/content/term from the landing URL are kept in
// sessionStorage for the tab session and attached to every event above.
(function () {
  'use strict';
  if (window.LyridAnalytics) return;

  var ID_RE = /^G-[A-Z0-9]+$/;
  var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
  var UTM_STORE = 'lyrid_utm';
  var SPORT_TABS = { slate: 'MLB', mlb: 'MLB', nba: 'NBA', nfl: 'NFL', wnba: 'WNBA', tennis: 'Tennis', cs2: 'CS2' };
  var RESULTS_TABS = { track: true };

  var state = { id: null, ready: false, queue: [], lastSport: null, resultsSeen: false };
  var checkout = null; // links from /api/access, used to label plan_tier

  function safe(fn) { return function () { try { return fn.apply(this, arguments); } catch (_) {} }; }

  // ---- UTM attribution -------------------------------------------------
  function readStoredUtm() {
    try {
      var raw = window.sessionStorage && sessionStorage.getItem(UTM_STORE);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' ? obj : {};
    } catch (_) { return {}; }
  }
  function captureUtm() {
    var out = readStoredUtm();
    try {
      var params = new URLSearchParams(window.location.search || '');
      var found = false;
      var fresh = {};
      UTM_KEYS.forEach(function (k) {
        var v = params.get(k);
        if (v) { fresh[k] = String(v).slice(0, 200); found = true; }
      });
      if (found) {
        out = fresh;
        try { sessionStorage.setItem(UTM_STORE, JSON.stringify(fresh)); } catch (_) {}
      }
    } catch (_) {}
    return out;
  }
  var utm = captureUtm();

  // ---- gtag ------------------------------------------------------------
  function gtag() { window.dataLayer.push(arguments); }

  function activate(id) {
    if (state.ready || !id || !ID_RE.test(id)) return;
    state.id = id;
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || gtag;
    window.gtag('js', new Date());
    var cfg = { send_page_view: true };
    UTM_KEYS.forEach(function (k) { if (utm[k]) cfg[k] = utm[k]; });
    window.gtag('config', id, cfg);
    var s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(id);
    s.onerror = function () {};
    (document.head || document.documentElement).appendChild(s);
    state.ready = true;
    var q = state.queue; state.queue = [];
    q.forEach(function (e) { send(e[0], e[1]); });
  }

  function send(name, params) {
    if (!state.ready) { state.queue.push([name, params]); if (state.queue.length > 50) state.queue.shift(); return; }
    var p = {};
    Object.keys(params || {}).forEach(function (k) { if (params[k] != null && params[k] !== '') p[k] = params[k]; });
    UTM_KEYS.forEach(function (k) { if (utm[k]) p[k] = utm[k]; });
    p.page_path = window.location.pathname;
    window.gtag('event', name, p);
  }

  function track(name, params) { try { send(name, params || {}); } catch (_) {} }

  function validId(v) {
    v = typeof v === 'string' ? v.trim().toUpperCase() : '';
    return ID_RE.test(v) ? v : null;
  }

  function fallbackId() {
    try {
      var w = window.LYRID_ANALYTICS && validId(window.LYRID_ANALYTICS.gaMeasurementId);
      if (w) return w;
      var m = document.querySelector('meta[name="lyrid-ga4-id"]');
      return m ? validId(m.getAttribute('content')) : null;
    } catch (_) { return null; }
  }

  function loadConfig() {
    var pre = fallbackId();
    if (!window.fetch) { if (pre) activate(pre); return; }
    fetch('/api/access', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r && r.ok ? r.json() : null; })
      .then(function (a) {
        if (a && a.checkout) checkout = a.checkout;
        var id = a && a.analytics ? validId(a.analytics.gaMeasurementId) : null;
        activate(id || pre);
      })
      .catch(function () { if (pre) activate(pre); });
  }

  // ---- event classification -------------------------------------------
  function hostOf(href) {
    try { return new URL(href, window.location.href).hostname.toLowerCase(); } catch (_) { return ''; }
  }
  function isWhop(href) { var h = hostOf(href); return h === 'whop.com' || /\.whop\.com$/.test(h); }
  function isDiscordInvite(href) {
    var h = hostOf(href);
    if (h === 'discord.gg') return true;
    return /(^|\.)discord\.com$/.test(h) && /\/invite\//i.test(href);
  }
  function norm(href) {
    try { var u = new URL(href, window.location.href); return (u.origin + u.pathname).replace(/\/+$/, '').toLowerCase(); } catch (_) { return String(href || '').toLowerCase(); }
  }
  function planTier(href, text) {
    var n = norm(href);
    var c = checkout || {};
    if (c.manage && norm(c.manage) === n && !/whop\.com\/lyrid-analytics$/.test(n)) return 'manage';
    if (c.pro && norm(c.pro) === n) return 'pro';
    if (c.memberWeekly && norm(c.memberWeekly) === n && (!c.store || norm(c.store) !== n)) return 'member_weekly';
    if (c.memberMonthly && norm(c.memberMonthly) === n && (!c.store || norm(c.store) !== n)) return 'member_monthly';
    if (/plan_1ryyy7ympoyxv/i.test(href)) return 'pro';
    var t = String(text || '').toLowerCase();
    if (/weekly|\/wk\b|per week/.test(t)) return 'member_weekly';
    if (/\bmember\b/.test(t)) return 'member_monthly';
    if (/\bpro\b/.test(t)) return 'pro';
    return 'store';
  }

  function textOf(el) { return String((el && (el.getAttribute('aria-label') || el.textContent)) || '').replace(/\s+/g, ' ').trim(); }

  var onClick = safe(function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;

    var link = t.closest('a[href]');
    if (link) {
      var href = link.href || link.getAttribute('href') || '';
      var text = textOf(link);
      if (isDiscordInvite(href)) { track('discord_click', { link_url: href }); return; }
      if (/manage subscription/i.test(text)) { track('sign_in_click', { action: 'manage_subscription', link_url: href }); return; }
      if (isWhop(href)) {
        var tier = planTier(href, text);
        track('checkout_click', { plan_tier: tier, link_url: href, link_text: text.slice(0, 100) });
        if (/trial/i.test(text) || /whop\.com\/checkout\//i.test(href)) {
          track('trial_click', { plan_tier: tier, link_url: href, link_text: text.slice(0, 100) });
        }
        return;
      }
    }

    var btn = t.closest('button, [role="button"]');
    if (btn) {
      if (btn.id === 'lyridSignInBtn' || btn.classList.contains('lyrid-auth-signin')) {
        track('sign_in_click', { action: 'sign_in' });
      } else if (/sign in/i.test(textOf(btn)) && /discord/i.test(textOf(btn) + ' ' + (btn.getAttribute('onclick') || ''))) {
        track('sign_in_click', { action: 'sign_in' });
      } else if (/manage subscription/i.test(textOf(btn))) {
        track('sign_in_click', { action: 'manage_subscription' });
      }
    }
  });

  function noteTab(tab) {
    if (!tab) return;
    if (RESULTS_TABS[tab]) { track('results_view', { source: 'tab_' + tab }); return; }
    var sport = SPORT_TABS[tab];
    if (sport && sport !== state.lastSport) {
      state.lastSport = sport;
      track('sport_board_view', { sport: sport, source: 'tab_' + tab });
    }
  }

  var onTabClick = safe(function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var tabEl = t.closest('.lyrid-nav-btn[data-tab], .tab[data-tab]');
    if (tabEl) noteTab(tabEl.getAttribute('data-tab'));
  });

  function noteInitialPage() {
    var path = window.location.pathname.replace(/\/+$/, '') || '/';
    if (path === '/results') { state.resultsSeen = true; track('results_view', { source: 'page' }); return; }
    if (path === '/' || path === '/index.html') {
      var active = document.querySelector('.lyrid-nav-btn.active[data-tab]');
      var tab = active ? active.getAttribute('data-tab') : 'slate';
      try {
        var q = new URLSearchParams(window.location.search || '').get('tab');
        if (q) tab = q;
      } catch (_) {}
      if (RESULTS_TABS[tab]) { track('results_view', { source: 'tab_' + tab }); return; }
      var sport = SPORT_TABS[tab];
      if (sport) { state.lastSport = sport; track('sport_board_view', { sport: sport, source: 'initial' }); }
    }
  }

  function start() {
    document.addEventListener('click', onClick, true);
    // Tab views are read from the clicked nav button, after the app switches.
    document.addEventListener('click', function (ev) { setTimeout(function () { onTabClick(ev); }, 0); }, true);
    noteInitialPage();
    loadConfig();
  }

  window.LyridAnalytics = {
    track: track,
    getUtms: function () { var o = {}; UTM_KEYS.forEach(function (k) { if (utm[k]) o[k] = utm[k]; }); return o; },
    isActive: function () { return state.ready; },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', safe(start));
  else safe(start)();
})();
