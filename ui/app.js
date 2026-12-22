'use strict';
/* TeamLink UI. Talks to the local engine over a WebSocket; `window.desktop` exists only inside the desktop app. */
const TOKEN = new URLSearchParams(location.search).get('token') || '';
const desk = window.desktop || null;
const $ = (id) => document.getElementById(id);
const S = { me: null, net: {}, peers: new Map(), convs: new Map(), active: null, msgs: [], pending: [], sealed: false, locked: false, replyTo: null, editing: null, sel: null, starredView: false, noMore: false, loadingOlder: false, newBelow: 0, sub: '', progress: new Map(), results: null };

// ---------------------------------------------------------------- tiny DOM helpers (text only, never innerHTML)
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== 'list') e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
}
const COLORS = ['#0d9488', '#2563eb', '#7c3aed', '#db2777', '#ea580c', '#059669', '#0891b2', '#4f46e5', '#b45309', '#be123c'];
function avatar(seed, label, dot) {
  let n = 0;
  for (const c of String(seed)) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  const initials = String(label || '?').trim().split(/\s+/).slice(0, 2).map((w) => [...w][0] || '').join('').toUpperCase() || '?';
  const a = h('span', { class: 'avatar' }, initials);
  a.style.background = COLORS[n % COLORS.length];
  // a profile picture, when this person has set one
  const ver = S.me && seed === S.me.id ? S.me.avatar : (S.peers.get(seed) || {}).avatar;
  if (ver) { a.textContent = ''; a.classList.add('photo'); a.style.backgroundImage = `url("/avatar/${seed}?token=${TOKEN}&v=${ver}")`; }
  if (dot) a.append(h('span', { class: 'dot ' + dot }));
  return a;
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function fmtDay(ts) {
  const d = new Date(ts), now = new Date();
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 864e5);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
const fmtWhen = (ts) => (fmtDay(ts) === 'Today' ? fmtTime(ts) : fmtDay(ts));
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
}
let toastTimer;
function toast(text) {
  $('toast').textContent = text; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

// ---------------------------------------------------------------- connection to the engine
let ws, rpcSeq = 0;
const waiting = new Map();
function connect() {
  ws = new WebSocket(`ws://${location.host}/ws?token=${TOKEN}`);
  ws.onopen = async () => {
    const st = await rpc('getState');
    S.me = st.me; S.net = st.net;
    S.peers = new Map(st.peers.map((p) => [p.id, p]));
    S.convs = new Map(st.convs.map((c) => [c.id, c]));
    renderAll();
    if (S.active) openConv(S.active);
    else if (!S.me.config.teamCode && $('modal').hidden) openSettings(); // first run: ask for the team code straight away
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.event) return onEvent(m.event, m.data);
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result);
  };
  ws.onclose = () => {
    for (const w of waiting.values()) w.reject(new Error('Connection to the app was lost'));
    waiting.clear();
    $('net').textContent = 'Reconnecting to the app…';
    setTimeout(connect, 1500);
  };
}
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error('Not connected'));
    const id = ++rpcSeq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
const call = (method, params) => rpc(method, params).catch((e) => { toast(e.message); throw e; });

function onEvent(event, d) {
  if (event === 'peers') { S.peers = new Map(d.map((p) => [p.id, p])); renderSide(); renderHead(); }
  else if (event === 'conv') { S.convs.set(d.id, d); renderSide(); if (d.id === S.active) renderHead(); updateTitle(); }
  else if (event === 'convDeleted') { S.convs.delete(d); if (S.active === d) closeChat(); renderSide(); }
  else if (event === 'me') { S.me = d; renderMe(); }
  else if (event === 'net') { S.net = d; renderNet(); }
  else if (event === 'message') onMessage(d);
  else if (event === 'file') onFile(d);
  else if (event === 'typing') onTyping(d);
  else if (event === 'reacted') { reactAt.set(d.id + d.emoji, Date.now()); if (d.conv !== S.active || !document.hasFocus()) toast(`${peerName(d.by)} reacted ${d.emoji} to your message`); }
  else if (event === 'messageGone') { if (d.conv === S.active) { S.msgs = S.msgs.filter((x) => x.id !== d.id); renderMessages(false); } }
  else if (event === 'incoming') { pingAt.set(d.conv, Date.now()); renderSide(); notify(d); }
  else if (event === 'opened') toast(`${peerName(d.by)} opened your sealed message`);
}

// ---------------------------------------------------------------- names
const peerName = (id) => (id === S.me.id ? S.me.name : (S.peers.get(id) || {}).name || 'User ' + id.slice(0, 6));
function convName(c) {
  if (c.type === 'dm') return peerName(c.id.slice(3));
  if (c.type === 'all') return 'Everyone';
  return c.name || 'Group';
}
function memberName(c, id) {
  const p = S.peers.get(id);
  if (id === S.me.id || (p && p.name)) return peerName(id);
  const m = (c.members || []).find((x) => x.id === id);
  return (m && m.name) || peerName(id);
}
const dotOf = (p) => (!p || !p.online ? 'off' : p.status === 'away' ? 'away' : 'online');

// ---------------------------------------------------------------- sidebar
// First paint: list rows slide in one after another. Re-renders during that second resume, not restart.
function staggerBoot() {
  if (!bootAt || Date.now() - bootAt > 1100) return;
  const elapsed = Date.now() - bootAt;
  document.querySelectorAll('#lists .item').forEach((el, i) => { el.style.animationDelay = `${i * 45 - elapsed}ms`; });
}
let booted = false, bootAt = 0;
function renderAll() {
  renderMe(); renderNet(); renderSide(); updateTitle();
  if (!booted) { booted = true; bootAt = Date.now(); document.body.classList.add('boot'); staggerBoot(); setTimeout(() => document.body.classList.remove('boot'), 1100); }
}

// ---------------------------------------------------------------- appearance (theme, colour, font, size, wallpaper)
const DEFAULT_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
// Ready-made themes. "classic" keeps the built-in light/dark colours; the others bring their own.
const PRESETS = {
  classic:  { name: 'Classic',  mode: 'system', accent: '#0d9488', pv: ['#1f2937', '#f4f5f7', '#ffffff'] },
  midnight: { name: 'Midnight', mode: 'dark',  accent: '#38bdf8', bg: '#0b1020', panel: '#131a2e', side: '#070b18', side2: '#141c33', sideText: '#e2e8f0', sideDim: '#8c9ab5', text: '#e6ecf7', dim: '#93a0b8', line: '#222c47', theirs: '#18213a', blobs: ['#6366f1', '#0ea5e9', '#a855f7'] },
  ocean:    { name: 'Ocean',    mode: 'dark',  accent: '#22d3ee', bg: '#06202b', panel: '#0b2d3b', side: '#041820', side2: '#0d3443', sideText: '#e0f2f7', sideDim: '#86aab6', text: '#e3f4f8', dim: '#8fb2bd', line: '#164352', theirs: '#0f3442', blobs: ['#0ea5e9', '#14b8a6', '#3b82f6'] },
  sunset:   { name: 'Sunset',   mode: 'dark',  accent: '#fb923c', bg: '#1d1024', panel: '#2a1733', side: '#160b1c', side2: '#33193c', sideText: '#f6e8f2', sideDim: '#b596b3', text: '#f7ebf3', dim: '#bb9db8', line: '#44264d', theirs: '#321c3c', blobs: ['#ec4899', '#f59e0b', '#8b5cf6'] },
  forest:   { name: 'Forest',   mode: 'dark',  accent: '#4ade80', bg: '#0c1a13', panel: '#13261b', side: '#08130d', side2: '#173021', sideText: '#e3f3e8', sideDim: '#8db09a', text: '#e5f4ea', dim: '#93b3a0', line: '#213b2b', theirs: '#172d20', blobs: ['#16a34a', '#84cc16', '#0d9488'] },
  amoled:   { name: 'Black',    mode: 'dark',  accent: '#a3e635', bg: '#000000', panel: '#0c0c0c', side: '#000000', side2: '#161616', sideText: '#f2f2f2', sideDim: '#8f8f8f', text: '#f2f2f2', dim: '#9a9a9a', line: '#242424', theirs: '#151515', blobs: ['#3f3f46', '#27272a', '#52525b'] },
  rose:     { name: 'Rose',     mode: 'light', accent: '#e11d74', bg: '#fdf2f6', panel: '#ffffff', side: '#fbe4ed', side2: '#f6d2e0', sideText: '#4a1830', sideDim: '#946a7c', text: '#3b1226', dim: '#8a6274', line: '#f1d5e0', theirs: '#ffffff', blobs: ['#fb7185', '#f0abfc', '#fda4af'] },
  lavender: { name: 'Lavender', mode: 'light', accent: '#7c3aed', bg: '#f5f2fe', panel: '#ffffff', side: '#e9e3fb', side2: '#dbd1f6', sideText: '#2e1f56', sideDim: '#7a6c9c', text: '#251848', dim: '#74679a', line: '#e0d8f5', theirs: '#ffffff', blobs: ['#a78bfa', '#60a5fa', '#f0abfc'] },
  sand:     { name: 'Sand',     mode: 'light', accent: '#c2410c', bg: '#faf5ec', panel: '#fffdf8', side: '#f1e6d2', side2: '#e7d8bd', sideText: '#3f2f17', sideDim: '#8b7858', text: '#33260f', dim: '#857254', line: '#eadfc9', theirs: '#fffdf8', blobs: ['#f59e0b', '#fb923c', '#fde68a'] },
};
const PRESET_VARS = { bg: '--bg', panel: '--panel', side: '--side', side2: '--side-2', sideText: '--side-text', sideDim: '--side-dim', text: '--text', dim: '--dim', line: '--line', theirs: '--theirs' };

function applyAppearance(a) {
  const root = document.documentElement;
  const preset = PRESETS[a.preset] && a.preset !== 'classic' ? PRESETS[a.preset] : null;
  const mode = preset ? preset.mode : a.mode;
  root.dataset.preset = preset ? a.preset : 'classic';
  if (mode === 'system') delete root.dataset.theme; else root.dataset.theme = mode;
  for (const [key, cssVar] of Object.entries(PRESET_VARS)) { if (preset) root.style.setProperty(cssVar, preset[key]); else root.style.removeProperty(cssVar); }
  ['--b2', '--b3', '--b4'].forEach((v, i) => { if (preset) root.style.setProperty(v, preset.blobs[i]); else root.style.removeProperty(v); });
  root.style.setProperty('--accent', a.accent);
  root.style.setProperty('--font', a.font ? `"${a.font}", ${DEFAULT_FONT}` : DEFAULT_FONT);
  root.style.setProperty('--msg-size', a.msgSize + 'px');
  root.style.zoom = a.zoom === 100 ? '' : String(a.zoom / 100);
  document.body.dataset.wall = a.wall;
  document.body.dataset.style = a.style;
  document.body.dataset.motion = a.motion ? 'on' : 'off';
  const veil = `color-mix(in srgb, var(--bg) ${a.dim}%, transparent)`;
  $('messages').style.backgroundImage = a.wall === 'image' ? `linear-gradient(${veil}, ${veil}), url("/wallpaper?token=${TOKEN}&v=${a.wallVer}")`
    : a.wall === 'paper' ? `linear-gradient(${veil}, ${veil}), url("/wall-paper.jpg")` : '';
}

const ACCENTS = ['#0d9488', '#2563eb', '#7c3aed', '#db2777', '#dc2626', '#ea580c', '#ca8a04', '#16a34a', '#0891b2', '#475569'];
const FONTS = ['', 'Segoe UI', 'Calibri', 'Arial', 'Verdana', 'Tahoma', 'Trebuchet MS', 'Georgia', 'Times New Roman', 'Courier New', 'Comic Sans MS'];
function appearanceDialog() {
  const a = { ...S.me.config.appearance };
  const save = (patch) => { document.body.classList.add('theming'); clearTimeout(save.t); save.t = setTimeout(() => document.body.classList.remove('theming'), 600); Object.assign(a, patch); S.me.config.appearance = { ...a }; applyAppearance(a); rpc('setAppearance', patch).catch((e) => toast(e.message)); draw(); };
  const mode = h('select', { onchange: () => save({ mode: mode.value }) }, h('option', { value: 'system' }, 'Same as the computer'), h('option', { value: 'light' }, 'Light'), h('option', { value: 'dark' }, 'Dark'));
  const look = h('select', { onchange: () => save({ style: look.value }) }, h('option', { value: 'glass' }, 'Glass (see-through panels, moving colours)'), h('option', { value: 'solid' }, 'Solid (plain, lightest on old PCs)'));
  const motion = h('input', { type: 'checkbox', onchange: () => save({ motion: motion.checked }) });
  const themes = h('div', { class: 'themes' });
  const themeCard = (id, t) => {
    const [side, bg, bubble] = t.pv || [t.side, t.bg, t.theirs];
    const part = (tag, color) => { const e = h(tag); e.style.background = color; return e; };
    const body = part('b', bg); body.append(part('u', bubble), part('s', t.accent));
    return h('button', { class: 'theme' + (a.preset === id ? ' on' : ''), type: 'button', onclick: () => save(id === 'classic' ? { preset: id, accent: t.accent } : { preset: id, accent: t.accent, mode: t.mode }) },
      h('div', { class: 'pv' }, part('i', side), body), h('span', null, t.name));
  };
  const swatches = h('div', { class: 'swatches' });
  const custom = h('input', { type: 'color', title: 'Any colour', onchange: () => save({ accent: custom.value }) });
  const font = h('select', { onchange: () => { if (font.value === '?') { other.hidden = false; other.focus(); } else { other.hidden = true; save({ font: font.value }); } } },
    ...FONTS.map((f) => h('option', { value: f }, f || 'Default')), h('option', { value: '?' }, 'Other font installed on this computer…'));
  const other = h('input', { type: 'text', hidden: true, maxLength: 60, placeholder: 'Type the font name, e.g. Poppins', onchange: () => save({ font: other.value }) });
  const slider = (key, min, max, unit) => {
    const out = h('output', null, a[key] + unit);
    const r = h('input', { type: 'range', min, max, step: 1, value: a[key], oninput: () => { out.textContent = r.value + unit; }, onchange: () => save({ [key]: Number(r.value) }) });
    return h('div', { class: 'range-row' }, r, out);
  };
  const wall = h('select', { onchange: () => { if (wall.value === 'image' && !a.wallVer) return pick.click(); save({ wall: wall.value }); } },
    h('option', { value: 'none' }, 'None'), h('option', { value: 'gradient' }, 'Soft colour gradient'), h('option', { value: 'dots' }, 'Dots'), h('option', { value: 'paper' }, 'White paper'), h('option', { value: 'image' }, 'My own picture'));
  const pick = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true, onchange: async () => {
    const file = pick.files[0]; pick.value = '';
    if (!file) return draw();
    const r = await fetch(`/wallpaper?token=${TOKEN}`, { method: 'POST', headers: { 'content-type': file.type }, body: file });
    if (!r.ok) { toast((await r.json().catch(() => ({}))).error || 'Could not use that picture'); return draw(); }
    Object.assign(a, { wall: 'image', wallVer: Date.now() % 1e9 }); // the engine saved the same; refresh comes with its event
    const st = await rpc('getState'); Object.assign(a, st.me.config.appearance); S.me = st.me; applyAppearance(a); draw();
  } });
  function draw() {
    mode.value = a.mode; wall.value = a.wall; custom.value = a.accent; look.value = a.style; motion.checked = a.motion;
    mode.disabled = a.preset !== 'classic';
    themes.replaceChildren(...Object.entries(PRESETS).map(([id, t]) => themeCard(id, t)));
    if (FONTS.includes(a.font)) { font.value = a.font; other.hidden = true; } else { font.value = '?'; other.hidden = false; other.value = a.font; }
    swatches.replaceChildren(...ACCENTS.map((c) => { const b = h('button', { class: 'swatch' + (c === a.accent ? ' on' : ''), type: 'button', title: c, onclick: () => save({ accent: c }) }); b.style.background = c; return b; }), custom);
  }
  draw();
  modal('Appearance', [
    h('p', { class: 'hint' }, 'Changes apply straight away and only on this computer.'),
    desk && h('button', { class: 'ghost', type: 'button', onclick: popupDialog }, '🔔 Message popup: place, size, colour, design…'),
    h('label', null, 'Theme'), themes,
    ...field('Light or dark (Classic theme only)', mode),
    ...field('Style', look),
    h('label', null, motion, ' Animations'),
    h('label', null, 'Colour'), swatches,
    ...field('Font', font), other,
    h('label', null, 'Message text size'), slider('msgSize', 11, 26, ' px'),
    h('label', null, 'Size of everything (zoom)'), slider('zoom', 75, 160, ' %'),
    h('h3', null, 'Chat wallpaper'),
    ...field('Background', wall),
    h('div', { class: 'btn-row' }, h('button', { class: 'ghost', type: 'button', onclick: () => pick.click() }, 'Choose a picture…'), pick),
    h('label', null, 'Fade the wallpaper (for easier reading)'), slider('dim', 0, 90, ' %'),
  ], { label: 'Done', run: async () => {} },
  h('button', { class: 'ghost danger', type: 'button', onclick: async () => { await call('setAppearance', { reset: true }); const st = await rpc('getState'); S.me = st.me; applyAppearance(S.me.config.appearance); $('modal').hidden = true; } }, 'Reset'));
}

