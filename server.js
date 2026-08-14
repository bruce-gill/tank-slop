#!/usr/bin/env node
/*
 * TANK SLOP — LAN server.
 * Zero dependencies. Serves the game over HTTP and relays multiplayer traffic
 * over a hand-rolled WebSocket. Run:  node server.js [port]
 *
 * Four formats share one room:
 *   race    — everyone runs their own campaign on identical seeded levels.
 *   bracket — single-elimination 1v1 tournament in one shared arena.
 *   teams   — blue vs red in one shared arena, last team standing wins the round.
 *   coop    — the whole party against the campaign in one shared arena.
 *
 * bracket and teams are the same match engine: two sides, first to N round wins.
 * The bracket is just a wrapper that feeds it pairs and advances the winner.
 * coop is a second engine over the same arena: rounds are campaign levels, and
 * progress is monotonic instead of first-to-N.
 * The server owns tournament structure and every tally; a designated client (the
 * "arena host") owns the physics and reports round outcomes.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const pathm = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT || process.argv[2] || 8080);
const ROOT = __dirname;
const MAX_RACERS = 4;            // race has four lanes
const MAX_PLAYERS = 8;           // pvp arena holds eight
const TOTAL_LEVELS = 20;
const FORMATS = ['race', 'coop', 'bracket', 'teams'];
const MATCH_TARGET = { bracket: 3, teams: 5 };   // round wins needed to take a match
const ROUND_DUR = 75;            // seconds before a round is decided on bodies alive
const ROUND_LOCK = 1.3;          // frozen countdown at the start of each round
const GAP_ROUND = 3400;          // ms of scoreboard between rounds
const GAP_MATCH = 5200;          // ms of bracket screen between matches
const COOP_LIVES = 3;            // per player, per campaign — same as solo
const COOP_STALL = 300000;       // ms: only a wedged arena host should ever hit this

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
let format = 'race';             // race | bracket | teams
let phase = 'lobby';             // lobby | racing | pvp | results
let seed = 1;
let standings = [];
let resultKind = 'race';
let lastResults = null;
let rosterDirty = false;
let pvp = null;

// Everything scheduled by the tournament runs through here so a disconnect or a
// trip back to the lobby can cancel the whole pending chain in one call.
const timers = new Set();
function later(ms, fn) { const h = setTimeout(() => { timers.delete(h); fn(); }, ms); timers.add(h); return h; }
function clearTimers() { for (const h of timers) clearTimeout(h); timers.clear(); }

function makeSeed() { return (crypto.randomBytes(4).readUInt32BE(0) >>> 0) || 1; }
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}

function slotCap() { return format === 'race' ? MAX_RACERS : MAX_PLAYERS; }
function inPlay(c) { return c.slot >= 0 && c.slot < slotCap(); }
function players() { return [...clients.values()].filter(inPlay); }
function freeSlot() {
  const taken = new Set([...clients.values()].map(c => c.slot));
  for (let i = 0; i < MAX_PLAYERS; i++) if (!taken.has(i)) return i;
  return -1;
}
function hostId() {
  const ps = players().sort((a, b) => a.id - b.id);
  return ps.length ? ps[0].id : 0;
}
function nameOf(id) { const c = clients.get(id); return c ? c.name : '(gone)'; }

function rosterMsg() {
  return { t: 'roster', phase, format, hostId: hostId(), totalLevels: TOTAL_LEVELS,
    players: [...clients.values()].sort((a, b) => a.slot - b.slot || a.id - b.id).map(c => ({
      id: c.id, name: c.name, slot: c.slot, racer: inPlay(c), ready: c.ready, team: c.team,
      level: c.level, score: c.score, lives: c.lives, out: c.out, done: c.done,
      frags: c.frags, deaths: c.deaths, tk: c.tk
    })) };
}
function broadcast(obj, exceptId) {
  const frame = encodeFrame(JSON.stringify(obj));
  for (const c of clients.values()) { if (c.id !== exceptId) c.raw(frame); }
}
function pushRoster() { rosterDirty = true; }
setInterval(() => { if (rosterDirty) { rosterDirty = false; broadcast(rosterMsg()); } }, 250);

// ------------------------------------------------------------------ race format
function computeRaceStandings() {
  return players().slice().sort((a, b) =>
    (b.done - a.done) || (b.level - a.level) || (b.score - a.score)
  ).map((c, i) => ({ place: i + 1, id: c.id, name: c.name, level: c.level,
    score: c.score, done: c.done, out: c.out }));
}
function maybeFinishRace() {
  if (phase !== 'racing') return;
  const rs = players();
  if (!rs.length) { phase = 'lobby'; pushRoster(); return; }
  if (rs.every(c => c.out || c.done)) {
    phase = 'results'; resultKind = 'race';
    standings = computeRaceStandings();
    lastResults = { t: 'results', kind: 'race', standings };
    broadcast(lastResults);
    pushRoster();
    console.log('race over ->', standings.map(s => `${s.place}. ${s.name} L${s.level + 1} ${s.score}`).join('  |  '));
  }
}
function startRace() {
  phase = 'racing';
  seed = makeSeed();
  standings = [];
  for (const c of clients.values()) resetScores(c);
  broadcast({ t: 'start', seed, totalLevels: TOTAL_LEVELS });
  pushRoster();
  console.log('race started, seed', seed, 'racers', players().length);
}

function resetScores(c) {
  c.level = 0; c.score = 0; c.lives = 3; c.out = false; c.done = false;
  c.grid = null; c.snap = null; c.ready = false; c.frags = 0; c.deaths = 0; c.tk = 0;
}

// ------------------------------------------------------------------ pvp
/** Standard bracket position order, so byes spread out instead of clumping. */
function seedOrder(size) {
  let o = [0];
  while (o.length < size) {
    const n = o.length * 2, next = [];
    for (const v of o) { next.push(v); next.push(n - 1 - v); }
    o = next;
  }
  return o;
}
function buildBracket(ids) {
  let size = 1; while (size < ids.length) size *= 2;
  const order = seedOrder(size);
  const slots = order.map(i => (i < ids.length ? ids[i] : null));
  const rounds = [];
  let cur = slots;
  while (cur.length > 1) {
    const ms = [];
    for (let i = 0; i < cur.length; i += 2) ms.push({ a: cur[i], b: cur[i + 1], wins: [0, 0], winner: null });
    rounds.push(ms);
    cur = new Array(ms.length).fill(null);
  }
  return { rounds, ri: 0, mi: 0 };
}
function roundLabel(fromEnd) {
  if (fromEnd <= 1) return 'FINAL';
  if (fromEnd === 2) return 'SEMIFINAL';
  if (fromEnd === 3) return 'QUARTERFINAL';
  return 'ROUND OF ' + (1 << fromEnd);
}

