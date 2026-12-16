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

const STATS_DELAY_MS = 2000;
const enc = new TextEncoder();

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to, 'cache-control': 'no-store' } });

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
      ...this.settings, eventName: this.settings.eventName || this.roomName,
    };
  }
  liveConfig() {
    return { ...this.settings, eventName: this.settings.eventName || this.roomName };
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
      });
    }
    if (req.method === 'GET' && action === 'players') {
      return json(200, [...game.players.values()].map((p) => ({ ...game.publicPlayer(p), code: p.code })));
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
    if (action === 'rules') {
      const pub = await this.commit(game.newRulesEvent(body, Date.now()));
      return json(200, pub.rules);
    }
    if (action === 'rename') {
      await this.commit(game.newRenameEvent(String(body.id ?? ''), body.name, Date.now()));
      return json(200, { ok: true });
    }
    if (action === 'command') {
      if (!['awards', 'hideAwards', 'replay', 'live'].includes(body.cmd)) throw new GameError('bad_cmd', 'Unknown command');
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
      this.broadcast('snapshot', this.game.snapshot());
      this.lastStats = null;
      this.broadcast('stats', this.stats());
      return json(200, { ok: true, keptRules: keepRules ? changed : {} });
    }
    return json(404, { error: 'not_found' });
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
      if (/^\d{4}$/.test(String(target ?? '').trim())) this.limit(this.limits.codeGuessPerPlayer, me.id);
      const pub = await this.commit(this.game.newConnectEvent(tok, target, Date.now()));
      return json(200, {
        with: this.game.publicPlayer(this.game.players.get(pub.b)), pts: pub.pts[me.id], bounty: pub.bounty, rainbow: pub.rainbow.includes(me.id),
      });
    }
    const adm = p.match(/^\/api\/admin\/(\w+)$/);
    if (adm) return this.admin(req, url, adm[1]);
    if (!get) return json(405, { error: 'method' });

    if (p === '/api/config') return json(200, this.publicConfig(url));
    if (p === '/api/me') return json(200, game.me(this.token(req)));
    if (p === '/api/player') {
      const q = game.players.get(url.searchParams.get('id') ?? '');
      return q ? json(200, game.publicPlayer(q)) : json(404, { error: 'no_player' });
    }
    if (p === '/api/state') return json(200, { ...game.snapshot(), stats: this.stats() });
    if (p === '/api/log') return json(200, { teams: game.snapshot().teams, events: game.publicLog });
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