function renderMe() {
  applyAppearance(S.me.config.appearance);
  $('meAvatar').replaceWith(Object.assign(avatar(S.me.id, S.me.name, S.me.status === 'away' ? 'away' : 'online'), { id: 'meAvatar' }));
  $('meName').textContent = S.me.name;
  $('meStatus').textContent = S.me.status === 'away' ? 'Away' + (S.me.absenceMsg ? ' · ' + S.me.absenceMsg : '') : 'Online' + (S.me.dept ? ' · ' + S.me.dept : '');
  const b = $('banner');
  b.hidden = !!S.me.config.teamCode;
  b.textContent = 'You are offline. Enter your team code to connect. Click here.';
}

function renderNet() {
  const n = S.net, parts = [n.locked ? 'Offline: no team code' : n.lan ? 'LAN on' : 'LAN discovery unavailable'];
  if (n.relay === 'connected') parts.push('Relay connected');
  else if (n.relay && n.relay !== 'off') parts.push('Relay: ' + (n.relayError || 'connecting…'));
  $('net').textContent = parts.join(' · ');
}

function renderSide() {
  if (document.body.classList.contains('dragging')) { S.sideStale = true; return; } // keep the rows still while a file is dragged over them
  const searching = S.results !== null;
  $('chatSection').hidden = searching;
  $('peerList').parentElement.hidden = searching;
  $('resultSection').hidden = !searching;
  if (searching) return renderResults();

  const convs = [...S.convs.values()].filter((c) => c.type !== 'dm' || c.last).sort((a, b) => (b.updated || 0) - (a.updated || 0) || (a.type === 'all' ? -1 : 1));
  $('convList').replaceChildren(...convs.map((c) => {
    const dm = c.type === 'dm' ? S.peers.get(c.id.slice(3)) : null;
    const last = c.last;
    let sub = last ? last.preview : c.type === 'all' ? 'Announcements for the whole team' : c.left ? 'You left this group' : `${c.members.length} members`;
    const typingText = typingNames(c.id);
    if (last && c.type !== 'dm') sub = (last.sender === S.me.id ? 'You' : memberName(c, last.sender).split(' ')[0]) + ': ' + sub;
    else if (last && last.sender === S.me.id) sub = 'You: ' + sub;
    return recent(pingAt, c.id, 1300, h('li', { class: 'item' + (c.id === S.active ? ' active' : ''), 'data-conv': c.id, onclick: () => openConv(c.id) },
      avatar(c.type === 'dm' ? c.id.slice(3) : c.id, c.type === 'all' ? '📢' : convName(c), dm ? dotOf(dm) : null),
      h('div', { class: 'body' },
        h('div', { class: 'top' }, h('span', { class: 'name' }, convName(c)), last && h('span', { class: 'time' }, fmtWhen(last.ts))),
        h('div', { class: 'sub' + (typingText ? ' typing' : '') }, typingText || sub)),
      c.mentions ? h('span', { class: 'badge at', title: 'You were mentioned' }, '@') : null,
      c.unread ? h('span', { class: 'badge' }, String(c.unread)) : null), 'ping');
  }));

  const peers = [...S.peers.values()].sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  const online = peers.filter((p) => p.online).length;
  $('membersTitle').textContent = `Members (${online} online of ${peers.length})`;
  const groups = new Map();
  for (const p of peers) { const k = p.dept || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
  const keys = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
  const nodes = [];
  for (const k of keys) {
    if (keys.length > 1 || k) nodes.push(h('h4', null, k || 'No department'));
    for (const p of groups.get(k)) {
      const sub = !p.online ? (newSelfOf(p) ? 'Old entry · they have a new one' : p.lastSeen ? 'Last seen ' + fmtWhen(p.lastSeen) : 'Offline')
        : (p.status === 'away' ? 'Away' + (p.absenceMsg ? ' · ' + p.absenceMsg : '') : p.host) + (p.via === 'relay' ? ' · remote' : '');
      nodes.push(h('li', { class: 'item' + (p.online ? '' : ' offline') + (S.active === 'dm:' + p.id ? ' active' : ''), 'data-conv': 'dm:' + p.id, onclick: () => openConv('dm:' + p.id), oncontextmenu: (e) => { e.preventDefault(); peerMenu(e.clientX, e.clientY, p); } },
        avatar(p.id, p.name, dotOf(p)),
        h('div', { class: 'body' }, h('div', { class: 'top' }, h('span', { class: 'name' }, p.name)), h('div', { class: 'sub' }, sub))));
    }
  }
  if (!peers.length) nodes.push(h('li', { class: 'empty-note' }, 'Nobody found yet. Teammates appear here automatically when they start TeamLink on the same network with the same team code.'));
  if (!online && S.me && S.me.config.teamCode) nodes.push(h('li', { class: 'empty-note' }, h('button', { class: 'ghost', type: 'button', onclick: netCheckDialog }, 'Nobody is online. Run a network check')));
  $('peerList').replaceChildren(...nodes);
  staggerBoot();
}

function renderResults() {
  const q = $('search').value.trim().toLowerCase();
  $('resultTitle').textContent = S.starredView ? '⭐ Starred messages' : 'Search results';
  const people = S.starredView ? [] : [...S.peers.values()].filter((p) => p.name.toLowerCase().includes(q) || p.dept.toLowerCase().includes(q));
  const nodes = people.map((p) => h('li', { class: 'item', onclick: () => { clearSearch(); openConv('dm:' + p.id); } },
    avatar(p.id, p.name, dotOf(p)), h('div', { class: 'body' }, h('div', { class: 'top' }, h('span', { class: 'name' }, p.name)), h('div', { class: 'sub' }, p.dept || p.host))));
  for (const m of S.results) {
    const c = S.convs.get(m.conv);
    if (!c) continue;
    nodes.push(h('li', { class: 'item', onclick: () => openConv(m.conv, m.id, m.sub || '') },
      avatar(c.type === 'dm' ? c.id.slice(3) : c.id, c.type === 'all' ? '📢' : convName(c)),
      h('div', { class: 'body' },
        h('div', { class: 'top' }, h('span', { class: 'name' }, convName(c)), h('span', { class: 'time' }, fmtWhen(m.ts))),
        h('div', { class: 'sub' }, (m.mine ? 'You' : memberName(c, m.sender).split(' ')[0]) + ': ' + (m.body.trim() || m.files.map((f) => f.name).join(', '))))));
  }
  if (!nodes.length) nodes.push(h('li', { class: 'empty-note' }, 'Nothing found.'));
  $('resultList').replaceChildren(...nodes);
}

let searchTimer;
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = $('search').value.trim();
  S.starredView = false;
  if (q.length < 2) { S.results = null; return renderSide(); }
  searchTimer = setTimeout(async () => { S.results = await call('search', { text: q }); renderSide(); }, 200);
});
function clearSearch() { $('search').value = ''; S.results = null; S.starredView = false; renderSide(); }
$('starBtn').addEventListener('click', showStarred);
$('resultClose').addEventListener('click', clearSearch);

// ---------------------------------------------------------------- chat
async function openConv(id, focusMsg, sub) {
  if (id.startsWith('dm:') && !S.convs.has(id)) S.convs.set(id, { id, type: 'dm', members: [], unread: 0, last: null });
  const changed = S.active !== id;
  S.active = id;
  if (changed || sub !== undefined) S.sub = sub || '';
  if (changed) rpc('hideSealed', {}).catch(() => {});
  if (changed) { S.sel = null; S.editing = null; closeMenu(); renderSel(); msgCache.clear(); $('messages').replaceChildren(); }
  if (desk && desk.setActiveConv) desk.setActiveConv(id);
  if (changed) { S.pending = []; S.sealed = false; S.locked = false; S.replyTo = null; renderPending(); renderReply(); }
  document.body.classList.add('in-chat');
  $('empty').hidden = true; $('chat').hidden = false;
  renderSide(); renderHead();
  const wantSub = S.sub;
  S.noMore = false; S.loadingOlder = false; S.newBelow = 0; atBottom = true; renderJump();
  S.msgs = await call('getMessages', { conv: id, sub: wantSub, limit: focusMsg ? 200 : 80 });
  if (S.active !== id || S.sub !== wantSub) return;
  renderMessages(true);
  if (changed) { const box = $('messages'); box.classList.remove('swap'); void box.offsetWidth; box.classList.add('swap'); }
  if (focusMsg) {
    const el = document.querySelector(`[data-id="${CSS.escape(focusMsg)}"]`);
    if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2500); }
  }
  markRead();
  if (!matchMedia('(max-width: 720px)').matches) $('input').focus();
}
function closeChat() {
  rpc('hideSealed', {}).catch(() => {}); // leaving the chat hides any sealed message that was open
  S.active = null; S.msgs = [];
  if (desk && desk.setActiveConv) desk.setActiveConv(null);
  document.body.classList.remove('in-chat');
  $('chat').hidden = true; $('empty').hidden = false;
  renderSide();
}
function markRead() {
  const c = S.convs.get(S.active);
  if (!c || !document.hasFocus()) return;
  const sub = (c.subs || []).find((x) => x.id === S.sub);
  const waiting = S.sub ? sub && sub.unread : (c.unreadMain === undefined ? c.unread : c.unreadMain);
  if (waiting) rpc('markRead', { conv: S.active, sub: S.sub || undefined }).catch(() => {});
}

// ---------------------------------------------------------------- sub-chats (topics inside a conversation)
function renderSubs() {
  const c = S.convs.get(S.active), bar = $('subBar');
  if (!c || c.left) { bar.hidden = true; return; }
  const subs = c.subs || [];
  if (S.sub && !subs.some((x) => x.id === S.sub)) S.sub = '';
  const tab = (id, label, unread) => h('button', { class: 'stab' + (S.sub === id ? ' on' : ''), onclick: () => { if (S.sub !== id) openConv(c.id, null, id); } },
    h('span', null, label), unread ? h('b', null, String(unread)) : null,
    id && S.sub === id ? h('i', { title: 'Remove this sub-chat', onclick: (e) => { e.stopPropagation(); removeSub(c, id, label); } }, '×') : null);
  bar.hidden = false;
  bar.replaceChildren(
    ...(subs.length ? [tab('', 'Main', c.unreadMain), ...subs.map((x) => tab(x.id, x.name, x.unread))] : []),
    h('button', { class: 'stab add', title: 'A sub-chat keeps one topic (a project, a client) separate inside this chat', onclick: () => newSub(c) }, subs.length ? '＋' : '＋ Sub-chat'));
}
function newSub(c) {
  const name = h('input', { type: 'text', maxLength: 40, placeholder: 'e.g. Physiomove project, Invoices' });
  modal('New sub-chat', [...field('Name', name, `A separate thread inside your chat with ${convName(c)}. Everyone in this chat sees it.`)],
    { label: 'Create', run: async () => { const sub = await call('createSub', { conv: c.id, name: name.value }); setTimeout(() => openConv(c.id, null, sub.id), 0); } });
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('modalCard').querySelector('.actions .primary').click(); });
}
function removeSub(c, id, label) {
  modal(`Remove "${label}"?`, [h('p', { class: 'hint' }, 'Its messages are not deleted: they move to the Main chat. This only changes your computer.')],
    { label: 'Remove', danger: true, run: async () => { await call('deleteSub', { conv: c.id, sub: id }); setTimeout(() => openConv(c.id, null, ''), 0); } });
}
window.addEventListener('focus', markRead);

// The same person under a new TeamLink identity: they reinstalled or lost their data, so they came back as a new
// member and the old entry stays offline for ever. Recognised by the same computer name, or the same name.
function newSelfOf(p) {
  if (!p || p.online) return null;
  const same = (a, b) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
  const others = [...S.peers.values()].filter((o) => o.id !== p.id && o.online);
  return others.find((o) => same(o.host, p.host) && same(o.name, p.name)) || others.find((o) => same(o.host, p.host)) || others.find((o) => same(o.name, p.name)) || null;
}
function renderHead() {
  const c = S.convs.get(S.active);
  if (!c) return;
  const dm = c.type === 'dm' ? S.peers.get(c.id.slice(3)) : null;
  $('chatAvatar').replaceWith(Object.assign(avatar(dm ? dm.id : c.id, c.type === 'all' ? '📢' : convName(c), dm ? dotOf(dm) : null), { id: 'chatAvatar' }));
  $('chatName').textContent = convName(c);
  let sub;
  if (c.type === 'all') sub = 'Goes to every team member';
  else if (c.type === 'group') sub = c.left ? 'You are no longer in this group' : c.members.map((m) => (m.id === S.me.id ? 'You' : memberName(c, m.id))).join(', ');
  else if (!dm) sub = '';
  else if (!dm.online) sub = 'Offline. Messages are delivered when they come back.';
  else sub = (dm.status === 'away' ? 'Away' + (dm.absenceMsg ? ': ' + dm.absenceMsg : '') : 'Online') + (dm.via === 'relay' ? ' · remote (via relay)' : ' · on your network') + (dm.dept ? ' · ' + dm.dept : '');
  const typingText = typingNames(c.id);
  const twin = dm ? newSelfOf(dm) : null;
  if (twin && !typingText) $('chatSub').replaceChildren('This is an old entry. ', h('a', { href: '#', class: 'twin', onclick: (e) => { e.preventDefault(); openConv('dm:' + twin.id); } }, `${twin.name} is online now under a new entry: open that chat`));
  else $('chatSub').textContent = typingText || sub;
  $('chatSub').classList.toggle('typing', !!typingText);
  if ($('typingBar').hidden !== !typingText) { $('typingBar').hidden = !typingText; if (typingText) $('typingBar').replaceChildren(h('span', { class: 'dots' }, h('i'), h('i'), h('i')), typingText); }
  renderSubs(); renderPins();
  $('groupEditBtn').hidden = c.type !== 'group' || c.left;
  $('chatMenuBtn').hidden = c.type === 'all';
  $('sealBtn').hidden = c.type !== 'dm';
  $('sealBtn').classList.toggle('on', S.sealed);
  $('lockBtn').hidden = c.type !== 'dm';
  $('lockBtn').classList.toggle('on', S.locked);
  $('composer').hidden = !!c.left;
  const canTag = c.type !== 'dm' && !c.left;
  $('input').placeholder = canTag && !S.sealed ? 'Write a message. Type @ to mention someone.' : S.locked ? 'Locked message: the receiver must type their lock password to open it.' : S.sealed ? 'Sealed message: the receiver must click to open it.' : 'Write a message. Paste a screenshot with Ctrl+V.';
}

