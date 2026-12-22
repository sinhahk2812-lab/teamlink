'use strict';
// The messenger engine: presence, conversations, reliable delivery, groups, files.
// It has no UI and no Electron dependency, so it can also run headless (see cli.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const nodeCrypto = require('crypto');
const zlib = require('zlib');
const C = require('./crypto');
const { Store } = require('./store');
const { Lan } = require('./lan');
const { RelayClient } = require('./relay-client');
const { McpLink } = require('./mcp');

const HELLO_EVERY = 20000;
const LAN_STALE = 70000;
const CHUNK = 60 * 1024;
const GROUP_MAX = 256;
const REVEAL_MS = 60 * 1000; // how long an opened sealed message stays readable
const AUTO_IMAGE_MAX = 10 * 1024 * 1024;
const OUTBOX_TTL = 7 * 24 * 3600 * 1000;
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };

const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

// Turn a sender-supplied file name into a safe relative path (no traversal, no odd characters).
function safeRelPath(name) {
  const parts = String(name || '').split(/[\\/]+/)
    .map((p) => p.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+$/, '').replace(/[. ]+$/, '').slice(0, 120))
    .filter(Boolean);
  return parts.length ? parts.slice(-12) : ['file'];
}

// Make sure a folder exists. A folder that is already there is left alone: asking Windows to "create" a drive
// root such as D:\\ fails with EPERM even though saving into it is fine.
function ensureDir(dir) {
  if (fs.existsSync(dir)) return;
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { throw new Error(`Cannot use the folder ${dir}. Choose another place to save.`); }
}

function uniquePath(dir, rel) {
  const target = path.join(dir, ...rel);
  if (!fs.existsSync(target)) return target;
  // De-duplicate on the top-level entry so a re-downloaded folder stays together.
  const ext = rel.length === 1 ? path.extname(rel[0]) : '';
  const base = rel.length === 1 ? rel[0].slice(0, rel[0].length - ext.length) : rel[0];
  for (let i = 2; ; i++) {
    const cand = path.join(dir, `${base} (${i})${ext}`, ...rel.slice(1));
    if (!fs.existsSync(cand)) return cand;
  }
}

