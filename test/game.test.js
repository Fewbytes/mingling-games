import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, GameError, RULES } from '../src/game.js';
import { RateLimiter } from '../src/ratelimit.js';

function setup(names, teams) {
  const g = new Game();
  const raw = [];
  const ps = names.map((name, i) => {
    const ev = g.newJoinEvent({ name, team: teams?.[i] }, i);
    raw.push(ev);
    g.apply(ev);
    return { id: ev.a, token: ev.attrs.token, code: ev.attrs.code };
  });
  const connect = (x, y) => {
    const ev = g.newConnectEvent(ps[x].token, ps[y].id, 100 + raw.length);
    raw.push(ev);
    return g.apply(ev);
  };
  return { g, ps, raw, connect };
}

test('connect scores both sides once and dedupes undirected', () => {
  const { g, ps, connect } = setup(['A', 'B'], ['red', 'red']);
  const out = connect(0, 1);
  assert.equal(out.pts[ps[0].id], 1);
  assert.equal(out.pts[ps[1].id], 1);
  assert.throws(() => g.newConnectEvent(ps[1].token, ps[0].id, 9), (e) => e instanceof GameError && e.code === 'dupe');
});

test('rejects self-connect, bad token, unknown target', () => {
  const { g, ps } = setup(['A', 'B']);
  assert.throws(() => g.newConnectEvent(ps[0].token, ps[0].id, 1), (e) => e.code === 'self');
  assert.throws(() => g.newConnectEvent(ps[0].token, ps[0].code, 1), (e) => e.code === 'self');
  assert.throws(() => g.newConnectEvent('nope', ps[1].id, 1), (e) => e.code === 'bad_token');
  assert.throws(() => g.newConnectEvent(ps[0].token, 'zzz', 1), (e) => e.code === 'no_player');
});

test('4-digit code works as connect target', () => {
  const { g, ps } = setup(['A', 'B']);
  const ev = g.newConnectEvent(ps[0].token, ps[1].code, 1);
  assert.equal(ev.b, ps[1].id);
});

test('join sanitizes name and requires it', () => {
  const g = new Game();
  assert.throws(() => g.newJoinEvent({ name: '   ' }, 0), (e) => e.code === 'bad_name');
  const ev = g.newJoinEvent({ name: '  <b>Ann</b>\n  ', team: 'nope' }, 0);
  assert.equal(ev.attrs.name, 'bAnn/b');
  assert.ok(['red', 'amber', 'green', 'blue', 'violet'].includes(ev.attrs.team));
});

test('no bounties until there are connections; then least-connected become bounties', () => {
  const { g, ps, connect } = setup(['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(g.bounties, []);
  connect(0, 1);
  // C, D, E have degree 0 < avg 0.4
  assert.deepEqual(g.bounties, [ps[2].id, ps[3].id, ps[4].id]);
  const out = connect(0, 2); // C is a bounty
  assert.equal(out.bounty, true);
  assert.equal(out.pts[ps[0].id], 1 + RULES.bountyBonus);
  assert.equal(out.pts[ps[2].id], 1 + RULES.bountyBonus);
});

test('rainbow bonus once when every other colour met', () => {
  const { g, ps, connect } = setup(['R', 'A', 'G', 'B', 'V'], ['red', 'amber', 'green', 'blue', 'violet']);
  g.rules.minPlayersForBounties = 99; // isolate rainbow scoring
  connect(0, 1);
  connect(0, 2);
  connect(0, 3);
  const out = connect(0, 4);
  assert.deepEqual(out.rainbow, [ps[0].id]);
  assert.equal(g.players.get(ps[0].id).score, 4 + RULES.rainbowBonus);
});

test('replaying the raw log rebuilds identical state', () => {
  const { g, raw, connect } = setup(['A', 'B', 'C', 'D', 'E', 'F'], ['red', 'blue', 'red', 'green', 'blue', 'amber']);
  connect(0, 1); connect(2, 3); connect(1, 2); connect(4, 0); connect(5, 3);
  const g2 = new Game();
  for (const ev of JSON.parse(JSON.stringify(raw))) g2.apply(ev);
  assert.deepEqual(g2.publicLog, g.publicLog);
  assert.deepEqual(g2.leaderboard(), g.leaderboard());
});

test('components, isolated, betweenness on a path', () => {
  // A - B - C   D
  const { g, ps, connect } = setup(['A', 'B', 'C', 'D']);
  connect(0, 1); connect(1, 2);
  const s = g.stats();
  assert.equal(s.components, 2);
  assert.equal(s.largestComponent, 3);
  assert.equal(s.isolated, 1);
  assert.equal(s.betweenness[ps[1].id], 1);
  assert.equal(s.awards.connector.id, ps[1].id);
  assert.equal(s.awards.bridge.id, ps[1].id); // only B bridges, so B wins again
});

test('rate limiter refills over time', () => {
  let t = 0;
  const rl = new RateLimiter({ capacity: 2, perSecond: 1, now: () => t });
  assert.ok(rl.take('k'));
  assert.ok(rl.take('k'));
  assert.ok(!rl.take('k'));
  t = 1000;
  assert.ok(rl.take('k'));
});

test('rules events change scoring from that point, and replay keeps it', () => {
  const { g, ps, raw, connect } = setup(['A', 'B', 'C'], ['red', 'red', 'red']);
  connect(0, 1);
  const rev = g.newRulesEvent({ pointsPerConnection: 3 }, 50);
  raw.push(rev);
  g.apply(rev);
  const out = connect(1, 2);
  assert.equal(out.pts[ps[2].id] >= 3, true);
  const g2 = new Game();
  for (const ev of JSON.parse(JSON.stringify(raw))) g2.apply(ev);
  assert.deepEqual(g2.leaderboard(), g.leaderboard());
  assert.throws(() => g.newRulesEvent({ bountyBonus: -1 }, 1), (e) => e.code === 'bad_rule');
  assert.throws(() => g.newRulesEvent({ nope: 1 }, 1), (e) => e.code === 'bad_rule');
});

test('rename moderates a player name', () => {
  const { g, ps } = setup(['Rude', 'B']);
  g.apply(g.newRenameEvent(ps[0].id, 'Guest', 9));
  assert.equal(g.players.get(ps[0].id).name, 'Guest');
  assert.equal(g.publicLog.at(-1).type, 'rename');
  assert.throws(() => g.newRenameEvent('nope', 'x', 1), (e) => e.code === 'no_player');
});

test('rainbow needs all four other colours, even early in the night', () => {
  const { g, ps, connect } = setup(['R', 'A'], ['red', 'amber']);
  const out = connect(0, 1);
  assert.deepEqual(out.rainbow, []);
  assert.equal(g.coloursMissing(g.players.get(ps[0].id)).length, 3);
});
