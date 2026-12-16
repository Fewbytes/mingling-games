#!/usr/bin/env node
// Fake attendees for testing the display. Joins N players over time, then has
// them meet each other with a mild bias toward their own colour and toward
// popular people, like a real room. Local dev (.dev.vars) has rate limits off.
//
// In badge mode each fake player reads its own holdings/wants from /api/me
// (refreshed only when it acts), and the sim keeps a possibly stale map of
// badge -> holders built from those views, like asking around the room. With
// probability --hunt a player scans someone it believes holds a badge it
// wants; otherwise it meets a random new person as in plain mode.
//
//   node scripts/simulate.js --n 60 --rate 1.5 --url http://localhost:8787/e/<event>
//   node scripts/simulate.js --n 30 --rate 10 --url http://localhost:8787/e/<event> \
//     --badges emoji,databases --admin dev        # turn badge mode on first
import { parseArgs } from 'node:util';
import { qrTarget, rotatingCode, windowOf, CODE_PERIOD_MS } from '../public/rotate.js';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:8787/e/demo' }, // an event's base URL
    n: { type: 'string', default: '50' },
    rate: { type: 'string', default: '1' }, // events per second
    joinSpread: { type: 'string', default: '0.4' }, // share of the run spent on joins
    max: { type: 'string', default: '0' }, // stop after this many connections (0 = ~3 per person)
    hunt: { type: 'string', default: '0.6' }, // badge mode: chance a player goes after a known holder
    swap: { type: 'string', default: '0.1' }, // badge mode: chance to swap a want nobody seems to hold
    badges: { type: 'string' }, // comma list of pack ids: turn badge mode on (needs --admin)
    rare: { type: 'string' }, // comma list of badge ids to mark rare (with --badges)
    admin: { type: 'string' }, // admin token for --badges
  },
});
const N = Number(opt.n);
const RATE = Number(opt.rate);
const MAX_EDGES = Number(opt.max) || N * 3;
const HUNT = Number(opt.hunt);
const SWAP = Number(opt.swap);
const list = (v) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);

const FIRST = ['Ada', 'Ben', 'Chen', 'Dana', 'Eli', 'Fatma', 'Gil', 'Hana', 'Ido', 'Jo', 'Kai', 'Lior', 'Maya', 'Noa', 'Omer',
  'Priya', 'Quinn', 'Roni', 'Sam', 'Tal', 'Uri', 'Vera', 'Wen', 'Xavi', 'Yael', 'Zoe', 'Avi', 'Bea', 'Coby', 'Dror'];
