// NBA team abbreviation normalization (roster/bbref/PrizePicks vs ESPN codes).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NBA_TEAM_CANONICAL, normalizeNbaTeam, sameNbaTeam, getByNbaTeam,
  nbaGameKey, nbaMatchupLabel, groupNbaCardsByGame, dedupeNbaPropRows,
} from '../api/_lib/nba/teamAbbr.js';
import { nbaPlaysFromAnalysis } from '../api/_lib/digest/serverDigest.js';
import { opponentForLogRow } from '../api/_lib/digest/pretipDigest.js';
import { gameForDigestPlay } from '../api/_lib/nba/tipFreeze.js';
import { buildPlayerCards } from '../api/nba/analyze.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; } catch (e) { fail++; console.error('FAIL', name, e.stack || e.message); } };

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
  assert.ok(sameNbaTeam('SA', 'SAS'));
  assert.ok(sameNbaTeam('WSH', 'WAS'));
  assert.ok(sameNbaTeam('UTAH', 'UTA'));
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
t('canonical map covers every listed alias', () => {
  for (const [alias, canon] of Object.entries({
    SA: 'SAS', SAS: 'SAS', WSH: 'WAS', WAS: 'WAS', UTAH: 'UTA', UTA: 'UTA',
    NO: 'NOP', NOP: 'NOP', NY: 'NYK', NYK: 'NYK', GS: 'GSW', GSW: 'GSW',
    PHO: 'PHX', PHX: 'PHX', BRK: 'BKN', BKN: 'BKN', CHO: 'CHA', CHA: 'CHA',
  })) {
    assert.equal(NBA_TEAM_CANONICAL[alias], canon);
    assert.equal(normalizeNbaTeam(alias), canon);
  }
});

t('order-independent key ignores home/away and aliases', () => {
  const a = nbaGameKey({ team: 'WAS', opponent: 'SA', date: '2027-01-01' });
  const b = nbaGameKey({ team: 'SAS', opponent: 'WSH', date: '2027-01-01' });
  const c = nbaGameKey({ team: 'WSH', opponent: 'SAS', date: '2027-01-01' });
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(a, 'pair:SAS-WAS|2027-01-01');
  assert.notEqual(a, nbaGameKey({ team: 'WAS', opponent: 'SA', date: '2027-01-02' }));
});
t('ESPN game_id wins over team-pair key', () => {
  assert.equal(nbaGameKey({ gameId: '401910235', team: 'WAS', opponent: 'SA', date: '2027-01-01' }), 'id:401910235');
  assert.equal(
    nbaGameKey({ game_id: '401910235', team: 'SAS', opponent: 'WSH' }),
    nbaGameKey({ gameId: '401910235', team: 'WAS', opponent: 'SA' }),
  );
});
t('matchup label is away @ home from canonical codes', () => {
  assert.equal(nbaMatchupLabel({ away: 'SA', home: 'WSH' }), 'SAS @ WAS');
  assert.equal(nbaMatchupLabel({ team: 'WAS', opponent: 'SA', isHome: true }), 'SAS @ WAS');
  assert.equal(nbaMatchupLabel({ team: 'BOS', opponent: 'UTAH', isHome: false }), 'BOS @ UTA');
});

const jan1Dupes = [
  { playerId: '1', player: 'Wizards Guard', team: 'WAS', opponent: 'SA', date: '2027-01-01', isHome: true, topEdge: 0.2, bets: 1, props: [{ market: 'points', side: 'over', line: 18.5 }] },
  { playerId: '2', player: 'Spurs Guard', team: 'SAS', opponent: 'WSH', date: '2027-01-01', isHome: false, topEdge: 0.3, bets: 1, props: [{ market: 'points', side: 'under', line: 20.5 }] },
  { playerId: '3', player: 'Jazz Wing', team: 'UTA', opponent: 'BOS', date: '2027-01-01', isHome: true, topEdge: 0.1, bets: 0, props: [{ market: 'rebounds', side: 'over', line: 7.5 }] },
  { playerId: '4', player: 'Celtics Wing', team: 'BOS', opponent: 'UTAH', date: '2027-01-01', isHome: false, topEdge: 0.15, bets: 1, props: [{ market: 'assists', side: 'under', line: 4.5 }] },
  { playerId: '5', player: 'Mavs Guard', team: 'DAL', opponent: 'HOU', date: '2027-01-01', isHome: false, topEdge: 0.05, bets: 0, props: [{ market: 'points', side: 'over', line: 22.5 }] },
  { playerId: '6', player: 'Rockets Guard', team: 'HOU', opponent: 'DAL', date: '2027-01-01', isHome: true, topEdge: 0.04, bets: 0, props: [{ market: 'points', side: 'under', line: 19.5 }] },
];

