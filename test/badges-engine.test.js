import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, GameError } from '../src/game.js';

const CATALOG = {
  badges: 'abcdefghij'.split('').map((c) => ({ id: `t.${c}`, label: c.toUpperCase(), icon: '⭐', rare: c === 'j' })),
  sets: [{ id: 'set.abc', label: 'ABC', badges: ['t.a', 't.b', 't.c'] }],
};

// A game in badge mode with n players. `log` collects raw events for replay.
function setup(n, { t0 = 0 } = {}) {
  const g = new Game();
  const log = [];
  let t = t0;
  const commit = (ev) => { log.push(ev); return g.apply(ev); };
  commit(g.newBadgesEvent(CATALOG, t++));
  const ps = [];
  for (let i = 0; i < n; i++) {
    const ev = g.newJoinEvent({ name: `P${i}` }, t++);
    commit(ev);
    ps.push({ id: ev.a, token: ev.attrs.token });
  }
  const P = (i) => g.players.get(ps[i].id);
  const scan = (x, y) => commit(g.newConnectEvent(ps[x].token, ps[y].id, t++));
  return { g, log, ps, P, scan, commit, now: () => t++ };
}

// Force a state where x wants a badge that y holds (tests shouldn't depend on dealing luck).
function rig(g, px, py, badge) {
  for (const q of g.players.values()) if (q.holds.has(badge)) g.take(q, badge);
  g.give(py, badge);
  px.wants = [badge];
}

test('joining deals holdCount badges and wantCount wants held by someone else', () => {
  const { g, P } = setup(6);
  for (let i = 0; i < 6; i++) {
    const p = P(i);
    assert.equal(p.holds.size, 3);
    assert.equal(p.wants.length, 2, `P${i} wants ${p.wants}`);
    for (const b of p.wants) {
      assert.ok(!p.holds.has(b));
      assert.ok([...g.holders.get(b)].some((h) => h !== p.id), `${b} must be held by another`);
    }
  }
});

test('first player gets wants topped up once others join', () => {
  const { P } = setup(1);
  assert.equal(P(0).wants.length, 0);
  const { P: P2 } = setup(4);
  assert.equal(P2(0).wants.length, 2);
});

test('scan moves the wanted badge, rewards both, refills both sides', () => {
  const { g, P, scan } = setup(4);
  const a = P(0), b = P(1);
  rig(g, a, b, 't.e');
  const before = { a: a.score, b: b.score, bh: b.holds.size, ah: a.holds.size };
  const out = scan(0, 1);
  assert.equal(out.type, 'connect');
  assert.equal(out.trade.badge, 't.e');
  assert.ok(a.holds.has('t.e') && !b.holds.has('t.e'));
  assert.equal(a.holds.size, before.ah + 1);
  assert.equal(b.holds.size, Math.max(before.bh - 1, 3), 'giver refilled only up to holdCount');
  assert.equal(out.pts[a.id], 1 + 3);
  assert.equal(out.pts[b.id], 1 + 2);
  assert.ok(!a.wants.includes('t.e'));
  assert.ok(a.wants.length >= 1 && a.wants.length <= 2);
});

test('rare badges pay double', () => {
  const { g, P, scan } = setup(3);
  rig(g, P(0), P(1), 't.j');
  const out = scan(0, 1);
  assert.equal(out.trade.rare, true);
  assert.equal(out.pts[P(0).id], 1 + 6);
  assert.equal(out.pts[P(1).id], 1 + 4);
});

test('already met: trade still allowed for a new badge, not for the same badge, and plain rescans are refused', () => {
  const { g, P, ps, scan, now } = setup(3);
  const a = P(0), b = P(1);
  rig(g, a, b, 't.e');
  scan(0, 1);
  // b wants t.e back from a: same badge, same pair -> no trade
  rig(g, b, a, 't.e');
  assert.throws(() => g.newConnectEvent(ps[1].token, ps[0].id, now()), (e) => e instanceof GameError && e.code === 'dupe');
  // a different badge between the same pair is fine
  rig(g, a, b, 't.f');
  const out = scan(0, 1);
  assert.equal(out.type, 'trade');
  assert.equal(out.trade.badge, 't.f');
  assert.equal(out.pts[a.id], 3, 'no connection point the second time');
  // nothing to trade -> dupe
  a.wants = [];
  assert.throws(() => g.newConnectEvent(ps[0].token, ps[1].id, now()), (e) => e.code === 'dupe');
});

test('completing a set by receiving pays the set bonus once', () => {
  const { g, P, scan } = setup(3);
  const a = P(0), b = P(1);
  for (const x of ['t.a', 't.b', 't.c']) g.take(a, x);
  a.everHeld = new Set(['t.a', 't.b']);
  rig(g, a, b, 't.c');
  const out = scan(0, 1);
  assert.deepEqual(out.trade.sets, ['set.abc']);
  assert.equal(out.pts[a.id], 1 + 3 + 8);
  assert.ok(a.setsDone.has('set.abc'));
});