function linkify(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(h('a', { href: m[0], target: '_blank', rel: 'noopener noreferrer' }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
const fileUrl = (fid, dl) => `/file/${fid}?token=${TOKEN}${dl ? '&dl=1' : ''}`;

function fileNode(m, f) {
  const prog = S.progress.get(f.fid);
  const ready = f.state === 'local' || f.state === 'done';
  if (f.image && ready) {
    const base = f.name.split(/[\\/]/).pop();
    return h('div', { class: 'shot-wrap' },
      h('img', { class: 'shot', src: fileUrl(f.fid), alt: f.name, title: 'Click to enlarge', loading: 'lazy', onclick: () => openViewer(f) }),
      h('div', { class: 'shot-bar' }, h('span', { title: base }, `${base} · ${fmtSize(f.size)}`),
        desk ? h('button', { onclick: () => saveImage(f) }, 'Save') : h('a', { href: fileUrl(f.fid, true), download: base }, 'Save')));
  }
  let sub = fmtSize(f.size), action = null, bar = null;
  if (prog && prog.state === 'downloading') {
    sub = [sub + ' · ', h('span', { class: 'pct' }, Math.round((prog.progress || 0) * 100) + '%')];
    bar = h('div', { class: 'bar' }, Object.assign(h('i'), { style: `width:${Math.round((prog.progress || 0) * 100)}%` }));
    action = h('button', { class: 'cancel', title: 'Stop this download', onclick: () => rpc('cancelDownload', { fid: f.fid }).catch((e) => toast(e.message)) }, 'Cancel');
  } else if (ready && !m.mine) {
    // Before opening, make sure it is still on this computer; if it was deleted, the row turns into "Download again".
    const still = async (go) => { const gone = await call('checkFiles', { msg: m.id }); if (gone && gone.includes(f.fid)) toast('This file was deleted from this computer. You can download it again.'); else go(); };
    action = desk ? [h('button', { onclick: () => still(() => desk.openPath(f.path)) }, 'Open'), h('button', { onclick: () => still(() => desk.showItem(f.path)) }, 'Folder')]
      : h('a', { class: 'btn', href: fileUrl(f.fid, true) }, 'Save');
  } else if (f.state === 'gone') {
    sub += ' · deleted from this computer';
    action = h('button', { title: 'Get it from the sender again, into the same place as before', onclick: () => rpc('download', { fid: f.fid }).catch((e) => toast(e.message)) }, 'Download again');
  } else if (!ready) {
    action = h('button', { onclick: () => downloadFile(f) }, 'Download');
  }
  return h('div', { class: 'file', 'data-fid': f.fid }, h('span', null, '📄'),
    h('div', { class: 'info' }, h('div', { class: 'fname', title: f.name }, f.name),
      h('div', { class: 'fsub' }, sub, prog && prog.error ? h('span', { class: 'err' }, ' · ' + prog.error) : null), bar),
    action);
}

// In the desktop app every download first asks where to save it; cancelling the dialog cancels the download.
async function downloadFile(f) {
  let saveAs;
  if (desk && S.me.config.askSave !== false) {
    saveAs = await desk.pickSave(f.name.split(/[\\/]/).pop());
    if (!saveAs) return;
  }
  call('download', { fid: f.fid, saveAs }).catch(() => {});
}

// Save a copy of an image shown in the chat (received or sent) to a place the user picks.
let viewing = null;
async function saveImage(f) {
  if (!desk) { const a = h('a', { href: fileUrl(f.fid, true), download: f.name.split(/[\\/]/).pop() }); document.body.append(a); a.click(); a.remove(); return; }
  const saveAs = await desk.pickSave(f.name.split(/[\\/]/).pop());
  if (!saveAs) return;
  await call('saveCopy', { fid: f.fid, saveAs });
  toast('Image saved');
}

// Several files (or a folder) in one message: pick the folder once, everything lands there with its sub-folders.
async function downloadAll(m) {
  let dir;
  if (desk && S.me.config.askSave !== false) {
    dir = await desk.pickSaveFolder();
    if (!dir) return;
  }
  call('downloadAll', { msg: m.id, dir }).catch(() => {});
}

// New messages pop in. The list is rebuilt on every update, so the animation is resumed from the
// message's age instead of restarting each time.
const freshAt = new Map(), seenAt = new Map(), pingAt = new Map();
// Adds `cls` while an event recorded in `map` is younger than `ms`, resuming the animation from its age.
function recent(map, id, ms, node, cls) {
  const at = map.get(id);
  if (!at) return node;
  const age = Date.now() - at;
  if (age > ms) { map.delete(id); return node; }
  node.classList.add(cls); node.style.setProperty('--age', `-${age}ms`);
  return node;
}
function freshClass(m, node) {
  const born = freshAt.get(m.id);
  if (!born) return node;
  const age = Date.now() - born;
  if (age > 420) { freshAt.delete(m.id); return node; }
  node.classList.add('fresh');
  node.style.setProperty('--age', `-${age}ms`);
  return node;
}

function msgNode(m, c, showWho) {
  const bubble = h('div', { class: 'bubble' });
  // one to three emoji and nothing else: show them big, without a bubble
  if (!m.hidden && !m.files.length && !m.quote && !m.sealed && /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s)+$/u.test(m.body) && [...m.body.matchAll(/\p{Extended_Pictographic}/gu)].length <= 3 && /\p{Extended_Pictographic}/u.test(m.body)) bubble.classList.add('jumbo');
  if (m.deleted) {
    bubble.classList.add('gone');
    bubble.append('🚫 ' + (m.mine ? 'You deleted this message' : 'This message was deleted'));
  } else if (m.hidden) {
    // Secret until opened, and secret again a minute later. A locked one asks for the password every time
    // (for my own locked messages only if I have a lock password).
    const needsPassword = m.locked && (!m.mine || S.me.hasLock);
    const label = (m.locked ? '🔑 Locked message' : '🔒 Sealed message') + (m.mine ? ' you sent' : m.opened ? ' · opened before' : '');
    bubble.append(h('div', { class: 'sealed-card' }, label,
      h('button', { onclick: () => (needsPassword ? openLocked(m) : call('openSealed', { id: m.id })) }, m.mine || m.opened ? 'View' : 'Open')));
  } else {
    if (m.sealed) bubble.append(h('span', { class: 'tag' }, (m.locked ? '🔑 Locked' : '🔒 Sealed') + ' · hides again in a minute ',
      h('button', { class: 'hide-now', onclick: () => rpc('hideSealed', { id: m.id }).catch(() => {}) }, 'Hide now')));
    if (m.quote) bubble.append(h('span', { class: 'quote', onclick: () => jumpTo(m.quote.id) }, h('b', null, memberName(c, m.quote.sender)), h('span', null, m.quote.text)));
    if (m.auto) bubble.append(h('span', { class: 'tag' }, 'Automatic reply'));
    if (m.fwd) bubble.append(h('span', { class: 'tag' }, '↪ Forwarded'));
    if (m.body) bubble.append(...tagify(linkify(m.body), m, c));
    for (const f of m.files) bubble.append(fileNode(m, f));
    const waiting = m.mine ? 0 : m.files.filter((f) => f.state === 'remote' && !(S.progress.get(f.fid) || {}).state).length;
    if (waiting > 1) bubble.append(h('div', { class: 'file-all' }, h('button', { onclick: () => downloadAll(m) }, `Download all ${waiting} files`)));
    const gone = m.mine ? 0 : m.files.filter((f) => f.state === 'gone' && !(S.progress.get(f.fid) || {}).state).length;
    if (gone > 1) bubble.append(h('div', { class: 'file-all' }, h('button', { title: 'These were deleted from this computer. Get them from the sender again, into the same place as before.', onclick: () => rpc('downloadAll', { msg: m.id }).catch((e) => toast(e.message)) }, `Download ${gone} deleted files again`)));
  }
  // WhatsApp-style stamp inside the bubble: time, then ticks for my own messages.
  //   ✓ grey = sent, waiting for them to come online   ✓✓ grey = delivered   ✓✓ blue = seen / opened
  let ticks = null, detail = fmtDay(m.ts) + ' ' + fmtTime(m.ts);
  if (m.mine && m.recipients) {
    const seenAll = m.recipients <= 1 ? !!m.readAt : m.seen >= m.recipients;
    const deliveredAll = m.delivered >= m.recipients;
    ticks = recent(seenAt, m.id, 800, h('span', { class: 'ticks' + (seenAll ? ' seen' : '') }, deliveredAll || seenAll ? '✓✓' : '✓'), 'pop');
    if (m.recipients <= 1) detail = m.readAt ? `${m.sealed ? 'Opened' : 'Seen'} ${fmtTime(m.readAt)}` : m.delivered ? (m.sealed ? 'Delivered, not opened yet' : 'Delivered, not seen yet') : 'Waiting for them to come online';
    else detail = `Delivered to ${m.delivered} of ${m.recipients}` + (m.seen ? ` · Seen by ${m.seen}` : '');
  }
  bubble.append(h('span', { class: 'stamp', title: detail, onclick: () => toast(detail) }, m.pinned && '📌 ', m.starred && '★ ', m.edited && 'edited · ', fmtTime(m.ts), ticks));
  const delBtn = h('button', { title: 'Delete', onclick: () => deleteDialog(m) }, '🗑');
  const acts = m.deleted || m.hidden || m.sealed ? h('div', { class: 'acts' }, delBtn) : h('div', { class: 'acts' },
    !c.left && h('button', { title: 'React with an emoji', onclick: (e) => reactPicker(e.currentTarget, m) }, '😊'),
    !c.left && h('button', { title: 'Reply with a quote', onclick: () => { S.replyTo = m; renderReply(); $('input').focus(); } }, '↩'),
    h('button', { title: 'Forward to other people', onclick: () => forwardDialog(m) }, '↪'),
    h('button', { title: 'More: copy, pin, star, edit, select, delete', onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); msgMenu(r.left, r.bottom + 4, m); } }, '⋯'));
  acts.addEventListener('click', () => { if (document.activeElement && acts.contains(document.activeElement)) document.activeElement.blur(); });
  const picked = S.sel && S.sel.has(m.id);
  return freshClass(m, h('div', { class: 'msg' + (m.mine ? ' mine' : '') + (m.mentionsMe ? ' tagged' : '') + (picked ? ' picked' : ''), 'data-id': m.id,
    oncontextmenu: (e) => { if (S.sel) return; e.preventDefault(); msgMenu(e.clientX, e.clientY, m); },
    onclick: (e) => { if (!S.sel) return; e.preventDefault(); e.stopPropagation(); if (S.sel.has(m.id)) S.sel.delete(m.id); else S.sel.add(m.id); renderMessages(false); renderSel(); } },
    S.sel && h('span', { class: 'tick' }, picked ? '✓' : ''),
    showWho && h('div', { class: 'who' }, memberName(c, m.sender)), h('div', { class: 'line' }, bubble, acts),
    m.reactions && m.reactions.length ? h('div', { class: 'reacts' }, m.reactions.map((r) => recent(reactAt, m.id + r.emoji, 600, h('button', { class: 'react' + (r.mine ? ' mine' : ''),
      title: r.users.map((u) => (u === S.me.id ? 'You' : memberName(c, u))).join(', '), onclick: () => rpc('react', { id: m.id, emoji: r.emoji }).catch((e) => toast(e.message)) }, r.emoji, r.count > 1 ? h('b', null, String(r.count)) : null), 'pop'))) : null));
}

// Forward a message (text and attachments) to people and groups.
function forwardDialog(input) {
  const list = Array.isArray(input) ? input : [input], m = list[0];
  const people = [...S.peers.values()].sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  const groups = [...S.convs.values()].filter((c) => c.type === 'group' && !c.left);
  const row = (conv, seed, label, dot) => h('label', null, h('input', { type: 'checkbox', value: conv }), avatar(seed, label, dot), h('span', null, label));
  const boxes = [
    ...people.map((p) => row('dm:' + p.id, p.id, p.name + (p.dept ? ' · ' + p.dept : '') + (p.online ? '' : ' (offline)'), dotOf(p))),
    ...groups.map((g) => row(g.id, g.id, convName(g) + ' (group)')),
  ];
  const picked = () => boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
  const what = m.body.trim() ? m.body.trim().slice(0, 140) : '';
  const fileNote = m.files.length ? (m.files.length === 1 ? m.files[0].name.split('/').pop() : m.files.length + ' files') : '';
  modal('Forward message', [
    h('div', { class: 'quote' }, h('b', null, list.length > 1 ? `${list.length} messages` : 'Message'), h('span', null, list.length > 1 ? list.map((x) => x.body.trim() || 'Attachment').join(' · ').slice(0, 160) : [what, fileNote && '📎 ' + fileNote].filter(Boolean).join(' · '))),
    h('label', null, 'Forward to'),
    boxes.length ? h('div', { class: 'pick' }, boxes) : h('p', { class: 'hint' }, 'No teammates found yet.'),
  ], { label: 'Forward', run: async () => {
    const convs = picked();
    if (!convs.length) { toast('Pick at least one person or group'); throw new Error('none'); }
    let n = 0;
    for (const one of list) n = await call('forward', { id: one.id, convs });
    toast(`Forwarded to ${n} ${n === 1 ? 'chat' : 'chats'}`);
    if (S.sel) { S.sel = null; renderMessages(false); renderSel(); }
  } });
}

