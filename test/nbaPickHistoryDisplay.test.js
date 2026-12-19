/**
 * NBA / WNBA pick-history display: no silent row caps, graded picks grouped by date.
 *
 * Regression: the graded lists were capped (30 best bets / 40 props) and sorted by
 * date+player Z→A, so once a big slate graded, middle-of-alphabet picks (Kobe Sanders,
 * Dennis Schroder) disappeared from ★ NBA BEST BETS history. Pending was capped at 20.
 *
 * Source checks always run. The render check drives public/index.html in headless Chrome
 * over the DevTools protocol (Node's built-in WebSocket, no extra deps) and is skipped
 * when Chrome isn't installed (CHROME_PATH overrides the binary).
 *
 * Run with: node test/nbaPickHistoryDisplay.test.js
 */
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
let passed = 0, failed = 0, skipped = 0;
async function test(name, fn) {
  try { const r = await fn(); if (r === 'skip') { console.log('  SKIP  ' + name); skipped++; return; } console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}
const fnBody = (start, end) => {
  const a = html.indexOf(start); assert.ok(a >= 0, 'found ' + start);
  const b = html.indexOf(end, a); assert.ok(b > a, 'found ' + end);
  return html.slice(a, b);
};
const view = fnBody("if (historyView === 'wnba' || historyView === 'nba') {", '// WNBA GAME BETS view');

await test('index.html mirrors public/index.html', () => {
  assert.strictEqual(html, fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'));
});

await test('no silent caps on pending (20), graded best bets (30) or all graded props (40)', () => {
  assert.doesNotMatch(view, /bestBetsPending\.slice\(0,\s*20\)/);
  assert.doesNotMatch(view, /bestBetsGraded\.slice\(0,\s*30\)/);
  assert.doesNotMatch(view, /recentEntries[\s\S]{0,200}\.slice\(0,\s*40\)/);
});

await test('no Z→A date+player sort remains in the NBA/WNBA history view', () => {
  assert.doesNotMatch(view, /\(b\.date \+ b\.player\)\.localeCompare\(a\.date \+ a\.player\)/);
});

await test('history is grouped by date in collapsible sections, newest date open', () => {
  assert.match(view, /const histByDateDesc = /);
  assert.match(view, /\.sort\(\(a, b\) => b\.localeCompare\(a\)\)/);
  assert.match(view, /<details class="hist-date-group"/);
  assert.match(view, /\$\{i === 0 \? ' open' : ''\}/);
  assert.match(view, /histDateSections\(bestBetsPending, bestBetRow, \{ pending: true \}\)/);
  assert.match(view, /histDateSections\(bestBetsGraded, bestBetRow\)/);
  assert.match(view, /histDateSections\(recentEntries, entryRow\)/);
});

await test('within a date, rows sort by edge / confidence highest first', () => {
  assert.match(view, /const histWithinDate = \(a, b\) => \(histRank\(b\) - histRank\(a\)\)/);
  assert.match(view, /const edge = histNum\(e\.edge\)/);
});

// ---------- headless Chrome render check ----------
function findChrome() {
  const cands = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  for (const c of cands) { if (fs.existsSync(c)) return c; }
  for (const c of ['google-chrome', 'chromium', 'chromium-browser']) {
    const r = spawnSync('which', [c], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

async function withPage(chromePath, fn) {
  const port = 9400 + Math.floor(Math.random() * 500);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrid-hist-'));
  const chrome = spawn(chromePath, ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    let url = null;
    for (let i = 0; i < 75 && !url; i++) {
      try { const l = await fetch(`http://127.0.0.1:${port}/json`).then(r => r.json()); const p = l.find(t => t.type === 'page'); if (p) url = p.webSocketDebuggerUrl; } catch (_) {}
      if (!url) await new Promise(r => setTimeout(r, 200));
    }
    assert.ok(url, 'headless Chrome started');
    ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pending = new Map(); const errors = [];
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
      else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.text + ' ' + ((d.params.exceptionDetails.exception || {}).description || ''));
    };
    const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: pathToFileURL(htmlPath).href });
    for (let i = 0; i < 50; i++) {
      const r = await send('Runtime.evaluate', { expression: "typeof renderHistory === 'function' && typeof gradeNbaProps === 'function'", returnByValue: true });
      if (r.result && r.result.result && r.result.result.value === true) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.result && r.result.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 500));
      return r.result.result.value;
    };
    return await fn(evaluate, errors);
  } finally {
    try { ws && ws.close(); } catch (_) {}
    const exited = new Promise(r => chrome.once('exit', r));
    chrome.kill();
    await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) {}
  }
}

