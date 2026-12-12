'use strict';
/*
 * MavPad relay — store-and-forward for encrypted MavPad records.
 *
 * What it holds: records shaped {kind, id, updatedAt, deleted, iv, data, ...}
 * where iv/data are AES-256-GCM ciphertext made on the device. The key is
 * derived from the sync code, which never reaches the relay, so the relay
 * cannot read notes, chat, events or passwords. It only sees record ids,
 * kinds, timestamps and sizes.
 *
 * What it does:
 *   - records are stored one file per record (see storage below)
 *   - clients join a room (a hash of the sync code) over WebSocket
 *   - on connect they swap a digest {kind:id -> [updatedAt, deleted]};
 *     each side sends what the other lacks
 *   - live changes are stored and forwarded to the other clients in the room
 *   - relays listed in PEERS sync every room with each other, so a note
 *     written while one relay was down is copied to it when it returns
 *
 * Conflict rule (same as the app): newest updatedAt wins; on a tie a delete wins.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = +process.env.PORT || 8787;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const NAME = (process.env.RELAY_NAME || os.hostname()).slice(0, 60);
const PEERS = (process.env.PEERS || '').split(',').map(s => s.trim()).filter(Boolean);
const PEER_SECRET = process.env.PEER_SECRET || '';
const MAX_REC = 16 * 1024 * 1024;          // one record (a note with pictures)
const MAX_ROOM = 1024 * 1024 * 1024;       // 1 GB per sync code
/* Limits for a relay that is reachable from the internet (PUBLIC=yes).
   Anyone can reach it, so cap how much a stranger can make it store. */
const PUBLIC = /^(1|yes|true)$/i.test(process.env.PUBLIC || '');
const MAX_TOTAL = (+process.env.MAX_TOTAL_GB || 20) * 1024 * 1024 * 1024;   // all sync codes together
const MAX_ROOMS = +process.env.MAX_ROOMS || 500;                            // sync codes stored here
const NEW_ROOMS_PER_HOUR = +process.env.NEW_ROOMS_PER_HOUR || 20;          // new sync codes, all clients together
const BATCH = 1024 * 1024;                 // send records in ~1 MB batches

fs.mkdirSync(DATA, { recursive: true });
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- storage ----------
   One file per record: DATA/<room>/<base64url(kind:id)>~<updatedAt>~<deleted>.json
   The file name carries the metadata, so start-up and digests never read
   record contents, and a change rewrites only that record (photos stay cheap). */
const rooms = new Map(); // room -> {meta: Map(key -> {updatedAt, deleted, size, file}), bytes, clients: Set}
let totalBytes = 0;
const roomBirths = [];   // times new rooms were first written, for NEW_ROOMS_PER_HOUR
const storedRooms = () => { let n = 0; for (const R of rooms.values()) if (R.meta.size) n++; return n; };
/* May a new (empty) room store its first record? */
function roomAllowed(R) {
  if (R.meta.size) return true;
  if (storedRooms() >= MAX_ROOMS) return false;
  const now = Date.now();
  while (roomBirths.length && roomBirths[0] < now - 3600e3) roomBirths.shift();
  if (roomBirths.length >= NEW_ROOMS_PER_HOUR) return false;
  return true;
}
const validRoom = r => typeof r === 'string' && /^[a-z0-9-]{8,80}$/.test(r);
const keyOf = rec => rec.kind + ':' + rec.id;
const enc = k => Buffer.from(k).toString('base64url');
function validRec(r) {
  return r && typeof r === 'object' && typeof r.kind === 'string' && /^[a-z]{1,16}$/.test(r.kind) &&
    typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 120 &&
    typeof r.updatedAt === 'number' && isFinite(r.updatedAt);
}
/* Newest write wins; a delete wins a tie so deletions spread.
   Chat is append-only: once a message id is stored it is never replaced. */
