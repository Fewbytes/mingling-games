// Worker entry: routes each event (/e/<slug>/...) to its own GameRoom Durable
// Object and serves the shared static pages. Paths in wrangler.jsonc
// `assets.run_worker_first` arrive here; everything else is a plain asset.
import { Rooms, roomFromState } from './rooms.js';

export { GameRoom } from './room.js';

const EVENT_RE = /^\/e\/([^/]+)(\/.*)?$/;
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// Page paths inside an event, mapped to the shared asset that renders them.
const PAGES = { '/': '/phone', '/display': '/display', '/print': '/print', '/admin': '/event-admin' };

function isAdmin(req, env) {
  const want = env.ADMIN_TOKEN;
  const got = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!want || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

async function notFound(env, url) {
  const page = await env.ASSETS.fetch(new Request(new URL('/404', url)));
  return new Response(page.body, { status: 404, headers: page.headers });
}

function toRoom(env, req, room, path) {
  const url = new URL(req.url);
  const fwd = new Request(new URL(path + url.search, url.origin), req);
  fwd.headers.set('x-mingle-room', room.slug);
  fwd.headers.set('x-mingle-room-name', encodeURIComponent(room.name));
  return env.ROOM.get(env.ROOM.idFromName(room.slug)).fetch(fwd);
}

async function roomsApi(req, env, rooms, path) {
  if (path === '/api/rooms' && req.method === 'GET') return json(200, await rooms.listActive());
  if (!env.ADMIN_TOKEN) return json(404, { error: 'not_found' });
  if (!isAdmin(req, env)) return json(401, { error: 'bad_admin', message: 'Wrong operator token' });
  if (path === '/api/admin/rooms' && req.method === 'GET') return json(200, await rooms.listAll());
  if (path === '/api/admin/rooms' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const out = await rooms.create(body);
    return out.error ? json(400, { error: 'bad_room', message: out.error }) : json(200, out.room);
  }
  const m = path.match(/^\/api\/admin\/rooms\/([^/]+)$/);
  if (m && req.method === 'PATCH') {
    const room = await rooms.update(m[1], await req.json().catch(() => ({})));
    return room ? json(200, room) : json(404, { error: 'not_found' });
  }
  return json(404, { error: 'not_found' });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    const rooms = new Rooms(env.DB);

    if (path === '/api/rooms' || path.startsWith('/api/admin/rooms')) return roomsApi(req, env, rooms, path);

    // The one OAuth callback URL registered with providers; state names the event.
    if (/^\/auth\/\w+\/callback$/.test(path)) {
      const room = await rooms.get(roomFromState(url.searchParams.get('state')));
      return room ? toRoom(env, req, room, path) : Response.redirect(new URL('/?authError=Login%20expired', url), 302);
    }

    const m = path.match(EVENT_RE);
    if (!m) {
      // Scripts and styles (/display.js, /phone.css, …) share a prefix with the
      // blocked bare page paths; let real files through.
      if (/\.[a-z0-9]+$/i.test(path)) return env.ASSETS.fetch(req);
      return notFound(env, url);
    }
    const room = await rooms.get(m[1]);
    if (!room) return notFound(env, url);
    const rest = m[2] ?? '';
    if (rest === '') return Response.redirect(new URL(`/e/${room.slug}/${url.search}`, url), 301);

    if (rest.startsWith('/api/') || rest === '/events' || rest.startsWith('/auth/')) return toRoom(env, req, room, rest);

    // Someone's personal QR opened by a phone camera app → the phone page.
    const page = rest.startsWith('/c/') ? '/phone' : PAGES[rest.replace(/(.)\/$/, '$1')];
    if (!page) return notFound(env, url);
    const res = await env.ASSETS.fetch(new Request(new URL(page, url), req));
    // Event pages are tiny and change on deploy; don't let browsers keep stale copies.
    const out = new Response(res.body, res);
    out.headers.set('cache-control', 'no-cache');
    return out;
  },
};
