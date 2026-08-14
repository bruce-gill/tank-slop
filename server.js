#!/usr/bin/env node
/*
 * TANK SLOP — LAN race server.
 * Zero dependencies. Serves the game over HTTP and relays race state over a
 * hand-rolled WebSocket. Run:  node server.js [port]
 */
'use strict';
const http = require('http');
const fs = require('fs');
const pathm = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT || process.argv[2] || 8080);
const ROOT = __dirname;
const MAX_RACERS = 4;
const TOTAL_LEVELS = 20;

// ------------------------------------------------------------------ static
const MIME = { '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.json':'application/json', '.png':'image/png',
  '.svg':'image/svg+xml', '.ico':'image/x-icon' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/' || p === '') p = '/index.html';
  const file = pathm.join(ROOT, pathm.normalize(p));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('nope'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, {'content-type':'text/plain'}); res.end('404'); return; }
    res.writeHead(200, {
      'content-type': MIME[pathm.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(data);
  });
});

// ------------------------------------------------------------------ websocket
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(str, opcode) {
  const payload = Buffer.from(str);
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | (opcode == null ? 0x1 : opcode);
  return Buffer.concat([head, payload]);
}

/** Incremental RFC6455 frame reader. Handles masking, 16/64-bit lengths, fragments. */
function makeReader(handlers) {
  let buf = Buffer.alloc(0), frag = [], fragging = false;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > 2000000n) { handlers.close(); return; }
        len = Number(big); off = 10;
      }
      let mask = null;
      if (masked) { if (buf.length < off + 4) return; mask = buf.subarray(off, off + 4); off += 4; }
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (mask) {
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      } else { payload = Buffer.from(payload); }
      buf = buf.subarray(off + len);

      if (op === 0x8) { handlers.close(); return; }
      if (op === 0x9) { handlers.pong(payload); continue; }
      if (op === 0xA) { continue; }
      if (op === 0x0) {
        if (!fragging) continue;
        frag.push(payload);
        if (fin) { handlers.message(Buffer.concat(frag).toString('utf8')); frag = []; fragging = false; }
        continue;
      }
      if (!fin) { frag = [payload]; fragging = true; continue; }
      handlers.message(payload.toString('utf8'));
    }
  };
}

server.on('upgrade', (req, socket) => {
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\n' +
               'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
               'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  attach(socket);
});

// ------------------------------------------------------------------ room
let nextId = 1;
const clients = new Map();       // id -> client
let phase = 'lobby';             // lobby | racing | results
let seed = 1;
let standings = [];
let rosterDirty = false;

function makeSeed() { return (crypto.randomBytes(4).readUInt32BE(0) >>> 0) || 1; }

function freeSlot() {
  const taken = new Set([...clients.values()].filter(c => c.racer).map(c => c.slot));
  for (let i = 0; i < MAX_RACERS; i++) if (!taken.has(i)) return i;
  return -1;
}
function hostId() {
  const racers = [...clients.values()].filter(c => c.racer).sort((a, b) => a.id - b.id);
  return racers.length ? racers[0].id : 0;
}
function rosterMsg() {
  return { t: 'roster', phase, hostId: hostId(), totalLevels: TOTAL_LEVELS,
    players: [...clients.values()].sort((a, b) => a.slot - b.slot || a.id - b.id).map(c => ({
      id: c.id, name: c.name, slot: c.slot, racer: c.racer, ready: c.ready,
      level: c.level, score: c.score, lives: c.lives, out: c.out, done: c.done
    })) };
}
function broadcast(obj, exceptId) {
  const frame = encodeFrame(JSON.stringify(obj));
  for (const c of clients.values()) { if (c.id !== exceptId) c.raw(frame); }
}
function pushRoster() { rosterDirty = true; }
setInterval(() => { if (rosterDirty) { rosterDirty = false; broadcast(rosterMsg()); } }, 250);

function racers() { return [...clients.values()].filter(c => c.racer); }

function computeStandings() {
  return racers().slice().sort((a, b) =>
    (b.done - a.done) || (b.level - a.level) || (b.score - a.score)
  ).map((c, i) => ({ place: i + 1, id: c.id, name: c.name, level: c.level,
    score: c.score, done: c.done, out: c.out }));
}
function maybeFinish() {
  if (phase !== 'racing') return;
  const rs = racers();
  if (!rs.length) { phase = 'lobby'; pushRoster(); return; }
  if (rs.every(c => c.out || c.done)) {
    phase = 'results';
    standings = computeStandings();
    broadcast({ t: 'results', standings });
    pushRoster();
    console.log('race over ->', standings.map(s => `${s.place}. ${s.name} L${s.level + 1} ${s.score}`).join('  |  '));
  }
}
function startRace() {
  phase = 'racing';
  seed = makeSeed();
  standings = [];
  for (const c of clients.values()) {
    c.level = 0; c.score = 0; c.lives = 3; c.out = false; c.done = false;
    c.grid = null; c.snap = null; c.ready = false;
  }
  broadcast({ t: 'start', seed, totalLevels: TOTAL_LEVELS });
  pushRoster();
  console.log('race started, seed', seed, 'racers', racers().length);
}
function backToLobby() {
  phase = 'lobby'; standings = [];
  for (const c of clients.values()) {
    c.ready = false; c.out = false; c.done = false; c.level = 0; c.score = 0; c.grid = null; c.snap = null;
  }
  broadcast({ t: 'lobby' });
  pushRoster();
}

