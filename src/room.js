// GameRoom: one Durable Object per event (named by the event slug) owns that
// event's live game. The Worker validates the event and passes its slug and
// name in x-mingle-room / x-mingle-room-name.
// - Game state lives in memory and is rebuilt from D1 on start.
// - Every accepted event is applied in memory first, synchronously right after
//   it is validated (so concurrent requests cannot both pass a dedupe check),
//   then appended to D1 through a serialized write chain. The broadcast and
//   the HTTP reply wait for that write to succeed.
// - Big screens subscribe over SSE.
import { DurableObject } from 'cloudflare:workers';
import { Game, GameError, RULES, EDITABLE_RULES, cleanText } from './game.js';
import { RateLimiter } from './ratelimit.js';
import { Auth } from './auth.js';
import { QR_TARGET_RE, CODE_PERIOD_MS, windowOf, verifyQr, verifyQrSince, rotatingCode, codeDigits } from '../public/rotate.js';
import { PACKS, DEFAULT_PACKS, buildCatalog } from './badges.js';

const NEW_PLAYER_QR_GRACE_MS = 5 * 60_000;

const STATS_DELAY_MS = 2000;
// Big screens reconnect at least this often, so after a deploy an instance
// still running old code drains instead of living on with open streams.
const SSE_MAX_MS = 10 * 60_000;
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = new TextEncoder();

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store' } });

// Event logo: the operator page shrinks the image to a PNG/JPEG/WebP of at
// most 512 px before upload; anything else is refused. SVG is never stored
// (it can carry script), the browser rasterises it first.
const LOGO_MAX = 512 * 1024;
const LOGO_TYPES = {
  'image/png': [0x89, 0x50, 0x4e, 0x47],
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/webp': [0x52, 0x49, 0x46, 0x46],
};
function logoType(bytes) {
  for (const [type, magic] of Object.entries(LOGO_TYPES)) if (magic.every((b, i) => bytes[i] === b)) return type;
  return null;
}