function publicMatch(m) {
  if (!m) return null;
  return { ids: m.ids, team: m.team, wins: m.wins, round: m.round, label: m.label,
           names: m.ids.map(nameOf) };
}
function publicBracket() {
  if (!pvp || !pvp.bracket) return null;
  const b = pvp.bracket;
  return { ri: b.ri, mi: b.mi, champion: pvp.champion || 0,
    rounds: b.rounds.map(r => r.map(m => ({ a: m.a, b: m.b, wins: m.wins, winner: m.winner }))) };
}
function pvpState() {
  return { t: 'pvp', kind: pvp.kind, arenaHost: pvp.arenaHost, target: pvp.target,
           match: publicMatch(pvp.match), bracket: publicBracket(),
           campaign: pvp.campaign ? { level: pvp.campaign.level, score: pvp.campaign.score } : null };
}
/** is a round/level actually being played right now? */
function pvpLive() {
  if (!pvp) return false;
  return pvp.campaign ? pvp.campaign.live : !!(pvp.match && pvp.match.live);
}

function startPvp(kind) {
  const ps = players();
  if (ps.length < 2) return false;
  clearTimers();
  phase = 'pvp'; standings = [];
  for (const c of clients.values()) resetScores(c);
  pvp = { kind, arenaHost: hostId(), target: MATCH_TARGET[kind] || 3,
          bracket: null, match: null, elim: [], champion: 0, teamWins: [0, 0], lastW: null, roundMsg: null };

  if (kind === 'bracket') {
    pvp.bracket = buildBracket(shuffled(ps.map(c => c.id)));
    broadcast(pvpState());
    console.log('bracket started with', ps.length, 'players');
    later(1400, nextBracketMatch);
  } else {
    const team = {};
    for (const c of ps) team[c.id] = c.team ? 1 : 0;
    // a one-sided "team battle" is not a battle
    if (!ps.some(c => team[c.id] === 0)) team[ps[0].id] = 0;
    if (!ps.some(c => team[c.id] === 1)) team[ps[ps.length - 1].id] = 1;
    console.log('team battle started,', ps.length, 'players');
    beginMatch({ ids: ps.map(c => c.id), team, wins: [0, 0], round: 0, label: 'TEAM BATTLE' });
  }
  return true;
}