// ---------------------------------------------------------------- message menu (right-click, or the "..." button)
function closeMenu() { const old = document.getElementById('msgMenu'); if (old) old.remove(); }
function msgMenu(x, y, m) {
  closeMenu();
  const c = S.convs.get(S.active);
  if (!c) return;
  const plain = !m.deleted && !m.hidden && !m.sealed; // an ordinary, readable message
  const inGroup = c.type !== 'dm', mine = (m.reactions.find((r) => r.mine) || {}).emoji;
  const item = (icon, label, run, danger) => h('button', { class: 'mi' + (danger ? ' danger' : ''), onclick: () => { closeMenu(); run(); } }, h('span', null, icon), label);
  const react = (e) => { closeMenu(); reactAt.set(m.id + e, Date.now()); rpc('react', { id: m.id, emoji: e }).catch((err) => toast(err.message)); };
  const menu = h('div', { id: 'msgMenu' },
    plain && !c.left && h('div', { class: 'mreact' }, ['👍', '❤️', '😂', '😮', '😢', '🙏'].map((e) => h('button', { class: e === mine ? 'on' : '', onclick: () => react(e) }, e)),
      h('button', { class: 'plus', title: 'More emoji', onclick: () => { closeMenu(); emojiTarget = m; toggleEmoji(true); } }, '＋')),
    h('div', { class: 'mlist' },
      plain && !c.left && item('↩', 'Reply', () => { S.editing = null; S.replyTo = m; renderReply(); $('input').focus(); }),
      plain && inGroup && !m.mine && item('🔏', 'Reply privately', async () => { await openConv('dm:' + m.sender); S.replyTo = m; renderReply(); $('input').focus(); }),
      inGroup && !m.mine && item('💬', 'Message ' + memberName(c, m.sender), () => openConv('dm:' + m.sender)),
      plain && m.body && item('📋', 'Copy', () => copyText(m.body)),
      plain && item('↪', 'Forward', () => forwardDialog(m)),
      plain && m.mine && m.body && !c.left && item('✏️', 'Edit', () => { S.replyTo = null; S.editing = m; $('input').value = m.body; autoGrow(); renderReply(); $('input').focus(); }),
      plain && !c.left && item('📌', m.pinned ? 'Unpin' : 'Pin', () => call('pin', { id: m.id, on: !m.pinned })),
      !m.deleted && item(m.starred ? '★' : '☆', m.starred ? 'Unstar' : 'Star', () => call('star', { id: m.id, on: !m.starred })),
      item('☑', 'Select', () => { S.sel = new Set([m.id]); renderMessages(false); renderSel(); }),
      h('hr'),
      m.mine && !m.deleted && item('🗑', 'Delete for everyone', () => deleteDialog(m), true),
      item('🗑', 'Delete for me', () => call('deleteMessage', { id: m.id, everyone: false }), true)));
  document.body.append(menu);
  const w = menu.offsetWidth, hgt = menu.offsetHeight;
  menu.style.left = Math.max(8, Math.min(innerWidth - w - 8, x)) + 'px';
  menu.style.top = Math.max(8, Math.min(innerHeight - hgt - 8, y)) + 'px';
}
// Right-click on a member: message, remove from the list, block.
function peerMenu(x, y, p) {
  closeMenu();
  const item = (icon, label, run, danger) => h('button', { class: 'mi' + (danger ? ' danger' : ''), onclick: () => { closeMenu(); run(); } }, h('span', null, icon), label);
  const gone = (what) => { if (S.active === 'dm:' + p.id) { S.active = null; $('chat').hidden = true; $('empty').hidden = false; } toast(what); };
  const menu = h('div', { id: 'msgMenu' }, h('div', { class: 'mlist' },
    item('💬', 'Message ' + p.name, () => openConv('dm:' + p.id)),
    h('hr'),
    item('🧹', 'Remove from list', () => modal('Remove ' + p.name + '?', [
      h('p', { class: 'hint' }, `${p.name} is taken off your members list and your direct chat with them is deleted from this computer. Group chats are not touched.`),
      h('p', { class: 'hint' }, p.online ? `${p.name} is online now, so they will appear again in a few seconds. To keep them away, block them instead.` : 'If they start TeamLink again, they will appear again. To keep them away, block them instead.'),
    ], { label: 'Remove', danger: true, run: async () => { await call('removePeer', { id: p.id }); gone('Removed ' + p.name); } }), true),
    item('🚫', 'Block', () => modal('Block ' + p.name + '?', [
      h('p', { class: 'hint' }, `${p.name} disappears from your list, your direct chat with them is deleted from this computer, and from now on you receive nothing from them and send nothing to them, in groups too.`),
      h('p', { class: 'hint' }, 'They are not told. You can unblock them in Settings → Blocked people.'),
    ], { label: 'Block', danger: true, run: async () => { await call('blockPeer', { id: p.id }); gone('Blocked ' + p.name); } }), true)));
  document.body.append(menu);
  menu.style.left = Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, x)) + 'px';
  menu.style.top = Math.max(8, Math.min(innerHeight - menu.offsetHeight - 8, y)) + 'px';
}
function blockedBox() {
  const box = h('div');
  const draw = () => { const list = S.me.blocked || []; box.replaceChildren(...(list.length ? list.map((b) => h('div', { class: 'blocked-row' }, h('span', null, b.name),
    h('button', { class: 'ghost', type: 'button', onclick: async () => { await call('unblockPeer', { id: b.id }); S.me.blocked = (S.me.blocked || []).filter((x) => x.id !== b.id); draw(); toast('Unblocked ' + b.name); } }, 'Unblock')))
    : [h('p', { class: 'hint' }, 'Nobody is blocked. To block someone, right-click them in the members list.')])); };
  draw();
  return box;
}
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#msgMenu')) closeMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenu(); if (S.sel) { S.sel = null; renderMessages(false); renderSel(); } } });
window.addEventListener('blur', closeMenu);
// Copy: through the desktop app when there is one, then the browser's clipboard, then the old select-and-copy way.
async function putOnClipboard(text) {
  try { if (desk && desk.copyText && await desk.copyText(text)) return true; } catch {}
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const t = h('textarea', { style: 'position:fixed;left:-9999px;top:0' }); t.value = text;
    document.body.append(t); t.select(); const ok = document.execCommand('copy'); t.remove(); return ok;
  } catch { return false; }
}
async function copyText(text) { toast(await putOnClipboard(text) ? 'Copied' : 'Could not copy'); }

// ---------------------------------------------------------------- select several messages
function renderSel() {
  const bar = $('selBar'), on = !!S.sel;
  bar.hidden = !on; $('composer').hidden = on || !!(S.convs.get(S.active) || {}).left;
  $('messages').classList.toggle('picking', on);
  if (!on) return;
  const list = () => S.msgs.filter((m) => S.sel.has(m.id));
  const done = () => { S.sel = null; renderMessages(false); renderSel(); };
  const usable = () => list().filter((m) => !m.deleted && !m.hidden && !m.sealed);
  bar.replaceChildren(h('b', null, `${S.sel.size} selected`), h('span', { class: 'ispace' }),
    h('button', { class: 'ghost', onclick: () => { const t = usable().filter((m) => m.body).map((m) => m.body).join('\n'); if (t) copyText(t); done(); } }, '📋 Copy'),
    h('button', { class: 'ghost', onclick: () => { const ms = usable(); if (!ms.length) return toast('Nothing here can be forwarded'); forwardDialog(ms); } }, '↪ Forward'),
    h('button', { class: 'ghost danger', onclick: () => { const ms = list(); modal(`Delete ${ms.length} message${ms.length === 1 ? '' : 's'}?`, [h('p', { class: 'hint' }, 'They are removed from this computer only.')],
      { label: 'Delete for me', danger: true, run: async () => { for (const m of ms) await call('deleteMessage', { id: m.id, everyone: false }); done(); } }); } }, '🗑 Delete'),
    h('button', { class: 'ghost', onclick: done }, 'Cancel'));
}

// ---------------------------------------------------------------- pinned messages (top of the chat) and starred list
function renderPins() {
  const c = S.convs.get(S.active), bar = $('pinBar'), pins = (c && c.pins) || [];
  bar.hidden = !pins.length;
  bar.replaceChildren(...pins.map((p) => h('div', { class: 'pin', onclick: async () => { if ((p.sub || '') !== S.sub) await openConv(c.id, p.id, p.sub || ''); else jumpTo(p.id); } },
    h('span', null, '📌'), h('span', { class: 'ptext' }, h('b', null, memberName(c, p.sender) + ': '), p.preview),
    h('button', { title: 'Unpin', onclick: (e) => { e.stopPropagation(); call('pin', { id: p.id, on: false }); } }, '×'))));
}
async function showStarred() {
  S.starredView = true; $('search').value = '';
  S.results = await call('starred');
  renderSide();
}

// Delete a message: for me only, or (my own messages) for everyone in the chat.
function deleteDialog(m) {
  const forEveryone = m.mine && !m.deleted && h('button', { class: 'ghost danger', type: 'button', onclick: async () => { await call('deleteMessage', { id: m.id, everyone: true }); $('modal').hidden = true; } }, 'Delete for everyone');
  modal('Delete message?', [
    h('p', { class: 'hint' }, forEveryone ? '"Delete for everyone" removes the text and files from every member\'s chat and leaves a "message deleted" note. It cannot be undone. Someone who is offline gets it removed when they come back.'
      : 'This removes the message from this computer only.'),
  ], { label: 'Delete for me', danger: true, run: () => call('deleteMessage', { id: m.id, everyone: false }) }, forEveryone);
}

// Emoji reactions: a small bar of quick choices next to the message; the same emoji again takes it back.
const reactAt = new Map();
const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '✅'];
function reactPicker(anchor, m) {
  const old = document.getElementById('reactBar'); if (old) old.remove();
  const mine = (m.reactions.find((r) => r.mine) || {}).emoji;
  const bar = h('div', { id: 'reactBar' }, QUICK_REACTIONS.map((e) => h('button', { class: e === mine ? 'on' : '', onclick: () => { bar.remove(); reactAt.set(m.id + e, Date.now()); rpc('react', { id: m.id, emoji: e }).catch((err) => toast(err.message)); } }, e)));
  document.body.append(bar);
  const r = anchor.getBoundingClientRect(), w = bar.offsetWidth;
  bar.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
  bar.style.top = Math.max(8, r.top - bar.offsetHeight - 6) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function close(ev) { if (!bar.contains(ev.target)) { bar.remove(); document.removeEventListener('mousedown', close); } }), 0);
}

function jumpTo(id) {
  const el = document.querySelector(`[data-id="${CSS.escape(id)}"]`);
  if (!el) return toast('That message is further back in the history');
  el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2000);
}

function renderReply() {
  const m = S.editing || S.replyTo, c = S.convs.get(S.active);
  $('replyBar').hidden = !m;
  $('sendBtn').textContent = S.editing ? 'Save' : 'Send';
  if (!m || !c) return;
  $('replyBar').replaceChildren(h('span', { class: 'rtext' }, h('b', null, S.editing ? '✏️ Editing your message: ' : 'Replying to ' + memberName(c, m.sender) + ': '), m.body.trim() || 'Attachment'),
    h('button', { title: 'Cancel', onclick: () => { if (S.editing) { $('input').value = ''; autoGrow(); } S.replyTo = null; S.editing = null; renderReply(); } }, '×'));
}

// Locked message: the receiver proves it is really them by typing their own lock password.
function lockPasswordDialog(after) {
  const cur = S.me.hasLock ? h('input', { type: 'password', autocomplete: 'off' }) : null;
  const next = h('input', { type: 'password', autocomplete: 'off' }), again = h('input', { type: 'password', autocomplete: 'off' });
  modal(S.me.hasLock ? 'Change lock password' : 'Set your lock password', [
    h('p', { class: 'hint' }, 'You type this password to open locked messages people send you. It stays on this computer; nobody else needs to know it.'),
    ...(cur ? field('Current password', cur) : []), ...field('New password', next), ...field('Repeat new password', again),
  ], { label: 'Save', run: async () => {
    if (next.value !== again.value) { toast('The two passwords do not match'); throw new Error('mismatch'); }
    await call('setLockPassword', { current: cur ? cur.value : '', next: next.value });
    S.me.hasLock = true;
    toast('Lock password saved');
    if (after) setTimeout(after, 0);
  } });
  (cur || next).focus();
}
function openLocked(m) {
  if (!S.me.hasLock && !m.mine) return lockPasswordDialog(() => openLocked(m));
  const pw = h('input', { type: 'password', autocomplete: 'off' });
  modal('Locked message', [...field('Your lock password', pw, 'The sender is told when you open it.')],
    { label: 'Open', run: () => call('openSealed', { id: m.id, password: pw.value }) });
  pw.focus();
  pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('modalCard').querySelector('.actions .primary').click(); });
}

// The message list is updated in place: a message's element is rebuilt only when something about that message
// changed, and elements that are already right are not touched. Rebuilding everything on every event (a download
// reports progress five times a second) made the message under the mouse flicker.
const msgCache = new Map(); // key -> { sig, node }

// ---------------------------------------------------------------- scrolling
// * Scrolling up to the top loads the page of older messages before the first one shown, keeping your place.
// * While you are at the bottom you stay there, whatever changes the height around the list (typing hint,
//   attachments, a pinned bar, the window being resized, a picture finishing loading).
// * While you are reading further up, nothing moves; a button offers to jump to the new messages.
let atBottom = true;
const nearBottom = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 80;
function renderJump() {
  const b = $('jumpBtn');
  b.hidden = atBottom || !S.active;
  b.textContent = S.newBelow ? `↓ ${S.newBelow} new` : '↓';
  b.classList.toggle('has-new', !!S.newBelow);
}
async function loadOlder() {
  if (S.loadingOlder || S.noMore || !S.active || !S.msgs.length) return;
  S.loadingOlder = true;
  const conv = S.active, sub = S.sub, box = $('messages');
  try {
    const older = await rpc('getMessages', { conv, sub, limit: 60, beforeId: S.msgs[0].id });
    if (S.active !== conv || S.sub !== sub) return;
    if (older.length < 60) S.noMore = true;
    if (!older.length) return renderMessages(false);
    const height = box.scrollHeight, top = box.scrollTop;
    S.msgs = [...older, ...S.msgs];
    renderMessages(false);
    box.scrollTop = top + (box.scrollHeight - height); // the message you were looking at stays where it was
  } catch {} finally { S.loadingOlder = false; }
}
$('messages').addEventListener('scroll', () => {
  const box = $('messages'), was = atBottom;
  atBottom = nearBottom(box);
  if (atBottom && S.newBelow) S.newBelow = 0;
  if (atBottom !== was || atBottom) renderJump();
  if (box.scrollTop < 200) loadOlder();
});
new ResizeObserver(() => { const box = $('messages'); if (atBottom) box.scrollTop = box.scrollHeight; }).observe($('messages'));
$('jumpBtn').addEventListener('click', () => { const box = $('messages'); box.scrollTop = box.scrollHeight; S.newBelow = 0; atBottom = true; renderJump(); markRead(); });
function renderMessages(toBottom) {
  const box = $('messages');
  const c = S.convs.get(S.active);
  if (!c) return;
  const stick = toBottom || atBottom;
  const want = [], used = new Set();
  const keep = (key, sig, make) => {
    let e = msgCache.get(key);
    if (!e || e.sig !== sig) { e = { sig, node: make() }; msgCache.set(key, e); }
    used.add(key); want.push(e.node);
  };
  if (S.msgs.length && S.noMore) keep('start', 'start', () => h('div', { class: 'notice' }, 'This is the beginning of the chat.'));
  let day = '', prev = null;
  for (const m of S.msgs) {
    const d = fmtDay(m.ts);
    if (d !== day) { keep('day:' + d + ':' + m.id, d, () => h('div', { class: 'day' }, d)); day = d; prev = null; }
    const showWho = c.type !== 'dm' && !m.mine && prev !== m.sender;
    const sig = JSON.stringify([m, showWho, showWho && memberName(c, m.sender), !!S.sel, !!(S.sel && S.sel.has(m.id)), c.left, c.type, S.me.hasLock, m.files.map((f) => { const pr = S.progress.get(f.fid); return pr ? [pr.state, pr.error || ''] : 0; })]); // not the percentage: that is updated in place
    keep('m:' + m.id, sig, () => msgNode(m, c, showWho));
    prev = m.mine ? null : m.sender;
  }
  if (!S.msgs.length) { const text = c.type === 'all' ? 'Messages here go to everyone in the team.' : 'No messages yet. Say hello.'; keep('empty', text, () => h('div', { class: 'notice' }, text)); }
  for (const key of [...msgCache.keys()]) if (!used.has(key)) msgCache.delete(key);
  // put the wanted elements in order, moving or adding only what differs
  let at = box.firstChild;
  for (const node of want) {
    if (node === at) at = at.nextSibling;
    else box.insertBefore(node, at);
  }
  while (at) { const next = at.nextSibling; at.remove(); at = next; }
  if (stick) { box.scrollTop = box.scrollHeight; atBottom = true; renderJump(); }
  // a picture that finishes loading makes the list taller: stay at the bottom if that is where the reader is
  for (const img of box.querySelectorAll('img.shot')) if (!img.complete && !img.dataset.w) { img.dataset.w = '1'; img.addEventListener('load', () => { if (atBottom) box.scrollTop = box.scrollHeight; }, { once: true }); }
  if (box.scrollHeight <= box.clientHeight + 200) loadOlder(); // a short page that does not fill the window: fetch more straight away
}

