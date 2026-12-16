// Optional "fill in my details" OAuth. A provider is enabled only when both its
// client id and secret are set. Access tokens are used once to read the profile
// and then dropped; only the profile fields the player keeps are stored.
import { randomBytes, createHash } from 'node:crypto';

const TTL_MS = 15 * 60 * 1000;

async function getJson(url, token, headers = {}) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...headers } });
  if (!res.ok) throw new Error(`profile fetch failed: ${res.status}`);
  return res.json();
}

export const PROVIDERS = {
  github: {
    label: 'GitHub',
    env: 'GITHUB',
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    scope: 'read:user',
    async profile(tok) {
      const u = await getJson('https://api.github.com/user', tok, { 'user-agent': 'mingle-graph' });
      return { name: u.name || u.login, handle: u.login, url: u.html_url, avatar: u.avatar_url, topic: u.company || '' };
    },
  },
  linkedin: {
    label: 'LinkedIn',
    env: 'LINKEDIN',
    authorize: 'https://www.linkedin.com/oauth/v2/authorization',
    token: 'https://www.linkedin.com/oauth/v2/accessToken',
    scope: 'openid profile',
    // OpenID userinfo has no public profile URL; players can paste theirs.
    async profile(tok) {
      const u = await getJson('https://api.linkedin.com/v2/userinfo', tok);
      return { name: u.name || [u.given_name, u.family_name].filter(Boolean).join(' '), handle: '', url: '', avatar: u.picture || '' };
    },
  },
  x: {
    label: 'X',
    env: 'X',
    authorize: 'https://x.com/i/oauth2/authorize',
    token: 'https://api.x.com/2/oauth2/token',
    scope: 'users.read tweet.read',
    pkce: true,
    basicAuth: true,
    async profile(tok) {
      const { data: u } = await getJson('https://api.x.com/2/users/me?user.fields=profile_image_url', tok);
      return { name: u.name, handle: `@${u.username}`, url: `https://x.com/${u.username}`, avatar: u.profile_image_url || '' };
    },
  },
};

export class Auth {
  constructor(env = process.env) {
    this.creds = {};
    for (const [id, p] of Object.entries(PROVIDERS)) {
      const cid = env[`${p.env}_CLIENT_ID`], secret = env[`${p.env}_CLIENT_SECRET`];
      if (cid && secret) this.creds[id] = { cid, secret };
    }
    this.states = new Map(); // state -> {provider, verifier, exp}
    this.prefills = new Map(); // id -> {profile, exp}
  }

  enabled() {
    return Object.keys(this.creds).map((id) => ({ id, label: PROVIDERS[id].label }));
  }

  sweep() {
    const now = Date.now();
    for (const m of [this.states, this.prefills]) for (const [k, v] of m) if (v.exp < now) m.delete(k);
  }

  // `room` prefixes the state ("<room>.<random>") so the shared callback URL
  // can be routed back to the event that started the login.
  startUrl(provider, baseUrl, room = '') {
    const p = PROVIDERS[provider], c = this.creds[provider];
    if (!p || !c) return null;
    this.sweep();
    const state = `${room ? `${room}.` : ''}${randomBytes(16).toString('base64url')}`;
    const verifier = randomBytes(32).toString('base64url');
    this.states.set(state, { provider, verifier, exp: Date.now() + TTL_MS });
    const q = new URLSearchParams({
      response_type: 'code', client_id: c.cid, redirect_uri: `${baseUrl}/auth/${provider}/callback`, scope: p.scope, state,
    });
    if (p.pkce) {
      q.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
      q.set('code_challenge_method', 'S256');
    }
    return `${p.authorize}?${q}`;
  }

  // Returns a prefill id the phone can redeem for the profile.
  async callback(provider, params, baseUrl) {
    const st = this.states.get(params.get('state') ?? '');
    this.states.delete(params.get('state') ?? '');
    if (!st || st.provider !== provider || st.exp < Date.now()) throw new Error('Login expired, please try again');
    if (params.get('error')) throw new Error('Login was cancelled');
    const p = PROVIDERS[provider], c = this.creds[provider];
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: params.get('code') ?? '', redirect_uri: `${baseUrl}/auth/${provider}/callback`,
    });
    const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (p.basicAuth) headers.authorization = `Basic ${btoa(`${c.cid}:${c.secret}`)}`;
    else { body.set('client_id', c.cid); body.set('client_secret', c.secret); }
    if (p.pkce) body.set('code_verifier', st.verifier);
    const res = await fetch(p.token, { method: 'POST', headers, body });
    const tok = await res.json().catch(() => ({}));
    if (!res.ok || !tok.access_token) throw new Error(`${p.label} login failed`);
    const profile = { provider, ...(await p.profile(tok.access_token)) };
    const id = randomBytes(16).toString('base64url');
    this.prefills.set(id, { profile, exp: Date.now() + TTL_MS });
    return id;
  }

  peek(id) {
    return this.prefills.get(id)?.profile ?? null;
  }

  take(id) {
    const v = this.prefills.get(id);
    this.prefills.delete(id);
    return v?.profile ?? null;
  }
}