function nextBracketMatch() {
  if (!pvp || !pvp.bracket) return;
  const b = pvp.bracket;
  for (;;) {
    if (b.ri >= b.rounds.length) { finishPvp(); return; }
    const round = b.rounds[b.ri];
    if (b.mi >= round.length) { b.ri++; b.mi = 0; continue; }
    const m = round[b.mi];
    if (m.a != null && !clients.has(m.a)) m.a = null;
    if (m.b != null && !clients.has(m.b)) m.b = null;
    if (m.a == null || m.b == null) {          // bye (or a no-show)
      m.winner = m.a != null ? m.a : m.b;
      if (m.winner != null) advanceWinner(m.winner);
      b.mi++;
      continue;
    }
    const team = {}; team[m.a] = 0; team[m.b] = 1;
    beginMatch({ ids: [m.a, m.b], team, wins: [0, 0], round: 0,
                 label: roundLabel(b.rounds.length - b.ri) });
    return;
  }
}
function advanceWinner(id) {
  const b = pvp.bracket;
  if (b.ri + 1 < b.rounds.length) {
    const nm = b.rounds[b.ri + 1][Math.floor(b.mi / 2)];
    if (b.mi % 2 === 0) nm.a = id; else nm.b = id;
  } else {
    pvp.champion = id;
  }
}