function onMessage(m) {
  if (!m.mine) typingStop(m.conv, m.sender); // their message arrived: they are not typing any more
  if (m.conv !== S.active || (m.sub || '') !== S.sub) return;
  const i = S.msgs.findIndex((x) => x.id === m.id);
  if (i < 0) freshAt.set(m.id, Date.now());
  const seenNow = (x) => (x.recipients <= 1 ? !!x.readAt : x.seen >= x.recipients);
  if (i >= 0 && m.mine && seenNow(m) && !seenNow(S.msgs[i])) seenAt.set(m.id, Date.now());
  if (i >= 0) S.msgs[i] = m; else S.msgs.push(m);
  if (i < 0 && !m.mine && !atBottom) { S.newBelow++; renderJump(); }
  renderMessages(i < 0 && m.mine);
  if (i < 0 && !m.mine) markRead();
}
function onFile(d) {
  const before = S.progress.get(d.fid);
  if (d.state === 'downloading' || d.error) S.progress.set(d.fid, d); else S.progress.delete(d.fid);
  if (d.error) { toast(d.error); if (d.error === 'Download cancelled') S.progress.delete(d.fid); }
  if (d.state === 'downloading' && before && before.state === 'downloading') { // only the number moved: change it where it stands
    const card = document.querySelector(`.file[data-fid="${d.fid}"]`), pct = Math.round((d.progress || 0) * 100) + '%';
    if (card) { const t = card.querySelector('.pct'), bar = card.querySelector('.bar i'); if (t) t.textContent = pct; if (bar) bar.style.width = pct; return; }
  }
  const m = S.msgs.find((x) => x.id === d.msg);
  if (!m) return;
  const f = m.files.find((x) => x.fid === d.fid);
  if (f && d.state !== 'downloading') { f.state = d.state; f.path = d.path; }
  renderMessages(false);
}

// ---------------------------------------------------------------- composer
function renderPending() {
  $('attachments').replaceChildren(...S.pending.map((a, i) => h('div', { class: 'chip' },
    a.preview ? h('img', { src: a.preview, alt: '' }) : null, h('span', { title: a.name }, a.name + (a.uploading ? ' (adding…)' : '')),
    h('button', { title: 'Remove', onclick: () => { S.pending.splice(i, 1); renderPending(); } }, '×'))));
}
async function addFiles(files) {
  for (const file of files) {
    const item = { name: file.name || 'file', preview: /^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type) ? URL.createObjectURL(file) : null };
    const local = desk && file.name ? desk.pathFor(file) : '';
    S.pending.push(item);
    if (local) { item.path = local; continue; }
    // Pasted images (and everything in browser mode) are handed to the engine through a local upload.
    item.uploading = true;
    renderPending();
    try {
      const r = await fetch(`/upload?token=${TOKEN}&name=${encodeURIComponent(item.name)}`, { method: 'POST', body: file });
      if (!r.ok) throw new Error('Could not add ' + item.name);
      item.path = (await r.json()).path; item.uploading = false;
    } catch (e) { S.pending.splice(S.pending.indexOf(item), 1); toast(e.message); }
  }
  renderPending();
}
function addPaths(paths) {
  for (const p of paths || []) S.pending.push({ name: p.split(/[\\/]/).pop(), path: p });
  renderPending();
}
let sending = false;
async function send() {
  if (sending || !S.active) return;
  if (S.pending.some((a) => a.uploading)) return toast('Still adding attachments…');
  const text = $('input').value;
  if (!text.trim() && !S.pending.length) return;
  sending = true; $('sendBtn').disabled = true;
  try {
    if (S.editing) { // saving an edit, not sending something new
      await call('editMessage', { id: S.editing.id, text });
      S.editing = null; $('input').value = ''; autoGrow(); renderReply();
      return;
    }
    await call('send', { conv: S.active, text, sealed: S.sealed, locked: S.locked, replyTo: S.replyTo ? S.replyTo.id : undefined, sub: S.sub || undefined, mentions: draftMentions(text), paths: S.pending.map((a) => a.path) });
    $('input').value = ''; autoGrow(); toggleEmoji(false);
    typingSentAt = 0; // the next thing I type is announced straight away
    const sb = $('sendBtn'); sb.classList.remove('launch', 'ready'); void sb.offsetWidth; sb.classList.add('launch'); setTimeout(() => sb.classList.remove('launch'), 600);
    S.pending = []; S.sealed = false; S.locked = false; S.replyTo = null; renderPending(); renderReply(); renderHead();
  } catch {} finally { sending = false; $('sendBtn').disabled = false; $('input').focus(); }
}
function autoGrow() { const t = $('input'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight + 2, 140) + 'px'; }
$('input').addEventListener('input', autoGrow);
$('input').addEventListener('input', () => $('sendBtn').classList.toggle('ready', !!$('input').value.trim()));

// ---------------------------------------------------------------- "is typing"
// Sending: at most one hint every three seconds while I type. Showing: a hint lasts five seconds, or until their message arrives.
let typingSentAt = 0;
$('input').addEventListener('input', () => {
  const c = S.convs.get(S.active);
  if (!c || c.type === 'all' || c.left || S.sealed || S.editing || !$('input').value.trim() || Date.now() - typingSentAt < 3000) return;
  typingSentAt = Date.now();
  rpc('typing', { conv: S.active, sub: S.sub || undefined }).catch(() => {});
});
const typingNow = new Map(); // conv -> Map(user -> timer)
function typingNames(convId) {
  const c = S.convs.get(convId), who = [...(typingNow.get(convId) || new Map()).keys()];
  if (!c || !who.length) return '';
  if (c.type === 'dm') return 'typing…';
  const names = who.map((u) => memberName(c, u).split(' ')[0]);
  return names.length === 1 ? `${names[0]} is typing…` : names.length === 2 ? `${names[0]} and ${names[1]} are typing…` : `${names.length} people are typing…`;
}
function typingStop(convId, user) {
  const map = typingNow.get(convId);
  if (!map || !map.has(user)) return;
  clearTimeout(map.get(user)); map.delete(user);
  if (!map.size) typingNow.delete(convId);
  renderTyping(convId);
}
function onTyping(d) {
  if (!typingNow.has(d.conv)) typingNow.set(d.conv, new Map());
  const map = typingNow.get(d.conv);
  clearTimeout(map.get(d.from));
  map.set(d.from, setTimeout(() => typingStop(d.conv, d.from), 5000));
  renderTyping(d.conv);
}
function renderTyping(convId) {
  renderSide();
  if (convId !== S.active) return;
  renderHead();
  const text = typingNames(convId), bar = $('typingBar');
  bar.hidden = !text;
  if (text) bar.replaceChildren(h('span', { class: 'dots' }, h('i'), h('i'), h('i')), text);
}
// ---------------------------------------------------------------- @mentions (tags) in groups and the Everyone channel
const tagged = new Map(); // "@Name" as typed in this draft -> member id (or 'all')
let tagPick = 0, tagList = [];
function tagCandidates() {
  const c = S.convs.get(S.active);
  if (!c || c.type === 'dm' || c.left) return [];
  const people = c.type === 'all' ? [...S.peers.values()].map((p) => ({ id: p.id, name: p.name })) : c.members.filter((m) => m.id !== S.me.id).map((m) => ({ id: m.id, name: memberName(c, m.id) }));
  return [{ id: 'all', name: 'all', note: 'Everyone in this chat' }, ...people.sort((a, b) => a.name.localeCompare(b.name))];
}
function tagQuery() {
  const t = $('input'), before = t.value.slice(0, t.selectionStart);
  const m = /(^|\s)@([^\s@]{0,30})$/.exec(before);
  return m ? { text: m[2].toLowerCase(), start: before.length - m[2].length - 1 } : null;
}
function tagRender() {
  const q = tagQuery(), pop = $('mentionPop');
  tagList = q ? tagCandidates().filter((p) => p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q.text)) || p.name.toLowerCase().startsWith(q.text)).slice(0, 8) : [];
  pop.hidden = !tagList.length;
  if (!tagList.length) return;
  tagPick = Math.min(tagPick, tagList.length - 1);
  pop.replaceChildren(...tagList.map((p, i) => h('div', { class: 'mrow' + (i === tagPick ? ' on' : ''), onmousedown: (e) => { e.preventDefault(); tagChoose(p); } },
    p.id === 'all' ? h('span', { class: 'avatar' }, '@') : avatar(p.id, p.name), h('span', null, '@' + p.name), p.note && h('small', null, p.note))));
}
function tagChoose(p) {
  const t = $('input'), q = tagQuery();
  if (!q) return;
  const word = '@' + p.name;
  t.value = t.value.slice(0, q.start) + word + ' ' + t.value.slice(t.selectionStart);
  t.selectionStart = t.selectionEnd = q.start + word.length + 1;
  tagged.set(word, p.id);
  tagPick = 0; $('mentionPop').hidden = true; tagList = [];
  autoGrow(); t.focus();
}
// Which of the people picked in this draft are still mentioned in the final text.
function draftMentions(text) {
  const ids = [...tagged].filter(([word]) => text.includes(word)).map(([, id]) => id);
  tagged.clear();
  return ids.length ? [...new Set(ids)] : undefined;
}
// Highlights "@Name" for the people a message tags.
function tagify(parts, m, c) {
  if (!m.mentions || !m.mentions.length) return parts;
  const names = m.mentions.map((id) => ({ id, word: '@' + (id === 'all' ? 'all' : memberName(c, id)) })).sort((a, b) => b.word.length - a.word.length);
  const out = [];
  for (const part of parts) {
    if (typeof part !== 'string') { out.push(part); continue; }
    let rest = part;
    while (rest) {
      let at = -1, hit = null;
      for (const n of names) { const i = rest.indexOf(n.word); if (i >= 0 && (at < 0 || i < at)) { at = i; hit = n; } }
      if (!hit) { out.push(rest); break; }
      if (at) out.push(rest.slice(0, at));
      out.push(h('span', { class: 'mention' + (hit.id === S.me.id || (hit.id === 'all' && !m.mine) ? ' me' : '') }, hit.word));
      rest = rest.slice(at + hit.word.length);
    }
  }
  return out;
}
$('input').addEventListener('input', () => { tagPick = 0; tagRender(); });
$('input').addEventListener('click', tagRender);
$('input').addEventListener('blur', () => setTimeout(() => { $('mentionPop').hidden = true; }, 150));
$('input').addEventListener('keydown', (e) => {
  if (!$('mentionPop').hidden && tagList.length) { // the tag list takes the arrow keys, Enter, Tab and Esc while it is open
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); tagPick = (tagPick + (e.key === 'ArrowDown' ? 1 : tagList.length - 1)) % tagList.length; return tagRender(); }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); return tagChoose(tagList[tagPick]); }
    if (e.key === 'Escape') { e.stopPropagation(); $('mentionPop').hidden = true; return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
$('sendBtn').addEventListener('click', send);
$('sealBtn').addEventListener('click', () => { S.sealed = !S.sealed; if (!S.sealed) S.locked = false; renderHead(); });
$('lockBtn').addEventListener('click', () => { S.locked = !S.locked; S.sealed = S.locked || S.sealed; renderHead(); });
// ---------------------------------------------------------------- emoji picker
const emojiSections = [];
function buildEmoji() {
  if (emojiSections.length || !window.EMOJI) return;
  const tabs = [h('button', { title: 'Recently used', 'data-i': 0 }, '🕘')];
  const grid = $('emojiGrid');
  const recent = h('section', null, h('h5', null, 'Recently used'), h('div', { class: 'egrid', id: 'emojiRecent' }));
  grid.append(recent); emojiSections.push(recent);
  window.EMOJI.forEach(([name, icon, lines], gi) => {
    const cells = lines.split('\n').map((l) => { const [e, n] = l.split('|'); return h('button', { class: 'e', title: n, 'data-n': n }, e); });
    const sec = h('section', null, h('h5', null, name), h('div', { class: 'egrid' }, cells));
    grid.append(sec); emojiSections.push(sec);
    tabs.push(h('button', { title: name, 'data-i': gi + 1 }, icon));
  });
  grid.append(h('section', { id: 'emojiFound', hidden: true }, h('h5', null, 'Results'), h('div', { class: 'egrid' })));
  $('emojiTabs').append(...tabs);
  drawRecentEmoji();
}
function drawRecentEmoji() {
  const list = (S.me && S.me.config.recentEmoji) || [];
  $('emojiRecent').replaceChildren(...list.map((e) => h('button', { class: 'e' }, e)));
  emojiSections[0].hidden = !list.length || !!$('emojiSearch').value.trim();
}
function toggleEmoji(show) {
  const pop = $('emojiPop');
  const open = show === undefined ? pop.hidden : show;
  if (open) { buildEmoji(); drawRecentEmoji(); }
  pop.hidden = !open;
  if (!open) emojiTarget = null;
  pop.classList.toggle('reacting', open && !!emojiTarget);
  $('emojiBtn').classList.toggle('on', open && !emojiTarget);
  if (open && !matchMedia('(max-width: 720px)').matches) $('emojiSearch').focus();
}
function insertEmoji(e) {
  const t = $('input'), a = t.selectionStart ?? t.value.length, b = t.selectionEnd ?? t.value.length;
  t.value = t.value.slice(0, a) + e + t.value.slice(b);
  t.selectionStart = t.selectionEnd = a + e.length;
  autoGrow();
  const list = [e, ...((S.me.config.recentEmoji || []).filter((x) => x !== e))].slice(0, 24);
  S.me.config.recentEmoji = list;
  rpc('setRecentEmoji', { list }).catch(() => {});
}
$('emojiBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleEmoji(); });
let emojiTarget = null; // a message waiting for a reaction chosen from the full picker ("+" in the message menu)
$('emojiGrid').addEventListener('click', (e) => {
  const b = e.target.closest('button.e'); if (!b) return;
  if (!emojiTarget) return insertEmoji(b.textContent);
  const m = emojiTarget; emojiTarget = null; toggleEmoji(false);
  reactAt.set(m.id + b.textContent, Date.now());
  rpc('react', { id: m.id, emoji: b.textContent }).catch((err) => toast(err.message));
});
$('emojiTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $('emojiSearch').value = ''; filterEmoji();
  const sec = emojiSections[Number(b.dataset.i)];
  if (sec && !sec.hidden) $('emojiGrid').scrollTop = sec.offsetTop - $('emojiGrid').offsetTop;
});
function filterEmoji() {
  const q = $('emojiSearch').value.trim().toLowerCase(), found = $('emojiFound');
  for (const sec of emojiSections) sec.hidden = !!q;
  found.hidden = !q;
  if (!q) return drawRecentEmoji();
  const hits = [...$('emojiGrid').querySelectorAll('section:not(#emojiFound) button.e[data-n]')].filter((b) => b.dataset.n.includes(q)).slice(0, 240);
  found.lastChild.replaceChildren(...hits.map((b) => h('button', { class: 'e', title: b.dataset.n }, b.textContent)));
  found.firstChild.textContent = hits.length ? 'Results' : 'No emoji found';
  $('emojiGrid').scrollTop = 0;
}
$('emojiSearch').addEventListener('input', filterEmoji);
document.addEventListener('mousedown', (e) => { if (!$('emojiPop').hidden && !e.target.closest('#emojiPop, #emojiBtn')) toggleEmoji(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('emojiPop').hidden) { toggleEmoji(false); $('input').focus(); } });

$('attachBtn').addEventListener('click', async () => { if (desk) addPaths(await desk.pickFiles()); else $('fileInput').click(); });
$('folderBtn').hidden = !desk;
$('folderBtn').addEventListener('click', async () => addPaths(await desk.pickFolder()));
$('fileInput').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
document.addEventListener('paste', (e) => {
  if (!S.active || !e.clipboardData) return;
  const files = [...e.clipboardData.files];
  if (!files.length) return;
  e.preventDefault();
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  addFiles(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `screenshot-${stamp}${i ? '-' + i : ''}.png`, { type: f.type }))));
});
// ---------------------------------------------------------------- drag and drop of files
// * Drop on a chat in the list: that chat opens and the files are attached there.
// * Drop anywhere else: the files are attached to the chat that is open.
// The "being dragged" state is not counted with enter/leave events (the list is redrawn while people come online,
// and a removed row never reports "leave", which left the hint stuck on screen). Instead every dragover renews a
// short timer: when the drag stops, leaves the window or is dropped, the hint goes away by itself.
const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
let dragTimer = null, dragRow = null;
function dragEnd() {
  clearTimeout(dragTimer); dragTimer = null;
  document.body.classList.remove('dragging');
  $('dropHint').hidden = true;
  if (dragRow) { dragRow.classList.remove('drop-target'); dragRow = null; }
  if (S.sideStale) { S.sideStale = false; renderSide(); } // the list was held still during the drag
}
function dragMove(e) {
  if (!hasFiles(e)) return;
  e.preventDefault(); // tells the system this window accepts the drop
  try { e.dataTransfer.dropEffect = 'copy'; } catch {}
  document.body.classList.add('dragging');
  const row = e.target && e.target.closest ? e.target.closest('#lists [data-conv]') : null;
  if (row !== dragRow) { if (dragRow) dragRow.classList.remove('drop-target'); dragRow = row; if (row) row.classList.add('drop-target'); }
  const hint = $('dropHint');
  hint.hidden = !S.active || !!row;
  if (!hint.hidden) hint.textContent = 'Drop files to attach';
  clearTimeout(dragTimer);
  dragTimer = setTimeout(dragEnd, 350); // no dragover for a moment = the drag is over or left the window
}
document.addEventListener('dragenter', dragMove, true);
document.addEventListener('dragover', dragMove, true);
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget && (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= innerWidth || e.clientY >= innerHeight)) dragEnd(); }, true);
window.addEventListener('blur', () => { if (dragTimer) dragEnd(); });
document.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  const files = [...e.dataTransfer.files];
  const row = e.target && e.target.closest ? e.target.closest('#lists [data-conv]') : null;
  const conv = row ? row.dataset.conv : null;
  dragEnd();
  if (!files.length) return;
  if (conv && conv !== S.active) await openConv(conv); // dropped on a chat in the list: go there first
  if (!S.active) return toast('Drop the file on a chat in the list, or open a chat first');
  const c = S.convs.get(S.active);
  if (c && c.left) return toast('You are no longer in this group');
  addFiles(files);
  $('input').focus();
}, true);
// ---------------------------------------------------------------- picture viewer: zoom with the wheel, buttons or a click; drag to move
const V = { scale: 1, x: 0, y: 0, drag: null, moved: false };
function viewerApply() {
  const img = $('viewerImg');
  img.style.transform = `translate(${V.x}px, ${V.y}px) scale(${V.scale})`;
  img.style.cursor = V.scale > 1 ? (V.drag ? 'grabbing' : 'grab') : 'zoom-in';
  $('viewerZoom').textContent = Math.round(V.scale * 100) + '%';
}
function viewerZoom(factor, cx, cy) {
  const img = $('viewerImg'), r = img.getBoundingClientRect();
  const next = Math.min(8, Math.max(1, V.scale * factor));
  if (next === V.scale) return;
  // keep the point under the cursor (or the centre) where it is while the picture grows or shrinks
  const px = (cx === undefined ? innerWidth / 2 : cx) - (r.left + r.width / 2), py = (cy === undefined ? innerHeight / 2 : cy) - (r.top + r.height / 2);
  const k = next / V.scale;
  V.x -= px * (k - 1); V.y -= py * (k - 1); V.scale = next;
  if (V.scale === 1) { V.x = 0; V.y = 0; }
  viewerApply();
}
function openViewer(f) { viewing = f; Object.assign(V, { scale: 1, x: 0, y: 0, drag: null }); $('viewerImg').src = fileUrl(f.fid); $('viewer').hidden = false; viewerApply(); }
function closeViewer() { $('viewer').hidden = true; }
$('viewer').addEventListener('click', (e) => { if (e.target === $('viewer')) closeViewer(); });
$('viewer').addEventListener('wheel', (e) => { e.preventDefault(); viewerZoom(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX, e.clientY); }, { passive: false });
$('viewerImg').addEventListener('pointerdown', (e) => { e.preventDefault(); V.drag = { x: e.clientX - V.x, y: e.clientY - V.y }; V.moved = false; $('viewerImg').setPointerCapture(e.pointerId); viewerApply(); });
$('viewerImg').addEventListener('pointermove', (e) => { if (!V.drag) return; const nx = e.clientX - V.drag.x, ny = e.clientY - V.drag.y; if (Math.abs(nx - V.x) + Math.abs(ny - V.y) > 3) V.moved = true; if (V.scale > 1) { V.x = nx; V.y = ny; viewerApply(); } });
$('viewerImg').addEventListener('pointerup', (e) => { const was = V.drag; V.drag = null; if (was && !V.moved) viewerZoom(V.scale > 1 ? 1 / V.scale : 2.5, e.clientX, e.clientY); else viewerApply(); }); // a plain click zooms in, or back out
$('viewerIn').addEventListener('click', () => viewerZoom(1.4));
$('viewerOut').addEventListener('click', () => viewerZoom(1 / 1.4));
$('viewerFit').addEventListener('click', () => viewerZoom(1 / V.scale));
$('viewerClose').addEventListener('click', closeViewer);
document.addEventListener('keydown', (e) => { if ($('viewer').hidden) return; if (e.key === '+' || e.key === '=') viewerZoom(1.4); else if (e.key === '-') viewerZoom(1 / 1.4); else if (e.key === '0') viewerZoom(1 / V.scale); });
$('viewerSave').addEventListener('click', (e) => { e.stopPropagation(); if (viewing) saveImage(viewing).catch(() => {}); });
$('backBtn').addEventListener('click', closeChat);
$('chatMenuBtn').addEventListener('click', () => {
  const c = S.convs.get(S.active);
  if (!c) return;
  const group = c.type === 'group' && !c.left;
  modal(group ? 'Leave and delete this group?' : 'Delete this conversation?', [
    h('p', { class: 'hint' }, (group ? 'You will leave the group. ' : '') + 'The history is removed from this computer only. This cannot be undone.'),
  ], { label: 'Delete', danger: true, run: () => call('deleteConversation', { conv: c.id }) });
});