function attach(socket) {
  const id = nextId++;
  const slot = freeSlot();
  const c = {
    id, socket, slot, racer: slot >= 0, name: 'tank' + id, ready: false,
    level: 0, score: 0, lives: 3, out: false, done: false, grid: null, snap: null, alive: true,
    raw(frame) { if (!c.alive) return; try { socket.write(frame); } catch (e) { drop(); } },
    send(obj) { c.raw(encodeFrame(JSON.stringify(obj))); }
  };
  clients.set(id, c);

  function drop() {
    if (!c.alive) return;
    c.alive = false;
    clients.delete(id);
    try { socket.destroy(); } catch (e) {}
    broadcast({ t: 'bye', id });
    pushRoster();
    maybeFinish();
    console.log(`- ${c.name} left (${clients.size} connected)`);
  }

  const read = makeReader({
    close: drop,
    pong: (p) => c.raw(encodeFrame(p.toString('binary'), 0xA)),
    message: (text) => {
      let m; try { m = JSON.parse(text); } catch (e) { return; }
      handle(c, m);
    }
  });
  socket.on('data', read);
  socket.on('error', drop);
  socket.on('close', drop);
}

function handle(c, m) {
  switch (m.t) {
    case 'hello': {
      c.name = String(m.name || c.name).slice(0, 12).replace(/[^\x20-\x7e]/g, '') || ('tank' + c.id);
      c.send({ t: 'welcome', id: c.id, slot: c.slot, racer: c.racer, phase, seed,
               totalLevels: TOTAL_LEVELS, hostId: hostId(),
               players: rosterMsg().players, standings });
      // catch a late joiner up on everyone's current arena
      if (phase === 'racing') {
        for (const o of clients.values()) {
          if (o.id === c.id) continue;
          if (o.grid) c.send({ t: 'grid', id: o.id, level: o.level, g: o.grid });
          if (o.snap) c.send(Object.assign({}, o.snap, { t: 's', id: o.id }));
        }
      }
      pushRoster();
      console.log(`+ ${c.name} joined as ${c.racer ? 'racer slot ' + c.slot : 'spectator'} (${clients.size} connected)`);
      break;
    }
    case 'ready':
      c.ready = !!m.v; pushRoster();
      break;
    case 'start':
      if (c.id === hostId() && phase !== 'racing') startRace();
      break;
    case 'lobby':
      if (c.id === hostId() && phase === 'results') backToLobby();
      break;
    case 'grid':
      if (!c.racer) break;
      c.grid = String(m.g || '').slice(0, 4096);
      c.level = m.level | 0;
      broadcast({ t: 'grid', id: c.id, level: c.level, g: c.grid }, c.id);
      pushRoster();
      break;
    case 's': {
      if (!c.racer) break;
      c.level = m.l | 0; c.score = m.sc | 0; c.lives = m.lv | 0;
      const snap = { l: c.level, sc: c.score, lv: c.lives, tk: m.tk || [], bl: m.bl || [], mn: m.mn || [] };
      c.snap = snap;
      const out = Object.assign({ t: 's', id: c.id }, snap);
      if (m.dg && m.dg.length) out.dg = m.dg;
      broadcast(out, c.id);
      pushRoster();   // keeps live level/score in everyone's standings (throttled to 4Hz)
      break;
    }
    case 'out':
      if (!c.racer) break;
      c.out = true; c.level = m.level | 0; c.score = m.score | 0;
      broadcast({ t: 'eliminated', id: c.id, level: c.level, score: c.score });
      pushRoster(); maybeFinish();
      break;
    case 'done':
      if (!c.racer) break;
      c.done = true; c.level = m.level | 0; c.score = m.score | 0;
      broadcast({ t: 'finished', id: c.id, level: c.level, score: c.score });
      pushRoster(); maybeFinish();
      break;
  }
}

// ------------------------------------------------------------------ boot
function ips() {
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) out.push({ name, addr: n.address });
    }
  }
  return out;
}
server.listen(PORT, () => {
  const bar = '='.repeat(58);
  console.log('\n' + bar);
  console.log('  TANK SLOP  —  LAN race server');
  console.log(bar);
  console.log('  you:              http://localhost:' + PORT);
  for (const i of ips()) console.log(`  friends (${i.name}):`.padEnd(20) + `http://${i.addr}:${PORT}`);
  console.log(bar);
  console.log('  4 racers max, extra connections join as spectators.');
  console.log('  Everyone runs the same seeded levels — first to clear 20 wins.');
  console.log('  Ctrl-C to shut it down.\n');
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.error(`port ${PORT} is busy — try: node server.js ${PORT + 1}`); process.exit(1); }
  throw e;
});
