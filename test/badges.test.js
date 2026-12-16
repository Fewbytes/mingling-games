import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as simpleIcons from 'simple-icons';
import { PACKS, DEFAULT_PACKS, buildCatalog, iconUrl } from '../src/badges.js';

const allBadges = Object.values(PACKS).flatMap((p) => p.badges);

test('badge ids are unique and namespaced by pack', () => {
  const ids = allBadges.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [pid, pack] of Object.entries(PACKS)) {
    assert.equal(pack.id, pid);
    for (const b of pack.badges) {
      assert.match(b.id, new RegExp(`^${pid}\\.[a-z0-9-]+$`));
      assert.ok(b.label && b.icon, b.id);
    }
  }
});

test('packs have 12-20 badges and sets of 3-4 badges from their own pack', () => {
  for (const pack of Object.values(PACKS)) {
    assert.ok(pack.badges.length >= 12 && pack.badges.length <= 20, pack.id);
    assert.ok(pack.sets.length >= 2 && pack.sets.length <= 4, pack.id);
    const own = new Set(pack.badges.map((b) => b.id));
    for (const set of pack.sets) {
      assert.ok(set.badges.length >= 3 && set.badges.length <= 4, set.id);
      assert.equal(new Set(set.badges).size, set.badges.length, set.id);
      for (const id of set.badges) assert.ok(own.has(id), `${set.id} -> ${id}`);
    }
  }
});

test('every si: icon exists in simple-icons', () => {
  const slugs = new Set(Object.values(simpleIcons).map((i) => i.slug));
  for (const b of allBadges) {
    if (b.icon.startsWith('si:')) assert.ok(slugs.has(b.icon.slice(3)), b.id);
    else assert.ok(b.icon.length <= 8 && !/[<>]/.test(b.icon), b.id);
  }
});

test('iconUrl maps brand icons to /badges and emoji to null', () => {
  assert.equal(iconUrl('si:redis'), '/badges/redis.svg');
  assert.equal(iconUrl('🦊'), null);
});

test('default catalog is the emoji pack with no rares', () => {
  assert.deepEqual(DEFAULT_PACKS, ['emoji']);
  const cat = buildCatalog();
  assert.deepEqual(Object.keys(cat).sort(), ['badges', 'sets']);
  assert.equal(cat.badges.length, PACKS.emoji.badges.length);
  assert.ok(cat.badges.every((b) => b.rare === false && Object.keys(b).sort().join() === 'icon,id,label,rare'));
  assert.deepEqual(cat.sets, PACKS.emoji.sets);
  assert.deepEqual(buildCatalog(), cat);
});

test('catalog is the union of packs in order; unknown packs ignored', () => {
  const cat = buildCatalog({ packs: ['databases', 'nope', 'emoji', 'databases'] });
  assert.deepEqual(cat.badges.map((b) => b.id), [...PACKS.databases.badges, ...PACKS.emoji.badges].map((b) => b.id));
  assert.deepEqual(cat.sets.map((s) => s.id), [...PACKS.databases.sets, ...PACKS.emoji.sets].map((s) => s.id));
  assert.throws(() => buildCatalog({ packs: ['nope', '__proto__'] }), /No badges/);
});

test('rare marks known ids only and does not mutate PACKS', () => {
  const cat = buildCatalog({ rare: ['emoji.fox', 'db.nope'] });
  assert.deepEqual(cat.badges.filter((b) => b.rare).map((b) => b.id), ['emoji.fox']);
  assert.equal('rare' in PACKS.emoji.badges[0], false);
  cat.sets[0].badges.push('x');
  assert.ok(!PACKS.emoji.sets[0].badges.includes('x'));
});

test('custom badges are cleaned, deduped and capped', () => {
  const cat = buildCatalog({
    packs: [],
    custom: [
      { label: '  Sponsor <b>Acme</b>\u0007 ', icon: '🏢' },
      { label: 'sponsor bacme b', icon: '🎁' },
      { label: 'Speaker', icon: '<script>' },
      { label: 'Organizer', icon: '' },
      { label: 'A very long label that keeps going', icon: '🎤🎤🎤🎤🎤' },
      { label: 'Café', icon: 'si:redis' },
      { label: '<>' },
      { label: 'Volunteer' },
      { label: 'Host', icon: '🏠' },
    ],
  });
  assert.deepEqual(cat.badges.map((b) => [b.id, b.label, b.icon]), [
    ['custom.sponsor-bacme-b', 'Sponsor bAcme/b', '🏢'],
    ['custom.speaker', 'Speaker', '⭐'],
    ['custom.organizer', 'Organizer', '⭐'],
    ['custom.a-very-long-label-that-k', 'A very long label that k', '⭐'],
    ['custom.cafe', 'Café', '⭐'],
    ['custom.volunteer', 'Volunteer', '⭐'],
    ['custom.host', 'Host', '🏠'],
  ]);
  const many = Array.from({ length: 80 }, (_, i) => ({ label: `B${i}` }));
  assert.equal(buildCatalog({ packs: [], custom: many }).badges.length, 50);
});

test('custom sets keep known badges and need 2-6 of them', () => {
  const cat = buildCatalog({
    custom: [{ label: 'Speaker' }],
    sets: [
      { label: 'VIP', badges: ['custom.speaker', 'emoji.fox', 'emoji.fox', 'db.nope'] },
      { label: 'Lonely', badges: ['emoji.fox', 'db.nope'] },
      { label: 'Huge', badges: PACKS.emoji.badges.slice(0, 7).map((b) => b.id) },
      { label: 'vip', badges: ['emoji.panda', 'emoji.lion'] },
      { label: '<>', badges: ['emoji.panda', 'emoji.lion'] },
    ],
  });
  const custom = cat.sets.filter((s) => s.id.startsWith('custom-set.'));
  assert.deepEqual(custom, [{ id: 'custom-set.vip', label: 'VIP', badges: ['custom.speaker', 'emoji.fox'] }]);
});

test('fewer than 6 badges throws', () => {
  assert.throws(() => buildCatalog({ packs: [], custom: [{ label: 'a' }, { label: 'b' }] }), /No badges/);
  assert.equal(buildCatalog({ packs: [], custom: 'abcdef'.split('').map((label) => ({ label })) }).badges.length, 6);
});

test('custom role badges keep a valid role only', async () => {
  const { buildCatalog: bc } = await import('../src/badges.js');
  const c = bc({ packs: ['emoji'], custom: [{ label: 'Acme', icon: '🏢', role: 'sponsor' }, { label: 'Bad', icon: '⭐', role: 'admin' }] });
  assert.equal(c.badges.find((b) => b.id === 'custom.acme').role, 'sponsor');
  assert.equal('role' in c.badges.find((b) => b.id === 'custom.bad'), false);
});
