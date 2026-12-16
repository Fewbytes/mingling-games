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
  // Badge mode (bounties are off while it is on)
  tradeReceive: 3, // the scanner, who gets a badge they wanted
  tradeGive: 2, // the person who hands it over (and gets a fresh badge)
  rareMultiplier: 2, // both trade rewards, when the badge is rare
  setBonus: 8, // once per set, when a received badge completes it
  holdCount: 3, // badges dealt on joining
  wantCount: 2, // badges to hunt at any time
  swapCooldownMs: 5 * 60_000,
  activeMs: 15 * 60_000, // holders idle longer than this are poor targets
};

export const EDITABLE_RULES = ['pointsPerConnection', 'bountyBonus', 'rainbowBonus', 'bountyCount', 'tradeReceive', 'tradeGive', 'rareMultiplier', 'setBonus'];

const ROLE_SET = new Set(['sponsor', 'speaker', 'organizer']);
const edgeKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// Weighted random pick from [[item, weight], ...]; null if nothing has weight.
function pickWeighted(items) {
  const total = items.reduce((s, [, w]) => s + w, 0);
  if (!(total > 0)) return null;
  let r = (randomInt(0, 1_000_000) / 1_000_000) * total;
  for (const [item, w] of items) if ((r -= w) < 0) return item;
  return items.at(-1)[0];
}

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
    this.version = 0; // bumps on every applied event; keys derived caches
    this.rankCache = null; // {version, ranks: Map id -> rank}
    this.bcCache = null; // {edges, value}
    // Badge mode: null when off. `known` keeps every badge ever configured, so
    // badges people still hold stay valid after the operator changes the theme.
    this.catalog = null; // {badges: [...], sets: [...]} currently dealt from
    this.known = new Map(); // badge id -> {id, label, icon, rare}
    this.holders = new Map(); // badge id -> Set of player ids
    this.trades = new Set(); // `${badge}|${edgeKey}`: each badge once per pair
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
    if (this.catalog) {
      const hold = this.dealHoldings();
      const want = this.chooseWants({ id, team, neighbors: new Set(), holds: new Set(hold), everHeld: new Set(hold), wants: [] }, this.rules.wantCount, t);
      attrs.hold = hold;
      attrs.want = want;
      const extra = new Map(hold.map((b) => [b, id]));
      const topup = this.topups(t, extra, id);
      if (topup) attrs.topup = topup;
    }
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
    const met = this.edges.has(edgeKey(me.id, other.id));
    const trade = this.catalog ? this.planTrade(me, other, t) : null;
    if (met && !trade) {
      throw new GameError('dupe', this.catalog
        ? `You already met ${other.name}, and they have none of the badges you're hunting`
        : `You already met ${other.name}`, 409);
    }
    const ev = { t, type: met ? 'trade' : 'connect', a: me.id, b: other.id };
    if (trade) ev.attrs = trade;
    return ev;
  }

  // The scanner gets the first badge on their list that the other person holds
  // and that hasn't already passed between these two. Random follow-ups (the
  // giver's fresh badge, the scanner's next target) are chosen here and stored
  // in the event, so replay never depends on randomness or on code changes.
  planTrade(me, other, t) {
    const pair = edgeKey(me.id, other.id);
    const badge = me.wants.find((b) => other.holds.has(b) && !this.trades.has(`${b}|${pair}`));
    if (!badge) return null;
    // Supply stays flat: only a giver left with fewer than holdCount gets a fresh badge.
    const isRole = !!this.known.get(badge)?.role;
    const gift = !isRole && other.holds.size <= this.rules.holdCount ? this.chooseGift(other, badge) : null;
    const after = { ...me, holds: isRole ? me.holds : new Set([...me.holds, badge]), everHeld: new Set([...me.everHeld, badge]), wants: me.wants.filter((b) => b !== badge) };
    const want = this.chooseWants(after, 1, t, new Set([badge]))[0] ?? null;
    const attrs = { badge, gift, want };
    const extra = gift ? new Map([[gift, other.id]]) : new Map();
    const topup = this.topups(t, extra, me.id);
    if (topup) attrs.topup = topup;
    return attrs;
  }

  newSwapEvent(token, badge, t) {
    const me = this.byToken.get(token);
    if (!me) throw new GameError('bad_token', 'Unknown player; join again', 401);
    if (!this.catalog) throw new GameError('no_badges', 'Badges are off for this event', 409);
    if (!me.wants.includes(badge)) throw new GameError('bad_badge', "You're not hunting that badge");
    const wait = me.lastSwapAt + this.rules.swapCooldownMs - t;
    if (wait > 0) throw new GameError('cooldown', `You can swap again in ${Math.ceil(wait / 60_000)} min`, 429);
    const add = this.chooseWants(me, 1, t, new Set([badge]))[0];
    if (!add) throw new GameError('no_swap', 'No other badge to hunt right now; try again soon', 409);
    return { t, type: 'swap', a: me.id, attrs: { drop: badge, add } };
  }

  // Operator gives (or takes back) a role badge: booth staff, speakers, organizers.
  newAssignEvent(playerId, badge, on, t) {
    const p = this.players.get(playerId);
    if (!p) throw new GameError('no_player', 'No such player', 404);
    const b = this.catalog?.badges.find((x) => x.id === badge);
    if (!b?.role) throw new GameError('bad_badge', 'Not a role badge in this event');
    if (!!on === p.holds.has(badge)) throw new GameError('noop', on ? 'Already has it' : "Doesn't have it", 409);
    return { t, type: 'assign', a: playerId, attrs: { badge, on: !!on } };
  }

  // Operator turns badge mode on (catalog from badges.js buildCatalog), changes
  // the theme, or turns it off (catalog null). Players without badges get dealt.
  newBadgesEvent(catalog, t) {
    if (catalog) {
      const seen = new Set();
      const badges = (catalog.badges ?? []).filter((b) => b?.id && !seen.has(b.id) && seen.add(b.id))
        .map((b) => ({ id: String(b.id), label: cleanText(b.label, 24), icon: String(b.icon ?? '').slice(0, 64), rare: !!b.rare, ...(ROLE_SET.has(b.role) && { role: b.role }) }));
      if (badges.filter((b) => !b.role).length < 6) throw new GameError('bad_badges', 'A theme needs at least 6 badges besides role badges');
      const sets = (catalog.sets ?? []).map((x) => ({ id: String(x.id), label: cleanText(x.label, 30), badges: (x.badges ?? []).filter((b) => seen.has(b)) }))
        .filter((x) => x.badges.length >= 2);
      catalog = { badges, sets };
    }
    const attrs = { catalog: catalog ?? null };
    const ids = new Set(catalog?.badges.map((b) => b.id));
    if (catalog) {
      // Deal against the new catalog, as if it were already active.
      const prev = this.catalog;
      this.catalog = catalog;
      try {
        const deal = {};
        const extra = new Map();
        for (const p of this.players.values()) {
          if (p.holds.size) continue;
          const hold = this.dealHoldings();
          deal[p.id] = { hold };
          for (const b of hold) extra.set(b, p.id);
        }
        // Wants after everyone holds something, so there is something to hunt.
        for (const p of this.players.values()) {
          const holds = new Set([...p.holds, ...(deal[p.id]?.hold ?? [])]);
          const wants = p.wants.filter((b) => ids.has(b)); // applyBadges drops the rest
          const need = this.rules.wantCount - wants.length;
          if (need <= 0) continue;
          const want = this.chooseWants({ ...p, holds, wants, everHeld: new Set([...p.everHeld, ...holds]) }, need, t, null, extra);
          if (want.length) (deal[p.id] ??= {}).want = want;
        }
        if (Object.keys(deal).length) attrs.deal = deal;
      } finally {
        this.catalog = prev;
      }
    }
    return { t, type: 'badges', a: 'operator', attrs };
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
    const handler = {
      join: this.applyJoin, connect: this.applyConnect, trade: this.applyTrade, swap: this.applySwap,
      badges: this.applyBadges, assign: this.applyAssign, rules: this.applyRules, rename: this.applyRename,
    }[ev.type];
    const out = handler ? handler.call(this, ev) : null;
    if (!out) return null;
    this.bounties = this.computeBounties();
    out.bounties = this.bounties;
    this.publicLog.push(out);
    this.version++;
    return out;
  }

  applyJoin(ev) {
    const { name, team, topic, code, token, profile = null } = ev.attrs;
    const p = {
      id: ev.a, name, team, topic, code, token, profile,
      seq: this.joinSeq++, joinedAt: ev.t,
      score: 0, neighbors: new Set(), rainbow: false, bountyHits: 0,
      holds: new Set(), wants: [], everHeld: new Set(), setsDone: new Set(), collected: new Set(),
      given: 0, received: 0, lastSwapAt: -Infinity, lastActive: ev.t,
    };
    this.players.set(p.id, p);
    this.byToken.set(token, p);
    this.byCode.set(code, p);
    for (const b of ev.attrs.hold ?? []) this.give(p, b);
    p.wants = (ev.attrs.want ?? []).slice();
    this.applyTopups(ev.attrs.topup);
    return { t: ev.t, type: 'join', a: p.id, name, team, topic, avatar: profile?.avatar || undefined };
  }

  give(p, b) {
    if (!this.known.has(b)) return;
    p.holds.add(b);
    p.everHeld.add(b);
    let h = this.holders.get(b);
    if (!h) this.holders.set(b, (h = new Set()));
    h.add(p.id);
  }

  take(p, b) {
    p.holds.delete(b);
    this.holders.get(b)?.delete(p.id);
  }

  applyTopups(topup) {
    for (const [id, bs] of Object.entries(topup ?? {})) {
      const q = this.players.get(id);
      if (q) for (const b of bs) if (!q.wants.includes(b) && !q.holds.has(b)) q.wants.push(b);
    }
  }

  // Moves the badge from b to a. Returns the public trade summary, or null if
  // the stored event no longer fits the state (defensive on replay).
  doTrade(pa, pb, attrs, pts, award) {
    const { badge, gift, want } = attrs ?? {};
    if (!badge || !pb.holds.has(badge)) return null;
    const pairBadge = `${badge}|${edgeKey(pa.id, pb.id)}`;
    if (this.trades.has(pairBadge)) return null;
    this.trades.add(pairBadge);
    const role = this.known.get(badge)?.role ?? null;
    if (role) {
      // Copied: the holder keeps it; the scanner collects it (counts for sets)
      // but can't pass it on.
      pa.everHeld.add(badge);
      pa.collected.add(badge);
    } else {
      this.take(pb, badge);
      this.give(pa, badge);
    }
    pa.wants = pa.wants.filter((b) => b !== badge);
    if (want && !pa.wants.includes(want) && !pa.holds.has(want)) pa.wants.push(want);
    if (gift) this.give(pb, gift);
    pa.received++;
    if (!role) pb.given++;
    const rare = !!this.known.get(badge)?.rare;
    const mult = rare ? this.rules.rareMultiplier : 1;
    award(pa, this.rules.tradeReceive * mult);
    if (!role) award(pb, this.rules.tradeGive * mult); // hosts don't farm points
    const sets = [];
    for (const set of this.catalog?.sets ?? []) {
      if (pa.setsDone.has(set.id) || !set.badges.includes(badge)) continue;
      if (set.badges.every((b) => pa.everHeld.has(b))) {
        pa.setsDone.add(set.id);
        award(pa, this.rules.setBonus);
        sets.push(set.id);
      }
    }
    this.applyTopups(attrs.topup);
    return { badge, from: pb.id, to: pa.id, gift: gift || null, rare, sets, ...(role && { role }) };
  }

  applyTrade(ev) {
    const pa = this.players.get(ev.a);
    const pb = this.players.get(ev.b);
    if (!pa || !pb || pa === pb) return null;
    const pts = { [pa.id]: 0, [pb.id]: 0 };
    const award = (p, n) => { p.score += n; pts[p.id] += n; };
    const trade = this.doTrade(pa, pb, ev.attrs, pts, award);
    if (!trade) return null;
    pa.lastActive = pb.lastActive = ev.t;
    return { t: ev.t, type: 'trade', a: pa.id, b: pb.id, pts, score: { [pa.id]: pa.score, [pb.id]: pb.score }, trade };
  }

  applyAssign(ev) {
    const p = this.players.get(ev.a);
    const { badge, on } = ev.attrs ?? {};
    if (!p || !this.known.get(badge)?.role) return null;
    if (on) {
      this.give(p, badge);
      p.wants = p.wants.filter((b) => b !== badge);
    } else this.take(p, badge);
    return { t: ev.t, type: 'assign', a: p.id, badge, on: !!on };
  }

  applySwap(ev) {
    const p = this.players.get(ev.a);
    const { drop, add } = ev.attrs ?? {};
    if (!p || !p.wants.includes(drop)) return null;
    p.wants = p.wants.filter((b) => b !== drop);
    if (add && !p.wants.includes(add) && !p.holds.has(add)) p.wants.push(add);
    p.lastSwapAt = ev.t;
    p.lastActive = ev.t;
    return { t: ev.t, type: 'swap', a: p.id };
  }

  applyBadges(ev) {
    const { catalog, deal } = ev.attrs ?? {};
    this.catalog = catalog ?? null;
    for (const b of catalog?.badges ?? []) this.known.set(b.id, b);
    if (catalog) {
      const ids = new Set(catalog.badges.map((b) => b.id));
      for (const p of this.players.values()) p.wants = p.wants.filter((b) => ids.has(b));
    }
    for (const [id, d] of Object.entries(deal ?? {})) {
      const p = this.players.get(id);
      if (!p) continue;
      for (const b of d.hold ?? []) this.give(p, b);
    }
    this.applyTopups(Object.fromEntries(Object.entries(deal ?? {}).filter(([, d]) => d.want).map(([id, d]) => [id, d.want])));
    return { t: ev.t, type: 'badges', a: ev.a, catalog: this.catalog };
  }

  applyConnect(ev) {
    const pa = this.players.get(ev.a);
    const pb = this.players.get(ev.b);
    const key = edgeKey(ev.a, ev.b);
    if (!pa || !pb || pa === pb || this.edges.has(key)) return null; // defensive on replay
    const bountyHit = !this.catalog && (this.bounties.includes(pa.id) || this.bounties.includes(pb.id));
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
    pa.lastActive = pb.lastActive = ev.t;
    const trade = ev.attrs?.badge ? this.doTrade(pa, pb, ev.attrs, pts, award) : null;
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
      bounty: bountyHit, rainbow, ...(trade && { trade }),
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

  // ---------- badge choices (only called from new*Event, never from apply) ----------

  catalogMap() {
    return new Map(this.catalog.badges.map((b) => [b.id, b]));
  }

  // `holdCount` distinct badges; rare ones dealt a quarter as often.
  // Half the time two of them come from one set, so the player starts a set
  // and one good trade completes it.
  dealHoldings() {
    const pool = this.catalog.badges.filter((b) => !b.role).map((b) => [b.id, b.rare ? 0.25 : 1]);
    const out = [];
    const roleIds = new Set(this.catalog.badges.filter((b) => b.role).map((b) => b.id));
    const sets = this.catalog.sets.filter((x) => x.badges.length >= 2 && !x.badges.some((b) => roleIds.has(b)));
    if (sets.length && randomInt(0, 2) === 0) {
      const set = sets[randomInt(0, sets.length)];
      const ids = set.badges.slice();
      for (let k = 0; k < 2 && out.length < this.rules.holdCount; k++) {
        const b = ids.splice(randomInt(0, ids.length), 1)[0];
        out.push(b);
        pool.splice(pool.findIndex(([id]) => id === b), 1);
      }
    }
    while (out.length < this.rules.holdCount && pool.length) {
      const b = pickWeighted(pool);
      out.push(b);
      pool.splice(pool.findIndex(([id]) => id === b), 1);
    }
    return out;
  }

  // A fresh badge for someone who just gave one away: something they don't
  // hold, favouring badges other people are hunting (so they stay useful).
  chooseGift(p, given) {
    const wanted = new Map();
    for (const q of this.players.values()) for (const b of q.wants) wanted.set(b, (wanted.get(b) ?? 0) + 1);
    const pool = this.catalog.badges
      .filter((b) => !b.role && b.id !== given && !p.holds.has(b.id) && !p.wants.includes(b.id))
      .map((b) => [b.id, (1 + (wanted.get(b.id) ?? 0)) * (b.rare ? 0.25 : 1)]);
    return pickWeighted(pool);
  }

  isHeldByOther(b, pid, extra) {
    for (const h of this.holders.get(b) ?? []) if (h !== pid) return true;
    const e = extra?.get(b);
    return e != null && e !== pid;
  }

  // Up to n new badges for p to hunt. Only badges someone else holds right
  // now, weighted towards holders p hasn't met, from other colours, with few
  // connections, and active recently; badges p never had (set progress) and
  // ones that complete a set p is working on count extra.
  chooseWants(p, n, t, exclude = null, extra = null) {
    const avg = this.players.size ? (2 * this.edges.size) / this.players.size : 0;
    const holderScore = (h) => {
      const q = this.players.get(h);
      if (!q) return 1; // a player joining in this very event
      let s = 1;
      if (!p.neighbors.has(h)) s += 3;
      if (q.team !== p.team) s += 1;
      if (q.neighbors.size < avg) s += 1;
      s *= t - q.lastActive > this.rules.activeMs ? 0.1 : 1;
      return s;
    };
    // Missing badges of sets p has started, weighted by how close the set is.
    const setBoost = new Map();
    for (const set of this.catalog.sets) {
      if (p.setsDone?.has(set.id)) continue;
      const have = set.badges.filter((b) => p.everHeld.has(b)).length;
      if (!have) continue;
      const boost = 1 + (6 * have) / set.badges.length;
      for (const b of set.badges) if (!p.everHeld.has(b)) setBoost.set(b, Math.max(setBoost.get(b) ?? 1, boost));
    }
    const cand = [];
    for (const b of this.catalog.badges) {
      if (p.holds.has(b.id) || p.wants.includes(b.id) || exclude?.has(b.id)) continue;
      if (b.role && p.everHeld.has(b.id)) continue; // collected already
      const hs = [...(this.holders.get(b.id) ?? [])].filter((h) => h !== p.id);
      const e = extra?.get(b.id);
      if (e != null && e !== p.id) hs.push(e);
      if (!hs.length) continue;
      let w = Math.max(...hs.map(holderScore));
      if (!p.everHeld.has(b.id)) w *= 2;
      w *= setBoost.get(b.id) ?? 1;
      if (b.rare) w *= 0.7;
      if (b.role) w *= 2; // send people to sponsors' booths and speakers
      cand.push([b.id, w]);
    }
    const out = [];
    while (out.length < n && cand.length) {
      const b = pickWeighted(cand);
      out.push(b);
      cand.splice(cand.findIndex(([id]) => id === b), 1);
    }
    return out;
  }

  // Players hunting fewer than wantCount badges (nothing was available for
  // them earlier) get topped up when new holdings appear. `extra` maps badge
  // -> player id for holdings the pending event creates.
  topups(t, extra, skipId) {
    const out = {};
    for (const q of this.players.values()) {
      if (q.id === skipId) continue;
      const need = this.rules.wantCount - q.wants.length;
      if (need <= 0) continue;
      const add = this.chooseWants(q, need, t, null, extra);
      if (add.length) out[q.id] = add;
    }
    return Object.keys(out).length ? out : null;
  }

  // The least-connected players, longest-waiting first. Only players below the
  // average degree count, so there are none while everyone is still at zero.
  computeBounties() {
    const ps = [...this.players.values()];
    if (this.catalog || ps.length < this.rules.minPlayersForBounties || this.edges.size === 0) return [];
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
      roles: this.rolesOf(p),
    };
  }

  // Role badges a player holds (sponsor / speaker / organizer), for name tags.
  rolesOf(p) {
    if (!this.catalog || !p.holds.size) return undefined;
    const out = [...p.holds].map((b) => this.known.get(b)).filter((k) => k?.role).map((k) => ({ id: k.id, role: k.role, label: k.label, icon: k.icon }));
    return out.length ? out : undefined;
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

  // Badges people are hunting most, and how many hold each.
  mostWanted(n = 5) {
    if (!this.catalog) return [];
    const wanted = new Map();
    for (const p of this.players.values()) for (const b of p.wants) wanted.set(b, (wanted.get(b) ?? 0) + 1);
    return [...wanted].sort((x, y) => y[1] - x[1]).slice(0, n)
      .map(([id, wants]) => ({ id, wants, holders: this.holders.get(id)?.size ?? 0 }));
  }

  // Betweenness is O(V*E): exact for small rooms, refreshed only when the graph
  // grew noticeably for big ones (or when awards are about to be shown: fresh).
  cachedBetweenness(fresh = false) {
    const c = this.bcCache;
    const edges = this.edges.size;
    const stale = !c || (edges !== c.edges && (this.players.size < 150 || edges - c.edges >= Math.max(20, Math.ceil(c.edges * 0.03))));
    if (fresh ? !c || c.edges !== edges : stale) this.bcCache = { edges, value: this.betweenness() };
    return this.bcCache.value;
  }

  rankOf(id) {
    if (this.rankCache?.version !== this.version) {
      this.rankCache = { version: this.version, ranks: new Map(this.leaderboard(Infinity).map((x, i) => [x.id, i + 1])) };
    }
    return this.rankCache.ranks.get(id) ?? 0;
  }

  stats({ fresh = false } = {}) {
    const ps = [...this.players.values()];
    const comps = this.components();
    const bc = this.cachedBetweenness(fresh);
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
      ...(this.catalog && {
        mostWanted: this.mostWanted(),
        trades: this.trades.size,
      }),
      awards: {
        connector: pick((p) => p.neighbors.size),
        bridge: pick((p) => bc.get(p.id)),
        diverse: pick((p) => new Set([...p.neighbors].map((n) => this.players.get(n).team)).size + p.neighbors.size / 1000),
        ...(this.catalog && {
          collector: pick((p) => p.everHeld.size + p.setsDone.size * 3 + p.received / 1000),
          generous: pick((p) => p.given),
        }),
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
      badges: this.catalog,
    };
  }

  badgeInfo(b) {
    const k = this.known.get(b);
    return k ? { id: b, label: k.label, icon: k.icon, rare: !!k.rare, ...(k.role && { role: k.role }) } : { id: b, label: b, icon: '', rare: false };
  }

  me(token) {
    const p = this.byToken.get(token);
    if (!p) throw new GameError('bad_token', 'Unknown player; join again', 401);
    const rank = this.rankOf(p.id);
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
      ...(this.catalog && {
        holds: [...p.holds].map((b) => this.badgeInfo(b)),
        wants: p.wants.map((b) => {
          const hs = [...(this.holders.get(b) ?? [])].filter((h) => h !== p.id);
          return { ...this.badgeInfo(b), holders: hs.length };
        }),
        sets: this.catalog.sets.map((set) => ({
          id: set.id, label: set.label, done: p.setsDone.has(set.id),
          badges: set.badges.map((b) => ({ ...this.badgeInfo(b), have: p.everHeld.has(b) })),
        })),
        collected: [...p.collected].map((b) => this.badgeInfo(b)),
        given: p.given, received: p.received,
        swapAt: Number.isFinite(p.lastSwapAt) ? p.lastSwapAt + this.rules.swapCooldownMs : 0,
      }),
    };
  }
}
