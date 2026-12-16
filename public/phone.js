/* global qrcode, jsQR */
// Phone client: join, show my QR, scan others, track my goals.
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const BASE = (location.pathname.match(/^\/e\/[a-z0-9-]+/) || [''])[0]; // this event's URL prefix
  const ROOM = BASE.slice(3);
  // One player per event: someone at two meetups gets two separate players.
  const STORE = `mingle.player:${ROOM}`;
  const PENDING = `mingle.pending:${ROOM}`;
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

  async function showPending() {
    if (!pendingTarget) return;
    const el = $('#pending');
    el.textContent = 'Join first, then you are connected straight away.';
    el.classList.remove('hidden');
    try {
      const p = await (await fetch(`${BASE}/api/player?id=${encodeURIComponent(pendingTarget)}`)).json();
      if (p.name) el.textContent = `Join to connect with ${p.name}. Already playing in another app or browser? Open it and tap “Scan someone”.`;
    } catch { /* keep generic text */ }
  }

  function showHome() {
    show('v-home');
    const url = `${config.baseUrl}${BASE}/c/${me.id}`;
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    $('#my-qr').innerHTML = qr.createSvgTag({ cellSize: 6, margin: 0, scalable: true });
    $('#my-code').textContent = me.code;
    refresh();
    keepAwake();
  }

  function render(s) {
    const prev = state;
    state = s;
    document.documentElement.style.setProperty('--me', teamColor(s.team));
    $('#me-name').textContent = s.name;
    $('#me-sub').textContent = `#${s.rank} of ${s.of}${s.topic ? ` · ${s.topic}` : ''}`;
    const sc = $('#me-score');
    sc.textContent = s.score;
    if (prev && prev.score !== s.score) { sc.classList.remove('bump'); void sc.offsetWidth; sc.classList.add('bump'); }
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
      let msg = `You met ${r.with.name}! +${r.pts}`;
      if (r.bounty) msg += ' ★ bounty bonus';
      if (r.rainbow) msg += ' 🌈 every colour!';
      toast(msg, r.bounty || r.rainbow ? 'gold' : '');
      burst([teamColor(state?.team), teamColor(r.with.team), '#ffd166', '#ffffff']);
      refresh();
      return true;
    } catch (err) {
      toast(err.message, 'bad');
      return err.code === 'dupe' || err.code === 'self'; // nothing more to do for these
    }
  }

  // ---------- scanner ----------
  const video = $('#video');
  const frame = document.createElement('canvas');
  const fctx = frame.getContext('2d', { willReadFrequently: true });
  let stream = null, scanning = false, lastMiss = '';

  async function openScanner() {
    if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
      return openCode('The camera needs HTTPS and a supported browser. Use their 4-digit code instead.');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false });
    } catch (err) {
      return openCode(err.name === 'NotAllowedError'
        ? 'Camera permission was denied. Use their 4-digit code, or allow the camera in your browser settings.'
        : 'Could not open the camera. Use their 4-digit code instead.');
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
    if (!target?.id || target.room !== ROOM) {
      if (lastMiss !== hit.data) {
        lastMiss = hit.data;
        toast(target ? "That code is for a different event" : "That's not a Mingle code", 'bad');
      }
      return;
    }
    closeScanner();
    connect(target.id);
  }

  // Personal codes look like https://host/e/<event>/c/<player>.
  function parseTarget(text) {
    try {
      const m = new URL(text).pathname.match(/^\/e\/([a-z0-9-]+)\/c\/([\w-]{4,16})$/);
      return m ? { room: m[1], id: m[2] } : null;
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
  const closeCode = () => $('#v-code').classList.add('hidden');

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
  $('#code-input').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 4); });
  $('#code-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('#code-input').value;
    if (!/^\d{4}$/.test(code)) return toast('Codes are 4 digits', 'bad');
    if (await connect(code)) closeCode();
  });
  $('#leave').addEventListener('click', (e) => {
    e.preventDefault();
    if (confirm('Leave the game on this phone? Your score stays on the board, but you will have to join again as a new player.')) {
      save(null);
      showJoin();
    }
  });

  // ---------- boot ----------
  (async () => {
    try { config = await (await fetch(`${BASE}/api/config`)).json(); } catch { /* defaults */ }
    $('#event-name').textContent = config.eventName || '';
    const qs = new URLSearchParams(location.search);
    // /c/<id> means someone's QR was opened with the phone's own camera app.
    const m = location.pathname.slice(BASE.length).match(/^\/c\/([\w-]{4,16})$/);
    if (m) pendingTarget = m[1];
    if (m || qs.has('prefill') || qs.has('authError')) history.replaceState(null, '', `${BASE}/`);
    if (me) {
      sessionStorage.removeItem(PENDING);
      showHome();
      if (pendingTarget) { connect(pendingTarget); pendingTarget = null; }
      return;
    }
    showJoin();
    showPending();
    if (qs.get('authError')) toast(qs.get('authError'), 'bad');
    if (qs.get('prefill')) applyPrefill(qs.get('prefill'));
  })();
})();
