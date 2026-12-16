// Event ("room") registry in D1, plus helpers shared by the Worker and the DO.
import { cleanText } from './game.js';

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const RESERVED = new Set(['admin', 'api', 'auth', 'c', 'e', 'events', 'vendor', 'display', 'print', 'phone', 'static']);

export function validSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug) && !RESERVED.has(slug) && !slug.endsWith('-');
}

export function slugify(name) {
  return String(name ?? '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 31)
    .replace(/-+$/, '');
}

// OAuth `state` is "<slug>.<random>" so the one registered callback URL
// can be routed back to the right event.
export function roomFromState(state) {
  const slug = String(state ?? '').split('.')[0];
  return validSlug(slug) ? slug : null;
}

export class Rooms {
  constructor(db) {
    this.db = db;
  }

  // Positive lookups are cached briefly per isolate; misses are not, so a new
  // event works everywhere immediately.
  static cache = new Map();

  async get(slug) {
    if (!validSlug(slug)) return null;
    const hit = Rooms.cache.get(slug);
    if (hit && hit.exp > Date.now()) return hit.room;
    const room = await this.db.prepare('SELECT slug, name, created_at, archived FROM rooms WHERE slug = ?').bind(slug).first();
    if (room) Rooms.cache.set(slug, { room, exp: Date.now() + 30_000 });
    return room;
  }

  async listActive() {
    const { results } = await this.db.prepare('SELECT slug, name FROM rooms WHERE archived = 0 ORDER BY created_at DESC').all();
    return results;
  }

  async listAll() {
    const { results } = await this.db.prepare(`
      SELECT r.slug, r.name, r.created_at, r.archived,
        (SELECT count(*) FROM events e WHERE e.room = r.slug AND e.type = 'join') AS players,
        (SELECT count(*) FROM events e WHERE e.room = r.slug AND e.type = 'connect') AS connections,
        (SELECT max(t) FROM events e WHERE e.room = r.slug) AS last_event
      FROM rooms r ORDER BY r.created_at DESC`).all();
    return results;
  }

  async create({ slug, name }) {
    name = cleanText(name, 60);
    slug = slug ? String(slug).trim().toLowerCase() : slugify(name);
    if (!name) return { error: 'Event name is required' };
    if (!validSlug(slug)) return { error: 'URL id: 2-31 characters, lowercase letters, digits and dashes, and not a reserved word' };
    try {
      await this.db.prepare('INSERT INTO rooms (slug, name, created_at) VALUES (?, ?, ?)').bind(slug, name, Date.now()).run();
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err))) return { error: `An event with URL id "${slug}" already exists` };
      throw err;
    }
    return { room: { slug, name } };
  }

  async update(slug, { name, archived }) {
    const room = await this.get(slug);
    if (!room) return null;
    if (name !== undefined) {
      const n = cleanText(name, 60);
      if (n) await this.db.prepare('UPDATE rooms SET name = ? WHERE slug = ?').bind(n, slug).run();
    }
    if (archived !== undefined) await this.db.prepare('UPDATE rooms SET archived = ? WHERE slug = ?').bind(archived ? 1 : 0, slug).run();
    Rooms.cache.delete(slug);
    return this.get(slug);
  }
}