async function readBody(req, max = 4096) {
  const text = await req.text();
  if (text.length > max) throw new GameError('too_big', 'Body too large', 413);
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new GameError('bad_json', 'Invalid JSON'); }
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.noLimits = env.NO_RATELIMIT === '1';
    this.publicUrl = (env.PUBLIC_URL ?? '').replace(/\/+$/, '');
    // Operator settings: env gives the defaults, /admin changes are kept in DO storage.
    this.settings = {
      eventName: '',
      showJoinQr: !/^(0|false|no|off)$/i.test(env.SHOW_JOIN_QR ?? '1'),
      joinsOpen: true,
      connectsOpen: true,
    };
    this.auth = new Auth(env);
    this.limits = {
      // Generous: a whole venue's Wi-Fi often shares one public IP.
      joinPerIp: new RateLimiter({ capacity: 80, perSecond: 2 }),
      connectPerPlayer: new RateLimiter({ capacity: 4, perSecond: 1 / 3 }),
      codeGuessPerPlayer: new RateLimiter({ capacity: 6, perSecond: 1 / 10 }),
      adminPerIp: new RateLimiter({ capacity: 10, perSecond: 1 / 6 }),
    };
    this.clients = new Set();
    this.writes = Promise.resolve();
    this.statsTimer = null;
    this.pingTimer = null;
    this.lastStats = null;
    this.room = null; // event slug, learned from the first request
    this.roomName = '';
    this.game = null;
    this.codeCache = new Map(); // "<window>:<digits>:<players>" -> Map(code -> [playerId])
  }

  async load() {
    Object.assign(this.settings, (await this.ctx.storage.get('settings')) ?? {});
    const game = new Game();
    const { results } = await this.env.DB.prepare('SELECT t, type, a, b, attrs FROM events WHERE room = ? ORDER BY seq').bind(this.room).all();
    for (const r of results) {
      game.apply({ t: r.t, type: r.type, a: r.a, ...(r.b && { b: r.b }), ...(r.attrs && { attrs: JSON.parse(r.attrs) }) });
    }
    this.game = game;
    this.lastStats = null;
    console.log(`[${this.room}] loaded ${results.length} events (${game.players.size} players, ${game.edges.size} connections)`);
  }

  // Every event plays with badges: a new (or reset, or pre-badges) event gets
  // the operator's saved theme, or the default packs.
  theme() {
    const t = this.settings.badgeTheme;
    return { packs: t?.packs ?? DEFAULT_PACKS, custom: t?.custom ?? [], rare: t?.rare ?? [], sets: t?.sets ?? [] };
  }
  async ensureTheme() {
    if (this.game.catalog) return;
    let catalog;
    try { catalog = buildCatalog(this.theme()); } catch { catalog = buildCatalog({ packs: DEFAULT_PACKS }); }
    await this.commit(this.game.newBadgesEvent(catalog, Date.now()));
  }

  // ---------- events ----------
  async commit(ev) {
    const pub = this.game.apply(ev); // synchronous with validation: no await in between
    const write = this.writes.then(() =>
      this.env.DB.prepare('INSERT INTO events (room, t, type, a, b, attrs) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(this.room, ev.t, ev.type, ev.a, ev.b ?? null, ev.attrs ? JSON.stringify(ev.attrs) : null)
        .run());
    this.writes = write.catch(() => {});
    try {
      await write;
    } catch (err) {
      // Memory is ahead of the database: rebuild from what was really stored.
      console.error('D1 write failed, reloading', err);
      await this.ctx.blockConcurrencyWhile(() => this.load());
      this.broadcast('snapshot', this.game.snapshot());
      throw new GameError('unavailable', 'Could not save, please try again', 503);
    }
    this.broadcast(pub.type, pub);
    this.scheduleStats();
    return pub;
  }

  // ---------- SSE ----------
  send(client, event, data) {
    client.writer.write(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)).catch(() => this.drop(client));
  }
  broadcast(event, data) {
    for (const c of this.clients) this.send(c, event, data);
  }
  drop(client) {
    if (!this.clients.delete(client)) return;
    clearTimeout(client.timer);
    client.writer.close().catch(() => {});
    if (!this.clients.size && this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }
  stats() {
    return (this.lastStats ??= this.game.stats());
  }
  scheduleStats() {
    this.lastStats = null;
    if (this.statsTimer || !this.clients.size) return;
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null;
      this.broadcast('stats', this.stats());
    }, STATS_DELAY_MS);
  }
  subscribe(req) {
    const { readable, writable } = new TransformStream();
    const client = { writer: writable.getWriter() };
    this.clients.add(client);
    req.signal?.addEventListener('abort', () => this.drop(client));
    client.timer = setTimeout(() => this.drop(client), SSE_MAX_MS + Math.random() * 120_000);
    client.writer.write(enc.encode('retry: 2000\n\n')).catch(() => this.drop(client));
    this.send(client, 'snapshot', this.game.snapshot());
    this.send(client, 'stats', this.stats());
    this.send(client, 'config', this.liveConfig());
    this.pingTimer ??= setInterval(() => {
      for (const c of this.clients) c.writer.write(enc.encode(': ping\n\n')).catch(() => this.drop(c));
    }, 15000);
    return new Response(readable, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
    });
  }

  publicConfig(url) {
    return {
      baseUrl: this.baseUrl(url), room: this.room, providers: this.auth.enabled(),
      serverTime: Date.now(), codeDigits: this.codeDigits(), ...this.liveConfig(),
    };
  }
  // Current length of personal codes; grows with the event (public/rotate.js).
  codeDigits() {
    return codeDigits(this.game?.players.size ?? 0);
  }
  meJson(tok) {
    return { ...this.game.me(tok), codeDigits: this.codeDigits(), build: this.build };
  }
  liveConfig() {
    const { badgeTheme, ...s } = this.settings;
    return { ...s, eventName: this.settings.eventName || this.roomName, build: this.build };
  }
  // Deployed version; pages that loaded under another one reload.
  get build() {
    return this.env.CF_VERSION_METADATA?.id ?? 'dev';
  }

  // ---------- role badges (sponsor booth staff, speakers, organizers) ----------
  // A staff link carries "<badge>.<key>", key = HMAC(ADMIN_TOKEN, room|badge):
  // anyone who opens it and joins gets the role badge. Revoke in the people list.
  async claimKey(badge) {
    const secret = this.env.ADMIN_TOKEN;
    if (!secret) return null;
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`claim|${this.room}|${badge}`)));
    return b64url(mac.slice(0, 12));
  }
  async staffLinks(url) {
    const out = [];
    for (const b of this.game.catalog?.badges ?? []) {
      if (!b.role) continue;
      const k = await this.claimKey(b.id);
      if (k) out.push({ badge: b.id, label: b.label, icon: b.icon, role: b.role, url: `${this.baseUrl(url)}${this.base}/?claim=${encodeURIComponent(`${b.id}.${k}`)}` });
    }
    return out;
  }
  get base() {
    return `/e/${this.room}`;
  }

  // ---------- operator ----------
  isAdmin(req) {
    const want = this.env.ADMIN_TOKEN;
    const got = this.token(req);
    if (!want || got.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  }

  async admin(req, url, action) {
    if (!this.env.ADMIN_TOKEN) return json(404, { error: 'not_found' });
    this.limit(this.limits.adminPerIp, `admin:${req.headers.get('cf-connecting-ip') ?? '?'}`);
    if (!this.isAdmin(req)) throw new GameError('bad_admin', 'Wrong operator token', 401);
    this.limits.adminPerIp.buckets.delete(`admin:${req.headers.get('cf-connecting-ip') ?? '?'}`); // only failures count
    const game = this.game;

    if (req.method === 'GET' && action === 'status') {
      return json(200, {
        room: this.room, roomName: this.roomName,
        players: game.players.size, connections: game.edges.size, events: game.publicLog.length,
        displays: this.clients.size, settings: this.settings, rules: game.rules, defaultRules: RULES,
        editableRules: EDITABLE_RULES, baseUrl: this.baseUrl(url), providers: this.auth.enabled(),
        badges: {
          theme: this.theme(), count: game.catalog?.badges.length ?? 0, trades: game.trades.size,
          staff: await this.staffLinks(url),
        },
        packs: Object.values(PACKS).map((pk) => ({ id: pk.id, label: pk.label, badges: pk.badges.map((b) => ({ id: b.id, label: b.label, icon: b.icon })), sets: pk.sets.length })),
      });
    }
    if (req.method === 'GET' && action === 'players') {
      const w = windowOf(Date.now(), CODE_PERIOD_MS);
      const d = this.codeDigits();
      return json(200, await Promise.all([...game.players.values()].map(async (p) =>
        ({ ...game.publicPlayer(p), code: await rotatingCode(p.token, p.id, w, d) }))));
    }
    if (req.method === 'GET' && action === 'export') {
      const { results } = await this.env.DB.prepare('SELECT seq, t, type, a, b, attrs FROM events WHERE room = ? ORDER BY seq').bind(this.room).all();
      const events = results.map((r) => {
        const attrs = r.attrs ? JSON.parse(r.attrs) : undefined;
        if (attrs) delete attrs.token; // never hand out player tokens
        return { seq: r.seq, t: r.t, type: r.type, a: r.a, ...(r.b && { b: r.b }), ...(attrs && { attrs }) };
      });
      return new Response(JSON.stringify({ room: this.room, exportedAt: Date.now(), settings: this.settings, events }, null, 1), {
        headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="mingle-${this.room}-${new Date().toISOString().slice(0, 10)}.json"` },
      });
    }
    if (action === 'logo' && req.method === 'DELETE') {
      await this.ctx.storage.delete('logo');
      delete this.settings.logo;
      await this.ctx.storage.put('settings', this.settings);
      this.broadcast('config', this.liveConfig());
      return json(200, { ok: true });
    }
    if (action === 'logo' && req.method === 'POST') {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (bytes.length > LOGO_MAX) throw new GameError('too_big', 'Logo too large (max 512 KB)', 413);
      const type = logoType(bytes);
      if (!type) throw new GameError('bad_logo', 'Logo must be a PNG, JPEG or WebP image');
      await this.ctx.storage.put('logo', { type, bytes });
      this.settings.logo = Date.now(); // version, so pages can cache the image forever
      await this.ctx.storage.put('settings', this.settings);
      this.broadcast('config', this.liveConfig());
      return json(200, { logo: this.settings.logo });
    }
    if (req.method !== 'POST') return json(405, { error: 'method' });
    const body = await readBody(req);

    if (action === 'settings') {
      const s = this.settings;
      if (body.eventName !== undefined) s.eventName = cleanText(body.eventName, 60);
      for (const k of ['showJoinQr', 'joinsOpen', 'connectsOpen']) if (body[k] !== undefined) s[k] = !!body[k];
      await this.ctx.storage.put('settings', s);
      this.broadcast('config', this.liveConfig());
      return json(200, s);
    }
    if (action === 'badges') {
      // {packs, custom, rare, sets}: change the event's badge theme.
      const theme = {
        packs: Array.isArray(body.packs) ? body.packs.map(String).slice(0, 20) : DEFAULT_PACKS,
        custom: Array.isArray(body.custom) ? body.custom.slice(0, 50) : [],
        rare: Array.isArray(body.rare) ? body.rare.map(String).slice(0, 200) : [],
        sets: Array.isArray(body.sets) ? body.sets.slice(0, 20) : [],
      };
      let catalog;
      try { catalog = buildCatalog(theme); } catch (e) { throw new GameError('bad_badges', e.message); }
      await this.commit(game.newBadgesEvent(catalog, Date.now()));
      this.settings.badgeTheme = theme;
      await this.ctx.storage.put('settings', this.settings);
      this.broadcast('snapshot', game.snapshot());
      return json(200, { count: game.catalog.badges.length });
    }
    if (action === 'reload') {
      // Re-read the event log from D1 (after importing or editing rows directly).
      await this.writes;
      await this.ctx.blockConcurrencyWhile(() => this.load());
      await this.ensureTheme();
      this.broadcast('snapshot', this.game.snapshot());
      this.lastStats = null;
      this.broadcast('stats', this.stats());
      return json(200, { players: this.game.players.size, connections: this.game.edges.size, trades: this.game.trades.size });
    }
    if (action === 'rules') {
      const pub = await this.commit(game.newRulesEvent(body, Date.now()));
      return json(200, pub.rules);
    }
    if (action === 'rename') {
      await this.commit(game.newRenameEvent(String(body.id ?? ''), body.name, Date.now()));
      return json(200, { ok: true });
    }
    if (action === 'assign') {
      // {id, badge, on}: give or take back a role badge.
      await this.commit(game.newAssignEvent(String(body.id ?? ''), String(body.badge ?? ''), body.on !== false, Date.now()));
      return json(200, { ok: true });
    }
    if (action === 'command') {
      if (!['awards', 'hideAwards', 'replay', 'live'].includes(body.cmd)) throw new GameError('bad_cmd', 'Unknown command');
      if (body.cmd === 'awards') {
        // Awards use exact betweenness, even when big rooms cache it.
        this.lastStats = game.stats({ fresh: true });
        this.broadcast('stats', this.lastStats);
      }
      this.broadcast('command', { cmd: body.cmd, speed: Number(body.speed) || undefined });
      return json(200, { sent: this.clients.size });
    }
    if (action === 'reset') {
      if (body.confirm !== 'RESET') throw new GameError('confirm', 'Type RESET to confirm');
      const keepRules = body.keepRules !== false;
      const changed = Object.fromEntries(EDITABLE_RULES.filter((k) => game.rules[k] !== RULES[k]).map((k) => [k, game.rules[k]]));
      await this.writes;
      await this.env.DB.prepare('DELETE FROM events WHERE room = ?').bind(this.room).run();
      await this.ctx.blockConcurrencyWhile(() => this.load());
      if (keepRules && Object.keys(changed).length) await this.commit(this.game.newRulesEvent(changed, Date.now()));
      await this.ensureTheme(); // a reset game keeps the event's badge theme
      this.broadcast('snapshot', this.game.snapshot());
      this.lastStats = null;
      this.broadcast('stats', this.stats());
      return json(200, { ok: true, keptRules: keepRules ? changed : {} });
    }
    return json(404, { error: 'not_found' });
  }

  // ---------- rotating QR / code ----------
  // Personal QRs carry "<id>.<token>" and codes rotate (public/rotate.js), so a
  // photo of someone's QR or code stops working within a minute or two.
  async resolveTarget(me, target) {
    const now = Date.now();
    const qr = target.match(QR_TARGET_RE);
    if (qr) {
      const other = this.game.players.get(qr[1]);
      if (!other) throw new GameError('no_player', 'No player with that code', 404);
      const ok = (await verifyQr(other.token, other.id, qr[2], now))
        // Opened from the camera app before joining: the join form took a while.
        || (now - me.joinedAt < NEW_PLAYER_QR_GRACE_MS
          && (await verifyQrSince(other.token, other.id, qr[2], me.joinedAt - NEW_PLAYER_QR_GRACE_MS, now)));
      if (!ok) throw this.staleQr();
      return other.id;
    }
    // Typed codes: 4–6 digits, matched against codes of that length, so a phone
    // still showing a 4-digit code just after the event grew keeps working.
    if (/^\d{4,6}$/.test(target)) {
      this.limit(this.limits.codeGuessPerPlayer, me.id);
      const ids = new Set();
      const w = windowOf(now, CODE_PERIOD_MS);
      for (const win of [w, w - 1]) {
        for (const id of (await this.codesFor(win, target.length)).get(target) ?? []) ids.add(id);
      }
      const others = [...ids].filter((id) => id !== me.id);
      if (others.length > 1) throw new GameError('ambiguous', 'Two people have that code right now — scan the QR instead', 409);
      if (others.length === 1) return others[0];
      if (ids.has(me.id)) throw new GameError('self', "That's you!");
      throw new GameError('no_player', 'No player with that code', 404);
    }
    // A bare player id is an old static QR (or a screenshot of one).
    if (this.game.players.has(target)) throw this.staleQr();
    throw new GameError('no_player', 'No player with that code', 404);
  }
  staleQr() {
    return new GameError('stale_qr', 'That code has expired — ask them to show it again', 410);
  }
  // code -> player ids for one code window and length; rebuilt when someone joins.
  async codesFor(win, digits) {
    const key = `${win}:${digits}:${this.game.players.size}`;
    let m = this.codeCache.get(key);
    if (!m) {
      m = (async () => {
        const out = new Map();
        await Promise.all([...this.game.players.values()].map(async (p) => {
          const c = await rotatingCode(p.token, p.id, win, digits);
          out.set(c, [...(out.get(c) ?? []), p.id]);
        }));
        return out;
      })();
      this.codeCache.set(key, m);
      if (this.codeCache.size > 8) this.codeCache.delete(this.codeCache.keys().next().value);
    }
    return m;
  }

  // ---------- HTTP ----------
  baseUrl(url) {
    return this.publicUrl || url.origin;
  }
  limit(limiter, key) {
    if (!this.noLimits && !limiter.take(key)) throw new GameError('slow_down', 'Too fast, try again in a few seconds', 429);
  }
  token(req) {
    return (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  }

  async fetch(req) {
    try {
      const room = req.headers.get('x-mingle-room');
      if (!room) return json(400, { error: 'no_room' });
      this.roomName = decodeURIComponent(req.headers.get('x-mingle-room-name') ?? '') || this.roomName;
      if (!this.game) {
        this.room = room;
        await this.ctx.blockConcurrencyWhile(async () => { if (!this.game) await this.load(); });
        await this.ensureTheme();
      }
      return await this.route(req);
    } catch (err) {
      if (err instanceof GameError) return json(err.status, { error: err.code, message: err.message });
      console.error(err);
      return json(500, { error: 'internal', message: 'Server error' });
    }
  }

  async route(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    const game = this.game;
    const get = req.method === 'GET' || req.method === 'HEAD';

    if (req.method === 'POST' && p === '/api/join') {
      if (!this.settings.joinsOpen) throw new GameError('closed', 'Joining is closed right now', 403);
      this.limit(this.limits.joinPerIp, req.headers.get('cf-connecting-ip') ?? '?');
      const body = await readBody(req);
      const verified = body.prefill ? this.auth.peek(String(body.prefill)) : null;
      const ev = game.newJoinEvent(body, Date.now(), verified);
      await this.commit(ev);
      if (body.prefill) this.auth.take(String(body.prefill));
      return json(200, { id: ev.a, token: ev.attrs.token, code: ev.attrs.code });
    }
    if (req.method === 'POST' && p === '/api/connect') {
      const tok = this.token(req);
      const me = game.byToken.get(tok);
      if (!me) throw new GameError('bad_token', 'Unknown player; join again', 401);
      if (!this.settings.connectsOpen) throw new GameError('closed', 'The game is paused. Check the big screen!', 403);
      this.limit(this.limits.connectPerPlayer, me.id);
      const { target } = await readBody(req);
      const otherId = await this.resolveTarget(me, String(target ?? '').trim());
      const pub = await this.commit(this.game.newConnectEvent(tok, otherId, Date.now()));
      const trade = pub.trade && { ...pub.trade, info: this.game.badgeInfo(pub.trade.badge) };
      return json(200, {
        with: this.game.publicPlayer(this.game.players.get(pub.b)), pts: pub.pts[me.id],
        met: pub.type === 'connect', ...(trade && { trade }),
      });
    }
    if (req.method === 'POST' && p === '/api/claim') {
      const tok = this.token(req);
      const me = game.byToken.get(tok);
      if (!me) throw new GameError('bad_token', 'Unknown player; join again', 401);
      this.limit(this.limits.codeGuessPerPlayer, me.id);
      const claim = String((await readBody(req)).claim ?? '');
      const dot = claim.lastIndexOf('.');
      const badge = claim.slice(0, dot);
      const want = dot > 0 ? await this.claimKey(badge) : null;
      if (!want || claim.slice(dot + 1) !== want) throw new GameError('bad_claim', 'That staff link is not valid for this event', 403);
      if (!me.holds.has(badge)) await this.commit(game.newAssignEvent(me.id, badge, true, Date.now()));
      return json(200, { ...this.meJson(tok), claimed: game.badgeInfo(badge) });
    }
    if (req.method === 'POST' && p === '/api/swap') {
      const tok = this.token(req);
      const { badge } = await readBody(req);
      await this.commit(game.newSwapEvent(tok, String(badge ?? ''), Date.now()));
      return json(200, this.meJson(tok));
    }
    const adm = p.match(/^\/api\/admin\/(\w+)$/);
    if (adm) return this.admin(req, url, adm[1]);
    if (!get) return json(405, { error: 'method' });

    if (p === '/api/config') return json(200, this.publicConfig(url));
    if (p === '/api/logo') {
      const logo = this.settings.logo && (await this.ctx.storage.get('logo'));
      if (!logo) return json(404, { error: 'no_logo' });
      return new Response(logo.bytes, {
        headers: {
          'content-type': logo.type,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'",
          // Pages ask for /api/logo?v=<version>; a new upload changes the URL.
          'cache-control': url.searchParams.get('v') === String(this.settings.logo) ? 'public, max-age=31536000, immutable' : 'no-cache',
        },
      });
    }
    if (p === '/api/me') return json(200, this.meJson(this.token(req)));
    if (p === '/api/player') {
      const q = game.players.get(url.searchParams.get('id') ?? '');
      return q ? json(200, game.publicPlayer(q)) : json(404, { error: 'no_player' });
    }
    if (p === '/api/state') return json(200, { ...game.snapshot(), stats: this.stats() });
    if (p === '/api/log') return json(200, { events: game.publicLog });
    if (p === '/api/prefill') {
      const prof = this.auth.peek(url.searchParams.get('id') ?? '');
      return prof ? json(200, prof) : json(404, { error: 'expired', message: 'Login expired, please try again' });
    }
    if (p === '/events') return this.subscribe(req);

    const am = p.match(/^\/auth\/(\w+)\/(start|callback)$/);
    if (am) {
      const [, provider, step] = am;
      if (step === 'start') {
        const to = this.auth.startUrl(provider, this.baseUrl(url), this.room);
        return to ? redirect(to) : json(404, { error: 'no_provider' });
      }
      try {
        const id = await this.auth.callback(provider, url.searchParams, this.baseUrl(url));
        return redirect(`${this.base}/?prefill=${encodeURIComponent(id)}`);
      } catch (err) {
        console.warn(`[${this.room}] auth ${provider}: ${err.message}`);
        return redirect(`${this.base}/?authError=${encodeURIComponent(err.message)}`);
      }
    }
    return json(404, { error: 'not_found' });
  }
}
