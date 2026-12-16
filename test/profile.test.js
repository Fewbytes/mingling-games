import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, cleanLink } from '../src/game.js';
import { Auth } from '../src/auth.js';

test('cleanLink allows only https profile links on known hosts', () => {
  assert.equal(cleanLink('linkedin.com/in/ada'), 'https://linkedin.com/in/ada');
  assert.equal(cleanLink('https://il.linkedin.com/in/ada#x'), 'https://il.linkedin.com/in/ada');
  assert.equal(cleanLink('http://github.com/ada'), 'https://github.com/ada');
  assert.equal(cleanLink('https://x.com/ada'), 'https://x.com/ada');
  assert.equal(cleanLink('https://evil.com/github.com'), '');
  assert.equal(cleanLink('https://github.com.evil.com/ada'), '');
  assert.equal(cleanLink('javascript:alert(1)'), '');
  assert.equal(cleanLink('https://user:pw@github.com/ada'), '');
  assert.equal(cleanLink('https://github.com/'), '');
  assert.equal(cleanLink(''), '');
});

test('join stores profile only when shared', () => {
  const g = new Game();
  const verified = { provider: 'github', url: 'https://github.com/ada', avatar: 'https://avatars.example/ada.png' };
  const shared = g.newJoinEvent({ name: 'Ada', share: true }, 0, verified);
  assert.deepEqual(shared.attrs.profile, { provider: 'github', url: 'https://github.com/ada', avatar: 'https://avatars.example/ada.png' });
  const hidden = g.newJoinEvent({ name: 'Ada', share: false, link: 'github.com/ada' }, 0, verified);
  assert.equal(hidden.attrs.profile, undefined);
  const typed = g.newJoinEvent({ name: 'Bo', link: 'linkedin.com/in/bo' }, 0);
  assert.deepEqual(typed.attrs.profile, { provider: null, url: 'https://linkedin.com/in/bo', avatar: '' });
  const bad = g.newJoinEvent({ name: 'Cy', link: 'https://evil.com' }, 0, { provider: 'x', avatar: 'javascript:1' });
  assert.equal(bad.attrs.profile, undefined);
});

test('met list exposes link and avatar to people you met', () => {
  const g = new Game();
  const a = g.newJoinEvent({ name: 'Ada', link: 'github.com/ada' }, 0);
  const b = g.newJoinEvent({ name: 'Bo' }, 1);
  g.apply(a); g.apply(b);
  g.apply(g.newConnectEvent(b.attrs.token, a.a, 2));
  assert.equal(g.me(b.attrs.token).met[0].link, 'https://github.com/ada');
});

test('auth: only configured providers; full code flow with mocked provider', async (t) => {
  const auth = new Auth({ GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'sec', X_CLIENT_ID: 'xid' });
  assert.deepEqual(auth.enabled().map((p) => p.id), ['github']);
  assert.equal(auth.startUrl('x', 'https://h'), null);

  const start = new URL(auth.startUrl('github', 'https://h'));
  assert.equal(start.searchParams.get('redirect_uri'), 'https://h/auth/github/callback');
  const state = start.searchParams.get('state');

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    calls.push([String(url), opts]);
    if (String(url).includes('access_token')) return new Response(JSON.stringify({ access_token: 'tok' }));
    return new Response(JSON.stringify({ login: 'ada', name: 'Ada L', html_url: 'https://github.com/ada', avatar_url: 'https://a/x.png', company: 'Analytical' }));
  });
  const id = await auth.callback('github', new URLSearchParams({ code: 'c', state }), 'https://h');
  assert.equal(calls[0][1].body.get('client_secret'), 'sec');
  assert.equal(calls[1][1].headers.authorization, 'Bearer tok');
  assert.equal(auth.peek(id).name, 'Ada L');
  assert.equal(auth.take(id).handle, 'ada');
  assert.equal(auth.peek(id), null);
  // state is single-use
  await assert.rejects(auth.callback('github', new URLSearchParams({ code: 'c', state }), 'https://h'), /expired/);
});

import { validSlug, slugify, roomFromState } from '../src/rooms.js';

test('event slugs: validation, slugify, OAuth state routing', () => {
  assert.ok(validSlug('devops-tlv-2027'));
  assert.ok(!validSlug('a'));
  assert.ok(!validSlug('Bad'));
  assert.ok(!validSlug('admin'));
  assert.ok(!validSlug('trailing-'));
  assert.ok(!validSlug('../x'));
  assert.equal(slugify('DevOps Days TLV 2027!'), 'devops-days-tlv-2027');
  assert.equal(slugify('Café  Meetup'), 'cafe-meetup');
  assert.equal(roomFromState('devops-tlv.abc123'), 'devops-tlv');
  assert.equal(roomFromState('admin.abc'), null);
  assert.equal(roomFromState(''), null);
});

test('auth start embeds the event in state', () => {
  const auth = new Auth({ GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'sec' });
  const u = new URL(auth.startUrl('github', 'https://h', 'meetup-1'));
  assert.equal(roomFromState(u.searchParams.get('state')), 'meetup-1');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://h/auth/github/callback');
});