// ---------------------------------------------------------------- dialogs
function modal(title, body, action, extra) {
  const close = () => { $('modal').hidden = true; };
  const ok = h('button', { class: action.danger ? 'ghost danger' : 'primary', onclick: async () => { try { await action.run(); close(); } catch {} } }, action.label);
  if (action.danger) ok.style.marginRight = '0';
  $('modalCard').replaceChildren(h('h2', null, title), ...body.filter(Boolean), h('div', { class: 'actions' }, extra, h('button', { class: 'ghost', onclick: close }, 'Cancel'), ok));
  $('modal').hidden = false;
  const first = $('modalCard').querySelector('input[type=text], textarea');
  if (first) first.focus();
}
$('modal').addEventListener('mousedown', (e) => { if (e.target === $('modal')) $('modal').hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { $('modal').hidden = true; $('viewer').hidden = true; } });
const field = (label, input, hint) => [h('label', null, label), input, ...(hint ? [h('p', { class: 'hint' }, hint)] : [])];

// Profile photo cropper: drag to position, slider (or mouse wheel) to zoom; the circle is what teammates see.
function cropPhoto(file) {
  return new Promise((resolve, reject) => {
    const V = 264, OUT = 256, url = URL.createObjectURL(file);
    const img = h('img', { alt: '', draggable: false });
    const view = h('div', { class: 'crop-view' }, img);
    const zoom = h('input', { type: 'range', min: 100, max: 500, value: 100, step: 1 });
    let w = 0, hgt = 0, s0 = 1, ox = 0, oy = 0;
    const scale = () => s0 * zoom.value / 100;
    const place = () => {
      const W = w * scale(), H = hgt * scale();
      ox = Math.min(0, Math.max(V - W, ox)); oy = Math.min(0, Math.max(V - H, oy));
      Object.assign(img.style, { width: W + 'px', height: H + 'px', transform: `translate(${ox}px, ${oy}px)` });
    };
    const rezoom = (before) => { const k = scale() / before; ox = V / 2 - (V / 2 - ox) * k; oy = V / 2 - (V / 2 - oy) * k; place(); };
    let last = scale();
    zoom.addEventListener('input', () => { rezoom(last); last = scale(); });
    view.addEventListener('wheel', (e) => { e.preventDefault(); zoom.value = Math.min(500, Math.max(100, Number(zoom.value) - Math.sign(e.deltaY) * 12)); rezoom(last); last = scale(); }, { passive: false });
    let drag = null;
    view.addEventListener('pointerdown', (e) => { drag = { x: e.clientX - ox, y: e.clientY - oy }; view.setPointerCapture(e.pointerId); });
    view.addEventListener('pointermove', (e) => { if (drag) { ox = e.clientX - drag.x; oy = e.clientY - drag.y; place(); } });
    view.addEventListener('pointerup', () => { drag = null; });
    const done = (v) => { layer.remove(); URL.revokeObjectURL(url); resolve(v); };
    const layer = h('div', { id: 'crop' }, h('div', { class: 'crop-card' },
      h('h2', null, 'Adjust your photo'), view,
      h('p', { class: 'hint' }, 'Drag the picture to move it. Use the slider to zoom.'),
      h('div', { class: 'range-row' }, h('span', null, '−'), zoom, h('span', null, '+')),
      h('div', { class: 'actions' }, h('button', { class: 'ghost', type: 'button', onclick: () => done(null) }, 'Cancel'),
        h('button', { class: 'primary', type: 'button', onclick: () => {
          const cv = h('canvas', { width: OUT, height: OUT }), k = scale();
          cv.getContext('2d').drawImage(img, -ox / k, -oy / k, V / k, V / k, 0, 0, OUT, OUT);
          cv.toBlob((b) => done(b), 'image/jpeg', 0.88);
        } }, 'Use this photo'))));
    img.onload = () => { w = img.naturalWidth; hgt = img.naturalHeight; s0 = V / Math.min(w, hgt); ox = (V - w * s0) / 2; oy = (V - hgt * s0) / 2; last = scale(); place(); };
    img.onerror = () => { layer.remove(); reject(new Error('Could not open that picture')); };
    img.src = url;
    document.body.append(layer);
  });
}

$('meBtn').addEventListener('click', () => {
  const name = h('input', { type: 'text', value: S.me.name, maxLength: 40 });
  // Department: pick one the team already uses (keeps the member list tidy), or type a new one.
  const known = [...new Set([...S.peers.values()].map((p) => p.dept).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const deptCustom = h('input', { type: 'text', maxLength: 40, placeholder: 'Type your department, e.g. Video Editing', hidden: true });
  const deptPick = h('select', { onchange: () => { deptCustom.hidden = deptPick.value !== '\u0000'; if (!deptCustom.hidden) deptCustom.focus(); } },
    h('option', { value: '' }, 'No department'), ...known.map((d) => h('option', { value: d }, d)), h('option', { value: '\u0000' }, 'Custom department…'));
  if (!S.me.dept || known.includes(S.me.dept)) deptPick.value = S.me.dept;
  else { deptPick.value = '\u0000'; deptCustom.hidden = false; deptCustom.value = S.me.dept; }
  const dept = { get value() { return deptPick.value === '\u0000' ? deptCustom.value : deptPick.value; } };
  const status = h('select', null, h('option', { value: 'online' }, 'Online'), h('option', { value: 'away' }, 'Away (absence mode)'));
  status.value = S.me.status;
  const msg = h('input', { type: 'text', value: S.me.absenceMsg, maxLength: 200, placeholder: 'e.g. In a meeting, back at 4 pm' });
  // profile picture: cropped to a square and shrunk in the browser before it is sent to the team
  const preview = h('span', null, avatar(S.me.id, S.me.name));
  const photo = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true, onchange: async () => {
    const file = photo.files[0]; photo.value = '';
    if (!file) return;
    try {
      const blob = await cropPhoto(file);
      if (!blob) return;
      const r = await fetch(`/avatar?token=${TOKEN}`, { method: 'POST', body: blob });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not use that picture');
      S.me = (await rpc('getState')).me; renderMe(); preview.replaceChildren(avatar(S.me.id, S.me.name));
    } catch (e) { toast(e.message || 'Could not use that picture'); }
  } });
  const photoRow = h('div', { class: 'photo-row' }, preview,
    h('button', { class: 'ghost', type: 'button', onclick: () => photo.click() }, 'Choose a photo…'),
    h('button', { class: 'ghost', type: 'button', onclick: async () => { await call('removeAvatar'); S.me = (await rpc('getState')).me; renderMe(); preview.replaceChildren(avatar(S.me.id, S.me.name)); } }, 'Remove'), photo);
  modal('Your profile', [
    h('label', null, 'Profile photo'), photoRow,
    ...field('Display name', name), h('label', null, 'Department'), deptPick, deptCustom,
    h('p', { class: 'hint' }, 'Teammates are grouped by department in the member list. The list shows departments your team already uses; choose Custom to add a new one.'),
    ...field('Status', status), ...field('Away message', msg, 'While you are away, people who message you get this as an automatic reply.'),
    h('label', null, 'Lock password'),
    h('button', { class: 'ghost', type: 'button', onclick: () => lockPasswordDialog() }, S.me.hasLock ? 'Change lock password' : 'Set lock password'),
    h('p', { class: 'hint' }, 'Needed to open locked (🔑) messages that people send you.'),
    h('p', { class: 'hint code' }, 'Your ID: ' + S.me.id),
  ], { label: 'Save', run: () => call('setProfile', { name: name.value, dept: dept.value, status: status.value, absenceMsg: msg.value }) });
});