test('swap replaces a wanted badge and has a cooldown', () => {
  const { g, P, ps, commit, now } = setup(6);
  const a = P(0);
  const drop = a.wants[0];
  const ev = g.newSwapEvent(ps[0].token, drop, now());
  commit(ev);
  assert.ok(!a.wants.includes(drop));
  assert.equal(a.wants.length, 2);
  assert.throws(() => g.newSwapEvent(ps[0].token, a.wants[0], now()), (e) => e.code === 'cooldown');
  assert.throws(() => g.newSwapEvent(ps[0].token, 'nope', now() + 1e9), (e) => e.code === 'bad_badge');
});

test('stats expose most wanted, trades and badge awards', () => {
  const { g, scan } = setup(6);
  scan(0, 1);
  const st = g.stats();
  assert.equal('bounties' in st || 'teams' in st, false);
  assert.ok(Array.isArray(st.mostWanted) && st.mostWanted.length > 0);
  assert.ok('collector' in st.awards);
});

test('a badge theme set mid-game (old logs, theme change) deals to players without badges', () => {
  const g = new Game();
  for (let i = 0; i < 5; i++) g.apply(g.newJoinEvent({ name: `P${i}` }, i));
  const ev = g.newBadgesEvent(CATALOG, 10);
  g.apply(ev);
  for (const p of g.players.values()) {
    assert.equal(p.holds.size, 3);
    assert.equal(p.wants.length, 2);
  }
  assert.throws(() => g.newBadgesEvent(null, 11), (e) => e.code === 'bad_badges');
  // older logs could contain an "off" event: it is ignored on replay
  assert.equal(g.apply({ t: 12, type: 'badges', a: 'operator', attrs: { catalog: null } }), null);
  assert.ok(g.catalog);
});

test('replaying the raw log rebuilds identical badge state', () => {
  const { g, log, ps, scan, commit, now } = setup(8);
  for (let k = 0; k < 40; k++) {
    const x = k % 8, y = (k * 3 + 1) % 8;
    if (x === y) continue;
    try { scan(x, y); } catch (e) { if (!(e instanceof GameError)) throw e; }
  }
  try { commit(g.newSwapEvent(ps[2].token, g.players.get(ps[2].id).wants[0], now())); } catch {}
  const g2 = new Game();
  for (const ev of JSON.parse(JSON.stringify(log))) g2.apply(ev);
  const dump = (gg) => [...gg.players.values()].map((p) => [p.id, p.score, [...p.holds].sort(), p.wants, [...p.setsDone]]);
  assert.deepEqual(dump(g2), dump(g));
  assert.equal(g2.trades.size, g.trades.size);
});

test('role badges: assigned only, copied on trade, receiver only scores, not re-givable', () => {
  const cat = { ...CATALOG, badges: [...CATALOG.badges, { id: 'custom.acme', label: 'Acme', icon: '🏢', rare: false, role: 'sponsor' }] };
  const g = new Game();
  const commit = (ev) => g.apply(ev);
  commit(g.newBadgesEvent(cat, 0));
  const ps = [];
  for (let i = 0; i < 4; i++) { const ev = g.newJoinEvent({ name: `P${i}` }, i + 1); commit(ev); ps.push({ id: ev.a, token: ev.attrs.token }); }
  const P = (i) => g.players.get(ps[i].id);
  for (const p of g.players.values()) assert.ok(!p.holds.has('custom.acme'), 'never dealt');
  assert.throws(() => g.newAssignEvent(ps[0].id, 't.a', true, 10), (e) => e.code === 'bad_badge');
  commit(g.newAssignEvent(ps[0].id, 'custom.acme', true, 10));
  assert.deepEqual(g.publicPlayer(P(0)).roles.map((r) => r.role), ['sponsor']);
  // two visitors collect it; staff keeps it and scores nothing
  for (const i of [1, 2]) {
    P(i).wants = ['custom.acme'];
    const out = commit(g.newConnectEvent(ps[i].token, ps[0].id, 20 + i));
    assert.equal(out.trade.badge, 'custom.acme');
    assert.equal(out.trade.role, 'sponsor');
    assert.equal(out.trade.gift, null);
    assert.equal(out.pts[P(0).id], 0, 'staff: no points from visitors who came for the badge');
    assert.equal(out.pts[P(i).id], 1 + 3);
    assert.ok(P(0).holds.has('custom.acme'));
    assert.ok(!P(i).holds.has('custom.acme') && P(i).collected.has('custom.acme'));
  }
  // a collector can't pass it on, and never hunts it again
  P(3).wants = ['custom.acme'];
  assert.equal(g.planTrade(P(3), P(1), 30), null);
  assert.ok(!g.chooseWants(P(1), 10, 30).includes('custom.acme'));
  // staff are hosts: off the leaderboard, no rank
  assert.ok(!g.leaderboard(Infinity).some((x) => x.id === P(0).id));
  assert.equal(g.me(ps[0].token).host, true);
  assert.equal(g.me(ps[0].token).rank, 0);
  assert.equal(g.me(ps[1].token).of, 3);
  commit(g.newAssignEvent(ps[0].id, 'custom.acme', false, 40));
  assert.equal(g.me(ps[0].token).host, false);
  assert.equal(g.publicPlayer(P(0)).roles, undefined);
});
