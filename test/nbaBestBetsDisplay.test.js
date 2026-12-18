/**
 * ★ NBA BEST BETS history view + NBA backup round-trip (source checks on public/index.html).
 * Run with: node test/nbaBestBetsDisplay.test.js
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); passed++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + (e && e.stack || e)); failed++; }
}
const fnBody = (start, end) => {
  const a = html.indexOf(start); assert.ok(a >= 0, 'found ' + start);
  const b = html.indexOf(end, a); assert.ok(b > a, 'found ' + end);
  return html.slice(a, b);
};

test('index.html mirrors public/index.html', () => {
  assert.strictEqual(html, fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'));
});

const view = fnBody("if (historyView === 'wnba' || historyView === 'nba') {", "// WNBA GAME BETS view");

test('one shared isRealLine predicate treats NBA PrizePicks lines as real', () => {
  assert.match(view, /const isRealLine = \(e\) => !!e && \(e\.lineSource === 'provided' \|\|/);
  assert.match(view, /historyView === 'nba' && \(e\.lineSource === 'prizepicks' \|\| e\.lineStatus === 'standard'\)/);
  assert.match(view, /const realLine = all\.filter\(isRealLine\);/);
});

test('★ BEST BETS stat card counts NBA real-line best bets', () => {
  assert.match(view, /const bestBetStats = computeWnbaPropStats\(bestBets\.filter\(isRealLine\)\);/);
  assert.doesNotMatch(view, /bestBets\.filter\(e => e\.lineSource === 'provided'\)/);
});

test('INFERRED bucket excludes NBA real lines (clean partition)', () => {
  assert.match(view, /INFERRED \(shadow\)', stats: computeWnbaPropStats\(all\.filter\(e => !isRealLine\(e\)\)\)/);
  assert.match(view, /\$\{!isRealLine\(e\) \? ' · <span style="opacity:0\.7">inferred<\/span>' : ''\}/);
});

test('NBA tier table matches uppercase NBA tiers', () => {
  assert.match(view, /tierOf\(e\) === 'provisional'/);
  assert.match(view, /tierOf\(e\) === 'elite'/);
  assert.match(view, /const tierOf = \(e\) => String\(e\.tier \|\| ''\)\.toLowerCase\(\);/);
});

test('LEAN/AVOID-only NBA history is not hidden by the empty state', () => {
  assert.match(view, /if \(all\.length === 0 && !\(historyView === 'nba' && allRaw\.length > 0\)\)/);
});

test('backup export serializes the whole state (includes nbaPropHistory)', () => {
  const exp = fnBody('function exportFullState()', 'function exportPicksCsv');
  assert.match(exp, /JSON\.stringify\(state, null, 2\)/);
  assert.match(fnBody('function exportAllData()', 'function importBackup'), /JSON\.stringify\(state,null,2\)/);
});

test('IMPORT DATA confirmation shows the NBA props count and merges nbaPropHistory', () => {
  const imp = fnBody('function importJsonState(text)', 'function importPicksCsv');
  assert.match(imp, /nbaProps: parsed\.nbaPropHistory \?/);
  assert.match(imp, /NBA props: \$\{incomingCounts\.nbaProps\}/);
  assert.match(imp, /parsed\.nbaPropHistory && typeof parsed\.nbaPropHistory === 'object'/);
});

test('Settings IMPORT BACKUP keeps nbaPropHistory on REPLACE and MERGE', () => {
  const imp = fnBody('function importBackup(event)', 'function _countGradedBets');
  assert.match(imp, /nbaPropHistory: imp\.nbaPropHistory \|\| \{\}/);
  assert.match(imp, /\['wnbaPropHistory', 'nbaPropHistory', 'nflPropHistory'\]\.forEach/);
});

test('paywalled NBA preview is not logged as a slate and says why', () => {
  const an = fnBody('async function analyzeNba(date)', '// ---- NBA checklist filter');
  assert.match(an, /const nbaTeaser = !!\(out && out\.paywall && out\.paywall\.teaser\);/);
  assert.match(an, /\} else \{\s*logNbaBestBets\(out\.candidates\);/);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