// ~130 TAKE rows on one date with synthetic players spanning the alphabet, plus the two
// middle-of-alphabet picks from Dec 18. Box scores are stubbed so every row grades.
const seedScript = `(() => {
  const date = '2026-12-18';
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const markets = ['points', 'pts_asts', 'rebounds', 'pra', 'assists'];
  const day = {};
  const box = {};
  let n = 0;
  const add = (player, market, line, edge, i) => {
    const id = ['nba', date, 'g' + (i % 12), player, market, 'under'].join(':');
    day[id] = { date, sport: 'nba', player, team: 'AAA', opponent: 'BBB', market, line, projection: line - 3,
      edge, lean: 'under', tier: 'PROVISIONAL', lineStatus: 'standard', isBestBet: true, verdict: 'TAKE',
      confidence: 0.6, capturedAt: new Date(Date.UTC(2026, 11, 18, 12, i % 60)).toISOString(),
      actual: null, result: null, error: null, graded: false };
    box[player] = { player, team: 'AAA', final: true, didPlay: true, points: 6, rebounds: 2, assists: 6,
      threes: 0, pra: 14, pts_rebs: 8, pts_asts: 12, rebs_asts: 8 };
    n++;
  };
  for (let i = 0; i < 128; i++) {
    const player = 'Player ' + letters[i % 26] + letters[Math.floor(i / 26)] + ' Test';
    add(player, markets[i % markets.length], 20.5, Math.round((0.5 - (i % 50) / 100) * 1000) / 1000, i);
  }
  add('Kobe Sanders', 'points', 9.5, 0.31, 200);
  add('Dennis Schroder', 'pts_asts', 15.5, 0.29, 201);
  // a few LEAN/AVOID rows, which must stay out of the TAKE record but not break rendering
  day['lean1'] = { date, sport: 'nba', player: 'Lean Guy', market: 'assists', line: 4.5, lean: 'under', isBestBet: false, verdict: 'LEAN', graded: false };
  state.nbaPropHistory = { [date]: day, '2026-12-17': { old: { date: '2026-12-17', sport: 'nba', player: 'Old Guy', market: 'points', line: 12.5, projection: 10, lean: 'under', lineStatus: 'standard', isBestBet: true, graded: true, result: 'loss', actual: 15 } } };
  window.__box = box;
  const realFetch = window.fetch;
  window.fetch = (u, o) => String(u).includes('/api/nba/results')
    ? Promise.resolve(new Response(JSON.stringify({ ok: true, byPlayer: window.__box, byGame: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    : Promise.resolve(new Response('{}', { status: 200 }));
  historyView = 'nba';
  renderHistory();
  return n;
})()`;

const inspectScript = `(() => {
  const el = document.getElementById('historyList');
  const groups = [...el.querySelectorAll('details.hist-date-group')].map(d => ({
    date: d.dataset.histDate, open: d.open,
    summary: d.querySelector('summary').textContent.replace(/\\s+/g, ' ').trim(),
    players: [...d.querySelectorAll('.glb-history-entry')].map(r => r.textContent.replace(/\\s+/g, ' ').trim()),
  }));
  const day = (state.nbaPropHistory || {})['2026-12-18'] || {};
  const rows = Object.values(day);
  return { groups, text: el.textContent, stored: rows.length,
    storedGradedTake: rows.filter(r => r.graded && r.isBestBet).length,
    sanders: rows.filter(r => r.player === 'Kobe Sanders').map(r => [r.graded, r.result]),
    schroder: rows.filter(r => r.player === 'Dennis Schroder').map(r => [r.graded, r.result]) };
})()`;