function beginMatch(m) {
  if (!pvp) return;
  m.draws = 0; m.live = false;
  pvp.match = m;
  pvp.arenaHost = hostId();
  broadcast(pvpState());
  console.log(`match: ${m.label} — ${m.ids.map(nameOf).join(' vs ')}`);
  later(1600, beginRound);
}
function beginRound() {
  const m = pvp && pvp.match;
  if (!m) return;
  if (m.ids.some(id => !clients.has(id))) { handleMatchDropout(); return; }
  m.round++; m.live = true;
  pvp.arenaHost = hostId();
  const msg = { t: 'round', seed: makeSeed(), round: m.round, wins: m.wins,
                dur: ROUND_DUR, lock: ROUND_LOCK, arenaHost: pvp.arenaHost,
                ids: m.ids, team: m.team, target: pvp.target, label: m.label };
  pvp.roundMsg = msg; pvp.lastW = null;
  broadcast(msg);
  // belt and braces: if the arena host wedges, decide the round anyway. Pinned to
  // this round number so a late timer cannot cut a later round short.
  const rn = m.round;
  later((ROUND_DUR + 10) * 1000, () => {
    if (pvp && pvp.match === m && m.live && m.round === rn) onRoundEnd(pvp.arenaHost, -1, 'stalled');
  });
}
function onRoundEnd(fromId, win, reason) {
  const m = pvp && pvp.match;
  if (!m || !m.live || fromId !== pvp.arenaHost) return;
  m.live = false;
  if (win === 0 || win === 1) { m.wins[win]++; if (pvp.kind === 'teams') pvp.teamWins = m.wins.slice(); }
  else m.draws++;
  broadcast({ t: 'rres', win, wins: m.wins, reason: reason || '' });
  const decided = m.wins[0] >= pvp.target || m.wins[1] >= pvp.target || m.round >= pvp.target * 4;
  later(GAP_ROUND, () => { if (pvp && pvp.match === m) (decided ? endMatch : beginRound)(); });
}
function endMatch() {
  const m = pvp && pvp.match;
  if (!m) return;
  const winTeam = m.wins[0] === m.wins[1] ? 0 : (m.wins[0] > m.wins[1] ? 0 : 1);
  const winners = m.ids.filter(id => m.team[id] === winTeam);
  const losers = m.ids.filter(id => m.team[id] !== winTeam);
  broadcast({ t: 'mres', wins: m.wins, winTeam, winners, losers, label: m.label,
              names: { w: winners.map(nameOf), l: losers.map(nameOf) } });
  console.log(`  ${m.label} won by ${winners.map(nameOf).join(', ')} (${m.wins.join('-')})`);
  pvp.match = null;

  if (pvp.kind === 'bracket') {
    const b = pvp.bracket, cur = b.rounds[b.ri][b.mi];
    cur.winner = winners[0]; cur.wins = m.wins.slice();
    pvp.elim.push(...losers);
    advanceWinner(winners[0]);
    b.mi++;
    broadcast(pvpState());
    later(GAP_MATCH, nextBracketMatch);
  } else {
    later(GAP_MATCH, finishPvp);
  }
}
/** Someone in the live match vanished. Award, reshape, or bail out. */
function handleMatchDropout() {
  const m = pvp && pvp.match;
  if (!m) return;
  m.live = false;
  const left = [0, 1].map(side => m.ids.filter(id => m.team[id] === side && clients.has(id)));
  if (!left[0].length && !left[1].length) { pvp.match = null; finishPvp(); return; }
  if (!left[0].length || !left[1].length) {
    const w = left[0].length ? 0 : 1;
    m.wins[w] = pvp.target;
    broadcast({ t: 'rres', win: w, wins: m.wins, reason: 'forfeit' });
    later(1600, () => { if (pvp && pvp.match === m) endMatch(); });
    return;
  }
  m.ids = m.ids.filter(id => clients.has(id));       // teams: play on a man down
  later(900, () => { if (pvp && pvp.match === m) beginRound(); });
}

// ------------------------------------------------------------------ co-op engine
/* Same arena, same relays, same arena-host election as the versus formats. What
 * differs is the shape of the contest: a round is a campaign level, the outcome
 * is cleared-or-wiped rather than a winning side, and the run ends when the last
 * level falls or the last life does. Lives are per player and spend the same as
 * they do in solo; the arena host reports the deaths, this file decides what
 * they cost. */
function coopParty() { return players().filter(c => c.lives > 0); }

function startCoop() {
  const ps = players();
  if (!ps.length) return false;
  clearTimers();
  phase = 'pvp'; standings = [];
  for (const c of clients.values()) { resetScores(c); c.lives = COOP_LIVES; }
  pvp = { kind: 'coop', arenaHost: hostId(), target: TOTAL_LEVELS,
          bracket: null, match: null, elim: [], champion: 0, teamWins: [0, 0],
          lastW: null, roundMsg: null,
          campaign: { level: 0, score: 0, cleared: false, live: false, retry: false, gen: 0 } };
  broadcast(pvpState());
  console.log('co-op campaign started,', ps.length, 'players');
  later(1400, coopBeginLevel);
  return true;
}

