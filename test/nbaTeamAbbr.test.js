// NBA team abbreviation normalization (roster/bbref/PrizePicks vs ESPN codes).
import assert from 'node:assert/strict';
import { normalizeNbaTeam, sameNbaTeam, getByNbaTeam } from '../api/_lib/nba/teamAbbr.js';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; } catch (e) { fail++; console.error('FAIL', name, e.message); } };

t('ESPN aliases map to standard codes', () => {
  assert.equal(normalizeNbaTeam('WSH'), 'WAS');
  assert.equal(normalizeNbaTeam('UTAH'), 'UTA');
  assert.equal(normalizeNbaTeam('SA'), 'SAS');
  assert.equal(normalizeNbaTeam('NO'), 'NOP');
  assert.equal(normalizeNbaTeam('GS'), 'GSW');
  assert.equal(normalizeNbaTeam('NY'), 'NYK');
});
t('standard codes are unchanged', () => {
  for (const c of ['WAS', 'UTA', 'SAS', 'NOP', 'GSW', 'NYK', 'BKN', 'CHA', 'PHX', 'LAL']) assert.equal(normalizeNbaTeam(c), c);
});
t('bbref / feed aliases', () => {
  assert.equal(normalizeNbaTeam('BRK'), 'BKN');
  assert.equal(normalizeNbaTeam('CHO'), 'CHA');
  assert.equal(normalizeNbaTeam('PHO'), 'PHX');
  assert.equal(normalizeNbaTeam(' gsw '), 'GSW');
});
t('sameNbaTeam across alias sets', () => {
  assert.ok(sameNbaTeam('GS', 'GSW'));
  assert.ok(sameNbaTeam('NOP', 'NO'));
  assert.ok(sameNbaTeam('NYK', 'NY'));
  assert.ok(!sameNbaTeam('GS', 'GSWX'));
  assert.ok(!sameNbaTeam(null, null));
  assert.ok(!sameNbaTeam('LAL', 'LAC'));
});
t('unknown codes pass through upper-cased; empty -> null', () => {
  assert.equal(normalizeNbaTeam('xyz'), 'XYZ');
  assert.equal(normalizeNbaTeam(''), null);
  assert.equal(normalizeNbaTeam(null), null);
});
t('getByNbaTeam finds alias keys and prefers exact', () => {
  const m = { GSW: { pace: 1 }, WAS: { pace: 2 } };
  assert.equal(getByNbaTeam(m, 'GS').pace, 1);
  assert.equal(getByNbaTeam(m, 'WSH').pace, 2);
  assert.equal(getByNbaTeam(m, 'BOS'), null);
  assert.equal(getByNbaTeam({ GS: 'espn', GSW: 'std' }, 'GS'), 'espn');
  assert.equal(getByNbaTeam(null, 'GS'), null);
});

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
