/* global d3, qrcode */
// Projector view: live force-directed social graph with a Gource-ish feel.
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const canvas = $('#graph');
  const ctx = canvas.getContext('2d');
  const params = new URLSearchParams(location.search);
  const BASE = (location.pathname.match(/^\/e\/[a-z0-9-]+/) || [''])[0]; // this event's URL prefix
  const SIDEBAR = 340;

  // ---------- graph state ----------
  const nodes = new Map(); // id -> node (also the d3 datum)
  let links = [];
  const linkSet = new Set();
  let awards = null;
  const effects = []; // {kind, t0, ...}
  let joinSeq = 0; // for colours of players from logs that predate `color`

  // `catalog` is the event's badge theme (null only until the first snapshot).
  // `badgeInfo` keeps every badge ever seen so trades of badges from an
  // earlier theme still render.
  let catalog = null;
  const badgeInfo = new Map(); // id -> {id, label, icon, rare, role?}
  const setInfo = new Map(); // id -> {id, label, badges}
  let mostWanted = []; // [{id, wants, holders}]
  let tradeCount = 0;
  let setsDone = 0;
  const setCounts = new Map(); // set id -> completions seen on this screen
  let setBonus = 8;

  const now = () => performance.now();

  // Caps on concurrent animations per kind, so a burst of activity in a big
  // room stays legible (and cheap): extras just aren't animated. Rare and
  // role badges always fly.
  const FX_CAP = { ring: 24, spark: 24, fly: 14, gift: 10, burst: 4 };
  const fxCount = {};
  function fx(e) {
    const c = fxCount[e.kind] ?? 0;
    if (c >= FX_CAP[e.kind] && !(e.rare && e.kind === 'fly')) return false;
    fxCount[e.kind] = c + 1;
    effects.push(e);
    return true;
  }
  const keyOf = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const radius = (n) => 5 + 2.4 * Math.sqrt(n.degree);
  // Same palette as src/game.js; players get a colour by join order.
  const PALETTE = ['#ff5b6e', '#ffb547', '#4fe08a', '#4aa8ff', '#b77bff', '#ff7ad9', '#3fe0d0', '#c6e05a'];
  const colorOf = (n) => n.color;
  const ROLE_TINT = { sponsor: '#7fe3ff', speaker: '#ffd166', organizer: '#c6a8ff' };

  // ---------- simulation ----------
  const sim = d3.forceSimulation([])
    .force('charge', d3.forceManyBody().strength(-110).distanceMax(700))
    .force('link', d3.forceLink([]).id((d) => d.id).distance(55).strength(0.3))
    .force('x', d3.forceX(0))
    .force('y', d3.forceY(0))
    .force('collide', d3.forceCollide((d) => radius(d) + 6))
    .velocityDecay(0.38)
    .alphaDecay(0.012)
    .alphaTarget(0.012) // never fully freezes: keeps a slow living drift
    .stop(); // ticked from frame() so its cost counts toward the frame budget

  function refreshForces() {
    // Loners get a weaker pull so they orbit the crowd instead of piling into it.
    const pull = (d) => (d.degree ? 0.06 : 0.035);
    sim.force('x').strength(pull);
    sim.force('y').strength(pull);
    sim.force('collide').radius((d) => radius(d) + 6);
  }

  // Re-feeding the simulation re-initialises every force (O(nodes + links)),
  // so events only mark it dirty and frame() applies it: every frame in a
  // small room, at most every FLUSH_MS in a big one (new links are drawn
  // meanwhile; new nodes just wait a moment before they start to move).
  // One more person or edge barely disturbs a big graph, so it gets less heat.
  const FLUSH_MS = 300;
  let simDirty = false, lastFlush = 0;
  function syncSim(heat = 0.35, scale = true) {
    simDirty = true;
    if (scale && nodes.size > 60) heat *= Math.sqrt(60 / nodes.size);
    sim.alpha(Math.max(sim.alpha(), heat));
  }
  function flushSim(force) {
    if (!simDirty) return;
    if (!force && nodes.size > 200 && now() - lastFlush < FLUSH_MS) return;
    simDirty = false;
    lastFlush = now();
    sim.nodes([...nodes.values()]);
    sim.force('link').links(links.slice()); // a copy: `links` grows between flushes
    refreshForces();
  }

  function reset() {
    nodes.clear();
    links = [];
    linkSet.clear();
    joinSeq = 0;
    effects.length = 0;
    for (const k in fxCount) fxCount[k] = 0;
    mostWanted = [];
    tradeCount = 0;
    setsDone = 0;
    setCounts.clear();
    $('#ticker').replaceChildren();
    tickQ.length = 0;
    syncSim(1, false);
  }

  // ---------- applying events ----------
  function spread() {
    let r = 80;
    for (const n of nodes.values()) r = Math.max(r, Math.hypot(n.x, n.y));
    return r;
  }

  function addPlayer(p, animate) {
    const seq = joinSeq++;
    if (nodes.has(p.id)) return nodes.get(p.id);
    const ang = Math.random() * Math.PI * 2;
    const r = spread() * (animate ? 1.15 : 0.6 * Math.random());
    const n = {
      id: p.id, name: p.name, topic: p.topic ?? '',
      color: /^#[0-9a-f]{6}$/i.test(p.color ?? '') ? p.color : PALETTE[seq % PALETTE.length],
      roles: p.roles ?? [],
      score: p.score ?? 0, degree: p.degree ?? 0,
      x: Math.cos(ang) * r, y: Math.sin(ang) * r,
      born: animate ? now() : -1e9, active: animate ? now() : -1e9, labelA: 0,
    };
    nodes.set(n.id, n);
    if (animate) fx({ kind: 'ring', id: n.id, t0: now(), dur: 1800, color: colorOf(n) });
    return n;
  }

  function addEdge(a, b, animate) {
    const k = keyOf(a, b);
    if (linkSet.has(k) || !nodes.has(a) || !nodes.has(b)) return;
    linkSet.add(k);
    links.push({ source: nodes.get(a), target: nodes.get(b), born: animate ? now() : -1e9 }); // objects, so it draws before the sim sees it
    if (animate) {
      const na = nodes.get(a), nb = nodes.get(b);
      na.active = nb.active = now();
      fx({ kind: 'spark', a, b, t0: now(), dur: 900 });
    }
  }

  // Old (classic-era) logs carry team/bounty/rainbow fields: ignored here.
  function onJoin(ev, animate) {
    const n = addPlayer({ ...ev, id: ev.a }, animate);
    syncSim(animate ? 0.3 : 0.1);
    if (animate) {
      tick(`${nameHtml(n)} joined`, 0, 'join');
      sound.join(n);
    }
  }

  function onConnect(ev, animate) {
    const na = nodes.get(ev.a), nb = nodes.get(ev.b);
    if (!na || !nb || linkSet.has(keyOf(ev.a, ev.b))) return;
    na.degree++; nb.degree++;
    if (ev.score) { na.score = ev.score[ev.a]; nb.score = ev.score[ev.b]; }
    addEdge(ev.a, ev.b, animate);
    syncSim(animate ? 0.25 : 0.05);
    if (ev.trade) countTrade(ev.trade);
    if (animate) {
      if (ev.trade) showTrade(ev.trade, 450, true);
      else {
        tick(`${nameHtml(na)} <span style="opacity:.6">⟷</span> ${nameHtml(nb)}`, 0, 'connect');
        sound.connect(na, nb);
      }
    }
  }

  // Repeat meeting that moved a badge: scores change, no new edge.
  function onTrade(ev, animate) {
    const na = nodes.get(ev.a), nb = nodes.get(ev.b);
    if (!na || !nb || !ev.trade) return;
    if (ev.score) { na.score = ev.score[ev.a] ?? na.score; nb.score = ev.score[ev.b] ?? nb.score; }
    countTrade(ev.trade);
    if (animate) {
      na.active = nb.active = now();
      showTrade(ev.trade, 0, false);
    }
  }

  function countTrade(tr) {
    tradeCount++;
    for (const sid of tr.sets ?? []) { setsDone++; setCounts.set(sid, (setCounts.get(sid) ?? 0) + 1); }
  }

  // Operator gave or took back a role badge (sponsor booth staff, speaker, organizer).
  function onAssign(ev, animate) {
    const n = nodes.get(ev.a);
    const b = badgeInfo.get(ev.badge);
    if (!n || !b?.role) return;
    n.roles = n.roles.filter((r) => r.id !== ev.badge);
    if (ev.on) n.roles.push({ id: b.id, role: b.role, label: b.label, icon: b.icon });
    lastPanelHash = '';
    if (animate && ev.on) {
      n.active = now();
      fx({ kind: 'ring', id: n.id, t0: now(), dur: 1800, color: ROLE_TINT[b.role] ?? '#ffd166' });
      tick(`${nameHtml(n)} hosts ${badgeHtml(b.id)} <span class="blabel">${esc(b.label)}</span> <span class="new">scan them to collect it</span>`, 1, 'role');
    }
  }

  // Ticker copy for a role badge collected from its host.
  const ROLE_COPY = {
    sponsor: (to, badge, from) => `${to} collected ${badge} at the booth <span class="new">with ${from}</span>`,
    speaker: (to, badge, from) => `${to} collected ${badge} from speaker ${from}`,
    organizer: (to, badge, from) => `${to} collected ${badge} from organizer ${from}`,
  };

  // Badge flies from giver to scanner, then pops; gift sparkle and set bursts.
  // Role badges are copied (the host keeps theirs), so the same flight works.
  function showTrade(tr, delay, isNew) {
    const from = nodes.get(tr.from), to = nodes.get(tr.to);
    if (!from || !to) return;
    const t0 = now() + delay;
    from.active = to.active = t0;
    badgeSprite(tr.badge); // start loading the image now so it's ready in flight
    const flies = fx({ kind: 'fly', a: tr.from, b: tr.to, badge: tr.badge, rare: !!tr.rare || !!tr.role, t0, dur: FLY + 700 });
    if (tr.gift && flies) {
      badgeSprite(tr.gift);
      fx({ kind: 'gift', id: tr.from, badge: tr.gift, t0: t0 + 350, dur: 1800 });
    }
    for (let i = 0; i < (tr.sets ?? []).length; i++) {
      fx({ kind: 'burst', id: tr.to, t0: t0 + FLY + i * 500, dur: 1700 });
    }
    const b = badgeInfo.get(tr.badge);
    const badge = `${badgeHtml(tr.badge)} <span class="blabel">${esc(b?.label ?? tr.badge)}</span>`;
    let tags = '';
    if (tr.rare) tags += '<span class="tag rare">★ RARE</span>';
    if (isNew && !tr.role) tags += '<span class="new">⟷ new</span>';
    const copy = ROLE_COPY[tr.role];
    tick(copy ? copy(nameHtml(to), badge, nameHtml(from)) + tags : `${nameHtml(to)} got ${badge} from ${nameHtml(from)}${tags}`,
      tr.rare || tr.role ? 1 : 0, 'trade');
    for (const sid of tr.sets ?? []) {
      const set = setInfo.get(sid);
      const icons = (set?.badges ?? []).slice(0, 6).map((id) => badgeHtml(id)).join('');
      setTimeout(() => tick(`${nameHtml(to)} completed set <b class="setname">${esc(set?.label ?? sid)}</b> ${icons}<span class="tag">SET +${setBonus}</span>`, 2, 'set'), delay + FLY);
    }
    setTimeout(() => sound.trade(from, to, tr.rare, (tr.sets ?? []).length > 0), delay);
  }

  function applyCatalog(cat) {
    if (!cat?.badges?.length) return; // classic-era logs had badges switched off: keep what we have
    catalog = cat;
    for (const b of catalog.badges) { badgeInfo.set(b.id, b); spriteCache.delete(b.id); }
    for (const set of catalog.sets ?? []) setInfo.set(set.id, set);
    lastPanelHash = '';
  }

  function onBadges(ev) {
    applyCatalog(ev.catalog);
  }

  function onRename(ev) {
    const n = nodes.get(ev.a);
    if (n) n.name = ev.name;
    lastPanelHash = '';
  }

  function onEvent(ev, animate) {
    if (ev.type === 'join') onJoin(ev, animate);
    else if (ev.type === 'connect') onConnect(ev, animate);
    else if (ev.type === 'rename') onRename(ev);
    else if (ev.type === 'trade') onTrade(ev, animate);
    else if (ev.type === 'assign') onAssign(ev, animate);
    else if (ev.type === 'badges') onBadges(ev);
    else if (ev.type === 'rules') onRules(ev);
  }

  function onRules(ev) {
    if (Number.isFinite(ev.rules?.setBonus)) setBonus = ev.rules.setBonus;
  }

  function onStats(st) {
    awards = st.awards;
    if (Array.isArray(st.mostWanted)) mostWanted = st.mostWanted;
    if (Number.isFinite(st.trades)) tradeCount = st.trades;
    if (Number.isFinite(st.setsDone)) setsDone = st.setsDone;
  }

  // Operator settings pushed live from /admin. `build` is the deployed
  // version: when it changes (the stream reconnects after a deploy), reload
  // to pick up the new page, but never in the middle of the awards.
  let firstBuild = null, reloadPending = false;
  function applyConfig(cfg) {
    if (!params.has('joinqr') && cfg.showJoinQr !== undefined) $('#joinbox').classList.toggle('hidden', !cfg.showJoinQr);
    const name = cfg.eventName ?? '';
    $('#eventname').textContent = name;
    if ('logo' in cfg || 'eventName' in cfg) setLogo(cfg.logo);
    document.title = name ? `${name} · Mingle Graph` : 'Mingle Graph';
    if (cfg.build) {
      firstBuild ??= cfg.build;
      if (cfg.build !== firstBuild) { reloadPending = true; maybeReload(); }
    }
  }
  // Event logo (uploaded in the event admin); `logo` is its version.
  function setLogo(v) {
    const img = $('#eventlogo');
    img.classList.toggle('hidden', !v);
    if (v) img.src = `${BASE}/api/logo?v=${v}`; else img.removeAttribute('src');
  }
  function maybeReload() {
    if (reloadPending && $('#awards').classList.contains('hidden')) location.reload();
  }

  function onCommand({ cmd, speed }) {
    if (cmd === 'awards') showAwards(true);
    else if (cmd === 'hideAwards') showAwards(false);
    else if (cmd === 'replay') { showAwards(false); startReplay(speed); }
    else if (cmd === 'live') { showAwards(false); startLive(); }
  }

  function applySnapshot(snap) {
    if (Number.isFinite(snap.setBonus)) setBonus = snap.setBonus;
    const ids = new Set(snap.players.map((p) => p.id));
    // Server state was wiped or swapped: start over rather than merge.
    if ([...nodes.keys()].some((id) => !ids.has(id))) reset();
    const fresh = snap.players.filter((p) => !nodes.has(p.id)).length;
    joinSeq = 0;
    for (const p of snap.players) {
      const n = addPlayer(p, false);
      n.score = p.score; n.degree = p.degree; n.name = p.name; n.roles = p.roles ?? [];
      if (p.color) n.color = p.color;
    }
    for (const e of snap.edges) addEdge(e.a, e.b, false);
    applyCatalog(snap.badges);
    lastPanelHash = '';
    syncSim(0.6, false);
    // A big room arriving at once: lay it out before the first frame (within
    // a time budget) and cut the camera to it, instead of a long settle.
    if (fresh > 60) {
      flushSim(true);
      const t0 = now();
      for (let i = 0; i < 300 && now() - t0 < 150; i++) sim.tick();
      camSnap = true;
    }
  }

  // ---------- side panels ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const nameHtml = (n) => `<b style="color:${colorOf(n)}">${esc(n.name)}</b>`;

  // Same rule as src/badges.js iconUrl: 'si:<slug>' is an SVG, anything else an emoji.
  const iconUrl = (icon) => (typeof icon === 'string' && icon.startsWith('si:') ? `/badges/${icon.slice(3)}.svg` : null);
  function badgeHtml(id, cls = 'bicon') {
    const b = badgeInfo.get(id);
    const url = iconUrl(b?.icon);
    if (url) return `<img class="${cls}" src="${esc(url)}" alt="">`;
    return `<span class="${cls}">${esc(b?.icon || '⭐')}</span>`;
  }

  // Ticker: lines are queued and shown at most one per TICK_GAP so each stays
  // readable. Important lines (pri > 0) wait their turn; when routine lines
  // pile up, the newest is shown with a "+N more" tally of the rest.
  const TICK_GAP = 650;
  const TICK_STALE = 4000; // per priority level: an important line queued longer is just counted
  const tickQ = []; // {html, pri, kind, at}
  let lastTickAt = -1e9;
  let tickTimer = 0;
  function tick(html, pri = 1, kind = '') {
    tickQ.push({ html, pri, kind, at: now() });
    pumpTicker();
  }
  function pumpTicker() {
    if (!tickQ.length) return;
    const wait = lastTickAt + TICK_GAP - now();
    if (wait > 0) { if (!tickTimer) tickTimer = setTimeout(() => { tickTimer = 0; pumpTicker(); }, wait); return; }
    lastTickAt = now();
    for (const x of tickQ) if (now() - x.at > TICK_STALE * x.pri) x.pri = 0;
    // Show the most important line (oldest first among equals); if routine
    // lines have piled up meanwhile, they become a "+N more" tally on it.
    let best = 0;
    for (let i = 1; i < tickQ.length; i++) if (tickQ[i].pri > tickQ[best].pri) best = i;
    const routine = tickQ.filter((x, i) => !x.pri && i !== best);
    if (!tickQ[best].pri && routine.length) best = tickQ.indexOf(routine.pop()); // newest routine line
    const line = tickQ[best];
    if (routine.length < 2) { tickQ.splice(best, 1); showTick(line.html); }
    else {
      const count = {};
      for (const x of routine) count[x.kind] = (count[x.kind] ?? 0) + 1;
      const parts = [['trade', 'traded'], ['connect', 'met'], ['join', 'joined'], ['set', 'sets done']]
        .filter(([k]) => count[k]).map(([k, w]) => `${count[k]} ${w}`);
      const drop = new Set([line, ...routine]);
      const keep = tickQ.filter((x) => !drop.has(x));
      tickQ.length = 0;
      tickQ.push(...keep);
      showTick(`${line.html}<span class="more">+${routine.length} more${parts.length ? ` · ${parts.join(' · ')}` : ''}</span>`);
    }
    if (tickQ.length) pumpTicker();
  }
  function showTick(html) {
    const el = document.createElement('div');
    el.className = 'item';
    el.innerHTML = html;
    const box = $('#ticker');
    box.prepend(el);
    while (box.children.length > 6) box.lastChild.remove();
    setTimeout(() => { el.style.opacity = '0'; }, 12000);
    setTimeout(() => el.remove(), 14000);
  }

  function componentsLocal() {
    const parent = new Map([...nodes.keys()].map((id) => [id, id]));
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    for (const l of links) {
      const a = typeof l.source === 'object' ? l.source.id : l.source;
      const b = typeof l.target === 'object' ? l.target.id : l.target;
      parent.set(find(a), find(b));
    }
    const sizes = new Map();
    for (const id of nodes.keys()) { const r = find(id); sizes.set(r, (sizes.get(r) ?? 0) + 1); }
    return [...sizes.values()].sort((x, y) => y - x);
  }

  let lastPanelHash = '';
  function renderPanels() {
    const ns = [...nodes.values()];
    const comps = componentsLocal();
    const largest = comps[0] ?? 0;
    const pct = ns.length ? Math.round((100 * largest) / ns.length) : 0;
    // Hosts (role badge holders) don't compete, as on the server.
    const top = ns.filter((n) => !n.roles.length).sort((x, y) => y.score - x.score || y.degree - x.degree).slice(0, 10);
    const hash = JSON.stringify([ns.length, links.length, top.map((n) => [n.id, n.score, n.name, n.roles.length]), catalog?.sets?.length, mostWanted, tradeCount, setsDone]);
    if (hash === lastPanelHash) return;
    lastPanelHash = hash;

    $('#roomstats').innerHTML =
      `<b>${ns.length}</b> people · <b>${links.length}</b> connections · ` +
      `biggest crowd <span class="bar"><i style="width:${pct}%"></i></span><b>${pct}%</b>` +
      (comps.length > 1 ? ` · ${comps.length} islands` : ns.length > 1 ? ' · <b style="color:var(--gold)">everyone is connected!</b>' : '');

    $('#leaders').innerHTML = top
      .map((n) => `<li><span class="dot" style="color:${colorOf(n)}"></span><span class="name">${esc(n.name)}</span>` +
        `${n.roles.slice(0, 2).map((r) => badgeHtml(r.id, 'role')).join('')}<span class="pts">${n.score}</span></li>`)
      .join('');

    $('#wanted').innerHTML = mostWanted.length
      ? mostWanted.map((w) => {
        const b = badgeInfo.get(w.id);
        return `<li class="${b?.rare ? 'rare' : ''}">${badgeHtml(w.id, 'big')}<div><div class="wl">${esc(b?.label ?? w.id)}${b?.rare ? ' <span class="star">★</span>' : ''}</div>` +
          `<div class="wn">${w.wants} hunting · ${w.holders} ${w.holders === 1 ? 'holder' : 'holders'}</div></div></li>`;
      }).join('')
      : '<li class="empty">Nobody is hunting yet</li>';

    // Collection: room-wide totals, then the sets there are to complete.
    const sets = (catalog?.sets ?? []).slice(0, 6);
    $('#collect').innerHTML =
      `<div class="stat"><b>${tradeCount}</b><span>badges traded</span></div>` +
      `<div class="stat"><b>${setsDone}</b><span>sets completed</span></div>` +
      (sets.length ? `<div class="sets">${sets.map((x) => `<span class="s${setCounts.get(x.id) ? ' hot' : ''}">` +
        `${x.badges.slice(0, 3).map((id) => badgeHtml(id)).join('')} ${esc(x.label)}</span>`).join('')}</div>` : '');
  }
  setInterval(renderPanels, 500);

  // Server config decides the join URL and whether the QR shows; ?join= and
  // ?joinqr=0|1 override it for this screen.
  async function renderJoinQr() {
    let cfg = { baseUrl: location.origin, showJoinQr: true };
    try { cfg = await (await fetch(`${BASE}/api/config`)).json(); } catch { /* defaults */ }
    const url = params.get('join') || `${cfg.baseUrl}${BASE}/`;
    const show = params.has('joinqr') ? params.get('joinqr') !== '0' : cfg.showJoinQr;
    $('#joinbox').classList.toggle('hidden', !show);
    applyConfig({ eventName: cfg.eventName, logo: cfg.logo });
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    $('#joinqr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $('#joinurl').textContent = url.replace(/^https?:\/\//, '');
  }

  function showAwards(on) {
    const el = $('#awards');
    if (!on) { el.classList.add('hidden'); return maybeReload(); }
    const card = (what, a, why) => a
      ? `<div class="card"><div class="what">${what}</div><div class="who" style="color:${esc(a.color ?? nodes.get(a.id)?.color ?? 'inherit')}">${esc(a.name)}</div><div class="why">${why(a.value)}</div></div>`
      : '';
    el.querySelector('.cards').innerHTML = awards
      ? card('Biggest connector', awards.connector, (v) => `${v} people met`) +
        card('Best bridge', awards.bridge, (v) => `betweenness ${v}`) +
        card('Badge collector', awards.collector, (v) => `${Math.floor(v)} collector points`) +
        card('Most generous', awards.generous, (v) => `${v} ${v === 1 ? 'badge' : 'badges'} given`)
      : '<p>No data yet</p>';
    el.classList.remove('hidden');
  }

  // ---------- live stream ----------
  let es = null;
  function startLive() {
    stopReplay();
    cmdEs?.close();
    cmdEs = null;
    setMode('');
    es?.close();
    es = new EventSource(`${BASE}/events`);
    es.addEventListener('snapshot', (m) => applySnapshot(JSON.parse(m.data)));
    es.addEventListener('stats', (m) => onStats(JSON.parse(m.data)));
    es.addEventListener('command', (m) => onCommand(JSON.parse(m.data)));
    es.addEventListener('join', (m) => onJoin(JSON.parse(m.data), true));
    es.addEventListener('connect', (m) => onConnect(JSON.parse(m.data), true));
    es.addEventListener('rename', (m) => onRename(JSON.parse(m.data)));
    es.addEventListener('trade', (m) => onTrade(JSON.parse(m.data), true));
    es.addEventListener('assign', (m) => onAssign(JSON.parse(m.data), true));
    es.addEventListener('badges', (m) => onBadges(JSON.parse(m.data), true));
    es.addEventListener('rules', (m) => onRules(JSON.parse(m.data)));
    es.addEventListener('config', (m) => applyConfig(JSON.parse(m.data)));
    es.onopen = () => $('#conn').classList.add('hidden');
    es.onerror = () => $('#conn').classList.remove('hidden'); // EventSource retries by itself
  }

  // ---------- replay ----------
  const MAX_GAP = 20000; // compress idle stretches to at most 20s of event time
  let replay = null;
  // While replaying, the live stream is closed; keep a small one for operator commands.
  let cmdEs = null;
  function listenForCommands() {
    cmdEs?.close();
    cmdEs = new EventSource(`${BASE}/events`);
    cmdEs.addEventListener('command', (m) => onCommand(JSON.parse(m.data)));
    cmdEs.addEventListener('config', (m) => applyConfig(JSON.parse(m.data)));
  }

  async function startReplay(speed) {
    es?.close();
    es = null;
    listenForCommands();
    $('#conn').classList.add('hidden');
    const res = await fetch(`${BASE}/api/log`);
    const { events } = await res.json();
    reset();
    let vt = 0;
    const sched = events.map((ev, i) => {
      if (i) vt += Math.min(Math.max(0, ev.t - events[i - 1].t), MAX_GAP);
      return { vt, ev };
    });
    const total = vt || 1;
    replay = { sched, i: 0, clock: -1500, speed: speed ?? Math.max(1, total / 90000), total, done: false };
    // Wants aren't in the public log, so "most wanted" during a replay is the final tally.
    try { const st = (await (await fetch(`${BASE}/api/state`)).json()).stats; awards = st.awards; mostWanted = st.mostWanted ?? []; } catch { /* awards stay as they were */ }
    setMode();
  }
  function stopReplay() { replay = null; }
  function stepReplay(dt) {
    if (!replay || replay.done) return;
    replay.clock += dt * replay.speed;
    let budget = 40; // don't stall a frame if speed is huge
    while (replay.i < replay.sched.length && replay.sched[replay.i].vt <= replay.clock && budget--) {
      const { ev } = replay.sched[replay.i++];
      onEvent(ev, true);
    }
    if (replay.i >= replay.sched.length) {
      replay.done = true;
      setMode();
      setTimeout(() => replay?.done && showAwards(true), 3000);
    }
    if (replay.i % 10 === 0) setMode();
  }
  function setMode(text) {
    if (text === undefined && replay) {
      const pct = Math.min(100, Math.round((100 * Math.max(0, replay.clock)) / replay.total));
      text = replay.done ? 'REPLAY · END — press L for live' : `▶ REPLAY ${fmtSpeed(replay.speed)} · ${pct}%`;
    }
    $('#mode').textContent = text ?? '';
  }
  const fmtSpeed = (s) => (s >= 10 ? Math.round(s) : s.toFixed(1)) + '×';

  // ---------- sound (off until S is pressed; needs a gesture anyway) ----------
  const sound = (() => {
    let ac = null;
    const scale = [0, 2, 4, 7, 9, 12, 14, 16]; // pentatonic, one step per palette colour
    const freq = (n, oct = 0) => 330 * 2 ** (((scale[PALETTE.indexOf(n?.color)] ?? 5) + 12 * oct) / 12);
    function note(f, when, dur = 0.35, gain = 0.08, type = 'sine') {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = type; o.frequency.value = f;
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(gain, when + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
      o.connect(g).connect(ac.destination);
      o.start(when); o.stop(when + dur + 0.05);
    }
    // Token bucket: ~3 routine sounds a second at most, so a busy room hums
    // instead of chattering. Rare badges and sets always play.
    const RATE = 3, BURST = 4;
    let tokens = BURST, last = 0;
    function allow(important) {
      const t = ac.currentTime;
      tokens = Math.min(BURST, tokens + (t - last) * RATE); last = t;
      if (tokens >= 1) { tokens -= 1; return true; }
      if (important) { tokens = Math.max(tokens - 1, -BURST); return true; }
      return false;
    }
    return {
      get on() { return !!ac && ac.state === 'running'; },
      toggle() {
        if (!ac) ac = new AudioContext();
        else if (ac.state === 'running') return ac.suspend();
        ac.resume();
      },
      join(n) { if (this.on && allow(false)) note(freq(n, -1), ac.currentTime, 0.5, 0.05, 'triangle'); },
      connect(na, nb) {
        if (!this.on || !allow(false)) return;
        const t = ac.currentTime;
        note(freq(na), t); note(freq(nb, 1), t + 0.09);
      },
      trade(ta, tb, rare, set) {
        if (!this.on || !allow(rare || set)) return;
        const t = ac.currentTime;
        note(freq(ta, 1), t, 0.25, 0.05, 'triangle');
        note(freq(tb, 1) * 1.5, t + FLY / 1000, 0.4, 0.07);
        if (rare) note(freq(tb, 2), t + FLY / 1000 + 0.1, 0.6, 0.05);
        if (set) for (let i = 0; i < 3; i++) note(freq(tb, 1) * 2 ** (i * 4 / 12), t + FLY / 1000 + 0.25 + i * 0.09, 0.5, 0.05);
      },
    };
  })();

  // ---------- rendering ----------
  let W = 0, H = 0, DPR = 1;
  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = innerWidth; H = innerHeight;
    canvas.width = W * DPR; canvas.height = H * DPR;
  }
  addEventListener('resize', resize);
  resize();

  // Pre-rendered glow sprites per colour: much cheaper than shadowBlur.
  const glowCache = new Map();
  function glow(color) {
    let c = glowCache.get(color);
    if (c) return c;
    c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d');
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, color + 'ff');
    grad.addColorStop(0.18, color + 'aa');
    grad.addColorStop(0.45, color + '33');
    grad.addColorStop(1, color + '00');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
    glowCache.set(color, c);
    return c;
  }

  // Badge sprites: a dark disc with the icon (gold rim when rare), rendered
  // once per badge. Brand icons are SVG images; until one has loaded the
  // sprite isn't cached and callers draw just the glow.
  const FLY = 1200; // ms a traded badge takes to fly from giver to scanner
  const SPRITE = 96;
  const EMOJI_FONT = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  const spriteCache = new Map(); // badge id -> canvas
  const imgCache = new Map(); // url -> Image (with .ok / .bad set by its handlers)
  function badgeSprite(id) {
    let c = spriteCache.get(id);
    if (c) return c;
    const b = badgeInfo.get(id) ?? { icon: '⭐', rare: false };
    const url = iconUrl(b.icon);
    let img = null;
    if (url) {
      img = imgCache.get(url);
      if (!img) {
        img = new Image();
        img.onload = () => { img.ok = true; };
        img.onerror = () => { img.bad = true; };
        img.src = url;
        imgCache.set(url, img);
      }
      if (!img.ok && !img.bad) return null;
    }
    c = document.createElement('canvas');
    c.width = c.height = SPRITE;
    const g = c.getContext('2d');
    const m = SPRITE / 2;
    const grad = g.createRadialGradient(m, m * 0.7, 4, m, m, m);
    grad.addColorStop(0, '#2b3160');
    grad.addColorStop(1, '#0b0d20');
    g.fillStyle = grad;
    g.beginPath();
    g.arc(m, m, m - 4, 0, Math.PI * 2);
    g.fill();
    g.lineWidth = b.rare ? 6 : 3;
    g.strokeStyle = b.rare ? '#ffd166' : 'rgba(190,200,255,0.6)';
    g.stroke();
    if (img?.ok) {
      g.drawImage(img, m - 27, m - 27, 54, 54);
    } else {
      g.font = `54px ${EMOJI_FONT}`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillStyle = '#fff';
      g.fillText(img ? '⭐' : b.icon || '⭐', m, m + 4);
    }
    spriteCache.set(id, c);
    return c;
  }
  const easeInOut = (q) => (q < 0.5 ? 4 * q * q * q : 1 - (-2 * q + 2) ** 3 / 2);
  const easeOut = (q) => 1 - (1 - q) ** 3;
  // Draws a badge centred at (x, y), `size` world units across; rare badges get an orbiting glint.
  function drawBadge(id, x, y, size, alpha, t) {
    const sp = badgeSprite(id);
    const rare = badgeInfo.get(id)?.rare;
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = alpha * (rare ? 0.9 : 0.6);
    const gs = size * (rare ? 2.6 + 0.3 * Math.sin(t / 120) : 2.2);
    ctx.drawImage(glow(rare ? '#ffd166' : '#8f9cff'), x - gs / 2, y - gs / 2, gs, gs);
    if (sp) {
      ctx.globalCompositeOperation = 'source-over';
      ctx.globalAlpha = alpha;
      ctx.drawImage(sp, x - size / 2, y - size / 2, size, size);
      ctx.globalCompositeOperation = 'lighter';
    }
    if (rare) {
      const ang = t / 260, r = size * 0.47, ss = size * 0.7;
      ctx.globalAlpha = alpha;
      ctx.drawImage(glow('#ffffff'), x + Math.cos(ang) * r - ss / 2, y + Math.sin(ang) * r - ss / 2, ss, ss);
    }
  }

  const cam = { x: 0, y: 0, k: 1 };
  let camSnap = false;
  function updateCamera(t) {
    const ns = [...nodes.values()];
    const vw = W - SIDEBAR - 40, vh = H - 160;
    let tx = 0, ty = 0, tk = 1.4;
    if (ns.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of ns) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y); }
      tx = (x0 + x1) / 2; ty = (y0 + y1) / 2;
      tk = Math.min(vw / (x1 - x0 + 160), vh / (y1 - y0 + 160));
      tk = Math.max(0.15, Math.min(2.2, tk));
    }
    // Slow drift and breathing so the scene never looks frozen.
    tx += Math.sin(t / 11000) * 25; ty += Math.cos(t / 13000) * 18;
    tk *= 1 + 0.03 * Math.sin(t / 7000);
    cam.x += (tx - cam.x) * (camSnap ? 1 : 0.025); cam.y += (ty - cam.y) * (camSnap ? 1 : 0.025);
    cam.k += (tk - cam.k) * (camSnap ? 1 : 0.02);
    camSnap = false;
  }

  const popOf = (n, t) => { const age = t - n.born; return age < 900 ? 1 + 1.2 * Math.sin((age / 900) * Math.PI) : 1; };
  let lastT = now();
  // Adaptive quality: `perf.ms` is a smoothed CPU cost of frame() (sim tick
  // included). Above LITE_ON ms the screen goes lite (smaller glows, plain
  // fresh edges, idle sim drift ticked every other frame in big rooms); it comes back
  // below LITE_OFF. Small rooms never get near either.
  const LITE_ON = 13, LITE_OFF = 6;
  const perf = { ms: 0, lite: false, frames: 0, sec: {} }; // sec: smoothed ms per stage
  let lapT = 0;
  const lap = (name) => { const t = now(); perf.sec[name] = (perf.sec[name] ?? 0) * 0.95 + (t - lapT) * 0.05; lapT = t; };
  const GLOW_BUSY = 12; // active nodes before glows start to dim
  const FX_BUSY = 10; // live effects before they stop blending additively
  let activeGlows = 0;
  function frame(t) {
    const w0 = now();
    lapT = w0;
    const dt = Math.min(100, t - lastT);
    lastT = t;
    perf.frames++;
    stepReplay(dt);
    flushSim();
    if (!(perf.lite && nodes.size > 250 && sim.alpha() < 0.3 && perf.frames & 1)) sim.tick(); // lite: halve the idle drift's tick rate
    lap('sim');
    updateCamera(t);
    const lite = perf.lite;

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const cx = (W - SIDEBAR) / 2, cy = H / 2 + 20;
    const toScreen = (x, y) => [(x - cam.x) * cam.k + cx, (y - cam.y) * cam.k + cy];
    ctx.setTransform(DPR * cam.k, 0, 0, DPR * cam.k, DPR * (cx - cam.x * cam.k), DPR * (cy - cam.y * cam.k));

    lap('pre');
    // Edges: one batched path for the settled ones, individually for fresh ones.
    ctx.lineCap = 'round';
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = 'rgba(150,165,255,0.16)';
    ctx.lineWidth = 1.4 / cam.k;
    ctx.beginPath();
    const fresh = [];
    for (const l of links) {
      if (t - l.born < 4000) { fresh.push(l); continue; }
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
    }
    ctx.stroke();
    for (const l of fresh) {
      const f = 1 - (t - l.born) / 4000;
      if (lite) ctx.strokeStyle = colorOf(l.source);
      else {
        const grad = ctx.createLinearGradient(l.source.x, l.source.y, l.target.x, l.target.y);
        grad.addColorStop(0, colorOf(l.source));
        grad.addColorStop(1, colorOf(l.target));
        ctx.strokeStyle = grad;
      }
      ctx.globalAlpha = 0.25 + 0.75 * f;
      ctx.lineWidth = (1.4 + 4 * f * f) / cam.k;
      ctx.beginPath();
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    lap('edges');
    // Nodes: glow (additive), then solid core. Glows add up, so when many
    // nodes are active at once (heavy traffic) each one's activity glow is
    // damped by how many were active last frame; otherwise the centre of
    // the graph blows out to white.
    const damp = Math.min(1, Math.sqrt(GLOW_BUSY / Math.max(1, activeGlows)));
    activeGlows = 0;
    for (const n of nodes.values()) {
      const age = t - n.born;
      const pop = age < 900 ? 1 + 1.2 * Math.sin((age / 900) * Math.PI) : 1;
      const raw = Math.max(0, 1 - (t - n.active) / 3000);
      if (raw > 0) activeGlows++;
      const act = raw * damp;
      const r = radius(n) * pop;
      const gs = r * (4.5 + 3 * act + (age < 2000 ? 4 * (1 - age / 2000) : 0)) * (lite ? 0.7 : 1);
      ctx.globalAlpha = 0.55 + 0.45 * act;
      ctx.drawImage(glow(colorOf(n)), n.x - gs / 2, n.y - gs / 2, gs, gs);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    // Cores are batched into one path per colour (a fill per node is the
    // expensive part at hundreds of nodes), then one path of white centres.
    const cores = new Map();
    for (const n of nodes.values()) {
      const c = colorOf(n);
      let path = cores.get(c);
      if (!path) cores.set(c, (path = new Path2D()));
      const r = radius(n) * 0.6 * popOf(n, t);
      path.moveTo(n.x + r, n.y);
      path.arc(n.x, n.y, r, 0, Math.PI * 2);
    }
    for (const [c, path] of cores) { ctx.fillStyle = c; ctx.fill(path); }
    const centres = new Path2D(); // hot white centre grows with connections
    for (const n of nodes.values()) {
      if (!n.degree) continue;
      const r = radius(n) * 0.3 * popOf(n, t);
      centres.moveTo(n.x + r, n.y);
      centres.arc(n.x, n.y, r, 0, Math.PI * 2);
    }
    ctx.fillStyle = '#ffffff';
    ctx.fill(centres);
    // Role holders (sponsor booth staff, speakers, organizers): a thin ring in the role's tint.
    ctx.lineWidth = 2 / cam.k;
    for (const n of nodes.values()) {
      if (!n.roles.length) continue;
      ctx.strokeStyle = ROLE_TINT[n.roles[0].role] ?? '#ffd166';
      ctx.globalAlpha = 0.75 + 0.25 * Math.sin(t / 600);
      ctx.beginPath();
      ctx.arc(n.x, n.y, radius(n) + 5, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    lap('nodes');
    // Effects: birth rings, sparks along new edges, flying badges, set
    // bursts. Additive blending makes a lone effect glow, but a dozen
    // overlapping ones add up to a white blob, so busy frames blend normally.
    ctx.globalCompositeOperation = effects.length > FX_BUSY ? 'source-over' : 'lighter';
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i];
      const p = (t - e.t0) / e.dur;
      if (p >= 1) { effects.splice(i, 1); fxCount[e.kind]--; continue; }
      if (p < 0) continue; // scheduled to start later
      if (e.kind === 'ring') {
        const n = nodes.get(e.id);
        if (!n) continue;
        ctx.strokeStyle = e.color;
        ctx.globalAlpha = 1 - p;
        ctx.lineWidth = (3 * (1 - p) + 0.5) / cam.k;
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius(n) + 70 * Math.sqrt(p), 0, Math.PI * 2);
        ctx.stroke();
      } else if (e.kind === 'spark') {
        const a = nodes.get(e.a), b = nodes.get(e.b);
        if (!a || !b) continue;
        const q = 1 - (1 - p) ** 3;
        for (const [s, d] of [[a, b], [b, a]]) {
          const x = s.x + (d.x - s.x) * q * 0.5, y = s.y + (d.y - s.y) * q * 0.5;
          const gs = 34 / Math.sqrt(cam.k);
          ctx.globalAlpha = 1 - p * 0.5;
          ctx.drawImage(glow('#ffffff'), x - gs / 2, y - gs / 2, gs, gs);
        }
        if (p > 0.45) { // burst where the two sparks meet
          const mp = (p - 0.45) / 0.55;
          const gs = (40 + 120 * mp) / Math.sqrt(cam.k);
          ctx.globalAlpha = (1 - mp) * 0.8;
          ctx.drawImage(glow('#ffd166'), (a.x + b.x) / 2 - gs / 2, (a.y + b.y) / 2 - gs / 2, gs, gs);
        }
      } else if (e.kind === 'fly') {
        const a = nodes.get(e.a), b = nodes.get(e.b);
        if (!a || !b) continue;
        const el = t - e.t0;
        const size = 46 / cam.k; // constant size on screen
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
        const bend = Math.min(len * 0.2, 50 / cam.k); // fly on a gentle arc, not along the edge
        const nx = (-dy / len) * bend, ny = (dx / len) * bend;
        if (el < FLY) {
          const q = el / FLY;
          const tc = e.rare ? '#ffd166' : '#9fb0ff';
          for (let k = 6; k >= 1; k--) { // trail
            const qq = easeInOut(Math.max(0, q - k * 0.03));
            const s = Math.sin(Math.PI * qq);
            const gs = size * (1.3 - k * 0.12);
            ctx.globalAlpha = 0.55 * (1 - k / 7) * Math.min(1, q * 6);
            ctx.drawImage(glow(tc), a.x + dx * qq + nx * s - gs / 2, a.y + dy * qq + ny * s - gs / 2, gs, gs);
          }
          const qe = easeInOut(q), s = Math.sin(Math.PI * qe);
          drawBadge(e.badge, a.x + dx * qe + nx * s, a.y + dy * qe + ny * s, size * (1 + 0.3 * s), Math.min(1, q * 5), t);
        } else {
          const pp = (el - FLY) / (e.dur - FLY);
          const sc = pp < 0.25 ? 1 + 0.7 * easeOut(pp / 0.25) : 1.7 - 0.5 * ((pp - 0.25) / 0.75);
          const fade = pp < 0.55 ? 1 : 1 - (pp - 0.55) / 0.45;
          ctx.globalAlpha = (1 - pp) * 0.9;
          const fs = size * (1.5 + 4 * pp);
          ctx.drawImage(glow(e.rare ? '#ffd166' : '#ffffff'), b.x - fs / 2, b.y - fs / 2, fs, fs);
          ctx.strokeStyle = e.rare ? '#ffd166' : '#cfd6ff';
          ctx.globalAlpha = 1 - pp;
          ctx.lineWidth = (3 * (1 - pp) + 0.5) / cam.k;
          ctx.beginPath();
          ctx.arc(b.x, b.y, radius(b) + size * (0.4 + 1.6 * easeOut(pp)), 0, Math.PI * 2);
          ctx.stroke();
          drawBadge(e.badge, b.x, b.y, size * sc, fade, t);
        }
      } else if (e.kind === 'gift') {
        // The giver's fresh badge rises out of their node with a few sparkles.
        const n = nodes.get(e.id);
        if (!n) continue;
        const size = 30 / cam.k;
        const x = n.x, y = n.y - radius(n) - size * (0.4 + 1.4 * easeOut(Math.min(1, p * 1.6)));
        const alpha = p < 0.15 ? p / 0.15 : p > 0.7 ? (1 - p) / 0.3 : 1;
        for (let k = 0; k < 5; k++) {
          const ang = (k / 5) * Math.PI * 2 + t / 400;
          const r = size * (0.5 + 0.9 * p);
          const ss = (10 / cam.k) * (1 - p * 0.6);
          ctx.globalAlpha = alpha * (0.6 + 0.4 * Math.sin(t / 90 + k * 2));
          ctx.drawImage(glow('#ffffff'), x + Math.cos(ang) * r - ss / 2, y + Math.sin(ang) * r - ss / 2, ss, ss);
        }
        drawBadge(e.badge, x, y, size, alpha, t);
        ctx.globalAlpha = alpha;
        ctx.fillStyle = '#ffd166';
        ctx.font = `800 ${16 / cam.k}px ui-rounded, system-ui, sans-serif`;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText('+', x - size * 0.6, y);
      } else if (e.kind === 'burst') {
        // Set complete: confetti of glows and a big gold ring.
        const n = nodes.get(e.id);
        if (!n) continue;
        const q = easeOut(p), k2 = Math.sqrt(cam.k);
        if (p < 0.35) {
          const fs = (60 + 260 * (p / 0.35)) / k2;
          ctx.globalAlpha = 1 - p / 0.35;
          ctx.drawImage(glow('#ffd166'), n.x - fs / 2, n.y - fs / 2, fs, fs);
        }
        for (let k = 0; k < 14; k++) {
          const ang = (k / 14) * Math.PI * 2 + k * 0.37;
          const r = radius(n) + ((70 + (k % 3) * 30) / k2) * q;
          const ss = ((k % 2 ? 22 : 14) * (1 - p) + 4) / k2;
          ctx.globalAlpha = 1 - p;
          ctx.drawImage(glow(k % 3 ? '#ffd166' : '#ffffff'), n.x + Math.cos(ang) * r - ss / 2, n.y + Math.sin(ang) * r - ss / 2, ss, ss);
        }
        ctx.strokeStyle = '#ffd166';
        ctx.globalAlpha = 1 - p;
        ctx.lineWidth = (5 * (1 - p) + 0.5) / cam.k;
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius(n) + (150 / k2) * q, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    lap('fx');
    // Labels in screen space so they stay readable at any zoom; fade in/out.
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const top = new Set([...nodes.values()].filter((n) => !n.roles.length).sort((x, y) => y.score - x.score).slice(0, 5).filter((n) => n.score > 0).map((n) => n.id));
    const few = nodes.size <= 25;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    // Greedy placement, most important first (shown labels get a little
    // stickiness so they don't flicker). A wanted label that would overlap one
    // already placed fades out; a fading label that would overlap is dropped
    // at once, so no two drawn labels ever overlap. In big rooms only the
    // `budget` most important names are shown at a time.
    const placed = [];
    let budget = nodes.size <= 60 ? Infinity : Math.max(16, Math.round((W - SIDEBAR) * H / 50000));
    const ordered = [...nodes.values()].map((n) => {
      const recent = t - n.active < 6000 || t - n.born < 6000;
      n.labelWant = recent ? 1 : top.has(n.id) ? 0.85 : n.roles.length ? 0.7 : few ? 0.6 : 0;
      n.labelPri = n.labelWant + (recent ? 1 - (t - n.active) / 6000 : 0) + (n.labelWant ? 0.3 * n.labelA : 0);
      return n;
    }).sort((x, y) => y.labelPri - x.labelPri);
    for (const n of ordered) {
      let want = n.labelWant;
      if (!want && n.labelA < 0.02) continue;
      const [sx, sy] = toScreen(n.x, n.y);
      const size = Math.round(13 + Math.min(9, n.degree * 0.8));
      ctx.font = `${n.degree > 4 ? 700 : 500} ${size}px ui-rounded, "SF Pro Rounded", system-ui, sans-serif`;
      const wkey = `${ctx.font}|${n.name}`; // measureText per label per frame adds up in big rooms
      if (n.labelWKey !== wkey) { n.labelWKey = wkey; n.labelW = ctx.measureText(n.name).width; }
      const role = n.roles[0];
      const icon = role ? size + 4 : 0; // role holders get their badge before the name
      const w = n.labelW + 16 + icon, h = size + 4;
      const box = { x0: sx - w / 2, x1: sx + w / 2, y0: sy + radius(n) * cam.k + 6, y1: sy + radius(n) * cam.k + 6 + h };
      const clash = placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1);
      if (want > 0 && (clash || budget <= 0)) want = 0;
      else if (want > 0) budget--;
      if (!want && clash) { n.labelA = 0; continue; }
      n.labelA += (want - n.labelA) * (want > n.labelA ? 0.08 : 0.04);
      if (n.labelA < 0.02) continue;
      placed.push(box);
      ctx.globalAlpha = n.labelA;
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(5,6,13,0.85)';
      const ly = sy + radius(n) * cam.k + 6;
      const tx = sx + icon / 2;
      ctx.strokeText(n.name, tx, ly);
      ctx.fillStyle = role ? ROLE_TINT[role.role] ?? '#e9ecff' : '#e9ecff';
      ctx.fillText(n.name, tx, ly);
      if (role) {
        const sp = badgeSprite(role.id);
        if (sp) ctx.drawImage(sp, tx - n.labelW / 2 - icon, ly - 2, size + 2, size + 2);
      }
    }
    ctx.globalAlpha = 1;

    lap('labels');
    perf.ms += (now() - w0 - perf.ms) * 0.05;
    if (!perf.lite && perf.ms > LITE_ON && nodes.size > 60) perf.lite = true;
    else if (perf.lite && perf.ms < LITE_OFF) perf.lite = false;
    requestAnimationFrame(frame);
  }

  // ---------- keys ----------
  addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'f') document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
    else if (k === 'r') { showAwards(false); startReplay(); }
    else if (k === 'l') { showAwards(false); startLive(); }
    else if ((k === '+' || k === '=') && replay) { replay.speed *= 2; setMode(); }
    else if ((k === '-' || k === '_') && replay) { replay.speed = Math.max(0.25, replay.speed / 2); setMode(); }
    else if (k === 'a') showAwards($('#awards').classList.contains('hidden'));
    else if (k === 's') { const wasOn = sound.on; sound.toggle(); flash(wasOn ? 'sound off' : 'sound on'); }
    else if (k === 'j') $('#joinbox').classList.toggle('hidden');
    else if (k === 'h' || k === '?') $('#help').classList.toggle('hidden');
  });
  let flashTimer;
  function flash(text) {
    if (replay) return;
    setMode(text);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => !replay && setMode(''), 1200);
  }

  window.mingle = { nodes, perf, effects, get tickQueue() { return tickQ.length; }, get links() { return links; }, get catalog() { return catalog; }, sim, get es() { return es; }, onJoin, onConnect, onTrade, onBadges, onEvent, applyConfig };

  // ---------- go ----------
  renderJoinQr();
  if (params.has('replay')) startReplay(Number(params.get('speed')) || undefined);
  else startLive();
  $('#help').classList.remove('hidden');
  setTimeout(() => $('#help').classList.add('hidden'), 6000);
  requestAnimationFrame(frame);
})();