function coopBeginLevel() {
  const cp = pvp && pvp.campaign;
  if (!cp) return;
  const ids = coopParty().map(c => c.id);
  if (!ids.length) { finishPvp(); return; }
  cp.live = true; cp.gen++;
  pvp.arenaHost = hostId();               // may be a player who is out of lives
  const team = {};
  for (const id of ids) team[id] = 0;     // one side: everybody
  const msg = { t: 'round', seed: makeSeed(), level: cp.level, round: cp.level + 1,
                wins: [0, 0], lock: ROUND_LOCK, arenaHost: pvp.arenaHost,
                ids, team, target: TOTAL_LEVELS, label: 'LEVEL ' + (cp.level + 1),
                retry: cp.retry ? 1 : 0 };
  pvp.roundMsg = msg; pvp.lastW = null;
  broadcast(msg);
  // belt and braces, exactly as in the versus engine: if the arena host wedges,
  // replay the level rather than hanging the room forever. Pinned to this
  // level's generation so a stale timer cannot cut a later attempt short.
  const gen = cp.gen;
  later(COOP_STALL, () => {
    if (pvp && pvp.campaign === cp && cp.live && cp.gen === gen) {
      coopLevelEnd(pvp.arenaHost, false, 'stalled');
    }
  });
}

function coopLevelEnd(fromId, cleared, reason) {
  const cp = pvp && pvp.campaign;
  if (!cp || !cp.live || fromId !== pvp.arenaHost) return;
  cp.live = false;
  if (cleared) { cp.level++; cp.score += 250; cp.retry = false; }
  else cp.retry = true;
  const done = cleared && cp.level >= TOTAL_LEVELS;
  if (done) cp.cleared = true;
  const survivors = coopParty().length;
  broadcast({ t: 'lres', cleared: cleared ? 1 : 0, level: cp.level, score: cp.score,
              reason: reason || '', done: done ? 1 : 0 });
  pushRoster();
  console.log(`  level ${cp.level + (cleared ? 0 : 1)} ${cleared ? 'cleared' : 'lost'}`
    + ` (${reason || 'in the arena'}) — ${survivors} still have lives`);
  later(GAP_ROUND, () => {
    if (!pvp || pvp.campaign !== cp) return;
    if (done || !survivors) finishPvp(); else coopBeginLevel();
  });
}

function finishPvp() {
  if (!pvp) return;
  clearTimers();
  const kind = pvp.kind, teamWins = pvp.teamWins.slice(), champion = pvp.champion || 0;
  const cp = pvp.campaign;
  if (kind === 'coop') {
    standings = players().slice()
      .sort((a, b) => (b.frags - a.frags) || (b.score - a.score) || (a.deaths - b.deaths))
      .map((c, i) => ({ place: i + 1, id: c.id, name: c.name, team: 0, frags: c.frags,
                        deaths: c.deaths, tk: c.tk, score: c.score, lives: c.lives }));
  } else if (kind === 'bracket') {
    const order = [];
    if (champion && clients.has(champion)) order.push(champion);
    for (let i = pvp.elim.length - 1; i >= 0; i--) if (!order.includes(pvp.elim[i])) order.push(pvp.elim[i]);
    for (const c of players()) if (!order.includes(c.id)) order.push(c.id);
    standings = order.map((id, i) => {
      const c = clients.get(id);
      return { place: i + 1, id, name: c ? c.name : '(left)', team: -1,
               frags: c ? c.frags : 0, deaths: c ? c.deaths : 0 };
    });
  } else {
    standings = players().slice()
      .sort((a, b) => (b.frags - a.frags) || (a.deaths - b.deaths))
      .map((c, i) => ({ place: i + 1, id: c.id, name: c.name, team: c.team ? 1 : 0,
                        frags: c.frags, deaths: c.deaths }));
  }
  phase = 'results'; resultKind = kind; pvp = null;
  lastResults = { t: 'results', kind, standings, teamWins, champion,
                  championName: champion ? nameOf(champion) : '',
                  cleared: cp && cp.cleared ? 1 : 0,
                  level: cp ? Math.min(cp.level, TOTAL_LEVELS - 1) : 0,
                  partyScore: cp ? cp.score : 0 };
  broadcast(lastResults);
  pushRoster();
  console.log('tournament over ->', standings.map(s => `${s.place}. ${s.name}`).join('  |  '));
}