t('Jan 1 2027 alias duplicates collapse into one card per game', () => {
  const groups = groupNbaCardsByGame(jan1Dupes);
  assert.equal(groups.length, 3);
  const labels = groups.map((g) => g.label).sort();
  assert.deepEqual(labels, ['BOS @ UTA', 'DAL @ HOU', 'SAS @ WAS']);
  const wasSas = groups.find((g) => g.label === 'SAS @ WAS');
  const utaBos = groups.find((g) => g.label === 'BOS @ UTA');
  assert.equal(wasSas.players.length, 2);
  assert.equal(utaBos.players.length, 2);
});
t('game_id grouping merges alias rows even when labels would differ', () => {
  const groups = groupNbaCardsByGame([
    { playerId: '1', player: 'A', team: 'WAS', opponent: 'SA', gameId: '401910235', date: '2027-01-01', props: [{ market: 'points', side: 'over', line: 1 }] },
    { playerId: '2', player: 'B', team: 'SAS', opponent: 'WSH', gameId: '401910235', date: '2027-01-01', props: [{ market: 'points', side: 'over', line: 1 }] },
    { playerId: '3', player: 'C', team: 'UTA', opponent: 'BOS', gameId: '401910240', date: '2027-01-01', isHome: true, home: 'UTAH', away: 'BOS', props: [{ market: 'points', side: 'over', line: 1 }] },
    { playerId: '4', player: 'D', team: 'BOS', opponent: 'UTAH', gameId: '401910240', date: '2027-01-01', isHome: false, home: 'UTA', away: 'BOS', props: [{ market: 'points', side: 'over', line: 1 }] },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find((g) => g.gameId === '401910235').players.length, 2);
  assert.equal(groups.find((g) => g.gameId === '401910240').label, 'BOS @ UTA');
});
t('duplicate player+market+side keeps the later line', () => {
  const kept = dedupeNbaPropRows([
    { playerId: '1', market: 'points', side: 'over', line: 18.5, lineUpdatedAt: '2027-01-01T12:00:00Z' },
    { playerId: '1', market: 'points', side: 'over', line: 19.5, lineUpdatedAt: '2027-01-01T16:00:00Z' },
    { playerId: '1', market: 'points', side: 'under', line: 19.5, lineUpdatedAt: '2027-01-01T16:00:00Z' },
  ]);
  assert.equal(kept.length, 2);
  assert.equal(kept.find((r) => r.side === 'over').line, 19.5);
});
t('buildPlayerCards merges duplicate player/market/side rows', () => {
  const cards = buildPlayerCards([
    { playerId: '9', player: 'Same Guy', team: 'WAS', opponent: 'SA', gameId: '401910235', market: 'points', side: 'over', line: 18.5, edge: 0.1, tier: 'PASS' },
    { playerId: '9', player: 'Same Guy', team: 'WAS', opponent: 'SAS', gameId: '401910235', market: 'points', side: 'over', line: 19.5, edge: 0.2, tier: 'PASS', lineUpdatedAt: '2027-01-01T18:00:00Z' },
  ]);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].team, 'WAS');
  assert.equal(cards[0].opponent, 'SAS');
  assert.equal(cards[0].props.length, 1);
  assert.equal(cards[0].props[0].line, 19.5);
});
t('digest matchup uses canonical opponent codes', () => {
  const { plays } = nbaPlaysFromAnalysis({
    date: '2027-01-01',
    candidates: [{
      player: 'Test Guard', playerId: '1', team: 'WAS', opponent: 'SA', gameId: '401910235',
      market: 'points', side: 'under', lean: 'under', line: 18.5, isBet: true, verdict: 'TAKE',
      engineTier: 'STRONG', tier: 'STRONG', edge: 0.2, calibration: { liveRate: 0.6, n: 40 },
    }],
  });
  assert.equal(plays[0].matchup, 'Test Guard vs SAS');
});
t('digest freeze matches canonical and ESPN opponent codes', () => {
  const schedule = [{ eventId: '401910235', home: { abbr: 'WSH' }, away: { abbr: 'SA' } }];
  assert.equal(gameForDigestPlay({ matchup: 'Test Guard vs SAS' }, schedule).eventId, '401910235');
  assert.equal(gameForDigestPlay({ matchup: 'Test Guard vs SA' }, schedule).eventId, '401910235');
  const canonSched = [{ eventId: '401910235', home: { abbr: 'WAS' }, away: { abbr: 'SAS' } }];
  assert.equal(gameForDigestPlay({ matchup: 'Test Guard vs WSH' }, canonSched).eventId, '401910235');
});
t('log-row opponent matching is alias-aware', () => {
  const schedule = [{ eventId: '401910235', home: { abbr: 'WSH' }, away: { abbr: 'SA' } }];
  const opp = opponentForLogRow({
    game_id: '401910235',
    analysis_context: { team: 'WAS' },
  }, schedule);
  assert.equal(opp, 'SAS');
});
t('board HTML uses the same canonical map and game_id grouping', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.equal(html, fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8'));
  assert.match(html, /SA:'SAS'/);
  assert.match(html, /WSH:'WAS'/);
  assert.match(html, /UTAH:'UTA'/);
  assert.match(html, /GS:'GSW'/);
  assert.match(html, /NO:'NOP'/);
  assert.match(html, /NY:'NYK'/);
  assert.match(html, /PHO:'PHX'/);
  assert.match(html, /BRK:'BKN'/);
  assert.match(html, /CHO:'CHA'/);
  assert.match(html, /function nbaGameKey/);
  assert.match(html, /return 'id:' \+ String\(id\)\.trim\(\)/);
  assert.match(html, /away \+ ' @ ' \+ home/);
});

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