class Messenger extends EventEmitter {
  constructor(dataDir, overrides = {}) {
    super();
    this.dataDir = dataDir;
    fs.mkdirSync(path.join(dataDir, 'files'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'outgoing'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'avatars'), { recursive: true });
    this.cfgPath = path.join(dataDir, 'config.json');
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(this.cfgPath, 'utf8')); } catch {}
    this.cfg = {
      name: os.userInfo().username, dept: '', status: 'online', absenceMsg: '',
      teamCode: '', relayUrl: '', relayToken: '', extraPeers: [], popup: true, askSave: true,
      udpPort: 24250, tcpPort: 0, downloadDir: path.join(os.homedir(), 'Downloads', 'TeamLink'),
      ...saved, ...overrides,
    };
    if (!this.cfg.identity) { this.cfg.identity = C.generateIdentity(); }
    this.saveCfg();
    this.me = this.cfg.identity;
    this.store = new Store(dataDir);
    this.mcp = new McpLink(this); // Claude connection
    this.peers = new Map();
    for (const p of this.store.peers()) this.peers.set(p.id, { addr: p.addr || '', id: p.id, pub: p.pub, name: p.name, dept: p.dept, host: p.host, lastSeen: p.last_seen, avatar: p.avatar || '', status: 'online', absenceMsg: '', lan: null, relay: false });
    if (!this.store.conv('all')) this.store.saveConv({ id: 'all', type: 'all', name: 'Everyone', members: [], updated: 0 });
    this.keys = new Map();
    this.flushing = new Set();
    this.downloads = new Map();   // xid -> incoming transfer
    this.autoReplied = new Set(); // peers that already got the absence auto-reply
    this.timers = [];
  }

  saveCfg() {
    fs.writeFileSync(this.cfgPath, JSON.stringify(this.cfg, null, 2), { mode: 0o600 });
  }

  ev(name, data) { this.emit('event', name, data); }

  // ------------------------------------------------------------------ lifecycle
  async start() {
    await this.startNet();
    await this.mcp.start();
    this.timers.push(setInterval(() => this.tick(), 10000));
    this.timers.push(setInterval(() => this.hello('hello'), HELLO_EVERY));
    this.timers.push(setInterval(() => this.autoBackup().catch(() => {}), 3600 * 1000));
    setTimeout(() => this.autoBackup().catch(() => {}), 60 * 1000).unref();
  }

  async startNet() {
    this.tKey = C.teamKey(this.cfg.teamCode);
    this.keys.clear();
    this.lan = new Lan({
      udpPort: this.cfg.udpPort, tcpPort: this.cfg.tcpPort, extraPeers: this.cfg.extraPeers,
      handshake: () => Buffer.from(JSON.stringify({ id: this.me.id, pub: this.me.pub })),
      checkHandshake: (buf) => {
        try {
          const h = JSON.parse(buf.toString());
          if (!C.isValidPub(h.pub) || C.idFromPub(h.pub) !== h.id || h.id === this.me.id) return null;
          this.knowPeer(h.id, h.pub);
          return h.id;
        } catch { return null; }
      },
    });
    this.lan.on('packet', (msg, rinfo) => this.onPresence(msg.toString(), 'lan', rinfo));
    // Data arriving from someone over the office network proves they are there. Without this, a long file
    // transfer on a busy network (where the small "I am here" broadcasts get lost) made the peer look offline
    // after 70 seconds, and the transfer was dropped half way.
    this.lan.on('frame', (from, buf) => { const p = this.peers.get(from); if (p && p.lan) p.lan.seen = Date.now(); this.onFrame(from, buf); });
    this.lan.on('warn', (w) => this.ev('warn', w));
    // No team code, no network: the app stays completely silent (no discovery, no listening port, no relay)
    // until the user enters the team's code. There is no shared default that an outsider could use.
    this.locked = !this.cfg.teamCode;
    if (!this.locked) await this.lan.start();

    this.relay = new RelayClient({ url: this.cfg.relayUrl, token: this.cfg.relayToken, room: C.roomId(this.tKey), id: this.me.id });
    this.relay.on('status', () => {
      if (!this.relay.connected) this.dropRelayPeers();
      this.ev('net', this.netState());
    });
    this.relay.on('joined', () => this.hello('hello', 'relay'));
    this.relay.on('pres', (data) => this.onPresence(String(data), 'relay'));
    this.relay.on('frame', (from, buf) => this.onFrame(from, buf));
    this.relay.on('left', (id) => { const p = this.peers.get(id); if (p && p.relay) { p.relay = false; this.pushPeers(); } });
    if (!this.locked) this.relay.start();
    this.hello('hello');
  }

  async stopNet() {
    this.hello('bye');
    await new Promise((r) => setTimeout(r, 80)); // let the goodbye leave before the sockets close
    this.lan.stop(); this.lan.removeAllListeners();
    this.relay.stop(); this.relay.removeAllListeners();
    for (const p of this.peers.values()) { p.lan = null; p.relay = false; }
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.mcp.stop();
    await this.stopNet();
    this.store.close();
  }

  dropRelayPeers() {
    let changed = false;
    for (const p of this.peers.values()) if (p.relay) { p.relay = false; changed = true; }
    if (changed) this.pushPeers();
  }

  // The computer woke up, or its network changed (cable to Wi-Fi, a new address): open the presence socket afresh
  // and say hello at once, instead of looking offline to everyone until something else fixes it.
  async wake() {
    if (this.locked || !this.lan) return;
    await this.lan.rebindUdp();
    this.hello('hello');
  }

  // Facts for the "Network check" window: enough to tell a firewall from a wrong team code from a wrong network.
  netCheck() {
    const st = this.netStats || { heard: 0, otherTeam: 0, lastHeard: 0, lastOther: 0 };
    const addrs = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    const peers = [...this.peers.values()];
    return { locked: !!this.locked, lan: !!(this.lan && this.lan.udpOk), udpPort: this.cfg.udpPort, tcpPort: this.lan ? this.lan.tcpPort : 0, addrs, host: os.hostname(),
      teamCheck: this.cfg.teamCode ? nodeCrypto.createHash('sha256').update('teamlink-check:' + this.cfg.teamCode.trim()).digest('hex').slice(0, 6).toUpperCase() : '',
      heard: st.heard, otherTeam: st.otherTeam, lastHeard: st.lastHeard, lastOther: st.lastOther, known: peers.length, online: peers.filter((p) => this.isOnline(p)).length,
      relay: this.locked ? 'off' : this.relay.state, upFor: Math.round(process.uptime()) };
  }

  netSignature() {
    return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address).sort().join(',');
  }

  tick() {
    const sig = this.netSignature();
    if (this._netSig !== undefined && sig !== this._netSig) this.wake().catch(() => {});
    this._netSig = sig;
    const now = Date.now();
    let changed = false;
    for (const p of this.peers.values()) {
      if (p.lan && now - p.lan.seen > LAN_STALE) { p.lan = null; changed = true; }
      if (this.isOnline(p)) this.flush(p.id);
    }
    if (changed) this.pushPeers();
    this.store.expireOutbox(now - OUTBOX_TTL);
  }

  // ------------------------------------------------------------------ presence
  hello(type, only, target) {
    const body = JSON.stringify({
      v: 1, t: type, id: this.me.id, pub: this.me.pub, name: this.cfg.name, dept: this.cfg.dept,
      host: os.hostname(), port: this.lan.tcpPort, st: this.cfg.status, am: this.cfg.absenceMsg, av: this.cfg.avatar || '', ts: Date.now(),
    });
    const pkt = JSON.stringify({ b: body, m: C.mac(this.tKey, body) });
    if (target && target.rinfo) return this.lan.sendTo(Buffer.from(pkt), target.rinfo.address, target.rinfo.port);
    if (target && target.relayTo) return this.relay.presence(pkt, target.relayTo);
    if (only !== 'relay') {
      this.lan.broadcast(Buffer.from(pkt));
      // Also straight to everyone's last known address. Broadcasts are the first thing a network drops (some Wi-Fi
      // and switches filter them, a VPN can swallow them); a direct packet still gets through, and the answer to
      // it makes both sides see each other.
      const sent = new Set();
      for (const p of this.peers.values()) {
        const [host, port] = String(p.addr || '').split(':');
        if (!host || sent.has(p.addr) || this.isBlocked(p.id)) continue;
        sent.add(p.addr);
        this.lan.sendTo(Buffer.from(pkt), host, Number(port) || this.cfg.udpPort);
      }
    }
    if (only !== 'lan') this.relay.presence(pkt);
  }

  onPresence(text, via, rinfo) {
    let p;
    const st = this.netStats || (this.netStats = { heard: 0, otherTeam: 0, lastHeard: 0, lastOther: 0 });
    try {
      const pkt = JSON.parse(text);
      if (typeof pkt.b !== 'string' || !C.macEqual(pkt.m, C.mac(this.tKey, pkt.b))) { // other team / tampered
        if (via === 'lan' && typeof pkt.b === 'string') { st.otherTeam++; st.lastOther = Date.now(); }
        return;
      }
      if (via === 'lan') { const own = (() => { try { return JSON.parse(pkt.b).id === this.me.id; } catch { return true; } })(); if (!own) { st.heard++; st.lastHeard = Date.now(); } }
      p = JSON.parse(pkt.b);
    } catch { return; }
    if (p.v !== 1 || p.id === this.me.id || !C.isValidPub(p.pub) || C.idFromPub(p.pub) !== p.id) return;
    if (this.isBlocked(p.id)) return; // a blocked person does not exist for this computer
    const peer = this.knowPeer(p.id, p.pub);
    const wasOnline = this.isOnline(peer);
    if (p.t === 'bye') {
      if (via === 'lan') peer.lan = null; else peer.relay = false;
    } else {
      peer.name = clip(p.name, 40) || 'Unknown';
      peer.dept = clip(p.dept, 40);
      peer.host = clip(p.host, 60);
      peer.status = p.st === 'away' ? 'away' : 'online';
      peer.absenceMsg = clip(p.am, 200);
      peer.lastSeen = Date.now();
      if (via === 'lan') peer.lan = { addr: rinfo.address, port: Number(p.port) | 0, seen: Date.now() };
      if (via === 'lan') peer.addr = rinfo.address + ':' + rinfo.port; // remembered, so they can be found again without a broadcast
      else peer.relay = true;
      this.store.upsertPeer(peer);
      if (p.t === 'hello') this.hello('ack', null, via === 'lan' ? { rinfo } : { relayTo: p.id });
      this.syncAvatar(peer, typeof p.av === 'string' && /^[0-9a-f]{16}$/.test(p.av) ? p.av : '');
    }
    this.pushPeers();
    if (!wasOnline && this.isOnline(peer)) this.flush(peer.id);
  }

  // ---- profile pictures. The presence packet only carries a short hash of the picture; a peer that
  // does not have that picture yet asks for it over the encrypted channel.
  static imageKind(buf) {
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
    if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    return null;
  }
  avatarPath(id) { return id === this.me.id ? path.join(this.dataDir, 'avatar.img') : path.join(this.dataDir, 'avatars', id + '.img'); }

  setAvatar(buf) {
    if (!buf) { fs.rmSync(this.avatarPath(this.me.id), { force: true }); this.cfg.avatar = ''; }
    else {
      if (buf.length > 150 * 1024 || !Messenger.imageKind(buf)) throw new Error('Use a small PNG or JPG picture');
      fs.writeFileSync(this.avatarPath(this.me.id), buf);
      this.cfg.avatar = nodeCrypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    }
    this.saveCfg();
    this.hello('hello');
    this.ev('me', this.meView());
  }

  syncAvatar(peer, hash) {
    if (!hash) {
      if (peer.avatar) { peer.avatar = ''; this.store.setPeerAvatar(peer.id, ''); fs.rmSync(this.avatarPath(peer.id), { force: true }); }
      return;
    }
    if (hash === peer.avatar && fs.existsSync(this.avatarPath(peer.id))) return;
    if (peer.avatarAsked === hash && Date.now() - peer.avatarAskedAt < 60000) return;
    peer.avatarAsked = hash; peer.avatarAskedAt = Date.now();
    this.sendJson(peer.id, { t: 'avget' });
  }

  onAvatarGet(from) {
    const file = this.avatarPath(this.me.id);
    if (!this.cfg.avatar || !fs.existsSync(file)) return;
    this.sendJson(from, { t: 'av', h: this.cfg.avatar, d: fs.readFileSync(file).toString('base64') });
  }

  onAvatar(from, f) {
    const peer = this.peers.get(from);
    if (!peer || typeof f.d !== 'string' || f.d.length > 220 * 1024) return;
    const buf = Buffer.from(f.d, 'base64');
    const hash = nodeCrypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    if (hash !== peer.avatarAsked || !Messenger.imageKind(buf)) return; // only the picture we asked for, and only a real image
    fs.writeFileSync(this.avatarPath(from), buf);
    peer.avatar = hash;
    this.store.setPeerAvatar(from, hash);
    this.pushPeers();
  }

  knowPeer(id, pub, name) {
    let p = this.peers.get(id);
    if (!p) {
      p = { id, pub, name: name || null, dept: '', host: '', status: 'online', absenceMsg: '', lan: null, relay: false, lastSeen: null };
      this.peers.set(id, p);
      this.store.upsertPeer(p);
    }
    return p;
  }

  // ---- removing and blocking people
  isBlocked(id) { return (this.cfg.blocked || []).some((b) => b.id === id); }

  // Forget someone: gone from the members list, together with the direct chat with them and anything still
  // waiting to be sent to them. If they start TeamLink again they simply appear again (block them to prevent that).
  removePeer({ id }) {
    id = String(id);
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    this.keys.delete(id);
    this.store.deletePeer(id);
    if (this.store.conv('dm:' + id)) { this.store.deleteConv('dm:' + id); this.ev('convDeleted', 'dm:' + id); }
    this.pushPeers();
  }

  // Block: removed as above, and from now on nothing from them is accepted and nothing is sent to them.
  blockPeer({ id }) {
    id = String(id);
    const p = this.peers.get(id);
    if (!/^[0-9a-f]{20}$/.test(id) || id === this.me.id) throw new Error('Unknown member');
    if (!this.isBlocked(id)) { this.cfg.blocked = [...(this.cfg.blocked || []), { id, name: (p && p.name) || 'User ' + id.slice(0, 6), at: Date.now() }]; this.saveCfg(); }
    this.removePeer({ id });
    this.ev('me', this.meView());
  }

  unblockPeer({ id }) {
    this.cfg.blocked = (this.cfg.blocked || []).filter((b) => b.id !== String(id));
    this.saveCfg();
    this.ev('me', this.meView());
    this.hello('hello'); // ask who is there, so they show up again without waiting
  }

  isOnline(p) { return !!p && (!!p.lan || (p.relay && this.relay.connected)); }

  peerView(p) {
    return { id: p.id, name: p.name || 'User ' + p.id.slice(0, 6), dept: p.dept || '', host: p.host || '',
      status: p.status, absenceMsg: p.absenceMsg, online: this.isOnline(p), via: p.lan ? 'lan' : p.relay ? 'relay' : null, lastSeen: p.lastSeen, avatar: p.avatar || '' };
  }

  pushPeers() {
    clearTimeout(this._peerTimer);
    this._peerTimer = setTimeout(() => this.ev('peers', [...this.peers.values()].map((p) => this.peerView(p))), 60);
  }

  netState() {
    return { locked: this.locked, relay: this.locked ? 'off' : this.relay.state, relayError: this.relay.error, lan: this.lan.udpOk, tcpPort: this.lan.tcpPort };
  }

  // ------------------------------------------------------------------ encrypted transport
  key(peerId) {
    let k = this.keys.get(peerId);
    if (!k) {
      const p = this.peers.get(peerId);
      if (!p) return null;
      k = C.pairKey(this.me.priv, p.pub, this.tKey);
      this.keys.set(peerId, k);
    }
    return k;
  }

  async sendRaw(peerId, plain) {
    const p = this.peers.get(peerId), key = this.key(peerId);
    if (!p || !key) return false;
    const sealed = C.seal(key, plain);
    if (p.lan) {
      if (await this.lan.send(peerId, p.lan.addr, p.lan.port, sealed)) { if (p.lan) p.lan.seen = Date.now(); return true; }
      p.lan = null; // unreachable; it will come back with its next hello
      this.pushPeers();
    }
    if (p.relay) return this.relay.sendTo(peerId, sealed);
    return false;
  }

  sendJson(peerId, obj) {
    return this.sendRaw(peerId, Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(obj))]));
  }

  // Reliable delivery: keep the frame in the outbox until the peer acknowledges it.
  deliver(peerId, frame) {
    if (this.isBlocked(peerId)) return;
    this.store.queue(frame.id, peerId, frame);
    if (this.isOnline(this.peers.get(peerId))) this.flush(peerId);
  }

  async flush(peerId) {
    this.flushAgain = this.flushAgain || new Set();
    // Something was queued while a flush is running: remember it, so it goes out right after instead of at the next tick.
    if (this.flushing.has(peerId)) { this.flushAgain.add(peerId); return; }
    this.flushing.add(peerId);
    const sent = new Set(); // frames stay queued until acknowledged; do not send one twice in the same run
    try {
      do {
        this.flushAgain.delete(peerId);
        for (const row of this.store.pendingFor(peerId)) {
          if (sent.has(row.id)) continue;
          sent.add(row.id);
          if (!(await this.sendJson(peerId, row.frame))) return;
        }
      } while (this.flushAgain.has(peerId));
    } finally {
      this.flushing.delete(peerId);
      this.flushAgain.delete(peerId);
    }
  }

  onFrame(from, sealed) {
    if (this.isBlocked(from)) return;
    const key = this.key(from);
    const plain = key && C.open(key, sealed);
    if (!plain || !plain.length) return;
    if (plain[0] === 1) return this.onChunk(from, plain);
    let f;
    try { f = JSON.parse(plain.subarray(1).toString()); } catch { return; }
    try {
      const handler = { msg: this.onMsg, ack: this.onAck, read: this.onRead, group: this.onGroup, fget: this.onFileGet, fend: this.onFileEnd, avget: this.onAvatarGet, av: this.onAvatar, sub: this.onSub, del: this.onDelete, react: this.onReact, pin: this.onPin, edit: this.onEdit, typing: this.onTyping, fcancel: this.onFileCancel, fmeta: this.onFileMeta }[f.t];
      if (handler) handler.call(this, from, f);
    } catch (e) {
      this.ev('warn', 'frame error: ' + e.message);
    }
  }

  ack(to, id) { this.sendJson(to, { t: 'ack', id }); }

  onAck(from, f) {
    this.store.dequeue(String(f.id), from);
    const m = this.store.markDelivered(String(f.id), from);
    if (m) this.ev('message', this.msgView(m));
  }

  // ------------------------------------------------------------------ messages
  recipientsOf(conv) {
    if (conv.type === 'dm') return [conv.id.slice(3)];
    if (conv.type === 'all') return [...this.peers.keys()];
    return conv.members.map((m) => m.id).filter((id) => id !== this.me.id);
  }

  ensureDm(peerId) {
    const id = 'dm:' + peerId;
    if (!this.store.conv(id)) this.store.saveConv({ id, type: 'dm', members: [], updated: Date.now() });
    return id;
  }

  async send({ conv: convId, text, sealed, locked, replyTo, paths, auto, fwd, readyFiles, sub, mentions }) {
    if (convId.startsWith('dm:')) { if (!this.peers.has(convId.slice(3))) throw new Error('Unknown member'); this.ensureDm(convId.slice(3)); }
    const conv = this.store.conv(convId);
    if (!conv) throw new Error('Unknown conversation');
    if (conv.left_group) throw new Error('You are no longer in this group');
    const body = String(text || '').slice(0, 20000);
    const files = [...(readyFiles || [])];
    for (const p of paths || []) this.collectFiles(p, files);
    if (!body.trim() && !files.length) throw new Error('Nothing to send');
    if (files.length > 2000) throw new Error('Too many files (max 2000 per message)');
    const id = C.rid(), ts = Date.now();
    const recipients = this.recipientsOf(conv);
    const subInfo = sub ? this.store.subs(convId).map(({ id: sid, name }) => ({ id: sid, name })).find((x) => x.id === String(sub)) || null : null;
    // A locked message is a sealed message that additionally needs the receiver's own password to open.
    const isLocked = !!locked && conv.type === 'dm';
    const isSealed = (!!sealed || isLocked) && conv.type === 'dm';
    let quote = null;
    const q = replyTo ? this.store.message(String(replyTo)) : null;
    // a quote comes from the same chat, or ("Reply privately") from a group message into the private chat with its author
    if (q && !q.sealed && !q.deleted && (q.conv === convId || convId === 'dm:' + q.sender)) quote = { id: q.id, sender: q.sender, text: q.body.trim().slice(0, 200) || 'Attachment' };
    // @mentions (tags): only in groups and the Everyone channel, only people who are in the chat, or 'all'
    const tags = conv.type === 'dm' ? [] : [...new Set(Array.isArray(mentions) ? mentions : [])].filter((u) => u === 'all' || recipients.includes(u)).slice(0, 50);
    this.store.addMessage({ id, conv: convId, sender: this.me.id, ts, body, sealed: isSealed, locked: isLocked, quote, fwd: !!fwd, sub: subInfo && subInfo.id, mentions: tags, opened: 1, auto, recipients });
    for (const f of files) this.store.saveFile({ ...f, msg: id, owner: this.me.id, state: 'local' });
    this.store.touchConv(convId, ts);
    const frame = { t: 'msg', id, conv: conv.type === 'dm' ? 'dm' : convId, ts, body, sealed: isSealed, locked: isLocked, quote, fwd: !!fwd, sub: subInfo || undefined, mentions: tags.length ? tags : undefined, auto: !!auto,
      files: files.map(({ fid, name, size, mime }) => ({ fid, name, size, mime })) };
    for (const r of recipients) this.deliver(r, frame);
    const view = this.msgView(this.store.message(id));
    this.ev('message', view);
    this.ev('conv', this.convView(this.store.conv(convId)));
    return view;
  }

  // Forward an existing message (text and attachments) to other conversations.
  async forward({ id, convs }) {
    const m = this.store.message(String(id));
    if (!m) throw new Error('Unknown message');
    if (m.sealed) throw new Error('Sealed and locked messages cannot be forwarded');
    const targets = [...new Set((convs || []).map(String))];
    if (!targets.length) throw new Error('Pick at least one person or group');
    const source = this.store.filesOf(m.id);
    const missing = source.filter((f) => !f.path || !['local', 'done'].includes(f.state) || !fs.existsSync(f.path));
    if (missing.length) throw new Error(`Download ${missing.length === 1 ? '"' + missing[0].name.split('/').pop() + '"' : 'the ' + missing.length + ' files'} first, then forward`);
    let sent = 0;
    for (const conv of targets) {
      // every copy gets its own file ids, so each recipient can only fetch what was sent to them
      const readyFiles = source.map((f) => ({ fid: C.rid(), name: f.name, size: fs.statSync(f.path).size, mime: f.mime || '', path: f.path }));
      await this.send({ conv, text: m.body, fwd: true, readyFiles });
      sent++;
    }
    return sent;
  }

  collectFiles(p, out, rel) {
    const st = fs.statSync(p);
    const name = rel || path.basename(p);
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p)) this.collectFiles(path.join(p, e), out, name + '/' + e);
    } else if (st.isFile()) {
      out.push({ fid: C.rid(), name, size: st.size, mime: IMAGE_MIME[path.extname(p).toLowerCase()] || '', path: p });
    }
  }

  // ---- emoji reactions: one per person per message; choosing the same emoji again removes it
  react({ id, emoji }) {
    const m = this.store.message(String(id));
    if (!m || m.deleted) throw new Error('Unknown message');
    if (m.sealed) throw new Error('Sealed messages cannot be reacted to');
    const conv = this.store.conv(m.conv);
    if (!conv || conv.left_group) throw new Error('You are no longer in this chat');
    const e = [...String(emoji || '')].slice(0, 8).join('');
    const mine = (m.reactions[this.me.id] || [])[0];
    const next = e && e !== mine ? e : ''; // same emoji again = take it back
    const ts = Date.now();
    this.setReaction(m, this.me.id, next, ts);
    for (const r of this.recipientsOf(conv)) this.deliver(r, { t: 'react', id: `react:${m.id}:${this.me.id}`, mid: m.id, emoji: next, ts }); // same frame id: only my latest choice stays queued
    return this.msgView(this.store.message(m.id));
  }

  setReaction(m, user, emoji, ts) {
    const prev = m.reactions[user];
    if (prev && prev[1] >= ts) return false; // an older change that arrived late
    m.reactions[user] = [emoji, ts]; // an empty emoji is kept as "removed at ts" so a late older frame cannot bring it back
    this.store.run('UPDATE messages SET reactions=? WHERE id=?', JSON.stringify(m.reactions), m.id);
    this.ev('message', this.msgView(this.store.message(m.id)));
    return true;
  }

  onReact(from, f) {
    this.ack(from, f.id);
    const m = this.store.message(String(f.mid || ''));
    if (!m || m.deleted || m.sealed) return;
    const conv = this.store.conv(m.conv);
    if (!this.inChat(conv, from)) return;
    const emoji = [...String(f.emoji || '')].slice(0, 8).join('');
    if (this.setReaction(m, from, emoji, Math.min(Number(f.ts) || Date.now(), Date.now())) && emoji && m.sender === this.me.id) this.ev('reacted', { conv: m.conv, id: m.id, by: from, emoji });
  }

  inChat(conv, user) {
    return !!conv && (conv.type === 'all' || (conv.type === 'dm' && conv.id === 'dm:' + user) || (conv.type === 'group' && conv.members.some((x) => x.id === user)));
  }

  // ---- pinned messages: shared with everyone in the chat, newest three are shown on top
  pin({ id, on }) {
    const m = this.store.message(String(id));
    if (!m || m.deleted) throw new Error('Unknown message');
    if (m.sealed) throw new Error('Sealed messages cannot be pinned');
    const conv = this.store.conv(m.conv);
    if (!conv || conv.left_group) throw new Error('You are no longer in this chat');
    const ts = Math.max(Date.now(), Math.abs(m.pinned || 0) + 1);
    this.applyPin(m, on ? ts : -ts);
    for (const r of this.recipientsOf(conv)) this.deliver(r, { t: 'pin', id: `pin:${m.id}`, mid: m.id, on: !!on, ts });
  }
  applyPin(m, value) {
    if (Math.abs(value) <= Math.abs(m.pinned || 0)) return; // an older change that arrived late
    this.store.run('UPDATE messages SET pinned=? WHERE id=?', value, m.id);
    this.ev('message', this.msgView(this.store.message(m.id)));
    this.ev('conv', this.convView(this.store.conv(m.conv)));
  }
  onPin(from, f) {
    this.ack(from, f.id);
    const m = this.store.message(String(f.mid || ''));
    if (!m || m.deleted || m.sealed || !this.inChat(this.store.conv(m.conv), from)) return;
    const ts = Math.min(Number(f.ts) || Date.now(), Date.now() + 60000);
    this.applyPin(m, f.on ? ts : -ts);
  }

  // ---- starred messages: a personal bookmark, never sent to anyone
  star({ id, on }) {
    const m = this.store.message(String(id));
    if (!m || m.deleted) throw new Error('Unknown message');
    this.store.run('UPDATE messages SET starred=? WHERE id=?', on ? Date.now() : 0, m.id);
    this.ev('message', this.msgView(this.store.message(m.id)));
  }
  starred() { return this.store.starred().map((m) => this.msgView(m)); }

  reactionsView(m) {
    const groups = new Map();
    for (const [user, [emoji]] of Object.entries(m.reactions || {})) {
      if (!emoji) continue;
      if (!groups.has(emoji)) groups.set(emoji, []);
      groups.get(emoji).push(user);
    }
    return [...groups].map(([emoji, users]) => ({ emoji, count: users.length, users, mine: users.includes(this.me.id) }));
  }

  // ---- editing my own message: the new text replaces the old one for everyone, marked "edited"
  editMessage({ id, text }) {
    const m = this.store.message(String(id));
    if (!m) throw new Error('Unknown message');
    if (m.sender !== this.me.id) throw new Error('You can only edit your own messages');
    if (m.deleted) throw new Error('This message was deleted');
    if (m.sealed) throw new Error('Sealed messages cannot be edited');
    const body = String(text || '').slice(0, 20000);
    if (!body.trim() && !this.store.filesOf(m.id).length) throw new Error('The message cannot be empty');
    if (body === m.body) return this.msgView(m);
    const ts = Math.max(Date.now(), (m.edited || 0) + 1);
    this.store.run('UPDATE messages SET body=?, edited=? WHERE id=?', body, ts, m.id);
    for (const r of m.recipients) this.deliver(r, { t: 'edit', id: 'edit:' + m.id, mid: m.id, body, ts }); // same frame id: only the latest edit stays queued
    const now = this.store.message(m.id);
    this.ev('message', this.msgView(now));
    this.ev('conv', this.convView(this.store.conv(m.conv)));
    return this.msgView(now);
  }

  onEdit(from, f) {
    this.ack(from, f.id);
    const m = this.store.message(String(f.mid || ''));
    const ts = Number(f.ts) || 0;
    if (!m || m.sender !== from || m.deleted || m.sealed || ts <= (m.edited || 0)) return; // only the author, only newer edits
    this.store.run('UPDATE messages SET body=?, edited=? WHERE id=?', String(f.body || '').slice(0, 20000), ts, m.id);
    this.ev('message', this.msgView(this.store.message(m.id)));
    this.ev('conv', this.convView(this.store.conv(m.conv)));
  }

  // ---- deleting messages
  // everyone = true: only for my own message; it is emptied here and on every recipient's computer.
  // everyone = false: removes the message from this computer only.
  deleteMessage({ id, everyone }) {
    const m = this.store.message(String(id));
    if (!m) throw new Error('Unknown message');
    if (!everyone) {
      this.store.removeMessage(m.id);
      this.ev('messageGone', { id: m.id, conv: m.conv });
    } else {
      if (m.sender !== this.me.id) throw new Error('You can only delete your own messages for everyone');
      if (m.deleted) return;
      const paths = this.store.filesOf(m.id).map((f) => f.path).filter((p) => p && p.startsWith(path.join(this.dataDir, 'outgoing')));
      this.store.tombstone(m.id);
      for (const p of paths) fs.rm(path.dirname(p), { recursive: true, force: true }, () => {}); // pasted/uploaded copies kept for sending
      for (const r of m.recipients) this.deliver(r, { t: 'del', id: 'del:' + m.id, mid: m.id });
      this.ev('message', this.msgView(this.store.message(m.id)));
    }
    const conv = this.store.conv(m.conv);
    if (conv) this.ev('conv', this.convView(conv));
  }

  onDelete(from, f) {
    this.ack(from, f.id);
    const mid = String(f.mid || '').slice(0, 64);
    const m = this.store.message(mid);
    if (!m) return this.store.addTomb(mid, from); // the message has not arrived yet (or was removed here): remember the delete
    if (m.sender !== from || m.deleted) return; // only the author can delete it for everyone
    if (this.revealed && this.revealed.has(mid)) this.hideSealed(mid);
    for (const file of this.store.filesOf(mid)) if (file.path && file.path.startsWith(path.join(this.dataDir, 'files'))) fs.rm(file.path, { force: true }, () => {}); // auto-fetched pictures
    this.store.tombstone(mid);
    this.ev('message', this.msgView(this.store.message(mid)));
    const conv = this.store.conv(m.conv);
    if (conv) this.ev('conv', this.convView(conv));
  }

  // Which local conversation a frame from `from` belongs to ('dm', 'all' or a group id on the wire).
  convFromWire(from, wire) {
    if (wire === 'dm') return this.ensureDm(from);
    if (wire === 'all') return 'all';
    const g = this.store.conv(String(wire));
    return g && g.type === 'group' && !g.left_group && g.members.some((m) => m.id === from) ? g.id : null;
  }

  // ---- sub-chats: named topics inside a conversation. Everyone in the conversation gets the same list.
  adoptSub(convId, sub) {
    if (!sub || typeof sub !== 'object' || !/^[0-9a-f]{12}$/.test(String(sub.id))) return null;
    if (this.store.addSub(convId, sub.id, clip(sub.name, 40) || 'Sub-chat')) this.ev('conv', this.convView(this.store.conv(convId)));
    return sub.id;
  }

  createSub({ conv: convId, name }) {
    if (String(convId).startsWith('dm:') && this.peers.has(convId.slice(3))) this.ensureDm(convId.slice(3));
    const conv = this.store.conv(String(convId));
    if (!conv || conv.left_group) throw new Error('Unknown conversation');
    const label = clip(name, 40);
    if (!label) throw new Error('Give the sub-chat a name');
    if (this.store.subs(conv.id).length >= 30) throw new Error('This chat already has 30 sub-chats');
    const sub = { id: C.rid(6), name: label };
    this.store.addSub(conv.id, sub.id, sub.name);
    const frame = { t: 'sub', id: 'sub:' + C.rid(8), conv: conv.type === 'dm' ? 'dm' : conv.id, sub };
    for (const r of this.recipientsOf(conv)) this.deliver(r, frame);
    this.ev('conv', this.convView(this.store.conv(conv.id)));
    return sub;
  }

  onSub(from, f) {
    const convId = this.convFromWire(from, f.conv);
    if (!convId) return;
    this.ack(from, f.id);
    this.adoptSub(convId, f.sub);
  }

  // Removing a sub-chat is local: its messages move back to the main chat, nothing is lost.
  deleteSub({ conv: convId, sub }) {
    this.store.removeSub(String(convId), String(sub));
    const conv = this.store.conv(String(convId));
    if (conv) this.ev('conv', this.convView(conv));
  }

  onMsg(from, f) {
    if (typeof f.id !== 'string' || f.id.length > 64) return;
    // Unknown group: do not ack, the sender retries and the group definition arrives meanwhile.
    const convId = this.convFromWire(from, f.conv);
    if (!convId) return;
    const subId = this.adoptSub(convId, f.sub);
    const tags = f.conv === 'dm' ? [] : (Array.isArray(f.mentions) ? f.mentions : []).filter((u) => u === 'all' || /^[0-9a-f]{20}$/.test(String(u))).slice(0, 50);
    const ts = Math.min(Number(f.ts) || Date.now(), Date.now());
    const sealed = !!f.sealed && f.conv === 'dm';
    const files = Array.isArray(f.files) ? f.files.slice(0, 2000) : [];
    let quote = null;
    if (f.quote && typeof f.quote === 'object' && /^[0-9a-f]{20}$/.test(String(f.quote.sender))) {
      quote = { id: String(f.quote.id || '').slice(0, 64), sender: f.quote.sender, text: String(f.quote.text || '').slice(0, 200) };
    }
    const fresh = this.store.addMessage({ id: f.id, conv: convId, sender: from, ts, body: String(f.body || '').slice(0, 20000), sealed,
      locked: sealed && !!f.locked, quote, fwd: !!f.fwd, sub: subId, mentions: tags, auto: !!f.auto, unread: 1 });
    this.ack(from, f.id);
    if (!fresh) return;
    if (this.store.hasTomb(f.id, from)) { this.store.tombstone(f.id); return this.ev('message', this.msgView(this.store.message(f.id))); } // it was deleted before it got here
    for (const x of files) {
      if (typeof x.fid !== 'string' || !/^[0-9a-f]{8,64}$/.test(x.fid) || this.store.file(x.fid)) continue;
      const mime = Object.values(IMAGE_MIME).includes(x.mime) ? x.mime : '';
      this.store.saveFile({ fid: x.fid, msg: f.id, owner: from, name: clip(x.name, 400) || 'file', size: Math.max(0, Number(x.size) || 0), mime, state: 'remote' });
    }
    this.store.touchConv(convId, Date.now());
    const m = this.store.message(f.id);
    if (!sealed) this.autoFetchImages(m);
    this.ev('message', this.msgView(m));
    this.ev('conv', this.convView(this.store.conv(convId)));
    this.ev('incoming', { conv: convId, from, id: f.id, mention: tags.includes(this.me.id) || tags.includes('all') });

    // Absence mode: answer once per person, never answer an auto-reply (ping-pong protection).
    if (f.conv === 'dm' && !f.auto && this.cfg.status === 'away' && this.cfg.absenceMsg && !this.autoReplied.has(from)) {
      this.autoReplied.add(from);
      this.send({ conv: convId, text: this.cfg.absenceMsg, auto: true }).catch(() => {});
    }
  }

  autoFetchImages(m) {
    for (const f of this.store.filesOf(m.id)) {
      if (f.state === 'remote' && f.mime && f.size <= AUTO_IMAGE_MAX) this.download(f.fid).catch(() => {});
    }
  }

  // ---- lock password (for opening locked messages). Only a salted scrypt hash is stored.
  lockHash(password, salt) { return nodeCrypto.scryptSync(String(password), Buffer.from(salt, 'hex'), 32).toString('hex'); }

  checkLockPassword(password) {
    const l = this.cfg.lock;
    if (!l) return false;
    const a = Buffer.from(this.lockHash(password, l.salt), 'hex'), b = Buffer.from(l.hash, 'hex');
    return a.length === b.length && nodeCrypto.timingSafeEqual(a, b);
  }

  setLockPassword({ current, next }) {
    if (this.cfg.lock && !this.checkLockPassword(current || '')) throw new Error('The current password is wrong');
    if (String(next || '').length < 4) throw new Error('The password must be at least 4 characters long');
    const salt = nodeCrypto.randomBytes(16).toString('hex');
    this.cfg.lock = { salt, hash: this.lockHash(next, salt) };
    this.saveCfg();
    this.ev('me', this.meView());
  }

  // Sealed and locked messages are secret by default, on both sides and every time:
  //   * the text is only handed to the screen for a short while after "Open", then it is hidden again;
  //   * a locked message asks for the lock password on every view;
  //   * the chat list, search, popups and quotes never show its text.
  // The sender is told only about the first opening.
  openSealed(id, password) {
    const m = this.store.message(id);
    if (!m || !m.sealed) return;
    const mine = m.sender === this.me.id;
    if (m.locked && (!mine || this.cfg.lock)) {
      if (!this.cfg.lock) throw new Error('Set your lock password first');
      if (!this.checkLockPassword(password || '')) throw new Error('Wrong password');
    }
    if (!mine && !m.opened) {
      this.store.run('UPDATE messages SET opened=1, read_at=? WHERE id=?', Date.now(), id);
      this.deliver(m.sender, { t: 'read', id: 'r:' + id, mid: id });
    }
    this.revealed = this.revealed || new Map();
    clearTimeout((this.revealed.get(id) || {}).timer);
    const timer = setTimeout(() => this.hideSealed(id), REVEAL_MS);
    if (timer.unref) timer.unref();
    this.revealed.set(id, { until: Date.now() + REVEAL_MS, timer });
    const fresh = this.store.message(id);
    if (!mine) this.autoFetchImages(fresh);
    this.ev('message', this.msgView(fresh));
    this.ev('conv', this.convView(this.store.conv(m.conv)));
  }

  // Hide one revealed message again (or all of them: when the user leaves the chat, or the timer runs out).
  hideSealed(id) {
    if (!this.revealed) return;
    for (const mid of id ? [id] : [...this.revealed.keys()]) {
      const r = this.revealed.get(mid);
      if (!r) continue;
      clearTimeout(r.timer);
      this.revealed.delete(mid);
      const m = this.store.message(mid);
      if (m) this.ev('message', this.msgView(m));
    }
  }

  // "Seen" notices. One frame may confirm several messages; `mid` is the older single-message form.
  onRead(from, f) {
    this.ack(from, f.id);
    const ids = Array.isArray(f.mids) ? f.mids.slice(0, 500) : [f.mid];
    for (const id of ids) {
      const m = this.store.message(String(id));
      if (!m || m.sender !== this.me.id || !m.recipients.includes(from) || m.read_by.includes(from)) continue;
      m.read_by.push(from);
      this.store.run('UPDATE messages SET read_by=?, read_at=COALESCE(read_at, ?) WHERE id=?', JSON.stringify(m.read_by), Date.now(), m.id);
      this.ev('message', this.msgView(this.store.message(m.id)));
      // IP Messenger style "opened" notice for sealed messages
      if (m.sealed) this.ev('opened', { conv: m.conv, by: from, id: m.id, locked: !!m.locked });
    }
  }

  // Called when the user is actually looking at the conversation: clears the unread count
  // and tells each sender that their messages were seen.
  markRead(convId, sub) {
    const bySender = new Map();
    for (const m of this.store.unreadMessages(convId, sub)) {
      if (m.sealed && !m.opened) continue; // a sealed message counts as seen only when it is opened
      if (!bySender.has(m.sender)) bySender.set(m.sender, []);
      bySender.get(m.sender).push(m.id);
    }
    if (!this.store.markRead(convId, sub)) return;
    for (const [sender, mids] of bySender) {
      if (this.peers.has(sender)) this.deliver(sender, { t: 'read', id: 'r:' + C.rid(8), mids });
    }
    this.ev('conv', this.convView(this.store.conv(convId)));
  }

  msgView(m) {
    const shown = this.revealed && this.revealed.get(m.id);
    const hidden = !!m.sealed && !(shown && shown.until > Date.now());
    const files = hidden ? [] : this.store.filesOf(m.id).map((f) => ({
      fid: f.fid, name: f.name, size: f.size, image: !!f.mime, state: this.fileGone(f) ? 'gone' : f.state, path: (f.state === 'local' || f.state === 'done') && !this.fileGone(f) ? f.path : null,
    }));
    return { id: m.id, conv: m.conv, sender: m.sender, mine: m.sender === this.me.id, ts: m.ts, body: hidden ? '' : m.body,
      sealed: !!m.sealed, locked: !!m.locked, fwd: !!m.fwd, deleted: !!m.deleted, edited: !!m.edited && !m.deleted, pinned: m.pinned > 0, starred: m.starred > 0, reactions: hidden || m.deleted ? [] : this.reactionsView(m), sub: m.sub || '', mentions: m.mentions, mentionsMe: m.sender !== this.me.id && (m.mentions.includes(this.me.id) || m.mentions.includes('all')), quote: hidden ? null : m.quote, hidden, opened: !!m.opened, hideAt: shown && !hidden ? shown.until : 0, auto: !!m.auto, files, recipients: m.recipients.length, delivered: m.delivered.length, seen: m.read_by.length, readAt: m.read_at };
  }

  convView(c) {
    const last = this.store.lastMessage(c.id);
    let preview = '';
    if (last) {
      if (last.deleted) preview = '🚫 Message deleted';
      else if (last.sealed) preview = last.locked ? '🔑 Locked message' : '🔒 Sealed message'; // never the text, for either side
      else preview = last.body.trim().slice(0, 80) || (this.store.filesOf(last.id).length ? 'Attachment' : '');
    }
    return { id: c.id, type: c.type, name: c.name, members: c.members.map((m) => ({ id: m.id, name: m.name, admin: !!m.admin })), left: !!c.left_group,
      canManage: c.type === 'group' && !c.left_group && this.isGroupAdmin(c, this.me.id),
      updated: c.updated, unread: this.store.unread(c.id), unreadMain: this.store.unreadMain(c.id), mentions: this.store.unreadMentions(c.id, this.me.id),
      pins: this.store.pins(c.id).map((m) => ({ id: m.id, sender: m.sender, sub: m.sub || '', preview: m.body.trim().slice(0, 90) || (this.store.filesOf(m.id).length ? 'Attachment' : '') })), subs: this.store.subs(c.id), last: last ? { sender: last.sender, ts: last.ts, preview } : null };
  }

  // ------------------------------------------------------------------ groups
  memberInfo(id) {
    if (id === this.me.id) return { id, name: this.cfg.name, pub: this.me.pub };
    const p = this.peers.get(id);
    if (!p) throw new Error('Unknown member');
    return { id, name: p.name || '', pub: p.pub };
  }

  publishGroup(conv, audience) {
    this.store.saveConv(conv);
    const frame = { t: 'group', id: `gv:${conv.id}:${conv.version}:${C.rid(4)}`, gid: conv.id, name: conv.name, members: conv.members, version: conv.version };
    for (const id of audience) if (id !== this.me.id) this.deliver(id, frame);
    const view = this.convView(this.store.conv(conv.id));
    this.ev('conv', view);
    return view;
  }

  // ---- groups. A group has admins (its creator at first). Only admins may rename it, add or remove members,
  // or change who is admin; any member may leave. A group left without an admin can be managed by any member again.
  createGroup({ name, members }) {
    const ids = [...new Set([this.me.id, ...(members || [])])];
    if (ids.length < 2) throw new Error('Pick at least one member');
    if (ids.length > GROUP_MAX) throw new Error(`A group can have at most ${GROUP_MAX} members`);
    const conv = { id: 'g:' + C.rid(8), type: 'group', name: clip(name, 60) || 'New group', members: ids.map((id) => ({ ...this.memberInfo(id), admin: id === this.me.id })), version: 1, updated: Date.now() };
    return this.publishGroup(conv, ids);
  }

  groupLocked(conv) { return conv.members.some((m) => m.admin); }
  isGroupAdmin(conv, user) { return !this.groupLocked(conv) || conv.members.some((m) => m.id === user && m.admin); }

  updateGroup({ conv: convId, name, members, admins }) {
    const conv = this.store.conv(convId);
    if (!conv || conv.type !== 'group' || conv.left_group) throw new Error('Unknown group');
    if (!this.isGroupAdmin(conv, this.me.id)) throw new Error('Only a group admin can change this group');
    const before = conv.members.map((m) => m.id);
    if (name !== undefined) conv.name = clip(name, 60) || conv.name;
    if (members) conv.members = [...new Set([this.me.id, ...members])].map((id) => conv.members.find((m) => m.id === id) || { ...this.memberInfo(id), admin: false });
    if (conv.members.length > GROUP_MAX) throw new Error(`A group can have at most ${GROUP_MAX} members`);
    if (admins) { const set = new Set([this.me.id, ...admins]); conv.members = conv.members.map((m) => ({ ...m, admin: set.has(m.id) })); } // I stay admin; step down by leaving
    conv.version += 1;
    conv.updated = Date.now();
    return this.publishGroup(conv, new Set([...before, ...conv.members.map((m) => m.id)]));
  }

  leaveGroup(convId) {
    const conv = this.store.conv(convId);
    if (!conv || conv.type !== 'group' || conv.left_group) return;
    const before = conv.members.map((m) => m.id);
    conv.members = conv.members.filter((m) => m.id !== this.me.id);
    conv.version += 1;
    conv.left_group = 1;
    this.publishGroup(conv, before);
  }

  onGroup(from, f) {
    if (typeof f.gid !== 'string' || !/^g:[0-9a-f]{16}$/.test(f.gid) || !Array.isArray(f.members) || f.members.length > 500) return;
    const members = [];
    for (const m of f.members) {
      if (!m || !C.isValidPub(m.pub) || C.idFromPub(m.pub) !== m.id) return;
      members.push({ id: m.id, name: clip(m.name, 40), pub: m.pub, admin: !!m.admin });
    }
    const existing = this.store.conv(f.gid);
    // A brand new group must include its sender. An existing one may be changed by its admins (by any member while it
    // has no admin); a plain member may only take themselves out, leaving everything else as it was.
    let allowed;
    if (!existing) allowed = members.some((m) => m.id === from);
    else if (!existing.members.some((m) => m.id === from)) allowed = false;
    else if (this.isGroupAdmin(existing, from)) allowed = true;
    else {
      const rest = existing.members.filter((m) => m.id !== from);
      allowed = clip(f.name, 60) === existing.name && members.length === rest.length && rest.every((m) => members.some((x) => x.id === m.id && !!x.admin === !!m.admin));
    }
    this.ack(from, f.id);
    if (!allowed || (existing && Number(f.version) <= existing.version)) return;
    for (const m of members) if (m.id !== this.me.id) { const p = this.knowPeer(m.id, m.pub, m.name); if (!p.name && m.name) { p.name = m.name; this.store.upsertPeer(p); } }
    const amMember = members.some((m) => m.id === this.me.id);
    if (!existing && !amMember) return;
    this.store.saveConv({ id: f.gid, type: 'group', name: clip(f.name, 60) || 'Group', members, version: Number(f.version) || 1,
      left_group: amMember ? 0 : 1, updated: existing ? existing.updated : Date.now() });
    this.ev('conv', this.convView(this.store.conv(f.gid)));
    this.pushPeers();
  }

  deleteConversation(convId) {
    const conv = this.store.conv(convId);
    if (!conv || conv.type === 'all') return;
    if (conv.type === 'group' && !conv.left_group) this.leaveGroup(convId);
    this.store.deleteConv(convId);
    this.ev('convDeleted', convId);
  }

  // ------------------------------------------------------------------ files
  // Pull model, like IP Messenger: the message only announces files, the receiver asks for the data.
  // A received file that was downloaded, and has since been deleted or moved away on this computer.
  fileGone(f) { return f.owner !== this.me.id && f.state === 'done' && !(f.path && fs.existsSync(f.path)); }

  // Look again at one message's files and tell the window about any that are gone (it then offers "Download again").
  checkFiles({ msg }) {
    const gone = this.store.filesOf(String(msg)).filter((f) => this.fileGone(f));
    for (const f of gone) this.ev('file', { fid: f.fid, msg: f.msg, state: 'gone', path: null });
    return gone.map((f) => f.fid);
  }

  async download(fid, saveAs) {
    const f = this.store.file(fid);
    if (!f || f.owner === this.me.id) throw new Error('Unknown file');
    if (f.state === 'done' && f.path && fs.existsSync(f.path)) return;
    if ([...this.downloads.values()].some((d) => d.fid === fid)) return;
    if (!this.isOnline(this.peers.get(f.owner))) throw new Error('The sender is offline right now');
    const rel = safeRelPath(f.name);
    const auto = !!f.mime && f.size <= AUTO_IMAGE_MAX;
    // saveAs: the place the user picked in the "Save as" dialog; otherwise the default download folder.
    // Downloading again something that was deleted: back to the very place it was, unless another place is given.
    const again = !saveAs && f.state === 'done' && f.path && path.isAbsolute(f.path) ? f.path : null;
    const target = again || (saveAs && path.isAbsolute(saveAs)) ? again || saveAs
      : auto ? path.join(this.dataDir, 'files', fid + path.extname(rel[rel.length - 1]).toLowerCase())
        : uniquePath(this.cfg.downloadDir, rel);
    ensureDir(path.dirname(target));
    const xid = C.rid(8);
    const d = { xid, fid, from: f.owner, target, tmp: target + '.part', size: f.size, got: 0, seq: 0, last: Date.now(), shown: 0 };
    d.out = fs.createWriteStream(d.tmp);
    d.out.on('error', (e) => this.endDownload(d, /EPERM|EACCES/.test(e.message) ? 'Windows does not allow saving in that folder. Choose another place.' : /ENOSPC/.test(e.message) ? 'The disk is full.' : e.message));
    d.watch = setInterval(() => { if (!d.paused && Date.now() - d.last > 45000) this.endDownload(d, 'The download stopped: the sender is not answering. Try again.'); }, 5000);
    this.downloads.set(xid, d);
    this.fileState(f, 'downloading', 0);
    if (!(await this.sendJson(f.owner, { t: 'fget', fid, xid }))) this.endDownload(d, 'The sender is offline right now');
  }

  // Save a copy of a file that is already on this computer (an image shown in the chat) somewhere the user chose.
  // Download every not-yet-downloaded file of one message into a folder, keeping sub-folders.
  async downloadAll(msgId, dir) {
    if (dir && !path.isAbsolute(dir)) throw new Error('Choose a folder');
    const base = dir || this.cfg.downloadDir;
    const taken = new Map(); // top-level name -> the name actually used, so one folder stays together
    let started = 0;
    for (const f of this.store.filesOf(String(msgId))) {
      if (f.owner === this.me.id || (f.state === 'done' && !this.fileGone(f))) continue;
      if (this.fileGone(f) && !dir) { await this.download(f.fid); started++; continue; } // deleted here: put it back where it was
      const rel = safeRelPath(f.name);
      if (!taken.has(rel[0])) taken.set(rel[0], path.relative(base, uniquePath(base, [rel[0]])));
      const target = rel.length === 1 ? path.join(base, taken.get(rel[0])) : path.join(base, taken.get(rel[0]), ...rel.slice(1));
      await this.download(f.fid, target);
      started++;
    }
    return started;
  }

  async saveCopy(fid, target) {
    const f = this.store.file(String(fid));
    if (!f || !f.path || !['local', 'done'].includes(f.state) || !fs.existsSync(f.path)) throw new Error('The file is not on this computer yet');
    if (!target || !path.isAbsolute(target)) throw new Error('Choose where to save the file');
    await fs.promises.copyFile(f.path, target);
    return target;
  }

  fileState(f, state, progress, error) {
    if (state !== 'downloading') this.store.saveFile({ ...f, state });
    this.ev('file', { fid: f.fid, msg: f.msg, state, progress, error, path: state === 'done' ? f.path : null });
  }

  onChunk(from, plain) {
    if (plain.length < 13) return;
    const d = this.downloads.get(plain.subarray(1, 9).toString('hex'));
    if (!d || d.from !== from) return;
    const seq = plain.readUInt32BE(9), data = plain.subarray(13);
    if (seq === d.seq - 1) return; // the piece just received, sent a second time after a network hiccup: ignore it
    if (seq !== d.seq++ || d.got + data.length > d.size) return this.endDownload(d, 'Transfer corrupted');
    d.got += data.length;
    d.last = Date.now();
    // The network can be faster than the disk (a big video onto a hard disk, or while antivirus scans it). When the
    // disk falls behind, stop reading from the sender until it has caught up, instead of piling the file up in memory.
    if (!d.out.write(data) && !d.paused && this.peers.get(from) && this.peers.get(from).lan) {
      d.paused = true;
      this.lan.pausePeer(from);
      d.out.once('drain', () => { d.paused = false; d.last = Date.now(); this.lan.resumePeer(from); });
    }
    if (d.last - d.shown > 200) {
      d.shown = d.last;
      const f = this.store.file(d.fid);
      this.ev('file', { fid: d.fid, msg: f.msg, state: 'downloading', progress: d.size ? d.got / d.size : 1 });
    }
  }

  onFileEnd(from, f) {
    const d = this.downloads.get(String(f.xid));
    if (!d || d.from !== from) return;
    if (!f.ok) return this.endDownload(d, clip(f.error, 100) || 'Transfer failed');
    if (d.got !== d.size) return this.endDownload(d, 'Transfer incomplete');
    this.endDownload(d, null);
  }

  // The sender's file is not the size announced in the message any more (it was saved again after sending):
  // take the current size, so the download gives the file as it is now instead of failing.
  onFileMeta(from, f) {
    const d = this.downloads.get(String(f.xid));
    const size = Number(f.size);
    if (!d || d.from !== from || !(size >= 0) || d.got) return;
    d.size = size;
    this.store.run('UPDATE files SET size=? WHERE fid=?', size, d.fid);
  }

  // The receiver stops a download: the partial file is removed and the sender is told to stop sending.
  cancelDownload(fid) {
    const d = [...this.downloads.values()].find((x) => x.fid === String(fid));
    if (!d) return false;
    this.sendJson(d.from, { t: 'fcancel', xid: d.xid });
    this.endDownload(d, 'Download cancelled');
    return true;
  }
  onFileCancel(from, f) {
    const xid = String(f.xid || '');
    if (!/^[0-9a-f]{16}$/.test(xid)) return;
    this.stopSending = this.stopSending || new Set();
    this.stopSending.add(xid);
    setTimeout(() => this.stopSending.delete(xid), 60000).unref(); // in case that transfer had already finished
  }

  // ---- "is typing": a hint only. Sent at most every few seconds, never queued, never stored.
  typing({ conv: convId, sub }) {
    convId = String(convId);
    let to, wire;
    if (convId.startsWith('dm:')) { to = [convId.slice(3)]; wire = 'dm'; } // a private chat needs no stored conversation yet
    else {
      const conv = this.store.conv(convId);
      if (!conv || conv.left_group || conv.type !== 'group') return; // not in the Everyone channel: that would ping the whole team
      to = this.recipientsOf(conv); wire = conv.id;
    }
    for (const r of to) if (this.isOnline(this.peers.get(r))) this.sendJson(r, { t: 'typing', conv: wire, sub: sub || undefined });
  }
  onTyping(from, f) {
    let convId;
    if (f.conv === 'dm') convId = 'dm:' + from;
    else { const conv = this.store.conv(String(f.conv)); if (!conv || conv.type !== 'group' || conv.left_group || !this.inChat(conv, from)) return; convId = conv.id; }
    this.ev('typing', { conv: convId, from, sub: typeof f.sub === 'string' ? f.sub.slice(0, 12) : '' });
  }

  endDownload(d, error) {
    if (!this.downloads.delete(d.xid)) return;
    if (d.paused) { d.paused = false; this.lan.resumePeer(d.from); }
    clearInterval(d.watch);
    const f = this.store.file(d.fid);
    d.out.end(() => {
      if (error) {
        fs.rm(d.tmp, { force: true }, () => {});
        return this.fileState(f, 'remote', 0, error);
      }
      try { fs.renameSync(d.tmp, d.target); } catch (e) { return this.fileState(f, 'remote', 0, e.message); }
      this.fileState({ ...f, path: d.target }, 'done', 1);
    });
  }

  async onFileGet(from, req) {
    const xid = String(req.xid);
    if (!/^[0-9a-f]{16}$/.test(xid)) return;
    const fail = (error) => this.sendJson(from, { t: 'fend', xid, ok: false, error });
    const f = this.store.file(String(req.fid));
    const m = f && this.store.message(f.msg);
    // Only people the message was addressed to may fetch its attachments.
    if (!f || f.owner !== this.me.id || !m || !m.recipients.includes(from)) return fail('File not available');
    let fd;
    try {
      try { fd = await fs.promises.open(f.path, 'r'); }
      catch { return fail('The sender moved or deleted this file. Ask them to send it again.'); }
      const size = (await fd.stat()).size;
      if (size !== f.size) { // saved again since it was sent: send the file as it is now
        this.store.run('UPDATE files SET size=? WHERE fid=?', size, f.fid);
        await this.sendJson(from, { t: 'fmeta', xid, size });
      }
      const head = Buffer.alloc(13);
      head[0] = 1;
      Buffer.from(xid, 'hex').copy(head, 1);
      const buf = Buffer.alloc(CHUNK);
      const peer = this.peers.get(from), route = peer && peer.lan ? { addr: peer.lan.addr, port: peer.lan.port } : null;
      const once = async (plain) => {
        if (!route) return this.sendRaw(from, plain);
        const ok = await this.lan.send(from, route.addr, route.port, C.seal(this.key(from), plain));
        const p = this.peers.get(from);
        if (ok && p && p.lan) p.lan.seen = Date.now();
        return ok;
      };
      const push = async (plain) => {
        let sent = await once(plain);
        for (let tries = 0; !sent && tries < 30; tries++) { await new Promise((r) => setTimeout(r, 1000)); sent = await once(plain); }
        return sent;
      };
      let seq = 0, pos = 0;
      while (pos < size) {
        const { bytesRead } = await fd.read(buf, 0, CHUNK, pos);
        if (!bytesRead) return fail('The file changed while it was being sent. Try the download again.');
        head.writeUInt32BE(seq++, 9);
        if (this.stopSending && this.stopSending.delete(xid)) return; // the receiver cancelled the download
        const piece = Buffer.concat([head, buf.subarray(0, bytesRead)]);
        // A transfer that started on the office network stays on it: the pieces must not wander off to the relay
        // (slow, and they could overtake each other), and one failed write must not mark the receiver as gone.
        if (!(await push(piece))) return fail('The connection to the sender was lost during the transfer. Try the download again.');
        pos += bytesRead;
      }
      // the closing note travels the same way as the pieces, so it cannot be lost or overtake them
      await push(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ t: 'fend', xid, ok: true }))]));
    } catch (e) {
      fail('Sending failed on the sender\'s computer: ' + String(e.message || e).slice(0, 80));
    } finally {
      if (fd) await fd.close().catch(() => {});
    }
  }

  // ------------------------------------------------------------------ settings & queries
  setProfile({ name, dept, status, absenceMsg }) {
    if (name !== undefined) this.cfg.name = clip(name, 40) || this.cfg.name;
    if (dept !== undefined) this.cfg.dept = clip(dept, 40);
    if (status !== undefined) { this.cfg.status = status === 'away' ? 'away' : 'online'; this.autoReplied.clear(); }
    if (absenceMsg !== undefined) this.cfg.absenceMsg = clip(absenceMsg, 200);
    this.saveCfg();
    this.hello('hello');
    this.ev('me', this.meView());
  }

  async setConfig({ teamCode, relayUrl, relayToken, extraPeers, downloadDir, popup, askSave, autoBackup, backupDir }) {
    const c = this.cfg;
    if (askSave !== undefined) c.askSave = !!askSave;
    if (autoBackup !== undefined) c.autoBackup = !!autoBackup;
    if (backupDir) c.backupDir = String(backupDir);
    if (popup !== undefined) c.popup = !!popup;
    const netBefore = JSON.stringify([c.teamCode, c.relayUrl, c.relayToken, c.extraPeers]);
    if (teamCode !== undefined) {
      const code = String(teamCode).trim().slice(0, 100);
      if (code.length < 8) throw new Error('The team code must be at least 8 characters long');
      c.teamCode = code;
    }
    if (relayUrl !== undefined) {
      const u = String(relayUrl).trim();
      if (u && !/^wss?:\/\/[^\s]+$/i.test(u)) throw new Error('Relay address must start with ws:// or wss://');
      c.relayUrl = u;
    }
    if (relayToken !== undefined) c.relayToken = String(relayToken).trim().slice(0, 200);
    if (extraPeers !== undefined) c.extraPeers = (Array.isArray(extraPeers) ? extraPeers : String(extraPeers).split(/[\s,]+/)).map((s) => String(s).trim()).filter((s) => /^[\w.-]+(:\d+)?$/.test(s)).slice(0, 200);
    if (downloadDir) c.downloadDir = String(downloadDir);
    this.saveCfg();
    if (netBefore !== JSON.stringify([c.teamCode, c.relayUrl, c.relayToken, c.extraPeers])) {
      await this.stopNet();
      await this.startNet();
      this.pushPeers();
    }
    this.ev('me', this.meView());
    this.ev('net', this.netState());
  }

  // ---- backup & restore
  // A backup is one file: identity, settings, chat history, profile photo and wallpaper, gzip-compressed and
  // encrypted (scrypt + AES-256-GCM) with a key the user chooses. Received files are not included.
  backupDir() { return this.cfg.backupDir || path.join(os.homedir(), 'Documents', 'TeamLink Backups'); }

  setBackupKey({ key }) {
    if (String(key || '').length < 4) throw new Error('The backup key must be at least 4 characters long');
    const salt = nodeCrypto.randomBytes(16);
    this.cfg.backup = { salt: salt.toString('hex'), key: nodeCrypto.scryptSync(String(key), salt, 32).toString('hex') };
    this.saveCfg();
    this.ev('me', this.meView());
    this.autoBackup(true).catch(() => {});
  }

  async createBackup(target) {
    if (!this.cfg.backup) throw new Error('Set a backup key first');
    const file = target && path.isAbsolute(target) ? target
      : path.join(this.backupDir(), `TeamLink-backup-${new Date().toISOString().slice(0, 10)}.tlbackup`);
    ensureDir(path.dirname(file));
    const snap = path.join(this.dataDir, 'backup-snapshot.db');
    fs.rmSync(snap, { force: true });
    this.store.snapshot(snap);
    const files = { 'config.json': fs.readFileSync(this.cfgPath).toString('base64'), 'teamlink.db': fs.readFileSync(snap).toString('base64') };
    fs.rmSync(snap, { force: true });
    for (const name of ['avatar.img', 'wallpaper.img']) { const p = path.join(this.dataDir, name); if (fs.existsSync(p)) files[name] = fs.readFileSync(p).toString('base64'); }
    for (const name of fs.readdirSync(path.join(this.dataDir, 'avatars'))) if (/^[0-9a-f]{20}\.img$/.test(name)) files['avatars/' + name] = fs.readFileSync(path.join(this.dataDir, 'avatars', name)).toString('base64');
    const plain = zlib.gzipSync(Buffer.from(JSON.stringify({ version: 1, made: Date.now(), name: this.cfg.name, files })));
    const nonce = nodeCrypto.randomBytes(12);
    const c = nodeCrypto.createCipheriv('aes-256-gcm', Buffer.from(this.cfg.backup.key, 'hex'), nonce);
    const body = Buffer.concat([c.update(plain), c.final()]);
    fs.writeFileSync(file + '.tmp', Buffer.concat([Buffer.from('TLBK1'), Buffer.from(this.cfg.backup.salt, 'hex'), nonce, body, c.getAuthTag()]));
    fs.renameSync(file + '.tmp', file);
    this.cfg.lastBackup = Date.now();
    this.saveCfg();
    this.ev('me', this.meView());
    return file;
  }

  // Once a day, when a backup key is set. Keeps the five newest automatic backups.
  async autoBackup(force) {
    if (!this.cfg.backup || this.cfg.autoBackup === false) return;
    if (!force && Date.now() - (this.cfg.lastBackup || 0) < 24 * 3600 * 1000) return;
    await this.createBackup();
    const dir = this.backupDir();
    const old = fs.readdirSync(dir).filter((n) => /^TeamLink-backup-\d{4}-\d\d-\d\d\.tlbackup$/.test(n)).sort().reverse().slice(5);
    for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  }

  // Checks the key and stages the backup's contents; they replace the current data at the next start.
  restoreBackup({ path: file, key }) {
    let buf;
    try { buf = fs.readFileSync(String(file)); } catch { throw new Error('Could not read that file'); }
    if (buf.length < 50 || buf.toString('latin1', 0, 5) !== 'TLBK1') throw new Error('This is not a TeamLink backup file');
    let data;
    try {
      const d = nodeCrypto.createDecipheriv('aes-256-gcm', nodeCrypto.scryptSync(String(key || ''), buf.subarray(5, 21), 32), buf.subarray(21, 33));
      d.setAuthTag(buf.subarray(buf.length - 16));
      data = JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(33, buf.length - 16)), d.final()])).toString());
    } catch { throw new Error('Wrong backup key'); }
    const stage = path.join(this.dataDir, 'restore-pending');
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(path.join(stage, 'avatars'), { recursive: true });
    for (const [name, b64] of Object.entries(data.files || {})) {
      if (!/^(config\.json|teamlink\.db|avatar\.img|wallpaper\.img|avatars\/[0-9a-f]{20}\.img)$/.test(name)) continue;
      fs.writeFileSync(path.join(stage, name), Buffer.from(String(b64), 'base64'));
    }
    if (!fs.existsSync(path.join(stage, 'config.json')) || !fs.existsSync(path.join(stage, 'teamlink.db'))) { fs.rmSync(stage, { recursive: true, force: true }); throw new Error('The backup is incomplete'); }
    fs.writeFileSync(path.join(stage, 'READY'), '1');
    return { name: data.name || '', made: data.made || 0 };
  }

  // Run before the engine starts: swaps in a staged restore. The previous data is kept next to it once.
  static applyPendingRestore(dataDir) {
    const stage = path.join(dataDir, 'restore-pending');
    if (!fs.existsSync(path.join(stage, 'READY'))) return false;
    const keep = path.join(dataDir, 'before-restore');
    fs.rmSync(keep, { recursive: true, force: true });
    fs.mkdirSync(keep, { recursive: true });
    for (const name of ['config.json', 'teamlink.db', 'avatar.img', 'wallpaper.img']) { const p = path.join(dataDir, name); if (fs.existsSync(p)) fs.renameSync(p, path.join(keep, name)); }
    for (const name of ['teamlink.db-wal', 'teamlink.db-shm']) fs.rmSync(path.join(dataDir, name), { force: true });
    fs.mkdirSync(path.join(dataDir, 'avatars'), { recursive: true });
    const copy = (rel) => fs.copyFileSync(path.join(stage, rel), path.join(dataDir, rel));
    for (const name of fs.readdirSync(stage)) if (name !== 'READY' && name !== 'avatars') copy(name);
    for (const name of fs.readdirSync(path.join(stage, 'avatars'))) copy(path.join('avatars', name));
    fs.rmSync(stage, { recursive: true, force: true });
    return true;
  }

  // ---- look and feel (per user, stored on this computer)
  appearance() {
    const a = this.cfg.appearance || {};
    const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
    return {
      mode: ['light', 'dark'].includes(a.mode) ? a.mode : 'system',
      accent: /^#[0-9a-f]{6}$/i.test(a.accent || '') ? a.accent.toLowerCase() : '#0d9488',
      font: String(a.font || '').replace(/[^\w .\-]/g, '').trim().slice(0, 60),
      msgSize: num(a.msgSize, 11, 26, 14),
      zoom: num(a.zoom, 75, 160, 100),
      wall: ['gradient', 'dots', 'image', 'paper'].includes(a.wall) ? a.wall : 'none',
      dim: num(a.dim, 0, 90, 35),
      wallVer: num(a.wallVer, 0, 1e9, 0),
      style: a.style === 'solid' ? 'solid' : 'glass',
      preset: ['midnight', 'ocean', 'sunset', 'forest', 'amoled', 'rose', 'lavender', 'sand'].includes(a.preset) ? a.preset : 'classic',
      motion: a.motion !== false,
    };
  }

  setAppearance(patch) {
    this.cfg.appearance = patch && patch.reset ? {} : { ...this.appearance(), ...(patch || {}) };
    this.cfg.appearance = this.appearance(); // normalise
    this.saveCfg();
    this.ev('me', this.meView());
  }

  // ---- how the message popup looks and behaves (desktop app)
  popupPrefs() {
    const p = this.cfg.popupPrefs || {};
    const pick = (v, list, d) => (list.includes(v) ? v : d);
    return {
      pos: pick(p.pos, ['top-left', 'top-center', 'top-right', 'middle-center', 'bottom-left', 'bottom-center', 'bottom-right'], 'top-center'),
      size: pick(p.size, ['s', 'm', 'l', 'xl'], 'm'),
      design: pick(p.design, ['glass', 'solid', 'minimal', 'neon'], 'glass'),
      color: /^#[0-9a-f]{6}$/i.test(p.color || '') ? p.color.toLowerCase() : '', // '' = follow the theme
      tone: pick(p.tone, ['auto', 'dark', 'light'], 'auto'),
      sound: p.sound !== false,
      showText: p.showText !== false,
      hideAfter: [0, 5, 10, 20, 60].includes(Number(p.hideAfter)) ? Number(p.hideAfter) : 0, // seconds; 0 = stay until clicked
    };
  }

  setPopupPrefs(patch) {
    this.cfg.popupPrefs = patch && patch.reset ? {} : { ...this.popupPrefs(), ...(patch || {}) };
    this.cfg.popupPrefs = this.popupPrefs();
    this.saveCfg();
    this.ev('me', this.meView());
  }

  setRecentEmoji(list) {
    this.cfg.recentEmoji = (Array.isArray(list) ? list : []).filter((e) => typeof e === 'string' && e.length <= 16).slice(0, 32);
    this.saveCfg();
  }

  wallpaperPath() { return path.join(this.dataDir, 'wallpaper.img'); }

  meView() {
    const c = this.cfg;
    return { blocked: (c.blocked || []).map((b) => ({ id: b.id, name: b.name })), id: this.me.id, name: c.name, dept: c.dept, status: c.status, absenceMsg: c.absenceMsg, host: os.hostname(), hasLock: !!c.lock, hasBackupKey: !!c.backup, autoBackup: c.autoBackup !== false, backupDir: this.backupDir(), lastBackup: c.lastBackup || 0, avatar: c.avatar || '',
      config: { teamCode: c.teamCode, relayUrl: c.relayUrl, relayToken: c.relayToken, extraPeers: c.extraPeers, downloadDir: c.downloadDir, udpPort: c.udpPort, popup: c.popup !== false, askSave: c.askSave !== false, appearance: this.appearance(), recentEmoji: c.recentEmoji || [], popupPrefs: this.popupPrefs() } };
  }

  getState() {
    const state = { me: this.meView(), net: this.netState(), peers: [...this.peers.values()].map((p) => this.peerView(p)),
      convs: this.store.convs().map((c) => this.convView(c)) };
    return state;
  }

  getMessages({ conv, before, limit, sub, beforeId }) {
    return this.store.messages(String(conv), before, Math.min(Number(limit) || 60, 200), sub === undefined || sub === null ? undefined : String(sub), beforeId ? String(beforeId) : undefined).map((m) => this.msgView(m));
  }

  search({ text }) {
    const q = String(text || '').trim();
    if (q.length < 2) return [];
    return this.store.search(q, 80).map((m) => this.msgView(m));
  }
}

module.exports = { Messenger, safeRelPath };
