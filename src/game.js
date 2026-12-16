// Game state and rules. Pure and deterministic: replaying the same raw event
// log always rebuilds the same state and scores, so it never reads the clock.
import { randomBytes, randomInt } from 'node:crypto';

export const TEAMS = [
  { id: 'red', label: 'Red', color: '#ff5b6e' },
  { id: 'amber', label: 'Amber', color: '#ffb547' },
  { id: 'green', label: 'Green', color: '#4fe08a' },
  { id: 'blue', label: 'Blue', color: '#4aa8ff' },
  { id: 'violet', label: 'Violet', color: '#b77bff' },
];
const TEAM_IDS = new Set(TEAMS.map((t) => t.id));

export const RULES = {
  pointsPerConnection: 1,
  bountyBonus: 2, // both sides get it when either side is a bounty
  rainbowBonus: 5, // once, for meeting someone from every other colour
  bountyCount: 3,
  minPlayersForBounties: 4,
};

export const EDITABLE_RULES = ['pointsPerConnection', 'bountyBonus', 'rainbowBonus', 'bountyCount'];

const edgeKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export function cleanText(s, max) {
  return String(s ?? '')
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Profile links shown to other players: only well-known profile hosts, https.
const LINK_HOSTS = ['linkedin.com', 'github.com', 'x.com', 'twitter.com'];
export function cleanLink(s) {
  s = String(s ?? '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (!LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return '';
    if (u.username || u.password || u.pathname.length < 2) return '';
    u.protocol = 'https:';
    u.hash = '';
    return u.href.slice(0, 200);
  } catch {
    return '';
  }
}
const cleanAvatar = (s) => (/^https:\/\/[^\s"'<>]+$/.test(String(s ?? '')) ? String(s).slice(0, 400) : '');

export class GameError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class Game {
  constructor(rules = RULES) {
    this.rules = { ...RULES, ...rules };
    this.players = new Map(); // id -> player
    this.byToken = new Map();
    this.byCode = new Map();
    this.edges = new Map(); // key -> {a, b, t}
    this.bounties = [];
    this.publicLog = []; // enriched events, safe to broadcast
    this.joinSeq = 0;
  }

  // ---------- commands: validate input, build a raw event, apply it ----------

  // `verified` is the OAuth profile (if any); `share` says whether the player
  // agreed to show their profile link and photo to people they meet.
  newJoinEvent({ name, team, topic, link, share = true }, t, verified = null) {
    name = cleanText(name, 24);
    if (!name) throw new GameError('bad_name', 'Name is required');
    topic = cleanText(topic, 40);
    if (!TEAM_IDS.has(team)) team = this.smallestTeam();
    let id;
    do id = randomBytes(5).toString('base64url');
    while (this.players.has(id));
    let code;
    do code = String(randomInt(1000, 10000));
    while (this.byCode.has(code));
    const token = randomBytes(18).toString('base64url');
    const attrs = { name, team, topic, code, token };
    if (share) {
      const url = cleanLink(link) || cleanLink(verified?.url);
      const avatar = cleanAvatar(verified?.avatar);
      if (url || avatar) attrs.profile = { provider: verified?.provider ?? null, url, avatar };
    }
    return { t, type: 'join', a: id, attrs };
  }

  newConnectEvent(token, target, t) {
    const me = this.byToken.get(token);
    if (!me) throw new GameError('bad_token', 'Unknown player; join again', 401);
    target = String(target ?? '').trim();
    const other = this.players.get(target) ?? this.byCode.get(target);
    if (!other) throw new GameError('no_player', 'No player with that code', 404);
    if (other.id === me.id) throw new GameError('self', "That's you!");
    if (this.edges.has(edgeKey(me.id, other.id)))
      throw new GameError('dupe', `You already met ${other.name}`, 409);
    return { t, type: 'connect', a: me.id, b: other.id };
  }

  // ---------- apply: the only place state changes ----------

  // Operator events. They go through the log like any other event, so replay
  // reproduces scores even if rules changed mid-game.
  newRulesEvent(rules, t) {
    const attrs = {};
    for (const k of EDITABLE_RULES) {
      if (rules?.[k] === undefined) continue;
      const v = Number(rules[k]);
      if (!Number.isInteger(v) || v < 0 || v > 50) throw new GameError('bad_rule', `${k} must be a whole number 0-50`);
      attrs[k] = v;
    }
    if (!Object.keys(attrs).length) throw new GameError('bad_rule', 'No rule changes');
    return { t, type: 'rules', a: 'operator', attrs };
  }

  newRenameEvent(id, name, t) {
    if (!this.players.has(id)) throw new GameError('no_player', 'No such player', 404);
    name = cleanText(name, 24);
    if (!name) throw new GameError('bad_name', 'Name is required');
    return { t, type: 'rename', a: id, attrs: { name } };
  }

  apply(ev) {
    const handler = { join: this.applyJoin, connect: this.applyConnect, rules: this.applyRules, rename: this.applyRename }[ev.type];
    const out = handler ? handler.call(this, ev) : null;
    if (!out) return null;
    this.bounties = this.computeBounties();
    out.bounties = this.bounties;
    this.publicLog.push(out);
    return out;
  }

  applyJoin(ev) {
    const { name, team, topic, code, token, profile = null } = ev.attrs;
    const p = {
      id: ev.a, name, team, topic, code, token, profile,
      seq: this.joinSeq++, joinedAt: ev.t,
      score: 0, neighbors: new Set(), rainbow: false, bountyHits: 0,
    };
    this.players.set(p.id, p);
    this.byToken.set(token, p);
    this.byCode.set(code, p);
    return { t: ev.t, type: 'join', a: p.id, name, team, topic, avatar: profile?.avatar || undefined };
  }

  applyConnect(ev) {
    const pa = this.players.get(ev.a);
    const pb = this.players.get(ev.b);
    const key = edgeKey(ev.a, ev.b);
    if (!pa || !pb || pa === pb || this.edges.has(key)) return null; // defensive on replay
    const bountyHit = this.bounties.includes(pa.id) || this.bounties.includes(pb.id);
    this.edges.set(key, { a: ev.a, b: ev.b, t: ev.t });
    pa.neighbors.add(pb.id);
    pb.neighbors.add(pa.id);

    const pts = { [pa.id]: 0, [pb.id]: 0 };
    const award = (p, n) => { p.score += n; pts[p.id] += n; };
    award(pa, this.rules.pointsPerConnection);
    award(pb, this.rules.pointsPerConnection);
    if (bountyHit) {
      award(pa, this.rules.bountyBonus);
      award(pb, this.rules.bountyBonus);
      pa.bountyHits++;
      pb.bountyHits++;
    }
    const rainbow = [];
    for (const p of [pa, pb]) {
      if (!p.rainbow && this.coloursMissing(p).length === 0) {
        p.rainbow = true;
        award(p, this.rules.rainbowBonus);
        rainbow.push(p.id);
      }
    }
    return {
      t: ev.t, type: 'connect', a: pa.id, b: pb.id, pts,
      score: { [pa.id]: pa.score, [pb.id]: pb.score },
      bounty: bountyHit, rainbow,
    };
  }

  applyRules(ev) {
    for (const k of EDITABLE_RULES) if (ev.attrs[k] !== undefined) this.rules[k] = ev.attrs[k];
    return { t: ev.t, type: 'rules', a: ev.a, rules: { ...this.rules } };
  }

  applyRename(ev) {
    const p = this.players.get(ev.a);
    if (!p) return null;
    p.name = ev.attrs.name;
    return { t: ev.t, type: 'rename', a: p.id, name: p.name };
  }

  // ---------- derived ----------

  smallestTeam() {
    const counts = new Map(TEAMS.map((t) => [t.id, 0]));
    for (const p of this.players.values()) counts.set(p.team, counts.get(p.team) + 1);
    return [...counts].sort((x, y) => x[1] - y[1])[0][0];
  }

  // Other colours you haven't met anyone from yet. All of them count, so the
  // bonus can't be won early while some colours have no players.
  coloursMissing(p) {
    const missing = new Set(TEAMS.map((t) => t.id).filter((id) => id !== p.team));
    for (const n of p.neighbors) missing.delete(this.players.get(n).team);
    return [...missing];
  }

  // The least-connected players, longest-waiting first. Only players below the
  // average degree count, so there are none while everyone is still at zero.
  computeBounties() {
    const ps = [...this.players.values()];
    if (ps.length < this.rules.minPlayersForBounties || this.edges.size === 0) return [];
    const avg = (2 * this.edges.size) / ps.length;
    return ps
      .filter((p) => p.neighbors.size < avg)
      .sort((x, y) => x.neighbors.size - y.neighbors.size || x.seq - y.seq)
      .slice(0, this.rules.bountyCount)
      .map((p) => p.id);
  }

  publicPlayer(p) {
    return {
      id: p.id, name: p.name, team: p.team, topic: p.topic, score: p.score, degree: p.neighbors.size, joinedAt: p.joinedAt,
      link: p.profile?.url || undefined, avatar: p.profile?.avatar || undefined,
    };
  }

  leaderboard(n = 10) {
    return [...this.players.values()]
      .sort((x, y) => y.score - x.score || y.neighbors.size - x.neighbors.size || x.seq - y.seq)
      .slice(0, n)
      .map((p) => ({ id: p.id, name: p.name, team: p.team, score: p.score, degree: p.neighbors.size }));
  }

  components() {
    const seen = new Set();
    const sizes = [];
    for (const id of this.players.keys()) {
      if (seen.has(id)) continue;
      let size = 0;
      const stack = [id];
      seen.add(id);
      while (stack.length) {
        const v = stack.pop();
        size++;
        for (const w of this.players.get(v).neighbors) if (!seen.has(w)) { seen.add(w); stack.push(w); }
      }
      sizes.push(size);
    }
    return sizes.sort((a, b) => b - a);
  }

  // Brandes' algorithm, unweighted undirected. O(V*E); fine for a few hundred people.
  betweenness() {
    const ids = [...this.players.keys()];
    const cb = new Map(ids.map((id) => [id, 0]));
    for (const s of ids) {
      const stack = [];
      const pred = new Map(ids.map((id) => [id, []]));
      const sigma = new Map(ids.map((id) => [id, 0]));
      const dist = new Map(ids.map((id) => [id, -1]));
      sigma.set(s, 1);
      dist.set(s, 0);
      const queue = [s];
      for (let qi = 0; qi < queue.length; qi++) {
        const v = queue[qi];
        stack.push(v);
        for (const w of this.players.get(v).neighbors) {
          if (dist.get(w) < 0) { dist.set(w, dist.get(v) + 1); queue.push(w); }
          if (dist.get(w) === dist.get(v) + 1) { sigma.set(w, sigma.get(w) + sigma.get(v)); pred.get(w).push(v); }
        }
      }
      const delta = new Map(ids.map((id) => [id, 0]));
      while (stack.length) {
        const w = stack.pop();
        for (const v of pred.get(w)) delta.set(v, delta.get(v) + (sigma.get(v) / sigma.get(w)) * (1 + delta.get(w)));
        if (w !== s) cb.set(w, cb.get(w) + delta.get(w));
      }
    }
    for (const [k, v] of cb) cb.set(k, v / 2); // each pair counted twice
    return cb;
  }

  stats() {
    const ps = [...this.players.values()];
    const comps = this.components();
    const bc = this.betweenness();
    // Spread the awards: each goes to someone who hasn't won one yet, if possible.
    const winners = new Set();
    const pick = (score) => {
      let best = null, bestV = 0, any = null, anyV = 0;
      for (const p of ps) {
        const v = score(p);
        if (v > anyV) { any = p; anyV = v; }
        if (v > bestV && !winners.has(p.id)) { best = p; bestV = v; }
      }
      if (!best) { best = any; bestV = anyV; }
      if (best) winners.add(best.id);
      return best && { id: best.id, name: best.name, team: best.team, value: Math.round(bestV * 10) / 10 };
    };
    const teams = TEAMS.map((t) => {
      const members = ps.filter((p) => p.team === t.id);
      return { id: t.id, players: members.length, score: members.reduce((s, p) => s + p.score, 0) };
    });
    return {
      players: ps.length,
      connections: this.edges.size,
      components: comps.length,
      largestComponent: comps[0] ?? 0,
      isolated: ps.filter((p) => p.neighbors.size === 0).length,
      leaderboard: this.leaderboard(10),
      bounties: this.bounties,
      teams,
      awards: {
        connector: pick((p) => p.neighbors.size),
        bridge: pick((p) => bc.get(p.id)),
        diverse: pick((p) => new Set([...p.neighbors].map((n) => this.players.get(n).team)).size + p.neighbors.size / 1000),
      },
      betweenness: Object.fromEntries([...bc].filter(([, v]) => v > 0).map(([k, v]) => [k, Math.round(v * 10) / 10])),
    };
  }

  snapshot() {
    return {
      teams: TEAMS,
      players: [...this.players.values()].map((p) => this.publicPlayer(p)),
      edges: [...this.edges.values()],
      bounties: this.bounties,
    };
  }

  me(token) {
    const p = this.byToken.get(token);
    if (!p) throw new GameError('bad_token', 'Unknown player; join again', 401);
    const rank = this.leaderboard(Infinity).findIndex((x) => x.id === p.id) + 1;
    const others = TEAMS.filter((t) => t.id !== p.team);
    const met = new Set([...p.neighbors].map((n) => this.players.get(n).team));
    return {
      ...this.publicPlayer(p),
      code: p.code,
      rank,
      of: this.players.size,
      rainbow: p.rainbow,
      met: [...p.neighbors].map((n) => this.publicPlayer(this.players.get(n))),
      colours: others.map((t) => ({ id: t.id, label: t.label, color: t.color, met: met.has(t.id) })),
      bounties: this.bounties
        .filter((id) => id !== p.id && !p.neighbors.has(id))
        .map((id) => { const q = this.players.get(id); return { id, name: q.name, team: q.team, topic: q.topic }; }),
      isBounty: this.bounties.includes(p.id),
    };
  }
}
