/* global qrcode, jsQR */
// Phone client: join, show my QR, scan others, track my goals.
import { QR_PERIOD_MS, CODE_PERIOD_MS, windowOf, qrToken, rotatingCode } from '/rotate.js';

(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const BASE = (location.pathname.match(/^\/e\/[a-z0-9-]+/) || [''])[0]; // this event's URL prefix
  const ROOM = BASE.slice(3);
  // One player per event: someone at two meetups gets two separate players.
  const STORE = `mingle.player:${ROOM}`;
  const PENDING = `mingle.pending:${ROOM}`;
  const CLAIM = `mingle.claim:${ROOM}`; // staff link (?claim=) waiting for a join
  const TEAMS = [ // mirrors server/game.js TEAMS
    { id: 'red', label: 'Red', color: '#ff5b6e' },
    { id: 'amber', label: 'Amber', color: '#ffb547' },
    { id: 'green', label: 'Green', color: '#4fe08a' },
    { id: 'blue', label: 'Blue', color: '#4aa8ff' },
    { id: 'violet', label: 'Violet', color: '#b77bff' },
  ];
  const teamColor = (id) => TEAMS.find((t) => t.id === id)?.color ?? '#888';

  let me = load();
  let state = null; // last /api/me
  let pendingTarget = sessionStorage.getItem(PENDING); // survives the OAuth round trip
  let prefillId = null;
  let config = { baseUrl: location.origin, providers: [] };
  let build = null, reloadWanted = false; // deployed version this page loaded under
  let skew = 0; // server clock minus ours, so QR/code windows match the server's
  const now = () => Date.now() + skew;

  function load() { try { return JSON.parse(localStorage.getItem(STORE)); } catch { return null; } }
  function save(v) { me = v; v ? localStorage.setItem(STORE, JSON.stringify(v)) : localStorage.removeItem(STORE); }

  // ---------- api ----------
  async function api(path, body) {
    const res = await fetch(BASE + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(me && { authorization: `Bearer ${me.token}` }) },
      body: body && JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && me) { save(null); showJoin(); }
    if (!res.ok) throw Object.assign(new Error(data.message || 'Something went wrong'), { code: data.error, status: res.status });
    return data;
  }

  // ---------- views ----------
  function show(id) {
    for (const v of document.querySelectorAll('.view')) v.classList.toggle('hidden', v.id !== id);
  }

  function showJoin() {
    show('v-join');
    $('#colours').innerHTML = TEAMS.map((t) =>
      `<label title="${t.label}"><input type="radio" name="team" value="${t.id}"><span style="--c:${t.color}"></span></label>`).join('');
    renderLogin();
  }

  function renderLogin() {
    const box = $('#login-buttons');
    box.replaceChildren(...config.providers.map((p) => {
      const a = document.createElement('a');
      a.href = `${BASE}/auth/${p.id}/start`;
      a.textContent = p.label;
      a.addEventListener('click', () => { if (pendingTarget) sessionStorage.setItem(PENDING, pendingTarget); });
      return a;
    }));
    $('#login').classList.toggle('hidden', !config.providers.length || !!prefillId);
  }

  async function applyPrefill(id) {
    try {
      const prof = await (await fetch(`${BASE}/api/prefill?id=${encodeURIComponent(id)}`)).json();
      if (!prof.provider) throw new Error(prof.message || 'Login expired, please try again');
      prefillId = id;
      const f = $('#join-form');
      if (prof.name) f.name.value = prof.name.slice(0, 24);
      if (prof.topic && !f.topic.value) f.topic.value = prof.topic.slice(0, 40);
      if (prof.url) f.link.value = prof.url;
      $('#si-avatar').src = prof.avatar || '';
      const label = config.providers.find((p) => p.id === prof.provider)?.label ?? prof.provider;
      $('#si-text').textContent = `From ${label}${prof.handle ? ` as ${prof.handle}` : ''}. Edit anything below.`;
      $('#signed-in').classList.remove('hidden');
      renderLogin();
    } catch (err) {
      toast(err.message, 'bad');
    }
  }

  const targetId = (t) => String(t).split('.')[0];

  async function showPending() {
    if (!pendingTarget) return;
    const el = $('#pending');
    el.textContent = 'Join first, then you are connected straight away.';
    el.classList.remove('hidden');
    try {
      const p = await (await fetch(`${BASE}/api/player?id=${encodeURIComponent(targetId(pendingTarget))}`)).json();
      if (p.name) el.textContent = `Join to connect with ${p.name}. Already playing in another app or browser? Open it and tap “Scan someone”.`;
    } catch { /* keep generic text */ }
  }

  function showHome() {
    show('v-home');
    shown = { qr: null, code: null };
    tickCodes();
    refresh();
    keepAwake();
  }

  // My QR and code rotate (see /rotate.js): recompute on each window boundary.
  let shown = { qr: null, code: null };
  async function tickCodes() {
    if (!me || $('#v-home').classList.contains('hidden')) return;
    const t = now(), who = me;
    const qw = windowOf(t, QR_PERIOD_MS), cw = windowOf(t, CODE_PERIOD_MS);
    if (shown.qr !== qw) {
      shown.qr = qw;
      const url = `${config.baseUrl}${BASE}/c/${who.id}.${await qrToken(who.token, who.id, qw)}`;
      if (me !== who) return;
      const qr = qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      $('#my-qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
    }
    // Code length grows with the event; /api/me (polled) has the current one.
    const digits = state?.codeDigits ?? config.codeDigits ?? 4;
    if (shown.code !== `${cw}:${digits}`) {
      shown.code = `${cw}:${digits}`;
      const code = await rotatingCode(who.token, who.id, cw, digits);
      if (me === who) $('#my-code').textContent = code;
    }
    const left = 1 - (t % CODE_PERIOD_MS) / CODE_PERIOD_MS;
    $('#code-ttl').style.transform = `scaleX(${left.toFixed(3)})`;
  }
  setInterval(() => { tickCodes(); tickSwap(); }, 1000);

  function render(s) {
    const prev = state;
    state = s;
    noteBuild(s.build);
    document.documentElement.style.setProperty('--me', teamColor(s.team));
    $('#me-name').textContent = s.name;
    $('#me-sub').textContent = `#${s.rank} of ${s.of}${s.topic ? ` · ${s.topic}` : ''}`;
    const sc = $('#me-score');
    sc.textContent = s.score;
    if (prev && prev.score !== s.score) { sc.classList.remove('bump'); void sc.offsetWidth; sc.classList.add('bump'); }
    renderBadges(s, prev);
    $('#bounty-list').replaceChildren(...s.bounties.map(person));
    $('#you-bounty').classList.toggle('hidden', !s.isBounty);
    $('#met-count').textContent = s.met.length ? `${s.met.length}` : '';
    $('#met-list').replaceChildren(...s.met.slice().reverse().map(person));
    $('#rainbow-pts').textContent = s.rainbow ? 'done! +5' : '+5';
    $('#colour-goal').replaceChildren(...s.colours.map((c) => {
      const el = document.createElement('span');
      el.className = c.met ? 'met' : '';
      el.style.setProperty('--c', c.color);
      el.append(document.createElement('i'), c.label);
      return el;
    }));
  }

  // ---------- badges (only when the event runs badge mode: /api/me has holds) ----------
  function badgeEl(b, cls = '') {
    const el = document.createElement('span');
    el.className = `bdg${cls ? ` ${cls}` : ''}${b.rare ? ' rare' : ''}`;
    el.title = b.label + (b.rare ? ' (rare)' : '');
    const icon = String(b.icon || '');
    if (icon.startsWith('si:')) {
      const img = document.createElement('img');
      img.src = `/badges/${encodeURIComponent(icon.slice(3))}.svg`;
      img.alt = b.label;
      el.append(img);
    } else {
      el.textContent = icon || '?';
    }
    return el;
  }
  // Emoji icons read fine inline in text; image icons don't.
  const badgeText = (b) => (b.icon && !String(b.icon).startsWith('si:') ? `${b.icon} ${b.label}` : b.label);

  let badgeKey = '';
  function renderBadges(s, prev) {
    const on = Array.isArray(s.holds);
    $('#have').classList.toggle('hidden', !on);
    $('#hunt-card').classList.toggle('hidden', !on);
    $('#sets-card').classList.toggle('hidden', !on || !s.sets?.length);
    $('#bounty-card').classList.toggle('hidden', on);
    if (!on) { badgeKey = ''; return; }
    if (prev?.holds && s.given > (prev.given ?? 0)) noticeGiven(prev, s);
    // Rebuild only when something changed, so "new badge" pops play once.
    const key = JSON.stringify([s.holds, s.wants, s.sets, s.collected]);
    if (key === badgeKey) return tickSwap();
    badgeKey = key;

    const had = new Set(prev?.holds?.map((b) => b.id) ?? []);
    $('#have-list').replaceChildren(...s.holds.map((b) => {
      const f = document.createElement('figure');
      if (prev?.holds && !had.has(b.id)) f.classList.add('new');
      const cap = document.createElement('figcaption');
      cap.textContent = b.label;
      const el = badgeEl(b);
      if (b.role) {
        f.classList.add('role');
        const tag = document.createElement('span');
        tag.className = 'role-tag';
        tag.textContent = b.role.toUpperCase();
        const inf = document.createElement('span');
        inf.className = 'inf';
        inf.textContent = '∞';
        inf.title = 'Never runs out: visitors collect a copy';
        el.append(tag, inf);
      }
      f.append(el, cap);
      return f;
    }));
    const roles = s.holds.filter((b) => b.role);
    $('#role-note').classList.toggle('hidden', !roles.length);
    $('#role-note').textContent = roles.length
      ? `Visitors collect a copy of your ${roles.map((b) => b.label).join(' / ')} badge${roles.length > 1 ? 's' : ''}. You keep ${roles.length > 1 ? 'them' : 'it'}.`
      : '';
    const coll = s.collected ?? [];
    $('#collected').classList.toggle('hidden', !coll.length);
    $('#collected-list').replaceChildren(...coll.map((b) => badgeEl(b, 'sm')));

    $('#hunt-list').replaceChildren(...s.wants.map((b) => {
      const li = document.createElement('li');
      const what = document.createElement('div');
      what.className = 'what';
      const name = document.createElement('b');
      name.textContent = b.label;
      if (b.rare) {
        const tag = document.createElement('span');
        tag.className = 'rare-tag';
        tag.textContent = 'RARE ×2';
        name.append(tag);
      }
      const who = document.createElement('span');
      who.textContent = b.holders ? `${b.holders} ${b.holders === 1 ? 'person has' : 'people have'} it` : 'Nobody has it right now';
      if (!b.holders) who.className = 'none';
      what.append(name, who);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.badge = b.id;
      btn.title = 'Hunt a different badge instead';
      btn.addEventListener('click', () => swap(b));
      li.append(badgeEl(b), what, btn);
      return li;
    }));

    const sets = s.sets ?? [];
    $('#sets-count').textContent = sets.length ? `${sets.filter((x) => x.done).length}/${sets.length} done` : '';
    $('#set-list').replaceChildren(...sets.map((set) => {
      const li = document.createElement('li');
      li.className = set.done ? 'done' : '';
      const head = document.createElement('div');
      head.className = 'set-head';
      const label = document.createElement('span');
      label.textContent = set.label;
      const prog = document.createElement('small');
      prog.textContent = set.done ? '✓ complete' : `${set.badges.filter((b) => b.have).length}/${set.badges.length}`;
      head.append(label, prog);
      const row = document.createElement('div');
      row.className = 'set-row';
      row.append(...set.badges.map((b) => badgeEl(b, b.have ? 'sm' : 'sm missing')));
      li.append(head, row);
      return li;
    }));
    tickSwap();
  }

  // Someone scanned me and took a badge; I got a fresh one.
  function noticeGiven(prev, s) {
    const now_ = new Set(s.holds.map((b) => b.id)), before = new Set(prev.holds.map((b) => b.id));
    const lost = prev.holds.filter((b) => !now_.has(b.id));
    const got = s.holds.filter((b) => !before.has(b.id));
    const pts = s.score - prev.score;
    let msg = lost.length ? `You gave away ${lost.map(badgeText).join(', ')}` : 'You gave a badge away';
    if (got.length) msg += ` · new: ${got.map(badgeText).join(', ')}`;
    if (pts > 0) msg += ` +${pts}`;
    toast(msg, 'gold');
    burst(['#ffd166', '#ffffff', teamColor(s.team)]);
  }

  let swapping = false;
  function tickSwap() {
    if (!state?.holds) return;
    const wait = (state.swapAt || 0) - now();
    const secs = Math.ceil(wait / 1000);
    const label = wait > 0 ? `⏳ ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : 'Swap';
    for (const btn of document.querySelectorAll('#hunt-list button')) {
      btn.disabled = swapping || wait > 0;
      btn.textContent = label;
    }
  }

  async function swap(b) {
    if (swapping) return;
    swapping = true;
    tickSwap();
    try {
      const before = new Set(state.wants.map((w) => w.id));
      const s = await api('/api/swap', { badge: b.id });
      render(s);
      const add = s.wants.find((w) => !before.has(w.id));
      toast(add ? `Now hunting ${badgeText(add)} instead of ${badgeText(b)}` : `Stopped hunting ${badgeText(b)}`);
    } catch (err) {
      toast(err.message, 'bad');
      if (err.status === 429) refresh(); // resync the cooldown
    } finally {
      swapping = false;
      tickSwap();
    }
  }

  let tradeTimer;
  function showTrade(r) {
    const tr = r.trade, info = tr.info ?? { id: tr.badge, label: tr.badge, icon: '' };
    $('#trade-icon').replaceChildren(badgeEl({ ...info, rare: info.rare || tr.rare }));
    $('#trade-title').textContent = tr.role
      ? `You collected ${info.label}! +${r.pts}`
      : `You got ${info.label} from ${r.with.name}! +${r.pts}`;
    const extra = [];
    if (tr.role) extra.push(`From ${r.with.name}`);
    if (tr.rare) extra.push('Rare badge ×2');
    for (const id of tr.sets ?? []) extra.push(`Set ${state?.sets?.find((x) => x.id === id)?.label ?? id} complete!`);
    if (r.met) extra.push('New connection');
    if (r.bounty) extra.push('★ bounty bonus');
    if (r.rainbow) extra.push('🌈 every colour!');
    $('#trade-extra').textContent = extra.join(' · ');
    $('#v-trade').classList.remove('hidden');
    clearTimeout(tradeTimer);
    tradeTimer = setTimeout(closeTrade, 7000);
  }
  function closeTrade() { clearTimeout(tradeTimer); $('#v-trade').classList.add('hidden'); maybeReload(); }

  // ---------- staff links (?claim=<badge>.<key>): this phone holds a role badge ----------
  const ROLE_TITLE = { sponsor: (l) => `You're ${l} booth staff!`, speaker: (l) => `You're a speaker: ${l}!`, organizer: (l) => `You're an organizer: ${l}!` };
  async function claimPending() {
    const claim = localStorage.getItem(CLAIM);
    if (!claim || !me) return;
    try {
      const s = await api('/api/claim', { claim });
      localStorage.removeItem(CLAIM);
      render(s);
      const b = s.claimed;
      if (!b) return;
      $('#trade-icon').replaceChildren(badgeEl(b));
      $('#trade-title').textContent = (ROLE_TITLE[b.role] ?? ((l) => `You hold the ${l} badge!`))(b.label);
      $('#trade-extra').textContent = `Visitors hunting ${badgeText(b)} will scan you. They collect a copy; you keep it.`;
      $('#v-trade').classList.remove('hidden');
      clearTimeout(tradeTimer);
      burst(['#ffd166', '#ffffff', teamColor(s.team)]);
    } catch (err) {
      if (err.status >= 400 && err.status < 500 && err.status !== 429) localStorage.removeItem(CLAIM);
      toast(err.code === 'bad_claim' ? 'That staff link is not valid for this event. Ask the organizers for a new one.' : err.message, 'bad');
    }
  }

  // ---------- new deploy: reload once nothing is in progress ----------
  function noteBuild(b) {
    if (!b) return;
    if (!build) build = b;
    else if (b !== build) { reloadWanted = true; maybeReload(); }
  }
  function maybeReload() {
    if (!reloadWanted) return;
    const open = (id) => !$(id).classList.contains('hidden');
    if (open('#v-scan') || open('#v-code') || open('#v-join') || open('#v-trade') || scanning) return;
    location.reload();
  }

  function person(p) {
    const li = document.createElement('li');
    let badge;
    if (p.avatar) {
      badge = document.createElement('img');
      badge.src = p.avatar;
      badge.alt = '';
      badge.referrerPolicy = 'no-referrer';
      badge.style.boxShadow = `0 0 0 2px ${teamColor(p.team)}`;
    } else {
      badge = document.createElement('span');
      badge.className = 'dot';
      badge.style.background = teamColor(p.team);
    }
    let name = document.createTextNode(p.name);
    if (p.link) {
      name = document.createElement('a');
      name.href = p.link;
      name.target = '_blank';
      name.rel = 'noopener noreferrer';
      name.textContent = p.name;
    }
    const topic = document.createElement('span');
    topic.className = 'topic';
    topic.textContent = p.topic || '';
    li.append(badge, name, topic);
    return li;
  }

  async function refresh() {
    if (!me) return;
    try { render(await api('/api/me')); } catch { /* offline blip; next poll retries */ }
  }
  setInterval(() => { if (me && !document.hidden) refresh(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && me) { refresh(); keepAwake(); } });

  let wakeLock = null;
  async function keepAwake() {
    try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.onrelease = () => { wakeLock = null; }; } }
    catch { /* not allowed; fine */ }
  }

  // ---------- feedback ----------
  let toastTimer;
  function toast(text, kind = '') {
    const el = $('#toast');
    el.textContent = text;
    el.className = `toast ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
  }
  function burst(colors) {
    const box = $('#burst');
    for (let i = 0; i < 36; i++) {
      const p = document.createElement('i');
      const a = Math.random() * Math.PI * 2, d = 120 + Math.random() * 220;
      p.style.setProperty('--dx', `${Math.cos(a) * d}px`);
      p.style.setProperty('--dy', `${Math.sin(a) * d}px`);
      p.style.background = colors[i % colors.length];
      box.append(p);
      setTimeout(() => p.remove(), 1200);
    }
    navigator.vibrate?.(60);
  }

  // ---------- connecting ----------
  async function connect(target) {
    try {
      const r = await api('/api/connect', { target });
      if (r.trade) {
        showTrade(r);
        burst(['#ffd166', '#ffffff', teamColor(state?.team), teamColor(r.with.team), '#ffd166']);
      } else {
        let msg = `You met ${r.with.name}! +${r.pts}`;
        if (r.bounty) msg += ' ★ bounty bonus';
        if (r.rainbow) msg += ' 🌈 every colour!';
        toast(msg, r.bounty || r.rainbow ? 'gold' : '');
        burst([teamColor(state?.team), teamColor(r.with.team), '#ffd166', '#ffffff']);
      }
      refresh();
      return true;
    } catch (err) {
      const msg = {
        stale_qr: 'That code has expired. Ask them to show it again',
        ambiguous: 'Two people have that code right now. Scan their QR instead',
      }[err.code] ?? err.message;
      toast(msg, 'bad');
      return err.code === 'dupe' || err.code === 'self' || err.code === 'stale_qr'; // nothing more to do for these
    }
  }

  // ---------- scanner ----------
  const video = $('#video');
  const frame = document.createElement('canvas');
  const fctx = frame.getContext('2d', { willReadFrequently: true });
  let stream = null, scanning = false, lastMiss = '';

  async function openScanner() {
    if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
      return openCode('The camera needs HTTPS and a supported browser. Use their number code instead.');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
    } catch (err) {
      return openCode(err.name === 'NotAllowedError'
        ? 'Camera permission was denied. Use their number code, or allow the camera in your browser settings.'
        : 'Could not open the camera. Use their number code instead.');
    }
    $('#v-scan').classList.remove('hidden');
    video.srcObject = stream;
    await video.play().catch(() => {});
    scanning = true;
    lastMiss = '';
    scanLoop();
  }

  function closeScanner() {
    scanning = false;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    $('#v-scan').classList.add('hidden');
    setTimeout(maybeReload, 0);
  }

  let lastScanAt = 0;
  function scanLoop(t = 0) {
    if (!scanning) return;
    requestAnimationFrame(scanLoop);
    if (t - lastScanAt < 120 || video.readyState < 2) return;
    lastScanAt = t;
    // Decode a centered square crop, downscaled: much faster on older phones.
    const vw = video.videoWidth, vh = video.videoHeight;
    const side = Math.min(vw, vh), size = Math.min(480, side);
    frame.width = frame.height = size;
    fctx.drawImage(video, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, size, size);
    const img = fctx.getImageData(0, 0, size, size);
    const hit = jsQR(img.data, size, size, { inversionAttempts: 'dontInvert' });
    if (!hit?.data) return;
    const target = parseTarget(hit.data);
    if (!target?.target || target.room !== ROOM) {
      if (lastMiss !== hit.data) {
        lastMiss = hit.data;
        toast(target ? "That code is for a different event" : "That's not a Mingle code", 'bad');
      }
      return;
    }
    closeScanner();
    connect(target.target);
  }

  // Personal codes look like https://host/e/<event>/c/<player>.<token>; the
  // token rotates. Old static /c/<player> codes still parse so the server can
  // say "expired" instead of "not a Mingle code".
  const C_PATH = /^\/c\/([\w-]{4,16}(?:\.[\w-]{8})?)$/;
  function parseTarget(text) {
    try {
      const m = new URL(text).pathname.match(/^\/e\/([a-z0-9-]+)(\/c\/.*)$/);
      const c = m?.[2].match(C_PATH);
      return c ? { room: m[1], target: c[1] } : null;
    } catch { return null; }
  }

  // ---------- code entry ----------
  function openCode(why) {
    closeScanner();
    $('#code-why').textContent = why ?? '';
    $('#code-why').classList.toggle('hidden', !why);
    $('#code-input').value = '';
    $('#v-code').classList.remove('hidden');
    setTimeout(() => $('#code-input').focus(), 50);
  }
  const closeCode = () => { $('#v-code').classList.add('hidden'); maybeReload(); };

  // ---------- wiring ----------
  $('#join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('/api/join', {
        name: f.get('name'), team: f.get('team'), topic: f.get('topic'),
        link: f.get('link'), share: f.get('share') === 'on', prefill: prefillId,
      });
      if (f.get('link') && f.get('share') === 'on' && !/linkedin\.com|github\.com|x\.com|twitter\.com/i.test(f.get('link'))) {
        toast('Profile link skipped: only LinkedIn, GitHub or X links are shown', 'bad');
      }
      sessionStorage.removeItem(PENDING);
      save(r);
      showHome();
      await claimPending();
      if (pendingTarget) { await connect(pendingTarget); pendingTarget = null; }
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      btn.disabled = false;
    }
  });
  $('#si-clear').addEventListener('click', () => {
    prefillId = null;
    $('#signed-in').classList.add('hidden');
    $('#join-form').link.value = '';
    renderLogin();
  });
  $('#btn-scan').addEventListener('click', openScanner);
  $('#btn-code').addEventListener('click', () => openCode());
  $('#scan-close').addEventListener('click', closeScanner);
  $('#scan-code').addEventListener('click', () => openCode());
  $('#code-cancel').addEventListener('click', closeCode);
  $('#code-input').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
  $('#code-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('#code-input').value;
    if (!/^\d{4,6}$/.test(code)) return toast('Codes are 4 to 6 digits', 'bad');
    if (await connect(code)) closeCode();
  });
  $('#trade-ok').addEventListener('click', closeTrade);
  $('#v-trade').addEventListener('click', (e) => { if (e.target.id === 'v-trade') closeTrade(); });
  $('#leave').addEventListener('click', (e) => {
    e.preventDefault();
    if (confirm('Leave the game on this phone? Your score stays on the board, but you will have to join again as a new player.')) {
      save(null);
      showJoin();
    }
  });

  // ---------- boot ----------
  (async () => {
    try {
      const t0 = Date.now();
      config = await (await fetch(`${BASE}/api/config`)).json();
      if (config.serverTime) skew = config.serverTime - (t0 + Date.now()) / 2;
      if (config.build) build = config.build;
    } catch { /* defaults */ }
    $('#event-name').textContent = config.eventName || '';
    const qs = new URLSearchParams(location.search);
    // /c/<id>.<token> means someone's QR was opened with the phone's own camera app.
    const m = location.pathname.slice(BASE.length).match(C_PATH);
    if (m) pendingTarget = m[1];
    if (qs.get('claim')) localStorage.setItem(CLAIM, qs.get('claim'));
    if (m || qs.has('prefill') || qs.has('authError') || qs.has('claim')) history.replaceState(null, '', `${BASE}/`);
    if (me) {
      sessionStorage.removeItem(PENDING);
      showHome();
      claimPending();
      if (pendingTarget) { connect(pendingTarget); pendingTarget = null; }
      return;
    }
    showJoin();
    showPending();
    if (localStorage.getItem(CLAIM)) {
      const el = $('#pending');
      el.textContent = 'Staff link opened: join and this phone will hold your booth / role badge.';
      el.classList.remove('hidden');
    }
    if (qs.get('authError')) toast(qs.get('authError'), 'bad');
    if (qs.get('prefill')) applyPrefill(qs.get('prefill'));
  })();
})();