function backToLobby() {
  clearTimers();
  phase = 'lobby'; standings = []; pvp = null; lastResults = null;
  for (const c of clients.values()) resetScores(c);
  broadcast({ t: 'lobby' });
  pushRoster();
}

// ------------------------------------------------------------------ clients
function attach(socket) {
  const id = nextId++;
  const slot = freeSlot();
  const c = {
    id, socket, slot, name: 'tank' + id, ready: false, team: slot >= 0 ? slot % 2 : 0,
    level: 0, score: 0, lives: 3, out: false, done: false, frags: 0, deaths: 0, tk: 0,
    grid: null, snap: null, alive: true,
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
    // an empty room must not hand the next group somebody else's leftover results
    if (!clients.size) { clearTimers(); phase = 'lobby'; pvp = null; standings = []; lastResults = null; format = 'race'; }
    else if (phase === 'racing') maybeFinishRace();
    else if (phase === 'pvp' && pvp) onPvpDrop(id);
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

function onPvpDrop(id) {
  if (pvp.campaign) {
    // A player who drops mid-level leaves an undriven hulk in the arena until the
    // level resolves — better than replaying a level because somebody's wifi
    // blinked. They are simply not in the next level's spawn list.
    if (!players().length) { finishPvp(); return; }
    if (pvp.arenaHost !== id) return;
    pvp.arenaHost = hostId();
    if (pvp.campaign.live) { pvp.campaign.live = false; later(900, coopBeginLevel); }
    else broadcast(pvpState());
    return;
  }
  if (pvp.match && pvp.match.ids.includes(id)) { handleMatchDropout(); return; }
  if (players().length < 2) { finishPvp(); return; }
  if (pvp.arenaHost === id) {
    // physics owner vanished — hand the arena to the new host and replay the round
    pvp.arenaHost = hostId();
    if (pvp.match && pvp.match.live) { pvp.match.live = false; later(900, beginRound); }
    else broadcast(pvpState());
  }
}

function handle(c, m) {
  switch (m.t) {
    case 'hello': {
      c.name = String(m.name || c.name).slice(0, 12).replace(/[^\x20-\x7e]/g, '') || ('tank' + c.id);
      c.send({ t: 'welcome', id: c.id, slot: c.slot, racer: inPlay(c), phase, format, seed,
               totalLevels: TOTAL_LEVELS, hostId: hostId(),
               players: rosterMsg().players, standings, resultKind,
               results: phase === 'results' ? lastResults : null });
      if (phase === 'racing') {
        // catch a late joiner up on everyone's current arena
        for (const o of clients.values()) {
          if (o.id === c.id) continue;
          if (o.grid) c.send({ t: 'grid', id: o.id, level: o.level, g: o.grid });
          if (o.snap) c.send(Object.assign({}, o.snap, { t: 's', id: o.id }));
        }
      } else if (phase === 'pvp' && pvp) {
        c.send(pvpState());
        if (pvp.roundMsg && pvpLive()) c.send(pvp.roundMsg);
      }
      pushRoster();
      console.log(`+ ${c.name} joined as ${inPlay(c) ? 'player slot ' + c.slot : 'spectator'} (${clients.size} connected)`);
      break;
    }
    case 'ready':
      c.ready = !!m.v; pushRoster();
      break;
    case 'format':
      // allowed on the results screen too, so the next tournament can be a
      // different shape without a round trip through the lobby
      if (c.id === hostId() && phase !== 'racing' && phase !== 'pvp' && FORMATS.includes(m.v)) {
        format = m.v; pushRoster();
      }
      break;
    case 'team':
      if (phase === 'lobby') { c.team = m.v ? 1 : 0; pushRoster(); }
      break;
    case 'start': {
      if (c.id !== hostId() || phase === 'racing' || phase === 'pvp') break;
      if (format === 'race') { startRace(); break; }
      const started = format === 'coop' ? startCoop() : startPvp(format);
      if (!started) c.send({ t: 'note', msg: 'need at least 2 players for that', color: '#ff6b6b' });
      break;
    }
    case 'lobby':
      if (c.id === hostId() && phase === 'results') backToLobby();
      break;

    // ---- race relay
    case 'grid':
      if (!inPlay(c) || phase !== 'racing') break;
      c.grid = String(m.g || '').slice(0, 4096);
      c.level = m.level | 0;
      broadcast({ t: 'grid', id: c.id, level: c.level, g: c.grid }, c.id);
      pushRoster();
      break;
    case 's': {
      if (!inPlay(c) || phase !== 'racing') break;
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
      if (!inPlay(c) || phase !== 'racing') break;
      c.out = true; c.level = m.level | 0; c.score = m.score | 0;
      broadcast({ t: 'eliminated', id: c.id, level: c.level, score: c.score });
      pushRoster(); maybeFinishRace();
      break;
    case 'done':
      if (!inPlay(c) || phase !== 'racing') break;
      c.done = true; c.level = m.level | 0; c.score = m.score | 0;
      broadcast({ t: 'finished', id: c.id, level: c.level, score: c.score });
      pushRoster(); maybeFinishRace();
      break;

    // ---- pvp relay
    case 'i': {                                   // a player's controls -> the arena host
      if (phase !== 'pvp' || !pvp) break;
      const h = clients.get(pvp.arenaHost);
      if (h && h.id !== c.id) h.send({ t: 'i', id: c.id, mx: m.mx, my: m.my, a: m.a, f: m.f, mc: m.mc });
      break;
    }
    case 'w':                                     // the arena host's world -> everyone
      if (phase !== 'pvp' || !pvp || c.id !== pvp.arenaHost) break;
      pvp.lastW = m;
      broadcast(Object.assign({ t: 'w' }, m), c.id);
      break;
    case 'rend':
      if (phase !== 'pvp' || !pvp || pvp.campaign) break;
      onRoundEnd(c.id, m.win, m.reason);
      break;
    case 'lend':                                  // co-op: a level was cleared or lost
      if (phase !== 'pvp' || !pvp || !pvp.campaign) break;
      coopLevelEnd(c.id, !!m.cleared, m.reason);
      break;
    case 'frag': {                                // a PLAYER tank died
      if (phase !== 'pvp' || !pvp || c.id !== pvp.arenaHost) break;
      const v = clients.get(m.v), k = clients.get(m.k);
      if (v) v.deaths++;
      if (pvp.campaign) {
        // in co-op a life is the only currency, and shooting your own side is
        // not a frag — it is a statistic you have to live with
        if (v && v.lives > 0) v.lives--;
        if (k && k !== v) k.tk++;
      } else if (k && k !== v) k.frags++;
      broadcast({ t: 'frag', v: m.v, k: m.k });
      pushRoster();
      break;
    }
    case 'ekill': {                               // co-op: an ENEMY tank died
      if (phase !== 'pvp' || !pvp || !pvp.campaign || c.id !== pvp.arenaHost) break;
      const pts = Math.max(0, Math.min(2000, m.p | 0));
      pvp.campaign.score += pts;
      const k = clients.get(m.k | 0);
      if (k) { k.frags++; k.score += pts; }
      pushRoster();
      break;
    }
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
  console.log('  TANK SLOP  —  LAN server');
  console.log(bar);
  console.log('  you:              http://localhost:' + PORT);
  for (const i of ips()) console.log(`  friends (${i.name}):`.padEnd(20) + `http://${i.addr}:${PORT}`);
  console.log(bar);
  console.log('  RACE     4 racers, own runs, same seeded levels.');
  console.log('  CO-OP    up to 8 players, one arena, all ' + TOTAL_LEVELS + ' levels, 3 lives each.');
  console.log('  BRACKET  up to 8 players, single-elim 1v1, first to 3 rounds.');
  console.log('  TEAMS    up to 8 players, blue vs red, first to 5 rounds.');
  console.log('  The host picks the format in the lobby. Ctrl-C to shut it down.\n');
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.error(`port ${PORT} is busy — try: node server.js ${PORT + 1}`); process.exit(1); }
  throw e;
});
