#!/usr/bin/env node
// Fake attendees for testing the display. Joins N players over time, then has
// them meet each other with a mild bias toward their own colour and toward
// popular people, like a real room. Local dev (.dev.vars) has rate limits off.
//
//   node scripts/simulate.js --n 60 --rate 1.5 --url http://localhost:8787/e/<event>
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:8787/e/demo' }, // an event's base URL
    n: { type: 'string', default: '50' },
    rate: { type: 'string', default: '1' }, // events per second
    joinSpread: { type: 'string', default: '0.4' }, // share of the run spent on joins
    max: { type: 'string', default: '0' }, // stop after this many connections (0 = ~3 per person)
  },
});
const N = Number(opt.n);
const RATE = Number(opt.rate);
const MAX_EDGES = Number(opt.max) || N * 3;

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
  return { status: res.status, body: await res.json() };
}

const players = [];
const met = new Set();
const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

async function join(i) {
  const name = `${pick(FIRST)} ${String.fromCharCode(65 + (i % 26))}.`;
  const r = await api('/api/join', { name, team: pick(TEAMS), topic: pick(TOPICS) });
  if (r.status !== 200) throw new Error(`join failed: ${JSON.stringify(r.body)}`);
  const me = await (await fetch(`${opt.url}/api/me`, { headers: { authorization: `Bearer ${r.body.token}` } })).json();
  players.push({ ...r.body, team: me.team, degree: 0 });
  console.log(`+ ${name} (${me.team})`);
}

async function connect() {
  if (players.length < 2) return false;
  const a = pick(players);
  // Weighted choice: same colour x3, popularity +1 per connection.
  const cands = players.filter((b) => b !== a && !met.has(key(a.id, b.id)));
  if (!cands.length) return false;
  const w = cands.map((b) => (b.team === a.team ? 3 : 1) * (1 + b.degree));
  let x = Math.random() * w.reduce((s, v) => s + v, 0);
  const b = cands.find((_, i) => (x -= w[i]) <= 0) ?? cands.at(-1);
  // Half the time use the 4-digit code path, like the fallback flow.
  const r = await api('/api/connect', { target: Math.random() < 0.5 ? b.id : b.code }, a.token);
  if (r.status !== 200) { console.log(`  ! ${r.body.message}`); return false; }
  met.add(key(a.id, b.id));
  a.degree++; b.degree++;
  console.log(`  ${a.id} <-> ${b.id}${r.body.bounty ? '  ★ bounty' : ''}`);
  return true;
}

const totalEvents = N + MAX_EDGES;
const joinEvery = Math.max(1, Math.round((totalEvents * Number(opt.joinSpread)) / N));
let joined = 0, edges = 0, step = 0;
while (joined < N || edges < MAX_EDGES) {
  const wantJoin = joined < N && (players.length < 3 || step % joinEvery === 0 || edges >= MAX_EDGES);
  if (wantJoin) await join(joined++);
  else if (await connect()) edges++;
  else if (joined >= N) break; // nobody left to meet
  step++;
  await sleep((1000 / RATE) * (0.4 + Math.random() * 1.2));
}
console.log(`done: ${joined} players, ${edges} connections`);
