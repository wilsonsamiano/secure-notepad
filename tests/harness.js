'use strict';
/*
 * Test harness for the MavPad sync matrix.
 *
 * Everything runs on 127.0.0.1, nothing leaves the machine:
 *   - a static server for index.html (http://localhost counts as a secure context)
 *   - MavPad relays (relay/server.js) as child processes, stopped and restarted to
 *     simulate an Umbrel going down
 *   - a PeerJS server, so the device mesh (WebRTC) works without the public one
 *   - each "device" is its own browser context (own IndexedDB + localStorage)
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const PEERJS_JS = require.resolve('peerjs/dist/peerjs.min.js');

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, { timeout = 30000, every = 250, what = 'condition' } = {}) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(every);
  }
  throw new Error('Timed out waiting for ' + what + (last instanceof Error ? ': ' + last.message : ''));
}

/* ---------- static server for the app ---------- */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
async function startStatic() {
  const port = await freePort();
  const server = http.createServer((req, res) => {
    const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const f = path.join(ROOT, u === '/' ? 'index.html' : u);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { url: `http://localhost:${port}/`, close: () => new Promise(r => server.close(r)) };
}

/* ---------- PeerJS server (device finder for the mesh) ---------- */
async function startPeerServer() {
  const { PeerServer } = require('peer');
  const port = await freePort();
  const srv = await new Promise(res => { const s = PeerServer({ port, host: '127.0.0.1', path: '/mavpad' }, () => res(s)); });
  return { port, close: () => new Promise(r => { try { srv.close(() => r()); } catch (e) { r(); } }) };
}

/* ---------- relays ---------- */
class Relay {
  constructor(name, port, dataDir, extraEnv = {}) { this.name = name; this.port = port; this.dataDir = dataDir; this.extraEnv = extraEnv; this.peers = []; this.proc = null; this.out = ''; }
  get url() { return `ws://127.0.0.1:${this.port}`; }
  async start() {
    if (this.proc) return;
    const proc = spawn(process.execPath, [path.join(ROOT, 'relay', 'server.js')], {
      env: Object.assign({}, process.env, { PORT: String(this.port), RELAY_NAME: this.name, DATA_DIR: this.dataDir, PEERS: this.peers.join(','), PEER_SECRET: 'test-secret' }, this.extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    proc.stdout.on('data', d => { this.out += d; });
    proc.stderr.on('data', d => { this.out += d; });
    proc.on('exit', () => { if (this.proc === proc) this.proc = null; });
    await until(() => new Promise(r => http.get(`http://127.0.0.1:${this.port}/`, res => { res.resume(); r(res.statusCode === 200); }).on('error', () => r(false))), { what: 'relay ' + this.name + ' to listen\n' + this.out });
  }
  async stop() {
    const p = this.proc; if (!p) return;
    this.proc = null;
    await new Promise(r => { p.once('exit', r); p.kill('SIGKILL'); });
  }
  async status() {
    return new Promise((res, rej) => http.get(`http://127.0.0.1:${this.port}/`, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res(JSON.parse(b))); }).on('error', rej));
  }
  /* Ask the relay for its digest of a room, like a device would: {'kind:id': [updatedAt, deleted]} */
  async digest(room) {
    return new Promise((res, rej) => {
      const ws = new WebSocket(this.url); const have = {}; const t = setTimeout(() => { ws.terminate(); rej(new Error('digest timeout')); }, 10000);
      ws.on('open', () => { ws.send(JSON.stringify({ t: 'join', room })); ws.send(JSON.stringify({ t: 'have', have: {}, req: 1 })); });
      ws.on('message', b => {
        const m = JSON.parse(b);
        if (m.t === 'recs') for (const r of m.recs) have[r.kind + ':' + r.id] = [r.updatedAt, r.deleted ? 1 : 0];
        if (m.t === 'synced') { clearTimeout(t); ws.close(); res(have); }
      });
      ws.on('error', e => { clearTimeout(t); rej(e); });
    });
  }
}
async function startRelays(n, tmp, extraEnv) {
  const relays = [];
  for (let i = 0; i < n; i++) relays.push(new Relay('relay-' + (i + 1), await freePort(), path.join(tmp, 'relay-' + (i + 1)), extraEnv));
  for (const r of relays) r.peers = relays.filter(x => x !== r).map(x => x.url);
  for (const r of relays) await r.start();
  return relays;
}

/* ---------- sync code helpers (same derivation as the app) ---------- */
function newCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return [...crypto.randomBytes(20)].map(b => A[b % A.length]).join('');
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const relayRoom = code => 'mvr-' + sha('mavpad-relay-room-v1:' + code).slice(0, 32);

/* ---------- devices ---------- */
class Device {
  constructor(ctx, page, name) { this.ctx = ctx; this.page = page; this.name = name; this.logs = []; }
  ev(fn, arg) { return this.page.evaluate(fn, arg); }
  async waitFor(fn, arg, timeout = 30000) { await this.page.waitForFunction(fn, arg, { timeout, polling: 200 }); }

  async addRelay(url, name) {
    await this.ev(async ([url, name]) => { document.querySelector('#relay-url').value = url; document.querySelector('#relay-name').value = name; await addRelay(); }, [url, name]);
  }
  async addNote(title, text) {
    return this.ev(async ([title, text]) => {
      await newNote('general');
      document.querySelector('#note-title').value = title;
      document.querySelector('#editor').innerHTML = '<p>' + text + '</p>';
      await saveCurrentNote();
      return curNoteId;
    }, [title, text]);
  }
  async editNote(id, text) {
    await this.ev(async ([id, text]) => { openNote(id); document.querySelector('#editor').innerHTML = '<p>' + text + '</p>'; await saveCurrentNote(); }, [id, text]);
  }
  async deleteNote(id) { await this.ev(id => deleteNote(id), id); }
  noteText(id) { return this.ev(id => { const n = notes.get(id); return n ? stripTags(n.html) : null; }, id); }
  async waitNote(id, text, timeout) {
    await this.waitFor(([id, text]) => { const n = notes.get(id); return text === null ? !n : !!n && stripTags(n.html) === text; }, [id, text], timeout);
  }
  async sendChat(text) {
    await this.ev(async text => { document.querySelector('#chat-input').value = text; await sendChat(); }, text);
  }
  chat() { return this.ev(() => chatMsgs.map(m => ({ id: m.id, name: m.name, text: m.text, dev: m.dev, at: m.at }))); }
  async waitChatCount(n, timeout) { await this.waitFor(n => chatMsgs.length >= n, n, timeout); }
  links() { return this.ev(() => [...links].map(l => l.type + ':' + (l.url || (l.dev && l.dev.name) || '?'))); }
  async waitLinks(pred, timeout) { await this.waitFor(pred, undefined, timeout); }
  stopSync() { return this.ev(() => { localStorage.setItem('mavpad.sync', 'off'); stopSync(); }); }
  startSync() { return this.ev(() => { localStorage.setItem('mavpad.sync', 'on'); startSync(); }); }
  setName(n) { return this.ev(n => setMyName(n), n); }
  deviceId() { return this.ev(() => deviceId()); }
  close() { return this.ctx.close(); }
}

/*
 * mesh: true  -> device mesh on, using the local PeerJS server
 *       false -> device finder points at a closed port, so only relays carry data
 */
async function newDevice(browser, env, { name, code, mesh = false, defaultRelays = [] } = {}) {
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  const peerServer = mesh
    ? { host: '127.0.0.1', port: env.peer.port, path: '/mavpad', secure: false, config: { iceServers: [] } }
    : { host: '127.0.0.1', port: env.deadPort, path: '/mavpad', secure: false, config: { iceServers: [] } };
  await ctx.addInitScript(([code, name, peerServer, defaultRelays]) => {
    if (!localStorage.getItem('mavpad.code')) {
      localStorage.setItem('mavpad.code', code);
      localStorage.setItem('mavpad.name', name);
    }
    localStorage.setItem('mavpad.peerServer', JSON.stringify(peerServer));
    localStorage.setItem('mavpad.defaultRelays', JSON.stringify(defaultRelays));   // never dial the real built-in relays
    window.prompt = () => null;         // never block on a dialog
    window.confirm = () => true;
  }, [code, name, peerServer, defaultRelays]);
  // PeerJS comes from a CDN in the app; serve the same version locally. No GitHub update check.
  await ctx.route('https://cdn.jsdelivr.net/npm/peerjs@*/dist/peerjs.min.js', r => r.fulfill({ path: PEERJS_JS, contentType: 'text/javascript' }));
  await ctx.route('https://api.github.com/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  const page = await ctx.newPage();
  const dev = new Device(ctx, page, name);
  page.on('console', m => { dev.logs.push(m.type() + ': ' + m.text()); });
  page.on('pageerror', e => { dev.logs.push('pageerror: ' + e.message); });
  await page.goto(env.app.url);
  await page.waitForFunction(() => typeof KEY !== 'undefined' && !!KEY && typeof syncWanted !== 'undefined' && syncWanted, undefined, { timeout: 30000 });
  return dev;
}

async function setupEnv({ relays = 2, relayEnv = {} } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mavpad-sync-'));
  const app = await startStatic();
  const peer = await startPeerServer();
  const deadPort = await freePort();
  const rs = await startRelays(relays, tmp, relayEnv);
  const code = newCode();
  const env = { tmp, app, peer, deadPort, relays: rs, code, room: relayRoom(code), devices: [] };
  env.device = async (browser, opts) => { const d = await newDevice(browser, env, Object.assign({ code }, opts)); env.devices.push(d); return d; };
  env.teardown = async () => {
    for (const d of env.devices) await d.close().catch(() => {});
    for (const r of rs) await r.stop();
    await peer.close(); await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  return env;
}

module.exports = { setupEnv, until, sleep, relayRoom };
