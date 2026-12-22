'use strict';
// Local persistence: one SQLite file per install (built-in node:sqlite, no native addons).
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

class Store {
  constructor(dataDir) {
    this.db = new DatabaseSync(path.join(dataDir, 'teamlink.db'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS peers(
        id TEXT PRIMARY KEY, pub TEXT NOT NULL, name TEXT, dept TEXT, host TEXT, last_seen INTEGER);
      CREATE TABLE IF NOT EXISTS convs(
        id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, members TEXT, version INTEGER DEFAULT 0,
        left_group INTEGER DEFAULT 0, updated INTEGER);
      CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY, conv TEXT NOT NULL, sender TEXT NOT NULL, ts INTEGER NOT NULL,
        body TEXT, files TEXT, sealed INTEGER DEFAULT 0, opened INTEGER DEFAULT 0, auto INTEGER DEFAULT 0,
        unread INTEGER DEFAULT 0, recipients TEXT, delivered TEXT, read_at INTEGER);
      CREATE INDEX IF NOT EXISTS messages_conv ON messages(conv, ts);
      CREATE TABLE IF NOT EXISTS files(
        fid TEXT PRIMARY KEY, msg TEXT, owner TEXT, name TEXT, size INTEGER, mime TEXT,
        path TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS outbox(
        id TEXT NOT NULL, peer TEXT NOT NULL, frame TEXT NOT NULL, created INTEGER NOT NULL,
        PRIMARY KEY(id, peer));
    `);
    // added in 1.0.8: who has seen each message
    try { this.db.exec('ALTER TABLE messages ADD COLUMN read_by TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE peers ADD COLUMN avatar TEXT'); } catch {} // 1.3.0: profile pictures
    try { this.db.exec('ALTER TABLE peers ADD COLUMN addr TEXT'); } catch {} // 1.18.2: last address on the office network
    // added in 1.1.0: quoted replies and locked messages
    try { this.db.exec('ALTER TABLE messages ADD COLUMN quote TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE messages ADD COLUMN fwd INTEGER DEFAULT 0'); } catch {} // 1.2.0: forwarded
    // 1.6.0: sub-chats (named topics inside a conversation)
    try { this.db.exec('ALTER TABLE messages ADD COLUMN sub TEXT'); } catch {}
    try { this.db.exec('ALTER TABLE messages ADD COLUMN mentions TEXT'); } catch {} // 1.10.0: @mentions in groups
    // 1.11.0: delete for everyone. "tombs" remembers a delete that arrives before its message.
    try { this.db.exec('ALTER TABLE messages ADD COLUMN deleted INTEGER DEFAULT 0'); } catch {}
    try { this.db.exec('ALTER TABLE messages ADD COLUMN reactions TEXT'); } catch {} // 1.12.0: {userId: [emoji, time]}
    // 1.13.0: pinned = +time when pinned, -time when unpinned (shared with the chat); starred is personal
    try { this.db.exec('ALTER TABLE messages ADD COLUMN pinned INTEGER DEFAULT 0'); } catch {}
    try { this.db.exec('ALTER TABLE messages ADD COLUMN starred INTEGER DEFAULT 0'); } catch {}
    try { this.db.exec('ALTER TABLE messages ADD COLUMN edited INTEGER DEFAULT 0'); } catch {} // 1.13.0: time of the last edit
    this.db.exec('CREATE TABLE IF NOT EXISTS tombs(id TEXT NOT NULL, sender TEXT NOT NULL, ts INTEGER, PRIMARY KEY(id, sender))');
    this.db.exec('CREATE TABLE IF NOT EXISTS subs(conv TEXT NOT NULL, id TEXT NOT NULL, name TEXT, created INTEGER, PRIMARY KEY(conv, id))');
    try { this.db.exec('ALTER TABLE messages ADD COLUMN locked INTEGER DEFAULT 0'); } catch {}
    this._stmts = new Map();
  }

  q(sql) {
    let s = this._stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this._stmts.set(sql, s); }
    return s;
  }
  run(sql, ...a) { return this.q(sql).run(...a); }
  get(sql, ...a) { return this.q(sql).get(...a); }
  all(sql, ...a) { return this.q(sql).all(...a); }

  // ---- peers
  upsertPeer(p) {
    this.run(`INSERT INTO peers(id,pub,name,dept,host,last_seen,addr) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=COALESCE(excluded.name,name), dept=COALESCE(excluded.dept,dept),
      host=COALESCE(excluded.host,host), last_seen=COALESCE(excluded.last_seen,last_seen), addr=COALESCE(excluded.addr,addr)`,
      p.id, p.pub, p.name ?? null, p.dept ?? null, p.host ?? null, p.lastSeen ?? null, p.addr ?? null);
  }
  peers() { return this.all('SELECT * FROM peers'); }
  deletePeer(id) { this.run('DELETE FROM peers WHERE id=?', id); this.run('DELETE FROM outbox WHERE peer=?', id); }
  setPeerAvatar(id, hash) { this.run('UPDATE peers SET avatar=? WHERE id=?', hash || null, id); }

  // ---- conversations
  conv(id) {
    const c = this.get('SELECT * FROM convs WHERE id=?', id);
    if (c) c.members = c.members ? JSON.parse(c.members) : [];
    return c;
  }
  convs() {
    return this.all('SELECT * FROM convs').map((c) => ({ ...c, members: c.members ? JSON.parse(c.members) : [] }));
  }
  saveConv(c) {
    this.run(`INSERT INTO convs(id,type,name,members,version,left_group,updated) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, members=excluded.members, version=excluded.version,
      left_group=excluded.left_group, updated=excluded.updated`,
      c.id, c.type, c.name ?? null, JSON.stringify(c.members || []), c.version || 0, c.left_group ? 1 : 0,
      c.updated || Date.now());
  }
  touchConv(id, ts) { this.run('UPDATE convs SET updated=? WHERE id=?', ts, id); }
  deleteConv(id) {
    this.run('DELETE FROM subs WHERE conv=?', id);
    this.run('DELETE FROM files WHERE msg IN (SELECT id FROM messages WHERE conv=?)', id);
    this.run('DELETE FROM messages WHERE conv=?', id);
    this.run('DELETE FROM convs WHERE id=?', id);
  }

  // ---- messages
  static row(m) {
    if (!m) return m;
    for (const k of ['files', 'recipients', 'delivered', 'read_by']) m[k] = m[k] ? JSON.parse(m[k]) : [];
    m.reactions = m.reactions ? JSON.parse(m.reactions) : {};
    m.quote = m.quote ? JSON.parse(m.quote) : null;
    m.mentions = m.mentions ? JSON.parse(m.mentions) : [];
    return m;
  }
  addMessage(m) {
    const r = this.run(`INSERT OR IGNORE INTO messages(id,conv,sender,ts,body,files,sealed,opened,auto,unread,recipients,delivered)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      m.id, m.conv, m.sender, m.ts, m.body || '', JSON.stringify(m.files || []), m.sealed ? 1 : 0, m.opened ? 1 : 0,
      m.auto ? 1 : 0, m.unread ? 1 : 0, JSON.stringify(m.recipients || []), JSON.stringify(m.delivered || []));
    const tagged = m.mentions && m.mentions.length ? JSON.stringify(m.mentions) : null;
    if (r.changes && (m.quote || m.locked || m.fwd || m.sub || tagged)) this.run('UPDATE messages SET quote=?, locked=?, fwd=?, sub=?, mentions=? WHERE id=?', m.quote ? JSON.stringify(m.quote) : null, m.locked ? 1 : 0, m.fwd ? 1 : 0, m.sub || null, tagged, m.id);
    return r.changes > 0;
  }
  message(id) { return Store.row(this.get('SELECT * FROM messages WHERE id=?', id)); }
  // sub: undefined = everything, '' = the main chat only, otherwise one sub-chat
  // beforeId: load the page that comes just before that message (older history, for scrolling up).
  // Paging is by (time, row), not time alone, so messages that share a millisecond are never skipped or repeated.
  messages(conv, before, limit, sub, beforeId) {
    const filter = sub === undefined ? '' : sub ? ' AND sub=?' : ' AND sub IS NULL';
    const args = sub ? [conv, sub] : [conv];
    const edge = beforeId ? this.get('SELECT ts, rowid r FROM messages WHERE id=?', beforeId) : null;
    if (edge) return this.all(`SELECT * FROM messages WHERE conv=?${filter} AND (ts<? OR (ts=? AND rowid<?)) ORDER BY ts DESC, rowid DESC LIMIT ?`,
      ...args, edge.ts, edge.ts, edge.r, limit || 60).map(Store.row).reverse();
    return this.all(`SELECT * FROM messages WHERE conv=?${filter} AND ts<? ORDER BY ts DESC, rowid DESC LIMIT ?`,
      ...args, before || Number.MAX_SAFE_INTEGER, limit || 60).map(Store.row).reverse();
  }
  subs(conv) {
    return this.all('SELECT id, name, (SELECT COUNT(*) FROM messages m WHERE m.conv=s.conv AND m.sub=s.id AND m.unread=1) unread FROM subs s WHERE conv=? ORDER BY created', conv);
  }
  addSub(conv, id, name) { return this.run('INSERT OR IGNORE INTO subs(conv,id,name,created) VALUES(?,?,?,?)', conv, id, name, Date.now()).changes > 0; }
  removeSub(conv, id) {
    this.run('UPDATE messages SET sub=NULL WHERE conv=? AND sub=?', conv, id);
    this.run('DELETE FROM subs WHERE conv=? AND id=?', conv, id);
  }
  // "Delete for everyone": the row stays as an empty marker so the chat shows that something was removed.
  tombstone(id) {
    this.run('DELETE FROM files WHERE msg=?', id);
    this.run("UPDATE messages SET body='', quote=NULL, mentions=NULL, reactions=NULL, pinned=0, starred=0, sealed=0, locked=0, fwd=0, unread=0, deleted=1 WHERE id=?", id);
  }
  pins(conv) { return this.all('SELECT * FROM messages WHERE conv=? AND pinned>0 AND deleted=0 ORDER BY pinned DESC LIMIT 3', conv).map(Store.row); }
  starred() { return this.all('SELECT * FROM messages WHERE starred>0 AND deleted=0 ORDER BY starred DESC LIMIT 200').map(Store.row); }
  // "Delete for me": gone from this computer only.
  removeMessage(id) { this.run('DELETE FROM files WHERE msg=?', id); this.run('DELETE FROM messages WHERE id=?', id); }
  addTomb(id, sender) { this.run('INSERT OR IGNORE INTO tombs(id, sender, ts) VALUES(?,?,?)', id, sender, Date.now()); }
  hasTomb(id, sender) { return !!this.get('SELECT 1 x FROM tombs WHERE id=? AND sender=?', id, sender); }
  // unread messages in this chat that tag me (or @all)
  unreadMentions(conv, me) { return this.get(`SELECT COUNT(*) n FROM messages WHERE conv=? AND unread=1 AND (mentions LIKE ? OR mentions LIKE '%"all"%')`, conv, `%"${me}"%`).n; }
  unreadMain(conv) { return this.get('SELECT COUNT(*) n FROM messages WHERE conv=? AND unread=1 AND sub IS NULL', conv).n; }
  lastMessage(conv) {
    return Store.row(this.get('SELECT * FROM messages WHERE conv=? ORDER BY ts DESC, rowid DESC LIMIT 1', conv));
  }
  unread(conv) { return this.get('SELECT COUNT(*) n FROM messages WHERE conv=? AND unread=1', conv).n; }
  unreadMessages(conv, sub) {
    return sub ? this.all('SELECT id, sender, sealed, opened FROM messages WHERE conv=? AND unread=1 AND sub=?', conv, sub)
      : this.all('SELECT id, sender, sealed, opened FROM messages WHERE conv=? AND unread=1 AND sub IS NULL', conv);
  }
  markRead(conv, sub) {
    return sub ? this.run('UPDATE messages SET unread=0 WHERE conv=? AND unread=1 AND sub=?', conv, sub).changes
      : this.run('UPDATE messages SET unread=0 WHERE conv=? AND unread=1 AND sub IS NULL', conv).changes;
  }
  // a consistent copy of the whole database, for backups
  snapshot(file) { this.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`); }
  markDelivered(id, peer) {
    const m = this.message(id);
    if (!m || m.delivered.includes(peer)) return null;
    m.delivered.push(peer);
    this.run('UPDATE messages SET delivered=? WHERE id=?', JSON.stringify(m.delivered), id);
    return m;
  }
  search(text, limit) {
    const like = '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    // Sealed and locked messages never appear in search results.
    return this.all(`SELECT * FROM messages WHERE (body LIKE ? ESCAPE '\\' OR id IN (SELECT msg FROM files WHERE name LIKE ? ESCAPE '\\'))
      AND sealed=0 ORDER BY ts DESC LIMIT ?`, like, like, limit || 80).map(Store.row);
  }

  // ---- files
  saveFile(f) {
    this.run(`INSERT INTO files(fid,msg,owner,name,size,mime,path,state) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(fid) DO UPDATE SET path=excluded.path, state=excluded.state`,
      f.fid, f.msg, f.owner, f.name, f.size, f.mime || '', f.path || null, f.state);
  }
  file(fid) { return this.get('SELECT * FROM files WHERE fid=?', fid); }
  filesOf(msg) { return this.all('SELECT * FROM files WHERE msg=?', msg); }

  // ---- outbox (store-and-forward for peers that are offline right now)
  queue(id, peer, frame) {
    this.run('INSERT OR REPLACE INTO outbox(id,peer,frame,created) VALUES(?,?,?,?)', id, peer, JSON.stringify(frame), Date.now());
  }
  dequeue(id, peer) { this.run('DELETE FROM outbox WHERE id=? AND peer=?', id, peer); }
  pendingFor(peer) {
    return this.all('SELECT * FROM outbox WHERE peer=? ORDER BY created LIMIT 200', peer)
      .map((r) => ({ ...r, frame: JSON.parse(r.frame) }));
  }
  expireOutbox(olderThan) { this.run('DELETE FROM outbox WHERE created<?', olderThan); }

  close() { this._stmts.clear(); this.db.close(); }
}

module.exports = { Store };