const TOPICS = ['Rust', 'Kubernetes', 'LLMs', 'Postgres', 'Go', 'Observability', 'Frontend', 'Security', 'Data', 'SRE', ''];
const TEAMS = ['red', 'amber', 'green', 'blue', 'violet'];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body, token) {
  const res = await fetch(opt.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const players = [];
const byId = new Map();
const met = new Set();
const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// What the room "knows": badge -> ids of people seen holding it. Only updated
// from views we fetched, so it goes stale between a holder's own actions.
const holdersOf = new Map();
const stats = { trades: 0, rare: 0, sets: 0, swaps: 0, hunts: 0, huntMiss: 0, rejects: {}, codes: {} };
// Current length of personal codes, from the latest /api/me (grows with the event).
let codeDigits = 4;
const reject = (r) => {
  const code = r.body?.error ?? `http_${r.status}`;
  stats.rejects[code] = (stats.rejects[code] ?? 0) + 1;
  console.log(`  ! ${code}: ${r.body?.message ?? ''}`);
};

// Apply a /api/me payload to our copy of the player and the holders map.
function learn(p, me) {
  if (me?.codeDigits) codeDigits = me.codeDigits;
  if (!Array.isArray(me?.holds)) { p.holds = null; p.wants = []; return; } // not badge mode
  for (const b of p.holds ?? []) holdersOf.get(b)?.delete(p.id);
  p.holds = new Set(me.holds.map((b) => b.id));
  for (const b of p.holds) { if (!holdersOf.has(b)) holdersOf.set(b, new Set()); holdersOf.get(b).add(p.id); }
  p.wants = me.wants.map((b) => b.id);
  p.swapAt = me.swapAt ?? 0;
}

async function refresh(p) {
  const res = await fetch(`${opt.url}/api/me`, { headers: { authorization: `Bearer ${p.token}` } });
  if (res.ok) learn(p, await res.json());
}

async function join(i) {
  const name = `${pick(FIRST)} ${String.fromCharCode(65 + (i % 26))}.`;
  const r = await api('/api/join', { name, team: pick(TEAMS), topic: pick(TOPICS) });
  if (r.status !== 200) throw new Error(`join failed: ${JSON.stringify(r.body)}`);
  const me = await (await fetch(`${opt.url}/api/me`, { headers: { authorization: `Bearer ${r.body.token}` } })).json();
  const p = { ...r.body, team: me.team, degree: 0, holds: null, wants: [], swapAt: 0 };
  learn(p, me);
  players.push(p);
  byId.set(p.id, p);
  console.log(`+ ${name} (${me.team})${p.holds ? `  holds ${[...p.holds].join(' ')}  wants ${p.wants.join(' ')}` : ''}`);
}

// Someone a believes holds a badge a wants (any want, any known holder).
function huntTarget(a) {
  const opts = [];
  for (const w of a.wants) for (const h of holdersOf.get(w) ?? []) if (h !== a.id) opts.push(byId.get(h));
  return opts.length ? pick(opts) : null;
}

async function maybeSwap(a) {
  if (Math.random() >= SWAP || Date.now() < a.swapAt) return;
  const lost = a.wants.filter((w) => ![...(holdersOf.get(w) ?? [])].some((h) => h !== a.id));
  if (!lost.length) return;
  const badge = pick(lost);
  const r = await api('/api/swap', { badge }, a.token);
  if (r.status === 200) { stats.swaps++; learn(a, r.body); console.log(`  ~ ${a.id} swapped ${badge}`); }
  else if (r.status === 429) a.swapAt = Date.now() + 60_000; // cooldown: try later
  else reject(r);
}

// One player's turn. Returns 'connect' (new edge), 'trade' (badge only, with
// someone already met) or false.
async function connect() {
  if (players.length < 2) return false;
  const a = pick(players);
  if (a.holds) await maybeSwap(a);
  let b = a.holds && Math.random() < HUNT ? huntTarget(a) : null;
  if (b) stats.hunts++;
  else {
    // Weighted choice: same colour x3, popularity +1 per connection.
    const cands = players.filter((q) => q !== a && !met.has(key(a.id, q.id)));
    if (!cands.length) return false;
    const w = cands.map((q) => (q.team === a.team ? 3 : 1) * (1 + q.degree));
    let x = Math.random() * w.reduce((s, v) => s + v, 0);
    b = cands.find((_, i) => (x -= w[i]) <= 0) ?? cands.at(-1);
  }
  // Half the time use the typed-code path, like the fallback flow. Both
  // rotate; we hold every fake player's token, so compute them like a phone.
  const byCode = Math.random() < 0.5;
  const target = byCode
    ? await rotatingCode(b.token, b.id, windowOf(Date.now(), CODE_PERIOD_MS), codeDigits)
    : await qrTarget(b.token, b.id, Date.now());
  const r = await api('/api/connect', { target }, a.token);
  if (byCode) {
    const c = (stats.codes[target.length] ??= { tries: 0, ok: 0, ambiguous: 0 });
    c.tries++;
    if (r.status === 200) c.ok++;
    else if (r.body?.error === 'ambiguous') c.ambiguous++;
  }
  if (r.status !== 200) {
    reject(r);
    if (r.body?.error === 'dupe') { met.add(key(a.id, b.id)); stats.huntMiss++; }
    if (a.holds) await refresh(a);
    return false;
  }
  const isNew = r.body.met !== false;
  if (isNew) { met.add(key(a.id, b.id)); a.degree++; b.degree++; }
  const t = r.body.trade;
  if (t) {
    stats.trades++;
    if (t.rare) stats.rare++;
    stats.sets += t.sets?.length ?? 0;
  }
  console.log(`  ${a.id} <-> ${b.id}${isNew ? '' : ' (again)'}${r.body.bounty ? '  ★ bounty' : ''}`
    + `${t ? `  trade ${t.badge}${t.rare ? ' (rare)' : ''}${t.sets?.length ? `  set ${t.sets.join(',')}` : ''}` : ''}`);
  if (a.holds) {
    await refresh(a);
    if (t) await refresh(b); // the giver's phone shows their fresh badge
  }
  return isNew ? 'connect' : t ? 'trade' : false;
}

if (opt.badges) {
  if (!opt.admin) throw new Error('--badges needs --admin <token>');
  const res = await fetch(`${opt.url}/api/admin/badges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opt.admin}` },
    body: JSON.stringify({ enabled: true, packs: list(opt.badges), rare: list(opt.rare) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`badges failed: ${res.status} ${JSON.stringify(body)}`);
  console.log(`badge mode on: ${body.count} badges from ${opt.badges}`);
}

const totalEvents = N + MAX_EDGES;
const joinEvery = Math.max(1, Math.round((totalEvents * Number(opt.joinSpread)) / N));
let joined = 0, edges = 0, step = 0, idle = 0;
while (joined < N || edges < MAX_EDGES) {
  const wantJoin = joined < N && (players.length < 3 || step % joinEvery === 0 || edges >= MAX_EDGES);
  if (wantJoin) await join(joined++);
  else {
    const did = await connect();
    if (did === 'connect') edges++;
    idle = did ? 0 : idle + 1;
    // Nobody left to meet (plain), or a long run of fruitless turns (badges).
    if (joined >= N && (!did && !players.some((p) => p.holds) || idle >= 50)) break;
  }
  step++;
  await sleep((1000 / RATE) * (0.4 + Math.random() * 1.2));
}
if (players.some((p) => p.holds)) {
  const rj = Object.entries(stats.rejects).map(([k, v]) => `${k}=${v}`).join(' ') || 'none';
  console.log(`badges: ${stats.trades} trades (${stats.rare} rare), ${stats.sets} sets completed, ${stats.swaps} swaps, `
    + `${stats.hunts} hunts (${stats.huntMiss} stale), rejections: ${rj}`);
  const bp = players.filter((p) => p.holds);
  console.log(`badges (as last seen): ${bp.filter((p) => !p.wants.length).length}/${bp.length} players hunting nothing, `
    + `avg ${(bp.reduce((n, p) => n + p.holds.size, 0) / bp.length).toFixed(1)} held`);
} else if (Object.keys(stats.rejects).length) {
  console.log(`rejections: ${Object.entries(stats.rejects).map(([k, v]) => `${k}=${v}`).join(' ')}`);
}
const codeSummary = Object.entries(stats.codes)
  .map(([d, c]) => `${d}-digit ${c.ok}/${c.tries} ok, ${c.ambiguous} ambiguous`).join('; ');
if (codeSummary) console.log(`codes: ${codeSummary}`);
console.log(`done: ${joined} players, ${edges} connections, ${stats.trades} trades`);
