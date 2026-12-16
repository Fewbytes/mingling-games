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
  let teams = new Map(); // id -> {label, color}
  const nodes = new Map(); // id -> node (also the d3 datum)
  let links = [];
  const linkSet = new Set();
  let bounties = [];
  let awards = null;
  const effects = []; // {kind, t0, ...}

  const now = () => performance.now();
  const keyOf = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const radius = (n) => 5 + 2.4 * Math.sqrt(n.degree);
  const colorOf = (n) => teams.get(n.team)?.color ?? '#9aa3c7';

  // ---------- simulation ----------
  const sim = d3.forceSimulation([])
    .force('charge', d3.forceManyBody().strength(-110).distanceMax(700))
    .force('link', d3.forceLink([]).id((d) => d.id).distance(55).strength(0.3))
    .force('x', d3.forceX(0))
    .force('y', d3.forceY(0))
    .force('collide', d3.forceCollide((d) => radius(d) + 6))
    .velocityDecay(0.38)
    .alphaDecay(0.012)
    .alphaTarget(0.012); // never fully freezes: keeps a slow living drift

  function refreshForces() {
    // Loners get a weaker pull so they orbit the crowd instead of piling into it.
    const pull = (d) => (d.degree ? 0.06 : 0.035);
    sim.force('x').strength(pull);
    sim.force('y').strength(pull);
    sim.force('collide').radius((d) => radius(d) + 6);
  }

  function syncSim(heat = 0.35) {
    sim.nodes([...nodes.values()]);
    sim.force('link').links(links);
    refreshForces();
    sim.alpha(Math.max(sim.alpha(), heat)).restart();
  }

  function reset() {
    nodes.clear();
    links = [];
    linkSet.clear();
    bounties = [];
    effects.length = 0;
    $('#ticker').replaceChildren();
    syncSim(1);
  }

  // ---------- applying events ----------
  function spread() {
    let r = 80;
    for (const n of nodes.values()) r = Math.max(r, Math.hypot(n.x, n.y));
    return r;
  }

  function addPlayer(p, animate) {
    if (nodes.has(p.id)) return nodes.get(p.id);
    const ang = Math.random() * Math.PI * 2;
    const r = spread() * (animate ? 1.15 : 0.6 * Math.random());
    const n = {
      id: p.id, name: p.name, team: p.team, topic: p.topic ?? '',
      score: p.score ?? 0, degree: p.degree ?? 0,
      x: Math.cos(ang) * r, y: Math.sin(ang) * r,
      born: animate ? now() : -1e9, active: animate ? now() : -1e9, labelA: 0,
    };
    nodes.set(n.id, n);
    if (animate) effects.push({ kind: 'ring', id: n.id, t0: now(), dur: 1800, color: colorOf(n) });
    return n;
  }

  function addEdge(a, b, animate) {
    const k = keyOf(a, b);
    if (linkSet.has(k) || !nodes.has(a) || !nodes.has(b)) return;
    linkSet.add(k);
    links.push({ source: a, target: b, born: animate ? now() : -1e9 });
    if (animate) {
      const na = nodes.get(a), nb = nodes.get(b);
      na.active = nb.active = now();
      effects.push({ kind: 'spark', a, b, t0: now(), dur: 900 });
    }
  }

  function onJoin(ev, animate) {
    addPlayer({ ...ev, id: ev.a }, animate);
    bounties = ev.bounties ?? bounties;
    syncSim(animate ? 0.3 : 0.1);
    if (animate) {
      tick(`<b style="color:${teams.get(ev.team)?.color}">${esc(ev.name)}</b> joined`);
      sound.join(ev.team);
    }
  }

  function onConnect(ev, animate) {
    const na = nodes.get(ev.a), nb = nodes.get(ev.b);
    if (!na || !nb || linkSet.has(keyOf(ev.a, ev.b))) return;
    na.degree++; nb.degree++;
    if (ev.score) { na.score = ev.score[ev.a]; nb.score = ev.score[ev.b]; }
    addEdge(ev.a, ev.b, animate);
    bounties = ev.bounties ?? bounties;
    syncSim(animate ? 0.25 : 0.05);
    if (animate) {
      let tags = '';
      if (ev.bounty) tags += '<span class="tag">BOUNTY +2</span>';
      for (const id of ev.rainbow ?? []) tags += `<span class="tag">${esc(nodes.get(id).name)} MET EVERY COLOUR</span>`;
      tick(`${nameHtml(na)} <span style="opacity:.6">⟷</span> ${nameHtml(nb)}${tags}`);
      if (ev.bounty) effects.push({ kind: 'ring', id: ev.b, t0: now(), dur: 1600, color: '#ffd166' });
      sound.connect(na.team, nb.team, ev.bounty);
    }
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
  }

  // Operator settings pushed live from /admin.
  function applyConfig(cfg) {
    if (!params.has('joinqr') && cfg.showJoinQr !== undefined) $('#joinbox').classList.toggle('hidden', !cfg.showJoinQr);
    const name = cfg.eventName ?? '';
    $('#eventname').textContent = name;
    document.title = name ? `${name} · Mingle Graph` : 'Mingle Graph';
  }

  function onCommand({ cmd, speed }) {
    if (cmd === 'awards') showAwards(true);
    else if (cmd === 'hideAwards') showAwards(false);
    else if (cmd === 'replay') { showAwards(false); startReplay(speed); }
    else if (cmd === 'live') { showAwards(false); startLive(); }
  }

  function applySnapshot(snap) {
    teams = new Map(snap.teams.map((t) => [t.id, t]));
    const ids = new Set(snap.players.map((p) => p.id));
    // Server state was wiped or swapped: start over rather than merge.
    if ([...nodes.keys()].some((id) => !ids.has(id))) reset();
    for (const p of snap.players) {
      const n = addPlayer(p, false);
      n.score = p.score; n.degree = p.degree; n.name = p.name;
    }
    for (const e of snap.edges) addEdge(e.a, e.b, false);
    bounties = snap.bounties ?? [];
    syncSim(0.6);
  }

  // ---------- side panels ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const nameHtml = (n) => `<b style="color:${colorOf(n)}">${esc(n.name)}</b>`;

  function tick(html) {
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
    const top = ns.slice().sort((x, y) => y.score - x.score || y.degree - x.degree).slice(0, 10);
    const hash = JSON.stringify([ns.length, links.length, top.map((n) => [n.id, n.score]), bounties]);
    if (hash === lastPanelHash) return;
    lastPanelHash = hash;

    $('#roomstats').innerHTML =
      `<b>${ns.length}</b> people · <b>${links.length}</b> connections · ` +
      `biggest crowd <span class="bar"><i style="width:${pct}%"></i></span><b>${pct}%</b>` +
      (comps.length > 1 ? ` · ${comps.length} islands` : ns.length > 1 ? ' · <b style="color:var(--gold)">everyone is connected!</b>' : '');

    $('#leaders').innerHTML = top
      .map((n) => `<li><span class="dot" style="color:${colorOf(n)}"></span><span class="name">${esc(n.name)}</span><span class="pts">${n.score}</span></li>`)
      .join('');

    $('#bounties').innerHTML = bounties
      .map((id) => nodes.get(id)).filter(Boolean)
      .map((n) => `<li><span class="dot" style="color:${colorOf(n)}"></span>${esc(n.name)}<span class="topic">${esc(n.topic)}</span></li>`)
      .join('');

    const byTeam = new Map([...teams.keys()].map((t) => [t, { n: 0, score: 0 }]));
    for (const n of ns) { const t = byTeam.get(n.team); if (t) { t.n++; t.score += n.score; } }
    const maxScore = Math.max(1, ...[...byTeam.values()].map((t) => t.score));
    $('#teams').innerHTML = [...byTeam]
      .filter(([, t]) => t.n)
      .map(([id, t]) => `<div class="row"><span style="color:${teams.get(id).color}">${teams.get(id).label} <small style="color:var(--dim)">${t.n}</small></span>` +
        `<span class="track"><i style="width:${(100 * t.score) / maxScore}%;background:${teams.get(id).color}"></i></span><span class="n">${t.score}</span></div>`)
      .join('');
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
    applyConfig({ eventName: cfg.eventName });
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    $('#joinqr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    $('#joinurl').textContent = url.replace(/^https?:\/\//, '');
  }

  function showAwards(on) {
    const el = $('#awards');
    if (!on) return el.classList.add('hidden');
    const card = (what, a, why) => a
      ? `<div class="card"><div class="what">${what}</div><div class="who" style="color:${teams.get(a.team)?.color}">${esc(a.name)}</div><div class="why">${why(a.value)}</div></div>`
      : '';
    el.querySelector('.cards').innerHTML = awards
      ? card('Biggest connector', awards.connector, (v) => `${v} people met`) +
        card('Best bridge', awards.bridge, (v) => `betweenness ${v}`) +
        card('Most diverse', awards.diverse, (v) => `${Math.floor(v)} colours met`)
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
    es.addEventListener('stats', (m) => { awards = JSON.parse(m.data).awards; });
    es.addEventListener('command', (m) => onCommand(JSON.parse(m.data)));
    es.addEventListener('join', (m) => onJoin(JSON.parse(m.data), true));
    es.addEventListener('connect', (m) => onConnect(JSON.parse(m.data), true));
    es.addEventListener('rename', (m) => onRename(JSON.parse(m.data)));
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
    const { teams: ts, events } = await res.json();
    teams = new Map(ts.map((t) => [t.id, t]));
    reset();
    let vt = 0;
    const sched = events.map((ev, i) => {
      if (i) vt += Math.min(Math.max(0, ev.t - events[i - 1].t), MAX_GAP);
      return { vt, ev };
    });
    const total = vt || 1;
    replay = { sched, i: 0, clock: -1500, speed: speed ?? Math.max(1, total / 90000), total, done: false };
    try { awards = (await (await fetch(`${BASE}/api/state`)).json()).stats.awards; } catch { /* awards stay as they were */ }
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
    const scale = { red: 0, amber: 2, green: 4, blue: 7, violet: 9 };
    const freq = (team, oct = 0) => 330 * 2 ** (((scale[team] ?? 5) + 12 * oct) / 12);
    function note(f, when, dur = 0.35, gain = 0.08, type = 'sine') {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = type; o.frequency.value = f;
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(gain, when + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
      o.connect(g).connect(ac.destination);
      o.start(when); o.stop(when + dur + 0.05);
    }
    return {
      get on() { return !!ac && ac.state === 'running'; },
      toggle() {
        if (!ac) ac = new AudioContext();
        else if (ac.state === 'running') return ac.suspend();
        ac.resume();
      },
      join(team) { if (this.on) note(freq(team, -1), ac.currentTime, 0.5, 0.05, 'triangle'); },
      connect(ta, tb, bounty) {
        if (!this.on) return;
        const t = ac.currentTime;
        note(freq(ta), t); note(freq(tb, 1), t + 0.09);
        if (bounty) note(freq(tb, 2), t + 0.18, 0.6, 0.06);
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

  const cam = { x: 0, y: 0, k: 1 };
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
    cam.x += (tx - cam.x) * 0.025; cam.y += (ty - cam.y) * 0.025;
    cam.k += (tk - cam.k) * 0.02;
  }

  let lastT = now();
  function frame(t) {
    const dt = Math.min(100, t - lastT);
    lastT = t;
    stepReplay(dt);
    updateCamera(t);

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const cx = (W - SIDEBAR) / 2, cy = H / 2 + 20;
    const toScreen = (x, y) => [(x - cam.x) * cam.k + cx, (y - cam.y) * cam.k + cy];
    ctx.setTransform(DPR * cam.k, 0, 0, DPR * cam.k, DPR * (cx - cam.x * cam.k), DPR * (cy - cam.y * cam.k));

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
      const grad = ctx.createLinearGradient(l.source.x, l.source.y, l.target.x, l.target.y);
      grad.addColorStop(0, colorOf(l.source));
      grad.addColorStop(1, colorOf(l.target));
      ctx.strokeStyle = grad;
      ctx.globalAlpha = 0.25 + 0.75 * f;
      ctx.lineWidth = (1.4 + 4 * f * f) / cam.k;
      ctx.beginPath();
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Nodes: glow (additive), then solid core.
    const bset = new Set(bounties);
    for (const n of nodes.values()) {
      const age = t - n.born;
      const pop = age < 900 ? 1 + 1.2 * Math.sin((age / 900) * Math.PI) : 1;
      const act = Math.max(0, 1 - (t - n.active) / 3000);
      const r = radius(n) * pop;
      const gs = r * (4.5 + 3 * act + (age < 2000 ? 4 * (1 - age / 2000) : 0));
      ctx.globalAlpha = 0.55 + 0.45 * act;
      ctx.drawImage(glow(colorOf(n)), n.x - gs / 2, n.y - gs / 2, gs, gs);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    for (const n of nodes.values()) {
      const age = t - n.born;
      const pop = age < 900 ? 1 + 1.2 * Math.sin((age / 900) * Math.PI) : 1;
      ctx.beginPath();
      ctx.arc(n.x, n.y, radius(n) * 0.6 * pop, 0, Math.PI * 2);
      ctx.fillStyle = colorOf(n);
      ctx.fill();
      if (n.degree) { // hot white centre grows with connections
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius(n) * 0.3 * pop, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
      }
      if (bset.has(n.id)) {
        const rr = radius(n) + 9 + 2 * Math.sin(t / 250);
        ctx.save();
        ctx.translate(n.x, n.y);
        ctx.rotate(t / 1500);
        ctx.setLineDash([6 / cam.k, 5 / cam.k]);
        ctx.strokeStyle = '#ffd166';
        ctx.lineWidth = 2.5 / cam.k;
        ctx.beginPath();
        ctx.arc(0, 0, rr, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Effects: birth/bounty rings, sparks running along new edges.
    ctx.globalCompositeOperation = 'lighter';
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i];
      const p = (t - e.t0) / e.dur;
      if (p >= 1) { effects.splice(i, 1); continue; }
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
      }
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // Labels in screen space so they stay readable at any zoom; fade in/out.
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    const top = new Set([...nodes.values()].sort((x, y) => y.score - x.score).slice(0, 5).filter((n) => n.score > 0).map((n) => n.id));
    const few = nodes.size <= 25;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    // Greedy placement, most important first; a label that would overlap one
    // already placed fades out instead of drawing on top of it.
    const placed = [];
    const ordered = [...nodes.values()].map((n) => {
      const recent = t - n.active < 6000 || t - n.born < 6000;
      n.labelWant = recent || bset.has(n.id) ? 1 : top.has(n.id) ? 0.85 : few ? 0.6 : 0;
      n.labelPri = n.labelWant + (recent ? 1 - (t - n.active) / 6000 : 0);
      return n;
    }).sort((x, y) => y.labelPri - x.labelPri);
    for (const n of ordered) {
      const [sx, sy] = toScreen(n.x, n.y);
      const size = Math.round(13 + Math.min(9, n.degree * 0.8));
      ctx.font = `${n.degree > 4 ? 700 : 500} ${size}px ui-rounded, "SF Pro Rounded", system-ui, sans-serif`;
      let want = n.labelWant;
      if (want > 0) {
        const w = ctx.measureText(n.name).width + 16, h = size + 4;
        const box = { x0: sx - w / 2, x1: sx + w / 2, y0: sy + radius(n) * cam.k + 6, y1: sy + radius(n) * cam.k + 6 + h };
        if (placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1)) want = 0;
        else placed.push(box);
      }
      n.labelA += (want - n.labelA) * (want > n.labelA ? 0.08 : 0.04);
      if (n.labelA < 0.02) continue;
      ctx.globalAlpha = n.labelA;
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(5,6,13,0.85)';
      const ly = sy + radius(n) * cam.k + 6;
      const label = bset.has(n.id) ? `★ ${n.name}` : n.name;
      ctx.strokeText(label, sx, ly);
      ctx.fillStyle = bset.has(n.id) ? '#ffd166' : '#e9ecff';
      ctx.fillText(label, sx, ly);
    }
    ctx.globalAlpha = 1;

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

  window.mingle = { nodes, get links() { return links; }, get bounties() { return bounties; }, sim, get es() { return es; }, onJoin, onConnect };

  // ---------- go ----------
  renderJoinQr();
  if (params.has('replay')) startReplay(Number(params.get('speed')) || undefined);
  else startLive();
  $('#help').classList.remove('hidden');
  setTimeout(() => $('#help').classList.add('hidden'), 6000);
  requestAnimationFrame(frame);
})();