// ---------------------------------------------------------------- backup and restore
function backupKeyDialog(after) {
  const k1 = h('input', { type: 'password', autocomplete: 'off' }), k2 = h('input', { type: 'password', autocomplete: 'off' });
  modal(S.me.hasBackupKey ? 'Change backup key' : 'Set a backup key', [
    h('p', { class: 'hint' }, 'Backups are locked with this key. Keep it simple enough to remember (at least 4 characters) and write it down: without it a backup cannot be opened.'),
    ...field('Backup key', k1), ...field('Repeat it', k2),
  ], { label: 'Save', run: async () => {
    if (k1.value !== k2.value) { toast('The two keys do not match'); throw new Error('mismatch'); }
    await call('setBackupKey', { key: k1.value });
    S.me.hasBackupKey = true;
    toast('Backup key saved');
    if (after) setTimeout(after, 0);
  } });
}
async function backupNow() {
  if (!S.me.hasBackupKey) return backupKeyDialog(backupNow);
  let target;
  if (desk) { target = await desk.pickSave(`TeamLink-backup-${new Date().toISOString().slice(0, 10)}.tlbackup`); if (!target) return; }
  const file = await call('createBackup', { target });
  modal('Backup saved', [h('p', null, 'Your chats, settings and identity are saved in:'), h('p', { class: 'hint code' }, file),
    h('p', { class: 'hint' }, 'Copy this file to a pen drive or another computer to be safe. Received files are not part of the backup.')], { label: 'OK', run: async () => {} });
}
function restoreDialog(path, fileName) {
  const key = h('input', { type: 'password', autocomplete: 'off' });
  modal('Restore from backup', [
    h('p', { class: 'hint' }, `File: ${fileName}`),
    ...field('Backup key', key, 'Restoring replaces the chats and settings on this computer with the ones from the backup. The current data is kept once, in case you need to go back.'),
  ], { label: 'Restore', danger: true, run: async () => {
    const info = await call('restoreBackup', { path, key: key.value });
    setTimeout(() => modal('Restore ready', [h('p', null, `Backup of ${info.name || 'your account'}${info.made ? ' from ' + new Date(info.made).toLocaleString() : ''} is ready.`),
      h('p', { class: 'hint' }, desk ? 'TeamLink will restart to finish.' : 'Close and start TeamLink again to finish.')],
    { label: desk ? 'Restart now' : 'OK', run: async () => { if (desk) desk.restart(); } }), 0);
  } });
  key.focus();
}
function backupBox() {
  const pick = h('input', { type: 'file', accept: '.tlbackup', hidden: true, onchange: async () => {
    const file = pick.files[0]; pick.value = '';
    if (!file) return;
    try {
      const r = await fetch(`/upload?token=${TOKEN}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
      if (!r.ok) throw new Error('Could not read that file');
      restoreDialog((await r.json()).path, file.name);
    } catch (e) { toast(e.message); }
  } });
  const status = !S.me.hasBackupKey ? 'No backup key set yet, so nothing is being backed up.'
    : S.me.lastBackup ? `Last backup: ${new Date(S.me.lastBackup).toLocaleString()}` : 'Backup key is set. No backup made yet.';
  return h('div', null,
    h('p', { class: 'hint' }, status),
    h('div', { class: 'btn-row' },
      h('button', { class: 'ghost', type: 'button', onclick: backupNow }, 'Back up now'),
      h('button', { class: 'ghost', type: 'button', onclick: () => pick.click() }, 'Restore from a backup…'),
      h('button', { class: 'ghost', type: 'button', onclick: () => backupKeyDialog() }, S.me.hasBackupKey ? 'Change backup key' : 'Set backup key'), pick),
    h('p', { class: 'hint' }, `With a key set, TeamLink also saves a backup by itself once a day in: ${S.me.backupDir}`));
}

// ---------------------------------------------------------------- network check
// Answers "why do I see nobody?" in plain words, from what this computer has actually heard on the network.
async function netCheckDialog() {
  const n = await call('netCheck');
  const ago = (t) => (t ? Math.max(0, Math.round((Date.now() - t) / 1000)) + ' seconds ago' : 'never');
  const row = (good, title, text) => h('div', { class: 'nc-row ' + (good === true ? 'ok' : good === false ? 'bad' : 'warn') }, h('b', null, (good === true ? '✓ ' : good === false ? '✗ ' : '! ') + title), h('span', null, text));
  const rows = [];
  let verdict;
  if (n.locked) { rows.push(row(false, 'No team code', 'Enter your team code in Settings. Without it TeamLink does not go on the network at all.')); verdict = 'Enter the team code first.'; }
  else {
    rows.push(row(n.lan, 'Network socket', n.lan ? `Open (port ${n.udpPort}).` : `Could not open port ${n.udpPort}. Another program is using it, or security software blocks it. Restart TeamLink; if it stays like this, restart the computer.`));
    rows.push(row(n.addrs.length ? true : false, 'This computer', n.addrs.length ? `${n.host} · ${n.addrs.join(', ')}` : 'Not connected to any network.'));
    rows.push(row(n.online > 0 ? true : n.heard > 0 ? null : false, 'Teammates heard', n.heard > 0 ? `${n.online} online of ${n.known} known. Last signal ${ago(n.lastHeard)}.` : `Nothing has reached this computer from any teammate since TeamLink started (${Math.round(n.upFor / 60)} min ago).`));
    if (n.otherTeam > 0) rows.push(row(null, 'A different team code is around', `${n.otherTeam} signal(s) from TeamLink computers with ANOTHER team code, last ${ago(n.lastOther)}. If those are your colleagues, the team code here is not the same as theirs.`));
    rows.push(row(null, 'Team check code: ' + n.teamCheck, 'This must be the same on every computer of the team. Compare it with a colleague (it is not the team code itself, so it is safe to read out).'));
    if (!n.lan) verdict = 'TeamLink cannot open its network port on this computer.';
    else if (!n.addrs.length) verdict = 'This computer is not on a network.';
    else if (n.online > 0) verdict = 'The network works: this computer sees teammates.';
    else if (n.heard === 0 && n.otherTeam > 0) verdict = 'Most likely the team code on this computer is different from the others. Compare the team check code.';
    else if (n.heard === 0) verdict = 'Nothing from teammates reaches this computer. Most often Windows Firewall or an antivirus is blocking TeamLink; otherwise this computer is on another network (guest Wi-Fi, VPN, mobile hotspot) than the others.';
    else verdict = 'Teammates were heard before but none is online now.';
  }
  const fw = desk && desk.platform === 'win32' && desk.allowFirewall && h('button', { class: 'ghost', type: 'button', onclick: async (e) => { e.currentTarget.disabled = true; const r = await desk.allowFirewall(); toast(r.text); setTimeout(netCheckDialog, 4000); } }, 'Allow TeamLink in Windows Firewall');
  modal('Network check', [h('p', { class: 'nc-verdict' }, verdict), ...rows,
    h('div', { class: 'btn-row' }, fw, h('button', { class: 'ghost', type: 'button', onclick: async () => { await call('findAgain'); toast('Looking for teammates…'); setTimeout(netCheckDialog, 3000); } }, 'Look for teammates again'))],
  { label: 'Done', run: async () => {} });
}

// ---------------------------------------------------------------- Claude connection (MCP)
async function mcpDialog(freshKey) {
  const st = await call('mcpState');
  const paths = desk && desk.mcpPaths ? await desk.mcpPaths() : null;
  const key = typeof freshKey === 'string' ? freshKey : '';
  const onoff = h('input', { type: 'checkbox', checked: st.enabled, onchange: async () => { await call('mcpSet', { enabled: onoff.checked }); mcpDialog(key); } });
  const sendOk = h('input', { type: 'checkbox', checked: st.allowSend, onchange: async () => { await call('mcpSet', { allowSend: sendOk.checked }); mcpDialog(key); } });
  const copyBox = (text, rows) => h('div', { class: 'mcp-box' }, Object.assign(h('textarea', { readOnly: true, rows, spellcheck: false, onfocus: (e) => e.target.select() }), { value: text }),
    h('button', { class: 'ghost', type: 'button', onclick: () => copyText(text) }, 'Copy'));
  const shown = key || 'PASTE_YOUR_KEY_HERE';
  const desktopCfg = JSON.stringify({ mcpServers: { teamlink: paths
    ? { command: paths.exe, args: [paths.script], env: { ELECTRON_RUN_AS_NODE: '1', TEAMLINK_MCP_KEY: shown, TEAMLINK_MCP_PORT: String(st.port) } }
    : { command: 'node', args: ['core/mcp-stdio.js'], env: { TEAMLINK_MCP_KEY: shown, TEAMLINK_MCP_PORT: String(st.port) } } } }, null, 2);
  const codeCmd = `claude mcp add --transport http teamlink ${st.url} --header "Authorization: Bearer ${shown}"`;
  const cfgFile = paths && paths.platform === 'win32' ? '%APPDATA%\\Claude\\claude_desktop_config.json' : paths && paths.platform === 'darwin' ? '~/Library/Application Support/Claude/claude_desktop_config.json' : '~/.config/Claude/claude_desktop_config.json';
  modal('Claude connection (MCP)', [
    h('p', { class: 'hint' }, 'Lets Claude on this computer (Claude Desktop or Claude Code) see your TeamLink chats, so you can ask it things like "what did I miss today?" or "tell Himanshu the file is ready".'),
    h('label', null, onoff, ' Let Claude on this computer read my chats'),
    h('p', { class: 'hint' }, !st.enabled ? 'Off. Nothing is listening.' : st.running ? `On. Only this computer can reach it (127.0.0.1, port ${st.port}).${st.lastUsed ? ' Last used ' + new Date(st.lastUsed).toLocaleString() + '.' : ''}` : `Could not start: ${st.error || 'unknown error'}`),
    h('label', null, sendOk, ' Let Claude send messages as me'),
    h('p', { class: 'hint' }, 'Off: Claude can only read. Sealed and locked messages are never shown to Claude, and reading through Claude does not mark chats as read.'),
    h('h3', null, '1. Key'),
    h('p', { class: 'hint' }, st.hasKey ? `Active key starts with ${st.keyPrefix}… (created ${new Date(st.keyMade).toLocaleDateString()}).` : 'No key yet. Claude needs a key to connect.'),
    key && h('p', { class: 'hint' }, 'This is your new key. It is shown only this once, and it is already filled in below.'),
    key && copyBox(key, 1),
    h('div', { class: 'btn-row' },
      h('button', { class: 'ghost', type: 'button', onclick: async () => { const r = await call('mcpNewKey'); mcpDialog(r.key); } }, st.hasKey ? 'New key (the old one stops working)' : 'Create key'),
      st.hasKey && h('button', { class: 'ghost', type: 'button', onclick: async () => { await call('mcpRevokeKey'); mcpDialog(); } }, 'Remove key')),
    h('h3', null, '2. Claude Desktop'),
    h('p', { class: 'hint' }, `In Claude Desktop open Settings → Developer → Edit Config (the file ${cfgFile}), put this in it, save, then quit Claude completely and open it again.${key ? '' : ' Create a key first so it is filled in for you.'}`),
    copyBox(desktopCfg, 9),
    h('h3', null, 'Or: Claude Code'),
    h('p', { class: 'hint' }, 'Run this once in a terminal:'),
    copyBox(codeCmd, 2),
  ], { label: 'Done', run: async () => {} });
}

// ---------------------------------------------------------------- popup settings (desktop app)
// Shows the test popup and says so in words when it could not be shown.
function testPopup() {
  if (!desk) return;
  Promise.resolve(desk.testPopup()).then((r) => { if (r && !r.ok) toast(r.text); }).catch((e) => toast(e.message));
}
function popupDialog() {
  const p = { ...S.me.config.popupPrefs };
  let timer;
  const save = (patch) => {
    Object.assign(p, patch); S.me.config.popupPrefs = { ...p };
    rpc('setPopupPrefs', patch).then(() => { clearTimeout(timer); timer = setTimeout(testPopup, 150); }).catch((e) => toast(e.message));
    draw();
  };
  const POS = [['top-left', '↖'], ['top-center', '↑'], ['top-right', '↗'], [null], ['middle-center', '●'], [null], ['bottom-left', '↙'], ['bottom-center', '↓'], ['bottom-right', '↘']];
  const grid = h('div', { class: 'posgrid' });
  const sel = (key, options) => { const el = h('select', { onchange: () => save({ [key]: /^\d+$/.test(el.value) ? Number(el.value) : el.value }) }, options.map(([v, label]) => h('option', { value: v }, label))); return el; };
  const size = sel('size', [['s', 'Small'], ['m', 'Medium'], ['l', 'Large'], ['xl', 'Extra large']]);
  const design = sel('design', [['glass', 'Liquid glass'], ['solid', 'Solid card'], ['minimal', 'Minimal pill'], ['neon', 'Neon']]);
  const tone = sel('tone', [['auto', 'Same as my theme'], ['dark', 'Dark'], ['light', 'Light']]);
  const hide = sel('hideAfter', [['0', 'Stay until I click it'], ['5', 'Hide after 5 seconds'], ['10', 'Hide after 10 seconds'], ['20', 'Hide after 20 seconds'], ['60', 'Hide after 1 minute']]);
  const swatches = h('div', { class: 'swatches' });
  const custom = h('input', { type: 'color', title: 'Any colour', onchange: () => save({ color: custom.value }) });
  const sound = h('input', { type: 'checkbox', onchange: () => save({ sound: sound.checked }) });
  const text = h('input', { type: 'checkbox', onchange: () => save({ showText: text.checked }) });
  function draw() {
    size.value = p.size; design.value = p.design; tone.value = p.tone; hide.value = String(p.hideAfter); sound.checked = p.sound; text.checked = p.showText;
    custom.value = p.color || S.me.config.appearance.accent;
    grid.replaceChildren(...POS.map(([id, arrow]) => (id ? h('button', { class: 'pos' + (p.pos === id ? ' on' : ''), type: 'button', title: id.replace('-', ' '), onclick: () => save({ pos: id }) }, arrow) : h('span'))));
    const themeDot = h('button', { class: 'swatch theme-dot' + (!p.color ? ' on' : ''), type: 'button', title: 'Same as my theme', onclick: () => save({ color: '' }) }, 'A');
    swatches.replaceChildren(themeDot, ...ACCENTS.map((c) => { const b = h('button', { class: 'swatch' + (c === p.color ? ' on' : ''), type: 'button', title: c, onclick: () => save({ color: c }) }); b.style.background = c; return b; }), custom);
  }
  draw();
  modal('Popup settings', [
    h('p', { class: 'hint' }, 'Every change shows a test popup on your screen.'),
    h('label', null, 'Where on the screen'), grid,
    ...field('Size', size), ...field('Design', design),
    h('label', null, 'Colour'), swatches,
    ...field('Light or dark', tone),
    ...field('How long it stays', hide),
    h('label', null, sound, ' Play a sound'),
    h('label', null, text, ' Show the message text (off: only who sent it)'),
  ], { label: 'Done', run: async () => {} },
  [h('button', { class: 'ghost', type: 'button', onclick: testPopup }, 'Show test popup'),
    h('button', { class: 'ghost', type: 'button', title: 'A list of every popup that was shown or skipped, and why', onclick: () => desk.openPopupLog() }, 'Popup log')]);
}

function openSettings() {
  const c = S.me.config;
  const team = h('input', { type: 'text', value: c.teamCode, maxLength: 100, placeholder: 'At least 8 characters, given to you by your team' });
  const relay = h('input', { type: 'text', value: c.relayUrl, placeholder: 'wss://relay.yourcompany.com' });
  const token = h('input', { type: 'password', value: c.relayToken });
  const extra = h('textarea', { rows: 2, value: (c.extraPeers || []).join('\n'), placeholder: '192.168.2.15\n10.0.5.255' });
  const dl = h('input', { type: 'text', value: c.downloadDir });
  const autostart = desk ? h('input', { type: 'checkbox' }) : null;
  const popup = desk ? h('input', { type: 'checkbox', checked: c.popup !== false }) : null;
  const askSave = desk ? h('input', { type: 'checkbox', checked: c.askSave !== false }) : null;
  let autostartWas = null; // stays null until the real value is known, so saving never changes it by accident
  if (desk) desk.getAutostart().then((v) => { autostart.checked = v; autostartWas = v; });
  modal('Settings', [
    h('button', { class: 'ghost', type: 'button', onclick: appearanceDialog }, '🎨 Appearance: theme, colour, font, text size, wallpaper…'),
    h('h3', null, 'Team'),
    ...field('Team code', team, 'Everyone in the team must enter exactly the same code. Without the right code a computer cannot see the team, join it or read anything. Keep it secret and never post it publicly.'),
    h('h3', null, 'Remote teammates (optional)'),
    ...field('Relay address', relay, 'Only needed for people outside the office network. Leave empty for LAN only.'),
    ...field('Relay token', token),
    h('h3', null, 'Blocked people'),
    blockedBox(),
    h('h3', null, 'Network'),
    h('button', { class: 'ghost', type: 'button', onclick: netCheckDialog }, '📡 Network check: why can I not see my teammates?'),
    ...field('Extra addresses to search', extra, 'One IP or broadcast address per line, for other subnets or VPNs where automatic discovery does not reach.'),
    h('button', { class: 'ghost', type: 'button', onclick: mcpDialog }, '🤖 Claude connection (MCP): let Claude read and send your messages…'),
    h('h3', null, 'Backup and restore'),
    backupBox(),
    h('h3', null, 'Files'),
    ...field('Save received files to', dl),
    desk && h('label', null, askSave, ' Ask where to save each file (off: save straight to the folder above)'),
    desk && h('label', null, popup, ' Show a popup on screen when a message arrives'),
    desk && h('button', { class: 'ghost', type: 'button', onclick: popupDialog }, '🔔 Popup settings: place, size, colour, design…'),
    desk && h('label', null, autostart, ' Start TeamLink when I sign in to this computer'),
    desk && h('h3', null, 'Updates'),
    desk && updateRow(),
  ], { label: 'Save', run: async () => {
    await call('setConfig', { teamCode: team.value, relayUrl: relay.value, relayToken: token.value, extraPeers: extra.value, downloadDir: dl.value, popup: popup ? popup.checked : undefined, askSave: askSave ? askSave.checked : undefined });
    if (desk && autostartWas !== null && autostart.checked !== autostartWas) desk.setAutostart(autostart.checked);
  } });
}
$('settingsBtn').addEventListener('click', openSettings);
$('themeBtn').addEventListener('click', appearanceDialog);
$('banner').addEventListener('click', openSettings);

function groupDialog(conv) {
  const canManage = !conv || conv.canManage;
  const leave = conv && h('button', { class: 'ghost danger', onclick: async () => { await call('leaveGroup', { conv: conv.id }); $('modal').hidden = true; } }, 'Leave group');
  if (!canManage) { // a plain member: can look and can leave, nothing else
    return modal(conv.name || 'Group', [
      h('p', { class: 'hint' }, 'Only group admins can rename this group or add and remove members.'),
      h('label', null, `Members (${conv.members.length})`),
      h('div', { class: 'pick' }, conv.members.map((m) => h('label', null, avatar(m.id, memberName(conv, m.id)), h('span', null, (m.id === S.me.id ? 'You' : memberName(conv, m.id)) + (m.admin ? ' · admin' : ''))))),
    ], { label: 'Close', run: async () => {} }, leave);
  }
  const name = h('input', { type: 'text', value: conv ? conv.name : '', maxLength: 60, placeholder: 'e.g. Sales team' });
  const current = new Map(conv ? conv.members.map((m) => [m.id, m]) : []);
  const people = [...S.peers.values()].sort((a, b) => current.has(b.id) - current.has(a.id) || a.name.localeCompare(b.name));
  const rows = people.map((p) => {
    const inGroup = h('input', { type: 'checkbox', value: p.id, checked: current.has(p.id) });
    const admin = h('input', { type: 'checkbox', checked: !!(current.get(p.id) || {}).admin, title: 'Admins can rename the group and add or remove members' });
    inGroup.addEventListener('change', () => { if (!inGroup.checked) admin.checked = false; });
    admin.addEventListener('change', () => { if (admin.checked) inGroup.checked = true; });
    return { id: p.id, inGroup, admin, node: h('div', { class: 'grow' }, h('label', null, inGroup, avatar(p.id, p.name, dotOf(p)), h('span', null, p.name + (p.dept ? ' · ' + p.dept : ''))), h('label', { class: 'gadmin' }, admin, 'Admin')) };
  });
  const picked = () => rows.filter((r) => r.inGroup.checked).map((r) => r.id);
  const admins = () => rows.filter((r) => r.admin.checked).map((r) => r.id);
  modal(conv ? 'Group settings' : 'New group', [
    ...field('Group name', name), h('label', null, 'Members'),
    people.length ? h('div', { class: 'pick' }, rows.map((r) => r.node)) : h('p', { class: 'hint' }, 'No teammates found yet.'),
    h('p', { class: 'hint' }, 'You are an admin of this group. Only admins can rename it or add and remove members; tick "Admin" to let someone else do that too. Up to 256 members.'),
  ], { label: conv ? 'Save' : 'Create', run: async () => {
    if (!picked().length) { toast('Pick at least one member'); throw new Error('none'); }
    if (conv) await call('updateGroup', { conv: conv.id, name: name.value, members: picked(), admins: admins() });
    else { let g = await call('createGroup', { name: name.value, members: picked() }); if (admins().length) g = await call('updateGroup', { conv: g.id, admins: admins() }); S.convs.set(g.id, g); openConv(g.id); }
  } }, leave);
}
// One message to a few chosen people. Each of them gets it as a normal private message
// (they do not see who else received it), unlike a group where everyone sees everything.
function multiDialog() {
  const people = [...S.peers.values()].sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  const boxes = people.map((p) => h('label', null, h('input', { type: 'checkbox', value: p.id }), avatar(p.id, p.name, dotOf(p)),
    h('span', null, p.name + (p.dept ? ' · ' + p.dept : '') + (p.online ? '' : ' (offline)'))));
  const picked = () => boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => i.value);
  const count = h('p', { class: 'hint' }, 'Nobody selected yet.');
  const pick = h('div', { class: 'pick', onchange: () => { const n = picked().length; count.textContent = n ? `${n} selected. Each person gets a private message.` : 'Nobody selected yet.'; } }, boxes);
  const text = h('textarea', { rows: 4, maxLength: 20000, placeholder: 'Write your message' });
  const sealed = h('input', { type: 'checkbox' });
  const lockBox = h('input', { type: 'checkbox' });
  // attachments: real paths in the desktop app, local uploads in browser mode
  const files = [];
  const chips = h('div', { id: 'multiFiles' });
  const drawFiles = () => chips.replaceChildren(...files.map((f, i) => h('div', { class: 'chip' }, h('span', { title: f.name }, f.name + (f.path ? '' : ' (adding…)')),
    h('button', { type: 'button', title: 'Remove', onclick: () => { files.splice(i, 1); drawFiles(); } }, '×'))));
  const addPicked = (paths) => { for (const p of paths || []) files.push({ name: p.split(/[\\/]/).pop(), path: p }); drawFiles(); };
  const input = h('input', { type: 'file', multiple: true, hidden: true, onchange: async (e) => {
    for (const file of [...e.target.files]) {
      const item = { name: file.name };
      files.push(item); drawFiles();
      try {
        const r = await fetch(`/upload?token=${TOKEN}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
        if (!r.ok) throw new Error('Could not add ' + file.name);
        item.path = (await r.json()).path;
      } catch (err) { files.splice(files.indexOf(item), 1); toast(err.message); }
      drawFiles();
    }
    e.target.value = '';
  } });
  const attachRow = h('div', { class: 'attach-row' },
    h('button', { class: 'ghost', type: 'button', onclick: async () => { if (desk) addPicked(await desk.pickFiles()); else input.click(); } }, '📎 Attach files'),
    desk && h('button', { class: 'ghost', type: 'button', onclick: async () => addPicked(await desk.pickFolder()) }, '📁 Attach a folder'), input);
  modal('Message several people', [
    h('label', null, 'Send to'),
    people.length ? pick : h('p', { class: 'hint' }, 'No teammates found yet.'), count,
    ...field('Message', text),
    attachRow, chips,
    h('label', null, sealed, ' 🔒 Sealed: each person must click to open it, and you see when they do'),
    h('label', null, lockBox, ' 🔑 Locked: each person must also type their own lock password'),
  ], { label: 'Send', run: async () => {
    const ids = picked();
    if (!ids.length) { toast('Pick at least one person'); throw new Error('none'); }
    if (files.some((f) => !f.path)) { toast('Still adding attachments…'); throw new Error('busy'); }
    if (!text.value.trim() && !files.length) { toast('Write a message or attach a file first'); throw new Error('empty'); }
    for (const id of ids) await call('send', { conv: 'dm:' + id, text: text.value, sealed: sealed.checked, locked: lockBox.checked, paths: files.map((f) => f.path) });
    toast(`Sent to ${ids.length} ${ids.length === 1 ? 'person' : 'people'}`);
  } });
}
$('multiBtn').addEventListener('click', multiDialog);
$('newGroupBtn').addEventListener('click', () => groupDialog(null));
$('newGroupLink').addEventListener('click', () => groupDialog(null));
$('groupEditBtn').addEventListener('click', () => groupDialog(S.convs.get(S.active)));