const APPEND_ONLY = new Set(['chat']);
const kindOf = key => key.slice(0, key.indexOf(':'));
function newer(a, b, kind) {
  if (!b) return true;
  if (APPEND_ONLY.has(kind)) return false;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  return !!a.deleted && !b.deleted;
}
function room(r) {
  let R = rooms.get(r);
  if (R) return R;
  R = { meta: new Map(), bytes: 0, clients: new Set() };
  rooms.set(r, R);
  const dir = path.join(DATA, r);
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const m = /^([A-Za-z0-9_-]+)~(-?[0-9.e+]+)~([01])\.json$/.exec(f);
    if (!m) { if (f.endsWith('.tmp')) try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} continue; }
    const key = Buffer.from(m[1], 'base64url').toString();
    const meta = { updatedAt: +m[2], deleted: m[3] === '1', size: fs.statSync(path.join(dir, f)).size, file: f };
    const cur = R.meta.get(key);
    if (cur && !newer(meta, cur, kindOf(key))) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} continue; }
    if (cur) { R.bytes -= cur.size; totalBytes -= cur.size; try { fs.unlinkSync(path.join(dir, cur.file)); } catch (e) {} }
    R.meta.set(key, meta); R.bytes += meta.size; totalBytes += meta.size;
  }
  return R;
}
function readRec(r, key) {
  const m = room(r).meta.get(key);
  if (!m) return null;
  try { return JSON.parse(fs.readFileSync(path.join(DATA, r, m.file), 'utf8')); } catch (e) { return null; }
}
/* Old single-file rooms (<room>.json) from relay 1.0 are split into the new layout once. */
function migrate() {
  for (const f of fs.readdirSync(DATA)) {
    if (!f.endsWith('.json') || !validRoom(f.slice(0, -5))) continue;
    try { merge(f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'))); fs.renameSync(path.join(DATA, f), path.join(DATA, f + '.migrated')); }
    catch (e) { log('migrate failed', f, e.message); }
  }
}

/* Merge incoming records; return the ones that changed this relay. */
function merge(r, recs) {
  const R = room(r), applied = [];
  for (const rec of Array.isArray(recs) ? recs : []) {
    if (!validRec(rec)) continue;
    const body = JSON.stringify(rec), sz = body.length;
    if (sz > MAX_REC) continue;
    const k = keyOf(rec), cur = R.meta.get(k);
    if (!newer(rec, cur, rec.kind)) continue;
    const delta = sz - (cur ? cur.size : 0);
    if (R.bytes + delta > MAX_ROOM) { log('room full', r); continue; }
    if (delta > 0 && totalBytes + delta > MAX_TOTAL) { log('relay full (MAX_TOTAL_GB)'); continue; }
    const fresh = !R.meta.size;
    if (fresh && !roomAllowed(R)) { log('new room refused (MAX_ROOMS / NEW_ROOMS_PER_HOUR)'); break; }
    const file = enc(k) + '~' + rec.updatedAt + '~' + (rec.deleted ? 1 : 0) + '.json';
    const dir = path.join(DATA, r);
    try {
      if (fresh) { fs.mkdirSync(dir, { recursive: true }); roomBirths.push(Date.now()); }
      fs.writeFileSync(path.join(dir, file + '.tmp'), body);
      fs.renameSync(path.join(dir, file + '.tmp'), path.join(dir, file));
      if (cur && cur.file !== file) fs.unlinkSync(path.join(dir, cur.file));
    } catch (e) { log('write failed', r, e.message); continue; }
    R.meta.set(k, { updatedAt: rec.updatedAt, deleted: !!rec.deleted, size: sz, file }); R.bytes += delta; totalBytes += delta;
    applied.push(rec);
  }
  return applied;
}
function digest(r) {
  const out = {};
  for (const [k, m] of room(r).meta) out[k] = [m.updatedAt, m.deleted ? 1 : 0];
  return out;
}
/* Keys where `have` (the other side) is behind us, and keys where it is ahead. */
function diff(r, have) {
  const R = room(r), mine = [], want = [];
  have = have && typeof have === 'object' ? have : {};
  for (const [k, m] of R.meta) {
    const h = have[k];
    if (!h || newer(m, { updatedAt: h[0], deleted: !!h[1] }, kindOf(k))) mine.push(k);
  }
  for (const k of Object.keys(have)) {
    const h = have[k], cur = R.meta.get(k);
    if (Array.isArray(h) && (!cur || newer({ updatedAt: h[0], deleted: !!h[1] }, cur, kindOf(k)))) want.push(k);
  }
  return { mine, want };
}
/* Send stored records for keys, reading a few files at a time. */
function sendStored(ws, r, keys, wrap) {
  let batch = [], sz = 0;
  for (const k of keys) {
    const rec = readRec(r, k); if (!rec) continue;
    const s = JSON.stringify(rec).length;
    if (batch.length && sz + s > BATCH) { send(ws, wrap(batch)); batch = []; sz = 0; }
    batch.push(rec); sz += s;
  }
  if (batch.length) send(ws, wrap(batch));
}
function batches(recs) {
  const out = []; let cur = [], sz = 0;
  for (const rec of recs) {
    const s = JSON.stringify(rec).length;
    if (cur.length && sz + s > BATCH) { out.push(cur); cur = []; sz = 0; }
    cur.push(rec); sz += s;
  }
  if (cur.length) out.push(cur);
  return out;
}

/* ---------- sockets ---------- */
const send = (ws, m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
const relayLinks = new Set(); // sockets to/from other relays

function toClients(r, recs, except) {
  if (!recs.length) return;
  for (const c of room(r).clients) if (c !== except) for (const b of batches(recs)) send(c, { t: 'recs', recs: b });
}
function toRelays(r, recs, except) {
  if (!recs.length) return;
  for (const p of relayLinks) if (p !== except) for (const b of batches(recs)) send(p, { t: 'rrecs', room: r, recs: b });
}

function onClientMsg(ws, m) {
  if (m.t === 'join') {
    if (!validRoom(m.room)) return send(ws, { t: 'error', error: 'bad room' });
    if (ws.room) room(ws.room).clients.delete(ws);
    ws.room = m.room; room(m.room).clients.add(ws);
    send(ws, { t: 'joined', relay: NAME });
    return;
  }
  if (m.t === 'ping') return send(ws, { t: 'pong' });
  if (!ws.room) return;
  const r = ws.room;
  if (m.t === 'have') {
    const { mine, want } = diff(r, m.have);
    sendStored(ws, r, mine, b => ({ t: 'recs', recs: b }));
    if (want.length) send(ws, { t: 'want', keys: want });
    send(ws, { t: 'synced', req: m.req });
  } else if (m.t === 'recs') {
    const applied = merge(r, m.recs);
    toClients(r, applied, ws);
    toRelays(r, applied, null);
  } else if (m.t === 'want') {
    sendStored(ws, r, (m.keys || []).map(String), b => ({ t: 'recs', recs: b }));
  }
}

function startRelayLink(ws) {
  ws.isRelay = true;
  relayLinks.add(ws);
  const all = {};
  for (const r of rooms.keys()) all[r] = digest(r);
  send(ws, { t: 'rhave', rooms: all });
}
function onRelayMsg(ws, m) {
  if (m.t === 'rhave') {
    const theirs = m.rooms && typeof m.rooms === 'object' ? m.rooms : {};
    const names = new Set([...rooms.keys(), ...Object.keys(theirs).filter(validRoom)]);
    for (const r of names) {
      const { mine, want } = diff(r, theirs[r] || {});
      sendStored(ws, r, mine, b => ({ t: 'rrecs', room: r, recs: b }));
      if (want.length) send(ws, { t: 'rwant', room: r, keys: want });
    }
  } else if (m.t === 'rrecs' && validRoom(m.room)) {
    const applied = merge(m.room, m.recs);
    toClients(m.room, applied, null);
    toRelays(m.room, applied, ws);
  } else if (m.t === 'rwant' && validRoom(m.room)) {
    sendStored(ws, m.room, (m.keys || []).map(String), b => ({ t: 'rrecs', room: m.room, recs: b }));
  }
}

function wire(ws, outbound) {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', buf => {
    ws.alive = true;
    let m; try { m = JSON.parse(buf); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'rhello') {
      /* A relay link sees every sync code's records, so on a public relay it
         needs PEER_SECRET, and never comes in through Tailscale Funnel. */
      if (PUBLIC && !PEER_SECRET) return ws.close(4003, 'relay links need PEER_SECRET on a public relay');
      if (!outbound && ws.viaFunnel) return ws.close(4003, 'relay links use the tailnet, not Funnel');
      if (PEER_SECRET && m.secret !== PEER_SECRET) return ws.close(4003, 'bad secret');
      if (!ws.isRelay) { startRelayLink(ws); if (!outbound) send(ws, { t: 'rhello', name: NAME, secret: PEER_SECRET }); }
      return;
    }
    if (ws.isRelay) onRelayMsg(ws, m); else onClientMsg(ws, m);
  });
  ws.on('close', () => {
    relayLinks.delete(ws);
    if (ws.room) { const R = rooms.get(ws.room); if (R) { R.clients.delete(ws); if (!R.clients.size && !R.meta.size) rooms.delete(ws.room); } }
  });
  ws.on('error', () => {});
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
  let clients = 0; for (const R of rooms.values()) clients += R.clients.size;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ app: 'mavpad-relay', name: NAME, rooms: storedRooms(), clients, peers: relayLinks.size, public: PUBLIC, encrypted: 'ciphertext only' }));
});
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 * 1024 });
wss.on('connection', (ws, req) => { ws.viaFunnel = !!req.headers['tailscale-funnel-request']; wire(ws, false); });

/* outbound links to the other relay(s); retry forever */
function dialPeer(url) {
  const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 });
  let up = false;
  ws.on('open', () => { up = true; log('peer relay up', url); wire(ws, true); send(ws, { t: 'rhello', name: NAME, secret: PEER_SECRET }); startRelayLink(ws); });
  ws.on('close', () => { if (up) log('peer relay down', url); setTimeout(() => dialPeer(url), 5000); });
  ws.on('error', () => {});
}

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} }
}, 25000);

migrate();
for (const f of fs.readdirSync(DATA, { withFileTypes: true })) if (f.isDirectory() && validRoom(f.name)) room(f.name);
server.listen(PORT, () => {
  log(`MavPad relay "${NAME}" on :${PORT}, data in ${DATA}, ${rooms.size} room(s)${PUBLIC ? ', public' : ''}`);
  if (PUBLIC && !PEER_SECRET) log('PUBLIC=yes without PEER_SECRET: links to other relays are refused');
  PEERS.forEach(dialPeer);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