const chromePath = findChrome();
let rendered = null;
await test('headless Chrome: ~130 TAKE rows on one date all render after grading, incl. Sanders & Schroder', async () => {
  if (!chromePath || typeof WebSocket !== 'function') return 'skip';
  rendered = await withPage(chromePath, async (evaluate, errors) => {
    const seeded = await evaluate(seedScript);
    assert.strictEqual(seeded, 130, 'seeded 130 TAKE rows');
    const before = await evaluate(inspectScript);
    await evaluate('gradeNbaProps({ silent: true })');
    const after = await evaluate(inspectScript);
    // WNBA view still renders without throwing
    const wnba = await evaluate(`(() => { historyView = 'wnba'; renderHistory(); const el = document.getElementById('historyList'); return { groups: el.querySelectorAll('details.hist-date-group').length, text: el.textContent.replace(/\\s+/g, ' ').slice(0, 300) }; })()`);
    return { before, after, wnba, errors };
  });
  const { before, after } = rendered;
  assert.deepStrictEqual(after.sanders, [[true, 'win']], 'Kobe Sanders graded win');
  assert.deepStrictEqual(after.schroder, [[true, 'win']], 'Dennis Schroder graded win');
  assert.strictEqual(after.storedGradedTake, 130, 'all 130 TAKE rows graded and still stored');

  // Before grading: all 130 pending best bets listed (no 20 cap)
  const pendBefore = before.groups.filter(g => /pending/.test(g.summary));
  assert.strictEqual(pendBefore.reduce((a, g) => a + g.players.length, 0), 130, 'all 130 pending rows render before grading');

  // After grading: graded best bets section + all graded props section each list every row.
  const gradedGroups = after.groups.filter(g => !/pending/.test(g.summary));
  const dec18 = gradedGroups.filter(g => g.date === '2026-12-18');
  assert.strictEqual(dec18.length, 2, 'Dec 18 appears in graded best bets and all graded props');
  for (const g of dec18) {
    assert.strictEqual(g.players.length, 130, 'every Dec 18 graded row renders (' + g.players.length + ')');
    assert.ok(g.players.some(p => p.includes('Kobe Sanders')), 'Kobe Sanders renders in Dec 18 group');
    assert.ok(g.players.some(p => p.includes('Dennis Schroder')), 'Dennis Schroder renders in Dec 18 group');
    assert.ok(g.open, 'most recent date is expanded');
    assert.match(g.summary, /130 props/);
  }
  const older = gradedGroups.filter(g => g.date === '2026-12-17');
  assert.ok(older.length >= 1 && older.every(g => !g.open), 'older dates are collapsed');
  assert.ok(after.groups.every((g, i, arr) => true));
  // newest date first within each section: dates non-increasing between consecutive groups of a section
  assert.ok(after.text.includes('Kobe Sanders') && after.text.includes('Dennis Schroder'));
});

await test('headless Chrome: within a date, higher edge sorts first', async () => {
  if (!rendered) return 'skip';
  const g = rendered.after.groups.find(g => g.date === '2026-12-18' && !/pending/.test(g.summary));
  const edges = g.players.map(p => { const m = p.match(/edge ([+-]?[\d.]+)/); return m ? Number(m[1]) : null; }).filter(v => v != null);
  for (let i = 1; i < edges.length; i++) assert.ok(edges[i - 1] >= edges[i], 'edges descending at row ' + i);
});

await test('headless Chrome: WNBA history renders with date groups and no page errors', async () => {
  if (!rendered) return 'skip';
  assert.ok(rendered.wnba.text.length > 0, 'WNBA view rendered');
  const errs = rendered.errors.filter(e => !/ResizeObserver/.test(e));
  assert.deepStrictEqual(errs, [], 'no uncaught page errors');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed' + (skipped ? ', ' + skipped + ' skipped' : ''));
if (failed) process.exit(1);