// ---------------------------------------------------------------- updates (desktop app only)
let upd = null, updLine = null;
function updateText() {
  if (!upd) return '';
  const v = 'Version ' + upd.current;
  switch (upd.status) {
    case 'dev': return v + ' (development copy, updates are off)';
    case 'checking': return v + ' · checking for updates…';
    case 'latest': return v + ' · you have the latest version';
    case 'downloading': return `${v} · downloading ${upd.version} (${upd.percent}%)`;
    case 'ready': return `${v} · ${upd.version} is ready to install`;
    case 'available': return `${v} · ${upd.version} is available`;
    case 'error': return v + (upd.latest ? ` · ${upd.latest} is available, but automatic update failed: ` : ' · could not check for updates: ') + upd.error;
    default: return v + (upd.latest ? ` · ${upd.latest} is available` : '');
  }
}
// The notice above the search box, and the red dot on the Settings button, whenever a newer version exists.
function updateNewer() {
  if (!upd) return '';
  if (upd.status === 'ready' || upd.status === 'downloading' || upd.status === 'available') return upd.version || upd.latest;
  return upd.latest || '';
}
function renderUpdate() {
  if (updLine) updLine.textContent = updateText();
  const b = $('updateBanner'), v = updateNewer();
  b.hidden = !v;
  $('settingsBtn').classList.toggle('has-update', !!v);
  $('settingsBtn').title = v ? `Settings · update ${v} available` : 'Settings';
  if (!v) return;
  const busy = upd.status === 'downloading';
  b.classList.toggle('action', !busy);
  b.replaceChildren(h('span', { class: 'up-ico' }, busy ? '⬇' : '🎉'),
    h('span', { class: 'up-text' }, h('b', null, upd.status === 'ready' ? `Update ${v} is ready` : busy ? `Downloading update ${v}` : `Update ${v} available`),
      h('small', null, upd.status === 'ready' ? 'Click to restart and update' : busy ? `${upd.percent}% done` : upd.canSelfInstall ? `You have ${upd.current}. Click to update.` : `You have ${upd.current}. Click to download.`)),
    h('button', { class: 'up-new', type: 'button', title: 'See what changed in this update', onclick: (e) => { e.stopPropagation(); whatsNewDialog('coming'); } }, "What's new"),
    busy ? h('span', { class: 'up-bar' }, Object.assign(h('i'), { style: `width:${upd.percent}%` })) : h('span', { class: 'up-go' }, '→'));
}
function startUpdate() { if (updateNewer() && upd.status !== 'downloading') { desk.installUpdate(); if (upd.status !== 'ready') toast('Getting the update…'); } }
// "What's new": what the waiting update brings ('coming'), what the update just installed brought ('updated'),
// or the whole list ('all', from Settings).
const newerVersion = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
function whatsNewDialog(mode) {
  if (!upd) return;
  const v = updateNewer();
  const list = mode === 'coming' ? upd.notes || [] : mode === 'updated' ? (upd.history || []).filter((e) => newerVersion(e.version, upd.updatedFrom)) : upd.history || [];
  const block = (e) => h('div', { class: 'wn-ver' + (e.version === upd.current ? ' now' : '') },
    h('h4', null, 'Version ' + e.version, e.version === upd.current ? h('span', { class: 'wn-tag' }, 'you have this') : null, e.date ? h('small', null, e.date) : null),
    h('ul', null, ...e.items.map((t) => h('li', null, t))));
  const body = [list.length ? h('div', { class: 'wn-list' }, ...list.map(block))
    : h('p', { class: 'hint' }, mode === 'coming' ? 'The list of changes could not be loaded right now. You can still update.' : 'No notes for this version.')];
  if (mode === 'updated') body.unshift(h('p', { class: 'hint' }, `TeamLink was updated from ${upd.updatedFrom} to ${upd.current}. This is what changed.`));
  if (mode === 'coming') body.unshift(h('p', { class: 'hint' }, `You have ${upd.current}. Version ${v} brings:`));
  const title = mode === 'coming' ? `What's new in ${v}` : mode === 'updated' ? `Updated to ${upd.current}` : "What's new";
  if (mode === 'coming' && v && upd.status !== 'downloading') modal(title, body, { label: upd.status === 'ready' ? 'Restart and update' : 'Update now', run: async () => startUpdate() });
  else modal(title, body, { label: 'OK', run: async () => {} });
}
function announceUpdate() {
  if (!upd || !upd.updatedFrom || !S.me || !S.me.config.teamCode || !$('modal').hidden) return;
  whatsNewDialog('updated');
  upd.updatedFrom = ''; desk.seenWhatsNew();
}
function updateRow() {
  updLine = h('p', { class: 'hint' }, updateText());
  return h('div', null, updLine, h('button', { class: 'ghost', type: 'button', onclick: async () => { upd = await desk.checkUpdate(); renderUpdate(); } }, 'Check for updates'),
    ' ', h('button', { class: 'ghost', type: 'button', onclick: () => whatsNewDialog('all') }, "What's new"));
}
if (desk && desk.onOpenConv) desk.onOpenConv((conv) => openConv(conv));
if (desk && desk.onOpenSend) desk.onOpenSend(() => { if (S.me && S.me.config.teamCode) multiDialog(); });
if (desk && desk.getUpdate) {
  desk.getUpdate().then((u) => { upd = u; renderUpdate(); setTimeout(announceUpdate, 1500); });
  desk.onUpdate((u) => { upd = u; renderUpdate(); });
  $('updateBanner').addEventListener('click', startUpdate);
}

// ---------------------------------------------------------------- notifications
function updateTitle() {
  const n = [...S.convs.values()].reduce((a, c) => a + (c.unread || 0), 0);
  document.title = (n ? `(${n}) ` : '') + 'TeamLink';
  if (desk) desk.setUnread(n);
}
function notify(d) {
  if (desk) return; // the desktop app shows its own on-screen popup
  if (document.hasFocus() && d.conv === S.active) return;
  const c = S.convs.get(d.conv);
  if (!c || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const title = c.type === 'dm' ? peerName(d.from) : `${memberName(c, d.from)} in ${convName(c)}`;
  const n = new Notification(title, { body: (c.last && c.last.preview) || 'New message', tag: d.conv, silent: false });
  n.onclick = () => { if (desk) desk.focus(); else window.focus(); openConv(d.conv); };
}
if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
  document.addEventListener('click', () => Notification.requestPermission(), { once: true });
}

connect();
