// Worker entry. Static files come from Workers Static Assets; the paths listed
// in wrangler.jsonc `assets.run_worker_first` arrive here.
export { GameRoom } from './room.js';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // /c/<id>: someone's personal QR opened by a phone camera app → the phone page.
    if (url.pathname.startsWith('/c/')) return env.ASSETS.fetch(new Request(new URL('/', url), req));
    // Everything dynamic goes to the one game room.
    return env.ROOM.get(env.ROOM.idFromName('main')).fetch(req);
  },
};
