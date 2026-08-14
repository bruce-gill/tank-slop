/*
 * TANK SLOP — LAN client.
 * Loaded AFTER the game script, so it can see its top-level bindings
 * (G, tanks, bullets, mines, grid, W, H, CELL, COLS, ROWS, TYPES, resetArena,
 *  moveTank, actTank, readLocalInput, VWset...).
 *
 * Two families of network play share this file and the server:
 *
 *   RACE     — everyone runs their OWN campaign on identical seeded levels and
 *              watches the others live in a sidebar. No shared physics.
 *
 *   PVP      — everyone is in ONE arena. One client is the "arena host" and owns
 *              the simulation; everybody else relays their controls to it and
 *              replays its snapshots. The server owns structure and every tally,
 *              so no client can talk itself into winning. Three formats ride on
 *              it: BRACKET (single-elimination 1v1), TEAMS (blue vs red) and
 *              COOP (the whole party against the campaign) — the shared arena is
 *              indifferent to who is shooting whom, so co-op is a third format
 *              rather than a second engine. Only two things vary: who gets
 *              spawned, and what ends a round (see VERDICTS).
 */
"use strict";

const PANEL = 320;
const TYPE_KEYS = Object.keys(TYPES);
const SLOT_COLORS = ['#4aa3ff', '#ff6ec7', '#ffd166', '#5ee27a',
                     '#8f5ad6', '#2fb8a8', '#ff9c3d', '#e0559b'];
const DUEL_COLORS = ['#4aa3ff', '#ff6ec7'];   // 1v1: the classic P1/P2 pair
const TEAM_COLORS = ['#4aa3ff', '#ff5a5a'];   // team battle: blue vs red
const TEAM_NAMES  = ['BLUE', 'RED'];
// Co-op shares the arena with the enemy ladder, and not one tank on that ladder
// is blue — so the whole party is blue and "blue means friendly" needs no
// explaining. Telling each other apart is the name label's job, and yours has a
// chevron over it.
const PARTY_COLORS = ['#4aa3ff', '#22d3ee', '#7d8bff', '#38bdf8',
                      '#818cf8', '#06b6d4', '#60a5fa', '#5ee2e2'];
const FORMATS = ['race', 'coop', 'bracket', 'teams'];
const FORMAT_BLURB = {
  race:    'four separate campaigns, same seeded levels, furthest run wins',
  coop:    'one arena, all twenty levels, together — three lives each',
  bracket: 'single-elimination 1v1 — every duel is first to 3 rounds',
  teams:   'blue vs red in one arena — last team standing takes the round'
};
const FORMAT_LABEL = { race: 'RACE', coop: 'CO-OP', bracket: 'BRACKET', teams: 'TEAMS' };

const NET = {
  on: false, ws: null, id: 0, slot: -1, racer: false, hostId: 0,
  name: '', phase: 'lobby', format: 'race', intent: 'race',
  players: [], peers: new Map(),
  status: '', err: '', standings: [], resultKind: 'race', totalLevels: 20,
  focus: null, ready: false, sendAcc: 0, broke: [], toasts: [], gridSent: -1
};
window.NET = NET;

// ------------------------------------------------------------------ plumbing
function netServed() { return location.protocol === 'http:' || location.protocol === 'https:'; }
function netOwnsScene(s) {
  return s === 'nameentry' || s === 'lobby' || s === 'spectate' || s === 'results' || s === 'pvpgap';
}
window.netOwnsScene = netOwnsScene;

function netSend(o) { if (NET.ws && NET.ws.readyState === 1) NET.ws.send(JSON.stringify(o)); }

/** The race needs a sidebar; everything else wants the bare arena. */
function netFit() {
  const wide = G.scene === 'spectate' || (G.scene === 'play' && G.mode === 'race');
  VWset(wide ? W + PANEL : W);
}

function peerOf(id) {
  if (!NET.peers.has(id)) NET.peers.set(id, { id, grid: null, snap: null, seen: 0 });
  return NET.peers.get(id);
}
function playerOf(id) { return NET.players.find(p => p.id === id) || null; }
function playerName(id) { const p = playerOf(id); return p ? p.name : '???'; }
function me() { return playerOf(NET.id); }
function otherRacers() { return NET.players.filter(p => p.racer && p.id !== NET.id); }
function allRacers() { return NET.players.filter(p => p.racer); }
function isHost() { return NET.id === NET.hostId; }
function ranked() {
  return allRacers().slice().sort((a, b) =>
    (b.done - a.done) || (b.level - a.level) || (b.score - a.score));
}
function toast(msg, color) {
  NET.toasts.push({ msg, color: color || '#ffd166', t: 3.4 });
  if (NET.toasts.length > 5) NET.toasts.shift();
}

function netConnect(name) {
  NET.name = (name || '').trim().slice(0, 12) || ('tank' + (1 + Math.floor(Math.random() * 99)));
  NET.err = '';
  if (!netServed()) { NET.err = 'open the game from the LAN server (http://host:8080), not the local file'; return; }
  NET.status = 'connecting to ' + location.host + '…';
  let ws;
  try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host); }
  catch (e) { NET.err = 'bad server address'; return; }
  NET.ws = ws;
  ws.onopen = () => { NET.on = true; NET.status = ''; netSend({ t: 'hello', name: NET.name }); };
  ws.onerror = () => { NET.err = 'could not reach the LAN server'; NET.status = ''; };
  ws.onclose = () => {
    NET.on = false; NET.ws = null; NET.peers.clear(); NET.players = [];
    if (netOwnsScene(G.scene) || G.mode === 'race' || G.mode === 'pvp') {
      NET.status = 'lost the server'; G.scene = 'menu'; G.mode = '1p'; VWset(W);
    }
  };
  ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } netMsg(m); };
}
window.netConnect = netConnect;

function netMsg(m) {
  switch (m.t) {
    case 'welcome':
      NET.id = m.id; NET.slot = m.slot; NET.racer = !!m.racer;
      NET.hostId = m.hostId; NET.phase = m.phase; NET.format = m.format || 'race';
      NET.players = m.players || []; NET.standings = m.standings || [];
      NET.resultKind = m.resultKind || 'race'; NET.totalLevels = m.totalLevels || 20;
      if (m.results) NET.result = m.results;
      G.scene = m.phase === 'results' ? 'results'
              : (m.phase === 'racing' ? 'spectate' : (m.phase === 'pvp' ? 'pvpgap' : 'lobby'));
      netFit();
      // the menu key you pressed picks the format, if you are the one in charge
      if (m.phase === 'lobby' && isHost() && NET.intent !== NET.format) netSend({ t: 'format', v: NET.intent });
      if (m.phase === 'racing' && NET.racer) toast('race already running — you are in next round', '#ff9c3d');
      if (m.phase === 'pvp') toast('a tournament is already running — you are in next', '#ff9c3d');
      break;
    case 'roster': {
      NET.players = m.players || NET.players;
      NET.hostId = m.hostId; NET.phase = m.phase; NET.format = m.format || NET.format;
      NET.totalLevels = m.totalLevels || NET.totalLevels;
      const mine = me(); if (mine) { NET.racer = mine.racer; NET.slot = mine.slot; }
      break;
    }
    case 'note': toast(m.msg, m.color); break;
    case 'lobby':
      NET.phase = 'lobby'; NET.ready = false; NET.peers.clear();
      pvpReset();
      G.scene = 'lobby'; G.mode = '1p'; netFit();
      break;
    case 'start':
      NET.phase = 'racing'; NET.totalLevels = m.totalLevels || 20; NET.peers.clear(); NET.ready = false;
      NET.toasts.length = 0;
      if (NET.racer) netStartRace(m.seed);
      else { G.scene = 'spectate'; netFit(); }
      break;
    case 'grid': {
      const p = peerOf(m.id); p.grid = m.g; p.level = m.level; p.seen = performance.now();
      break;
    }
    case 's': {
      const p = peerOf(m.id);
      if (m.dg && p.grid) for (const i of m.dg) {
        if (i >= 0 && i < p.grid.length) p.grid = p.grid.slice(0, i) + '0' + p.grid.slice(i + 1);
      }
      p.snap = m; p.seen = performance.now();
      const row = playerOf(m.id);
      if (row) { row.level = m.l; row.score = m.sc; row.lives = m.lv; }
      break;
    }
    case 'eliminated': {
      const p = playerOf(m.id);
      toast((p ? p.name : '?') + ' is out — level ' + (m.level + 1), '#ff6b6b');
      break;
    }
    case 'finished': {
      const p = playerOf(m.id);
      toast((p ? p.name : '?') + ' CLEARED ALL ' + NET.totalLevels + '!', '#5ee27a');
      break;
    }
    case 'results':
      NET.phase = 'results'; NET.standings = m.standings || []; NET.resultKind = m.kind || 'race';
      NET.result = m;
      pvpReset();
      G.scene = 'results'; G.mode = '1p'; netFit();
      break;
    case 'bye':
      NET.peers.delete(m.id);
      if (NET.focus === m.id) NET.focus = null;
      break;

    // ---- pvp
    case 'pvp':   pvpState(m); break;
    case 'round': pvpRound(m); break;
    case 'rres':  pvpRoundResult(m); break;
    case 'mres':  pvpMatchResult(m); break;
    case 'lres':  coopLevelResult(m); break;
    case 'frag':  pvpFrag(m.v, m.k); break;
    case 'w':     pvpApplyWorld(m); break;
    case 'i':     pvpApplyInput(m); break;
  }
}

// ------------------------------------------------------------------ race hooks
function netStartRace(seed) {
  G.mode = 'race'; G.raceSeed = seed >>> 0;
  G.level = 0; G.lives = 3; G.score = 0; G.vsScore = [0, 0];
  G.levelClear = 0; G.roundEnd = 0;
  NET.gridSent = -1; NET.broke.length = 0; NET.focus = null;
  G.scene = 'play'; netFit();
  spawnLevel();
  flash('GO');
}
window.netStartRace = netStartRace;

/** called from spawnLevel() once the maze exists */
function netOnLevel() {
  if (!NET.on || G.mode !== 'race') return;
  NET.broke.length = 0;
  let s = '';
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) s += grid[r][c];
  NET.gridSent = G.level;
  netSend({ t: 'grid', level: G.level, g: s });
  netSnapshot();
}
window.netOnLevel = netOnLevel;

/** called from breakCell() so watchers see walls disappear */
function netBroke(c, r) {
  if (!NET.on) return;
  const i = r * COLS + c;
  if (G.mode === 'race') NET.broke.push(i);
  else if (G.mode === 'pvp' && PVP.sim) { PVP.broke.push(i); PVP.brokeAll.push(i); }
}
window.netBroke = netBroke;

function netSnapshot() {
  if (!NET.on || G.mode !== 'race') return;
  const tk = [], bl = [], mn = [];
  for (const t of tanks) {
    if (!t.alive) continue;
    tk.push([Math.round(t.x), Math.round(t.y), Math.round(t.body * 100),
             Math.round(t.turret * 100), TYPE_KEYS.indexOf(t.type), t.isPlayer ? 1 : 0]);
  }
  for (const b of bullets) bl.push([Math.round(b.x), Math.round(b.y)]);
  for (const m of mines) mn.push([Math.round(m.x), Math.round(m.y), m.t < 1.2 ? 1 : 0]);
  const msg = { t: 's', l: G.level, sc: G.score, lv: Math.max(0, G.lives), tk, bl, mn };
  if (NET.broke.length) { msg.dg = NET.broke.slice(); NET.broke.length = 0; }
  netSend(msg);
  const mine = me();   // don't wait for the roster round-trip to see your own numbers
  if (mine) { mine.level = G.level; mine.score = G.score; mine.lives = Math.max(0, G.lives); }
}

function netOut() {
  netSend({ t: 'out', level: G.level, score: G.score });
  G.scene = 'spectate'; netFit();
  toast('you are out at level ' + (G.level + 1) + ' — watching the rest', '#ff6b6b');
}
window.netOut = netOut;

function netDone() {
  netSend({ t: 'done', level: G.level, score: G.score });
  G.scene = 'spectate'; netFit();
  toast('YOU CLEARED ALL ' + NET.totalLevels + ' LEVELS', '#5ee27a');
}
window.netDone = netDone;

function netTick(dt) {
  // the name box is a real DOM input floating over the canvas — it must never
  // outlive its scene, whichever way we left it
  if (G.scene !== 'nameentry') hideNameEntry();
  for (let i = NET.toasts.length - 1; i >= 0; i--) { NET.toasts[i].t -= dt; if (NET.toasts[i].t <= 0) NET.toasts.splice(i, 1); }
  for (let i = PVP.feed.length - 1; i >= 0; i--) { PVP.feed[i].t -= dt; if (PVP.feed[i].t <= 0) PVP.feed.splice(i, 1); }
  if (PVP.banner) { PVP.banner.t -= dt; if (PVP.banner.t <= 0) PVP.banner = null; }
  if (!NET.on) return;
  if (G.scene === 'play' && G.mode === 'race') {
    NET.sendAcc += dt;
    if (NET.sendAcc >= 1 / 15) { NET.sendAcc = 0; netSnapshot(); }
  }
  if (NET.focus == null) {
    const r = ranked().filter(p => p.id !== NET.id || !NET.racer);
    if (r.length) NET.focus = r[0].id;
  }
}
window.netTick = netTick;

// ================================================================== PVP
const PVP = {
  kind: '', target: 3, arenaHost: 0, sim: false,
  match: null, bracket: null, champion: 0,
  ids: [], team: {}, myTank: null,
  level: 0, partyScore: 0,                    // co-op: campaign progress
  live: false, time: 0, dur: 0, reported: false, pending: null,
  seq: 0, sendAcc: 0, mineCount: 0, inp: null,
  snapPrev: null, snapCur: null, tPrev: 0, tCur: 0,
  ghostBullets: new Map(), blink: 0,
  broke: [], brokeAll: [], keyAcc: 0,
  feed: [], banner: null
};
window.PVP = PVP;

function pvpReset() {
  PVP.kind = ''; PVP.sim = false; PVP.match = null; PVP.bracket = null; PVP.champion = 0;
  PVP.ids = []; PVP.team = {}; PVP.myTank = null;
  PVP.level = 0; PVP.partyScore = 0;
  PVP.live = false; PVP.reported = false; PVP.pending = null; PVP.inp = null;
  PVP.snapPrev = PVP.snapCur = null; PVP.ghostBullets.clear();
  PVP.broke.length = 0; PVP.brokeAll.length = 0; PVP.mineCount = 0;
  PVP.feed.length = 0; PVP.banner = null;
}
function pvpSimulating() { return PVP.sim; }
function pvpCoop() { return PVP.kind === 'coop'; }
function pvpColor(side) { return (PVP.kind === 'teams' ? TEAM_COLORS : DUEL_COLORS)[side ? 1 : 0]; }
function coopColor(id) {
  const p = playerOf(id);
  return PARTY_COLORS[(p && p.slot >= 0 ? p.slot : 0) % PARTY_COLORS.length];
}
/** the colour a given player's tank is wearing, whatever the format */
function tankColor(id) { return pvpCoop() ? coopColor(id) : pvpColor(PVP.team[id] ? 1 : 0); }
function pvpSideName(side) {
  if (pvpCoop()) return 'THE PARTY';
  if (PVP.kind === 'teams') return TEAM_NAMES[side ? 1 : 0];
  const m = PVP.match;
  if (!m) return side ? 'RED' : 'BLUE';
  const who = m.ids.filter(id => (PVP.team[id] ? 1 : 0) === (side ? 1 : 0));
  return who.map(playerName).join(' + ') || (side ? 'RED' : 'BLUE');
}
function pvpBanner(big, sub, color, secs) { PVP.banner = { big, sub: sub || '', color: color || '#ffe9a8', t: secs || 2.6 }; }

/** whole-tournament state: kind, who is simulating, the bracket, the current match */
function pvpState(m) {
  PVP.kind = m.kind; PVP.target = m.target || 3;
  PVP.arenaHost = m.arenaHost; PVP.sim = (m.arenaHost === NET.id);
  PVP.bracket = m.bracket || null;
  PVP.champion = (m.bracket && m.bracket.champion) || 0;
  PVP.match = m.match || null;
  if (PVP.match) { PVP.ids = PVP.match.ids.slice(); PVP.team = PVP.match.team; }
  if (m.campaign) { PVP.level = m.campaign.level | 0; PVP.partyScore = m.campaign.score | 0; }
  NET.phase = 'pvp';
  if (G.scene !== 'play') { G.scene = 'pvpgap'; G.mode = '1p'; netFit(); }
}

/** A fresh round — a duel round, or a co-op level. Everyone builds the identical
 *  maze from the seed, and in co-op the identical wave along with it. */
function pvpRound(m) {
  PVP.arenaHost = m.arenaHost; PVP.sim = (m.arenaHost === NET.id);
  PVP.target = m.target || PVP.target;
  PVP.ids = m.ids.slice(); PVP.team = m.team;
  if (PVP.match) { PVP.match.wins = m.wins; PVP.match.round = m.round; PVP.match.ids = PVP.ids; PVP.match.team = m.team; }
  else PVP.match = { ids: PVP.ids, team: m.team, wins: m.wins, round: m.round, label: m.label || '' };

  PVP.live = true; PVP.reported = false; PVP.pending = null;
  PVP.dur = m.dur || 0; PVP.time = PVP.dur;          // co-op levels have no clock
  PVP.seq = 0; PVP.sendAcc = 0; PVP.mineCount = 0; PVP.inp = null;
  PVP.snapPrev = PVP.snapCur = null; PVP.ghostBullets.clear();
  PVP.broke.length = 0; PVP.brokeAll.length = 0; PVP.keyAcc = 0;

  G.mode = 'pvp'; G.scene = 'play'; netFit();
  if (pvpCoop()) {
    PVP.level = m.level | 0;
    coopBuildArena(m.seed >>> 0);
    pvpBanner('LEVEL ' + (PVP.level + 1), m.retry ? 'once more' : PVP.ids.length + ' tanks up', '#ffe9a8', 1.6);
  } else {
    pvpBuildArena(m.seed >>> 0);
    pvpBanner('ROUND ' + m.round, PVP.match.label, '#ffe9a8', 1.6);
  }
  G.freeze = m.lock || 1.3;
}

function pvpBuildArena(seed) {
  const n = PVP.ids.length;
  const cells = resetArena(seed, n <= 2 ? 0.5 : 0.34);
  const spots = pvpSpawns(cells);
  PVP.myTank = null;
  PVP.ids.forEach((id, i) => {
    const side = PVP.team[id] ? 1 : 0;
    const t = makeTank('player1', spots[i].x, spots[i].y, true, null, null);
    t.id = id; t.team = side;
    t.def = Object.assign({}, TYPES.player1, { color: pvpColor(side) });
    t.label = playerName(id);
    t.body = t.turret = side ? Math.PI : 0;
    t.spawnGuard = 1.4;
    if (id === NET.id) { t.ctrl = CTRL1; t.pad = 0; t.you = true; PVP.myTank = t; }
    else { t.net = { mx: 0, my: 0, a: t.turret, f: 0, mc: 0 }; t.mcSeen = 0; }
    tanks.push(t);
  });
}

/** Co-op: the party spawns together at the left opening and the campaign wave
 *  goes in behind the maze, exactly as spawnLevel() would have placed it. The
 *  wave is never transmitted — it falls out of (seed, level, party size), all
 *  three of which the server put in the round message. */
function coopBuildArena(seed) {
  const n = PVP.ids.length;
  const cells = resetArena(seed, clamp(0.25 + PVP.level * 0.045, 0.2, 1.0));
  const spots = coopSpawns(cells, n);
  PVP.myTank = null;
  PVP.ids.forEach((id, i) => {
    const t = makeTank('player1', spots[i].x, spots[i].y, true, null, null);
    t.id = id; t.team = 0;
    t.def = Object.assign({}, TYPES.player1, { color: coopColor(id) });
    t.label = playerName(id);
    t.body = t.turret = Math.atan2(H / 2 - t.y, W / 2 - t.x);   // face the arena
    t.spawnGuard = 1.6;
    if (id === NET.id) { t.ctrl = CTRL1; t.pad = 0; t.you = true; PVP.myTank = t; }
    else { t.net = { mx: 0, my: 0, a: t.turret, f: 0, mc: 0 }; t.mcSeen = 0; }
    tanks.push(t);
  });
  spawnWave(waveFor(PVP.level, n), cells, spots);
}

/** The nearest open cells to the left opening, one party member each. Pure
 *  function of `cells`, so every machine lands on the same list. */
function coopSpawns(cells, n) {
  const a = cellAt(2, Math.floor(ROWS / 2));
  const open = cells.map(c => cellAt(c.c, c.r))
    .filter(p => !circleHitsWall(p.x, p.y, 17))
    .sort((p, q) => Math.hypot(p.x - a.x, p.y - a.y) - Math.hypot(q.x - a.x, q.y - a.y));
  const out = [];
  for (const p of open) {
    if (out.length >= n) break;
    if (out.some(u => Math.hypot(u.x - p.x, u.y - p.y) < 58)) continue;
    out.push(p);
  }
  while (out.length < n) out.push(a);
  return out;
}

/** Team 0 starts near the left opening, team 1 near the right. The maze is
 *  mirrored left/right by buildMaze, so the two ends are the same fight. */
function pvpSpawns(cells) {
  const anchors = [cellAt(2, Math.floor(ROWS / 2)), cellAt(COLS - 3, Math.floor(ROWS / 2))];
  const bySide = [[], []];
  PVP.ids.forEach((id, i) => bySide[PVP.team[id] ? 1 : 0].push(i));
  const open = cells.map(c => cellAt(c.c, c.r)).filter(p => !circleHitsWall(p.x, p.y, 17));
  const used = [], out = [];
  for (let s = 0; s < 2; s++) {
    const a = anchors[s];
    const near = open.slice().sort((p, q) =>
      (Math.hypot(p.x - a.x, p.y - a.y)) - (Math.hypot(q.x - a.x, q.y - a.y)));
    let k = 0;
    for (const idx of bySide[s]) {
      let spot = null;
      while (k < near.length) {
        const p = near[k++];
        if (used.some(u => Math.hypot(u.x - p.x, u.y - p.y) < 58)) continue;
        spot = p; break;
      }
      used.push(spot || a); out[idx] = spot || a;
    }
  }
  return out;
}

// ------------------------------------------------------------------ arena host
/** Another machine's controls arrived. Park them; the sim reads them next step. */
function pvpApplyInput(m) {
  if (!PVP.sim) return;
  const t = tanks.find(x => x.id === m.id);
  if (t && t.net) { t.net.mx = m.mx; t.net.my = m.my; t.net.a = m.a; t.net.f = m.f; t.net.mc = m.mc; }
}
/** called from update()'s tank loop for every tank a remote player owns */
function netDriveTank(t, dt) {
  const n = t.net;
  const inp = { mx: n.mx, my: n.my, aim: n.a, fire: !!n.f, mine: n.mc > t.mcSeen };
  if (inp.mine) t.mcSeen = n.mc;
  moveTank(t, inp, dt);
  actTank(t, inp);
}
window.netDriveTank = netDriveTank;

function pvpHostStep(dt) {
  PVP.blink += dt;
  if (PVP.live) { PVP.time = Math.max(0, PVP.time - dt); pvpJudgeRound(dt); }
  PVP.sendAcc += dt;
  if (PVP.sendAcc >= 1 / 30) { PVP.sendAcc = 0; pvpSendWorld(); }
}
window.pvpHostStep = pvpHostStep;

/** Versus: over when a side is wiped out or the clock runs down. */
function versusVerdict() {
  const alive = [0, 0];
  for (const t of tanks) if (t.alive) alive[t.team]++;
  let win = null, reason = '';
  if (!alive[0] && !alive[1]) { win = -1; reason = 'mutual destruction'; }
  else if (!alive[0]) win = 1;
  else if (!alive[1]) win = 0;
  else if (PVP.time <= 0) { win = alive[0] === alive[1] ? -1 : (alive[0] > alive[1] ? 0 : 1); reason = 'time'; }
  return win === null ? null : { t: 'rend', win, reason };
}
/** Co-op: over when the wave is dead or the party is. Enemies are checked first
 *  so that shooting the last tank and going up with it still counts as a clear. */
function coopVerdict() {
  let party = 0, enemies = 0;
  for (const t of tanks) { if (!t.alive) continue; if (t.isPlayer) party++; else enemies++; }
  if (!enemies) return { t: 'lend', cleared: 1, reason: '' };
  if (!party) return { t: 'lend', cleared: 0, reason: 'party wiped' };
  return null;
}
const VERDICTS = { bracket: versusVerdict, teams: versusVerdict, coop: coopVerdict };

/** The arena host, and only the arena host, decides a round is over — then says
 *  so once and lets the server work out what it was worth. The half second of
 *  grace is what makes mutual destruction read as a draw instead of as a win for
 *  whoever's explosion resolved one frame earlier; the verdict is recomputed
 *  right up to the moment it is sent, so a late death still lands. */
function pvpJudgeRound(dt) {
  if (PVP.reported) return;
  const verdict = (VERDICTS[PVP.kind] || versusVerdict)();
  if (!verdict) { PVP.pending = null; return; }
  if (!PVP.pending) { PVP.pending = { t: 0.55 }; return; }
  PVP.pending.t -= dt;
  if (PVP.pending.t <= 0) {
    PVP.reported = true; PVP.live = false;
    netSend(verdict);
  }
}

function pvpSendWorld() {
  if (!NET.on) return;
  const tk = tanks.map(t => [Math.round(t.x), Math.round(t.y), Math.round(t.body * 100),
    Math.round(t.turret * 100), (t.alive ? 1 : 0) | (t.spawnGuard > 0 ? 2 : 0), t.mines]);
  const bl = bullets.map(b => [b.id, Math.round(b.x), Math.round(b.y)]);
  const mn = mines.map(m => [Math.round(m.x), Math.round(m.y), m.t < 1.2 ? 1 : 0]);
  const msg = { t: 'w', k: ++PVP.seq, tk, bl, mn, ti: Math.round(PVP.time * 10) };
  if (PVP.broke.length) { msg.dg = PVP.broke.slice(); PVP.broke.length = 0; }
  // once a second, the full list of shattered blocks, so a late joiner or a
  // dropped packet cannot leave someone shooting at a wall that is not there
  if (++PVP.keyAcc >= 30) { PVP.keyAcc = 0; if (PVP.brokeAll.length) msg.bk = PVP.brokeAll.slice(); }
  netSend(msg);
}

/** killTank() hands PVP every death in the arena. Only the arena host may report
 *  one, and it reports nothing but the fact: the server owns what it was worth.
 *  `k` is 0 when nobody scoreable did it — an enemy tank, or your own mine. */
function pvpOnKill(t, killer) {
  if (t === PVP.myTank) SFX.dead();
  if (!PVP.sim || PVP.reported) return;
  const by = (killer && killer.id) || 0;
  if (t.isPlayer) netSend({ t: 'frag', v: t.id, k: by });
  else netSend({ t: 'ekill', k: by, p: t.def.pts || 100 });
}
window.pvpOnKill = pvpOnKill;

// ------------------------------------------------------------------ arena guest
function pvpBreakLocal(i) {
  const c = i % COLS, r = Math.floor(i / COLS);
  if (r < 0 || r >= ROWS || c < 0 || c >= COLS || grid[r][c] === 0) return;
  breakCell(c, r);
}
function pvpApplyWorld(m) {
  if (PVP.sim || G.mode !== 'pvp') return;
  if (PVP.snapCur && m.k <= PVP.snapCur.k) return;         // out of order, ignore
  PVP.snapPrev = PVP.snapCur || m; PVP.tPrev = PVP.snapCur ? PVP.tCur : performance.now() - 33;
  PVP.snapCur = m; PVP.tCur = performance.now();
  if (m.dg) for (const i of m.dg) pvpBreakLocal(i);
  if (m.bk) for (const i of m.bk) pvpBreakLocal(i);
  if (m.ti != null) PVP.time = m.ti / 10;
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i], e = m.tk[i];
    if (!e) continue;
    const alive = (e[4] & 1) !== 0;
    if (t.alive && !alive) {
      t.alive = false;
      boomSmall(e[0], e[1], t.def.color); SFX.pop(); shake = Math.max(shake, 9);
      if (t === PVP.myTank) SFX.dead();
    } else if (!t.alive && alive) { t.alive = true; t.x = e[0]; t.y = e[1]; }
    t.mines = e[5];
  }
}

/** Runs instead of the simulation on every machine that is not the arena host. */
function pvpClientStep(dt) {
  PVP.blink += dt;
  if (PVP.live) PVP.time = Math.max(0, PVP.time - dt);
  const cur = PVP.snapCur;
  if (cur) {
    const prev = PVP.snapPrev || cur;
    const span = Math.max(16, PVP.tCur - PVP.tPrev);
    // render one snapshot in the past, so there is always a pair to sit between
    const a = clamp((performance.now() - span - PVP.tPrev) / span, 0, 1.8);
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i], c = cur.tk[i], p = (prev.tk && prev.tk[i]) || c;
      if (!c) continue;
      const x = p[0] + (c[0] - p[0]) * a, y = p[1] + (c[1] - p[1]) * a;
      t.spawnGuard = (c[4] & 2) ? 0.5 : 0;
      if (t === PVP.myTank && t.alive) { t.authX = x; t.authY = y; continue; }
      t.x = x; t.y = y;
      t.body = lerpAngle(p[2] / 100, c[2] / 100, a);
      t.turret = lerpAngle(p[3] / 100, c[3] / 100, a);
      if (t.alive) stampTread(t);
    }
    pvpGhostBullets(cur, prev, a);
    mines.length = 0;
    for (const e of cur.mn) mines.push({ x: e[0], y: e[1], t: e[2] ? 0.6 : 2.0, blink: PVP.blink });
  }

  // your own tank is simulated locally so aiming and driving stay instant, then
  // pulled gently back onto whatever the arena host says actually happened
  const t = PVP.myTank;
  if (t && t.alive) {
    if (G.freeze <= 0) {
      const inp = readLocalInput(t);
      moveTank(t, inp, dt);
      if (inp.mine) PVP.mineCount++;
      PVP.inp = { mx: +inp.mx.toFixed(2), my: +inp.my.toFixed(2),
                  a: +inp.aim.toFixed(3), f: inp.fire ? 1 : 0, mc: PVP.mineCount };
    }
    if (t.authX != null) {
      const dx = t.authX - t.x, dy = t.authY - t.y, d = Math.hypot(dx, dy);
      if (d > 60) { t.x = t.authX; t.y = t.authY; }
      else if (d > 0.5) { t.x += dx * 0.14; t.y += dy * 0.14; }
    }
    stampTread(t);
  }
  PVP.sendAcc += dt;
  if (PVP.sendAcc >= 1 / 30) { PVP.sendAcc = 0; if (PVP.inp) netSend(Object.assign({ t: 'i' }, PVP.inp)); }
}
window.pvpClientStep = pvpClientStep;

function pvpGhostBullets(cur, prev, a) {
  const pm = new Map();
  if (prev.bl) for (const e of prev.bl) pm.set(e[0], e);
  bullets.length = 0;
  const seen = new Set();
  for (const e of cur.bl) {
    const id = e[0], p = pm.get(id) || e;
    seen.add(id);
    let g = PVP.ghostBullets.get(id);
    if (!g) { g = { id, r: 4, color: '#ffe08a', trail: [] }; PVP.ghostBullets.set(id, g); }
    g.x = p[1] + (e[1] - p[1]) * a;
    g.y = p[2] + (e[2] - p[2]) * a;
    g.trail.push({ x: g.x, y: g.y }); if (g.trail.length > 9) g.trail.shift();
    bullets.push(g);
  }
  for (const id of [...PVP.ghostBullets.keys()]) if (!seen.has(id)) PVP.ghostBullets.delete(id);
}

// ------------------------------------------------------------------ pvp results
function pvpFrag(victim, killer) {
  const self = !killer || killer === victim;
  PVP.feed.push({
    v: playerName(victim), vc: tankColor(victim),
    k: self ? null : playerName(killer), kc: self ? null : tankColor(killer),
    // in co-op the only way to appear on the left of this line is friendly fire
    sep: pvpCoop() ? '  team-slopped  ' : '  ⌁  ',
    solo: self ? (pvpCoop() ? ' went down' : ' slopped themselves') : '',
    t: 4.5
  });
  if (PVP.feed.length > 6) PVP.feed.shift();
}
function pvpRoundResult(m) {
  PVP.live = false; PVP.reported = true;
  if (PVP.match) PVP.match.wins = m.wins;
  if (m.win === 0 || m.win === 1) {
    const won = PVP.myTank && PVP.myTank.team === m.win;
    pvpBanner(pvpSideName(m.win) + ' TAKES IT',
      m.reason === 'forfeit' ? 'by forfeit' : (m.wins[0] + ' — ' + m.wins[1]),
      won ? '#5ee27a' : pvpColor(m.win), 3.0);
    SFX[won ? 'clear' : 'dead']();
  } else {
    pvpBanner('DRAW', m.reason || 'nobody left standing', '#8b95a5', 3.0);
  }
}
/** co-op: the server has ruled on a level. Nobody leaves the arena — you watch
 *  the aftermath, then the next maze is built under you. */
function coopLevelResult(m) {
  PVP.live = false; PVP.reported = true;
  PVP.partyScore = m.score | 0;
  PVP.level = m.level | 0;
  if (m.cleared) {
    pvpBanner('LEVEL CLEARED',
      m.done ? 'that was the last one' : 'up next: level ' + (PVP.level + 1), '#5ee27a', 3.0);
    SFX.clear();
  } else {
    pvpBanner('PARTY WIPED', m.reason === 'stalled' ? 'arena stalled — replaying'
      : 'level ' + (PVP.level + 1) + ', again', '#ff6b6b', 3.0);
    SFX.dead();
  }
}

function pvpMatchResult(m) {
  const names = (m.names && m.names.w || []).join(' + ');
  const iWon = m.winners.includes(NET.id);
  pvpBanner(m.label + ': ' + (names || '???'),
    iWon ? 'you are through' : (m.wins[0] + ' — ' + m.wins[1]), iWon ? '#5ee27a' : '#ffd166', 4.2);
  if (m.winners.includes(NET.id)) toast('you won the ' + m.label.toLowerCase(), '#5ee27a');
  else if (m.losers.includes(NET.id)) toast('knocked out in the ' + m.label.toLowerCase(), '#ff6b6b');
  PVP.live = false; PVP.match = null;
  G.scene = 'pvpgap'; G.mode = '1p'; netFit();
}

// ------------------------------------------------------------------ input
const nameEl = () => document.getElementById('nameInput');
function showNameEntry(intent) {
  NET.intent = FORMATS.includes(intent) ? intent : 'race';
  G.scene = 'nameentry'; VWset(W);
  const el = nameEl();
  el.style.display = 'block';
  el.value = localStorage.getItem('tankslop_name') || '';
  setTimeout(() => { el.focus(); el.select(); }, 0);
}
window.showNameEntry = showNameEntry;
function hideNameEntry() { const el = nameEl(); if (el) { el.style.display = 'none'; el.blur(); } }

function netKeys(pressed, keys) {
  if (G.scene === 'nameentry') {
    // Drain the confirm keys. The name box is a DOM input that swallows its own
    // Enter, but if it ever loses focus the press lands on the window instead and
    // sits in the queue — and the very next scene is the lobby, where Enter
    // starts the game for the whole room.
    pressed('Enter'); pressed('NumpadEnter'); pressed('Space');
    if (pressed('Escape')) { hideNameEntry(); G.scene = 'menu'; VWset(W); }
    return true;
  }
  if (G.scene === 'lobby') {
    if (pressed('Space')) { NET.ready = !NET.ready; netSend({ t: 'ready', v: NET.ready }); }
    if (pressed('Enter') || pressed('NumpadEnter')) { if (isHost()) netSend({ t: 'start' }); }
    if (pressed('KeyM') && isHost()) {
      netSend({ t: 'format', v: FORMATS[(FORMATS.indexOf(NET.format) + 1) % FORMATS.length] });
    }
    if (pressed('KeyT') && NET.format === 'teams') {
      const mine = me(); netSend({ t: 'team', v: mine && mine.team ? 0 : 1 });
    }
    if (pressed('Escape')) { netLeave(); }
    return true;
  }
  if (G.scene === 'spectate') {
    if (pressed('Tab')) cycleFocus(1);
    if (pressed('Escape')) netLeave();
    return true;
  }
  if (G.scene === 'pvpgap') {
    if (pressed('Escape')) netLeave();
    return true;
  }
  if (G.scene === 'results') {
    if (pressed('Enter') || pressed('NumpadEnter')) { if (isHost()) netSend({ t: 'lobby' }); }
    if (pressed('Escape')) netLeave();
    return true;
  }
  // during your own run
  if (NET.on && G.mode === 'race' && G.scene === 'play') { if (pressed('Tab')) cycleFocus(1); }
  return false;
}
window.netKeys = netKeys;

function cycleFocus(dir) {
  const list = allRacers().filter(p => p.id !== NET.id || !NET.racer).map(p => p.id);
  if (!list.length) { NET.focus = null; return; }
  const i = list.indexOf(NET.focus);
  NET.focus = list[(i + dir + list.length) % list.length];
}
function netLeave() {
  if (NET.ws) { try { NET.ws.close(); } catch (e) {} }
  NET.on = false; NET.ws = null; NET.players = []; NET.peers.clear();
  pvpReset();
  G.mode = '1p'; G.scene = 'menu'; VWset(W);
}
window.netLeave = netLeave;

// click a tile to watch that racer
addEventListener('mousedown', (e) => {
  if (!NET.on) return;
  const cv = document.getElementById('c'), r = cv.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * cv.width;
  const y = (e.clientY - r.top) / r.height * cv.height;
  for (const box of NET.hitboxes || []) {
    if (x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h) { NET.focus = box.id; return; }
  }
});

// ------------------------------------------------------------------ drawing
function slotColor(p) { return p && p.slot >= 0 ? SLOT_COLORS[p.slot % SLOT_COLORS.length] : '#8b95a5'; }

function drawMini(px, py, scale, p) {
  const peer = p.id === NET.id ? null : NET.peers.get(p.id);
  const g = peer ? peer.grid : null;
  const snap = peer ? peer.snap : null;
  const w = W * scale, h = H * scale;
  ctx.save();
  ctx.beginPath(); ctx.rect(px, py, w, h); ctx.clip();
  ctx.translate(px, py); ctx.scale(scale, scale);
  ctx.fillStyle = '#191d25'; ctx.fillRect(0, 0, W, H);

  if (p.id === NET.id && G.mode === 'race') {
    // your own arena, live
    ctx.drawImage(floorCv, 0, 0);
    drawWalls();
    for (const m of mines) drawMine(m);
    for (const t of tanks) if (t.alive) drawTank(t);
    for (const b of bullets) drawBullet(b);
  } else if (g) {
    // A peer's maze only changes on a new level or a shattered block, so it is
    // cached per peer. Re-walking 576 cells x 3 peers every frame was pure waste.
    if (peer.mazeKey !== g) {
      if (!peer.mazeCv) { peer.mazeCv = document.createElement('canvas'); peer.mazeCv.width = W; peer.mazeCv.height = H; }
      const mc = peer.mazeCv.getContext('2d');
      mc.clearRect(0, 0, W, H);
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
        const v = g.charCodeAt(r * COLS + c) - 48;
        if (!v) { if ((r + c) % 2 === 0) { mc.fillStyle = '#1d222b'; mc.fillRect(c * CELL, r * CELL, CELL, CELL); } continue; }
        mc.fillStyle = v === 1 ? '#4b5466' : '#a4763d';
        mc.fillRect(c * CELL, r * CELL, CELL, CELL);
      }
      peer.mazeKey = g;
    }
    ctx.drawImage(peer.mazeCv, 0, 0);
    if (snap) {
      for (const m of snap.mn || []) {
        ctx.fillStyle = m[2] ? '#ff4d4d' : '#7a3030';
        ctx.beginPath(); ctx.arc(m[0], m[1], 9, 0, TAU); ctx.fill();
      }
      for (const t of snap.tk || []) {
        const key = TYPE_KEYS[t[4]] || 'brown';
        const col = (TYPES[key] || TYPES.brown).color;
        ctx.save(); ctx.translate(t[0], t[1]);
        ctx.rotate(t[2] / 100);
        ctx.fillStyle = 'rgba(0,0,0,.35)'; ctx.fillRect(-15, -15, 30, 30);
        ctx.fillStyle = col; ctx.fillRect(-13, -11, 26, 22);
        ctx.rotate(-t[2] / 100); ctx.rotate(t[3] / 100);
        ctx.fillStyle = 'rgba(0,0,0,.55)'; ctx.fillRect(0, -4, 26, 8);
        ctx.restore();
        if (t[5]) { ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(t[0], t[1], 22, 0, TAU); ctx.stroke(); }
      }
      for (const b of snap.bl || []) {
        ctx.fillStyle = '#fff6d8'; ctx.beginPath(); ctx.arc(b[0], b[1], 7, 0, TAU); ctx.fill();
      }
    }
  } else {
    ctx.fillStyle = '#39414f'; ctx.font = 'bold 46px ui-monospace,monospace'; ctx.textAlign = 'center';
    ctx.fillText('NO SIGNAL', W / 2, H / 2);
  }
  ctx.restore();

  // status wash
  if (p.out) { ctx.fillStyle = 'rgba(120,20,20,0.42)'; ctx.fillRect(px, py, w, h); }
  else if (p.done) { ctx.fillStyle = 'rgba(20,110,50,0.35)'; ctx.fillRect(px, py, w, h); }

  // label bar — clamped so it stays a strip at full-screen scale, not a billboard
  const bh = Math.max(16, Math.min(26, h * 0.13));
  ctx.fillStyle = 'rgba(6,8,12,0.82)'; ctx.fillRect(px, py + h - bh, w, bh);
  const fs = Math.max(10, Math.round(bh * 0.6));
  ctx.font = 'bold ' + fs + 'px ui-monospace,monospace'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillStyle = slotColor(p);
  ctx.fillText(p.name + (p.id === NET.id ? ' (you)' : ''), px + 6, py + h - bh / 2);
  ctx.textAlign = 'right';
  ctx.fillStyle = p.out ? '#ff6b6b' : (p.done ? '#5ee27a' : '#e8ecf1');
  const tag = p.out ? 'OUT L' + (p.level + 1) : (p.done ? 'FINISHED' : 'L' + (p.level + 1) + ' · ' + p.score);
  ctx.fillText(tag, px + w - 6, py + h - bh / 2);

  // progress strip
  const prog = Math.min(1, p.level / NET.totalLevels);
  ctx.fillStyle = '#20242e'; ctx.fillRect(px, py + h - bh - 3, w, 3);
  ctx.fillStyle = slotColor(p); ctx.fillRect(px, py + h - bh - 3, w * prog, 3);

  ctx.strokeStyle = NET.focus === p.id ? slotColor(p) : '#39414f';
  ctx.lineWidth = NET.focus === p.id ? 2.5 : 1.5;
  ctx.strokeRect(px + 0.5, py + 0.5, w - 1, h - 1);
  (NET.hitboxes = NET.hitboxes || []).push({ x: px, y: py, w, h, id: p.id });
}

function drawStandings(x, y, w) {
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 11px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('STANDINGS', x, y);
  let yy = y + 18;
  ranked().forEach((p, i) => {
    const hi = p.id === NET.id;
    ctx.fillStyle = hi ? 'rgba(255,209,102,0.10)' : 'rgba(255,255,255,0.03)';
    ctx.fillRect(x, yy - 9, w, 20);
    ctx.font = 'bold 12px ui-monospace,monospace';
    ctx.fillStyle = '#5f6874'; ctx.fillText(String(i + 1), x + 4, yy + 1);
    ctx.fillStyle = slotColor(p);
    ctx.fillText(p.name.slice(0, 9), x + 20, yy + 1);
    ctx.textAlign = 'right';
    ctx.fillStyle = p.out ? '#ff6b6b' : (p.done ? '#5ee27a' : '#c3cad4');
    ctx.fillText('L' + (p.level + 1) + '  ' + p.score, x + w - 4, yy + 1);
    ctx.textAlign = 'left';
    yy += 23;
  });
}

function drawToasts(x, y, w) {
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = 'bold 12px ui-monospace,monospace';
  let yy = y;
  for (const t of NET.toasts) {
    ctx.globalAlpha = Math.min(1, t.t / 0.8);
    ctx.fillStyle = 'rgba(6,8,12,0.7)'; ctx.fillRect(x, yy - 9, w, 19);
    ctx.fillStyle = t.color; ctx.fillText(t.msg.slice(0, 34), x + 5, yy + 1);
    ctx.globalAlpha = 1;
    yy += 22;
  }
}

/** right-hand rail during your own race run */
function netSidebar() {
  const x = W;
  ctx.fillStyle = '#12151c'; ctx.fillRect(x, 0, PANEL, H);
  ctx.fillStyle = '#1b1f28'; ctx.fillRect(x, 0, PANEL, 30);
  ctx.font = 'bold 13px ui-monospace,monospace'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillStyle = '#ffd166'; ctx.fillText('LAN RACE', x + 10, 15);
  ctx.textAlign = 'right'; ctx.fillStyle = '#8b95a5';
  ctx.fillText(allRacers().length + ' RACERS', x + PANEL - 10, 15);
  ctx.strokeStyle = '#2a303c'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x + 1, 0); ctx.lineTo(x + 1, H); ctx.stroke();

  const others = otherRacers();
  const tw = PANEL - 20, s = tw / W, th = H * s;
  let y = 40;
  for (let i = 0; i < 3; i++) {
    if (others[i]) drawMini(x + 10, y, s, others[i]);
    else {
      ctx.fillStyle = '#171b23'; ctx.fillRect(x + 10, y, tw, th);
      ctx.strokeStyle = '#242a35'; ctx.lineWidth = 1.5; ctx.strokeRect(x + 10.5, y + 0.5, tw - 1, th - 1);
      ctx.fillStyle = '#3a4150'; ctx.font = 'bold 12px ui-monospace,monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('EMPTY SLOT', x + 10 + tw / 2, y + th / 2);
    }
    y += th + 8;
  }
  drawStandings(x + 10, y + 8, tw);
  drawToasts(14, H - 96, 340);
}
window.netSidebar = netSidebar;

// ------------------------------------------------------------------ pvp hud
function pvpHud() {
  ctx.save();
  ctx.textBaseline = 'middle';
  if (pvpCoop()) coopBar(); else versusBar();
  pvpDrawFeed();
  pvpDrawMines();
  ctx.restore();
  pvpChrome();
}
window.pvpHud = pvpHud;

function versusBar() {
  const m = PVP.match;
  ctx.fillStyle = 'rgba(8,10,14,0.82)'; ctx.fillRect(0, 0, W, 42);

  if (m) {
    ctx.font = 'bold 17px ui-monospace,monospace';
    ctx.textAlign = 'left'; ctx.fillStyle = pvpColor(0);
    ctx.fillText(pvpSideName(0).slice(0, 24), 16, 18);
    ctx.textAlign = 'right'; ctx.fillStyle = pvpColor(1);
    ctx.fillText(pvpSideName(1).slice(0, 24), W - 16, 18);

    ctx.textAlign = 'center';
    ctx.font = 'bold 22px ui-monospace,monospace'; ctx.fillStyle = '#e8ecf1';
    ctx.fillText(m.wins[0] + '  —  ' + m.wins[1], W / 2, 17);
    ctx.font = 'bold 11px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
    ctx.fillText((m.label || '') + '  ·  ROUND ' + m.round + '  ·  FIRST TO ' + PVP.target, W / 2, 34);

    // win pips either side of the score
    for (let s = 0; s < 2; s++) for (let i = 0; i < PVP.target; i++) {
      const x = s ? W / 2 + 96 + i * 15 : W / 2 - 96 - i * 15;
      ctx.fillStyle = i < m.wins[s] ? pvpColor(s) : '#2a303c';
      ctx.beginPath(); ctx.arc(x, 17, 5, 0, TAU); ctx.fill();
    }
    // round clock
    const frac = clamp(PVP.time / (PVP.dur || 75), 0, 1);
    ctx.fillStyle = '#20242e'; ctx.fillRect(0, 42, W, 3);
    ctx.fillStyle = PVP.time < 15 ? '#ff6b6b' : '#5f6874'; ctx.fillRect(0, 42, W * frac, 3);
  }
}

/** Co-op has no score line and no clock — what you need to know is how much wave
 *  is left, how far through the campaign you are, and who is still standing. */
function coopBar() {
  const left = tanks.reduce((n, t) => n + (!t.isPlayer && t.alive ? 1 : 0), 0);
  ctx.fillStyle = 'rgba(8,10,14,0.82)'; ctx.fillRect(0, 0, W, 42);
  ctx.font = 'bold 17px ui-monospace,monospace'; ctx.textAlign = 'left';
  ctx.fillStyle = '#e8ecf1';
  ctx.fillText('LEVEL ' + (PVP.level + 1) + '/' + NET.totalLevels, 16, 20);
  ctx.fillStyle = left ? '#ffd166' : '#5ee27a';
  ctx.fillText('ENEMIES ' + left, 196, 20);
  ctx.textAlign = 'center'; ctx.font = 'bold 11px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText('CO-OP CAMPAIGN  ·  CLEAR EVERY TANK  ·  FRIENDLY FIRE IS ON', W / 2, 20);
  ctx.textAlign = 'right'; ctx.font = 'bold 15px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText('PARTY ' + PVP.partyScore, W - 16, 20);
  ctx.fillStyle = '#20242e'; ctx.fillRect(0, 42, W, 3);
  ctx.fillStyle = '#5ee27a';
  ctx.fillRect(0, 42, W * clamp(PVP.level / NET.totalLevels, 0, 1), 3);
  coopPartyStrip();
}

/** one chip per party member: colour, name, lives left, dimmed while down */
function coopPartyStrip() {
  const ids = PVP.ids;
  if (!ids.length) return;
  const x0 = 200, cw = Math.min(148, (W - x0 - 16) / ids.length);
  ids.forEach((id, i) => {
    const t = tanks.find(k => k.id === id), p = playerOf(id);
    const down = !t || !t.alive, lives = p ? p.lives : 0;
    const x = x0 + i * cw;
    ctx.globalAlpha = down ? 0.42 : 1;
    ctx.fillStyle = 'rgba(6,8,12,0.72)';
    ctx.beginPath(); ctx.roundRect(x, H - 34, cw - 6, 24, 6); ctx.fill();
    ctx.fillStyle = coopColor(id);
    ctx.beginPath(); ctx.arc(x + 13, H - 22, 5, 0, TAU); ctx.fill();
    ctx.font = 'bold 11px ui-monospace,monospace'; ctx.textAlign = 'left';
    ctx.fillStyle = id === NET.id ? '#ffd166' : '#c3cad4';
    ctx.fillText((p ? p.name : '?').slice(0, 7), x + 24, H - 22);
    for (let k = 0; k < 3; k++) {
      ctx.fillStyle = k < lives ? '#ff6b6b' : '#3a4150';
      ctx.beginPath(); ctx.arc(x + cw - 38 + k * 11, H - 22, 3.5, 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;
  });
}

/** banner, countdown and spectator note — the same on every format */
function pvpChrome() {
  if (PVP.banner) {
    // a centred plate, not a full-width band: the spawn corners are exactly
    // where the band used to fall, and you need to see who you are shooting at
    const b = PVP.banner, a = clamp(b.t / 0.7, 0, 1);
    ctx.save(); ctx.globalAlpha = a; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = 'bold 54px ui-monospace,monospace';
    const pw = Math.max(360, ctx.measureText(b.big).width + 90);
    ctx.fillStyle = 'rgba(6,8,12,0.78)';
    ctx.beginPath(); ctx.roundRect(W / 2 - pw / 2, H / 2 - 76, pw, b.sub ? 116 : 84, 14); ctx.fill();
    ctx.lineWidth = 8; ctx.strokeStyle = 'rgba(0,0,0,0.6)';
    ctx.strokeText(b.big, W / 2, H / 2 - 30); ctx.fillStyle = b.color; ctx.fillText(b.big, W / 2, H / 2 - 30);
    if (b.sub) { ctx.font = 'bold 17px ui-monospace,monospace'; ctx.fillStyle = '#c3cad4'; ctx.fillText(b.sub, W / 2, H / 2 + 18); }
    ctx.restore();
  }
  if (G.freeze > 0) {
    ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.globalAlpha = clamp(G.freeze, 0, 1);
    ctx.font = 'bold 84px ui-monospace,monospace';
    ctx.lineWidth = 9; ctx.strokeStyle = 'rgba(0,0,0,0.65)';
    const n = Math.max(1, Math.ceil(G.freeze));
    ctx.strokeText(n, W / 2, H / 2 + 122); ctx.fillStyle = '#ffe9a8'; ctx.fillText(n, W / 2, H / 2 + 122);
    ctx.restore();
  }
  if (!PVP.myTank) {
    ctx.save(); ctx.textAlign = 'center'; ctx.font = 'bold 13px ui-monospace,monospace';
    ctx.fillStyle = '#ff9c3d';
    ctx.fillText(pvpCoop() ? 'WATCHING — YOU ARE OUT OF LIVES'
                           : 'WATCHING — YOU ARE NOT IN THIS MATCH', W / 2, H - 46);
    ctx.restore();
  }
}

function pvpDrawFeed() {
  ctx.textAlign = 'right'; ctx.font = 'bold 12px ui-monospace,monospace';
  let y = 62;
  for (const f of PVP.feed) {
    ctx.globalAlpha = Math.min(1, f.t / 0.8);
    const txt = f.k ? f.k + f.sep + f.v : f.v + f.solo;
    const w = ctx.measureText(txt).width + 16;
    ctx.fillStyle = 'rgba(6,8,12,0.7)'; ctx.fillRect(W - 12 - w, y - 10, w, 20);
    if (f.k) {
      ctx.fillStyle = f.kc;
      ctx.fillText(f.k, W - 20 - ctx.measureText(f.sep + f.v).width, y);
      ctx.fillStyle = '#8b95a5'; ctx.fillText(f.sep, W - 20 - ctx.measureText(f.v).width, y);
      ctx.fillStyle = f.vc; ctx.fillText(f.v, W - 20, y);
    } else {
      ctx.fillStyle = f.vc; ctx.fillText(txt, W - 20, y);
    }
    ctx.globalAlpha = 1;
    y += 22;
  }
}
function pvpDrawMines() {
  const t = PVP.myTank;
  if (!t) return;
  ctx.textAlign = 'left'; ctx.font = 'bold 12px ui-monospace,monospace';
  ctx.fillStyle = t.alive ? '#8b95a5' : '#ff6b6b';
  ctx.fillText(t.alive ? 'MINES' : (pvpCoop() ? 'DOWN TILL NEXT LEVEL' : 'DESTROYED'), 16, H - 22);
  if (!t.alive) return;
  for (let i = 0; i < t.def.mines; i++) {
    ctx.fillStyle = i < t.mines ? '#ff4d4d' : '#3a4150';
    ctx.beginPath(); ctx.arc(78 + i * 16, H - 22, 5, 0, TAU); ctx.fill();
  }
}

// ------------------------------------------------------------------ scenes
function wireNameInput() {
  const el = nameEl();
  if (!el) return;
  el.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = el.value.trim();
      if (v) localStorage.setItem('tankslop_name', v);
      hideNameEntry();
      netConnect(v);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideNameEntry(); G.scene = 'menu'; VWset(W);
    }
  });
}
wireNameInput();

function bigBanner(text, sub, color) {
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 15px ui-monospace,monospace';
  ctx.fillStyle = 'rgba(6,8,12,0.8)'; ctx.fillRect(0, 8, W, sub ? 52 : 34);
  ctx.fillStyle = color || '#ffd166'; ctx.fillText(text, W / 2, 24);
  if (sub) { ctx.font = '12px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5'; ctx.fillText(sub, W / 2, 46); }
}

function netRender() {
  ctx.fillStyle = '#0f1219'; ctx.fillRect(0, 0, cv.width, cv.height);
  NET.hitboxes = [];
  if (G.scene === 'nameentry') { drawNameEntry(); return; }
  if (G.scene === 'lobby') { drawLobby(); return; }
  if (G.scene === 'pvpgap') { drawPvpGap(); return; }
  if (G.scene === 'results') { drawResults(); return; }
  // spectate
  if (!NET.racer) {
    // pure spectator: 2x2 wall of every racer
    const s = 0.5, tw = W * s, th = H * s;
    const rs = ranked();
    for (let i = 0; i < 4; i++) {
      const px = (i % 2) * tw, py = Math.floor(i / 2) * th;
      if (rs[i]) drawMini(px, py, s, rs[i]);
      else {
        ctx.fillStyle = '#171b23'; ctx.fillRect(px, py, tw, th);
        ctx.strokeStyle = '#242a35'; ctx.lineWidth = 1.5; ctx.strokeRect(px + .5, py + .5, tw - 1, th - 1);
      }
    }
    bigBanner('SPECTATING · ' + allRacers().length + ' RACERS', 'you joined as a spectator — all four runs at once', '#8b95a5');
  } else {
    const f = playerOf(NET.focus) || ranked()[0];
    if (f) drawMini(0, 0, 1, f);
    const mine = me();
    const who = f ? f.name.toUpperCase() : 'NOBODY';
    let head, color;
    if (mine && mine.done) { head = 'YOU FINISHED — WATCHING ' + who; color = '#5ee27a'; }
    else if (mine && mine.out) { head = 'YOU ARE OUT — WATCHING ' + who; color = '#ff6b6b'; }
    else { head = 'RACE IN PROGRESS — YOU ARE IN THE NEXT ROUND'; color = '#ff9c3d'; }
    bigBanner(head, 'TAB or click a tile to switch racer  ·  ESC to leave', color);
  }
  netSidebar();
}
window.netRender = netRender;

const INTENT_SPLASH = {
  race:    { title: 'LAN RACE',   color: '#ffd166', sub: 'four separate runs · same levels · watch each other suffer' },
  coop:    { title: 'LAN CO-OP',  color: '#4aa3ff', sub: 'one arena · all twenty levels · three lives each' },
  bracket: { title: 'LAN PVP',    color: '#ff6ec7', sub: 'one arena · bracket duels or team battle · no respawns' }
};
function drawNameEntry() {
  const s = INTENT_SPLASH[NET.intent] || INTENT_SPLASH.race;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 54px ui-monospace,monospace'; ctx.fillStyle = s.color;
  ctx.fillText(s.title, W / 2, 190);
  ctx.font = '15px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText(s.sub, W / 2, 232);
  ctx.font = 'bold 18px ui-monospace,monospace'; ctx.fillStyle = '#c3cad4';
  ctx.fillText('type your name, then ENTER', W / 2, 300);
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('ESC to go back', W / 2, 470);
  if (NET.status) { ctx.fillStyle = '#ffd166'; ctx.font = 'bold 15px ui-monospace,monospace'; ctx.fillText(NET.status, W / 2, 508); }
  if (NET.err) {
    ctx.fillStyle = '#ff6b6b'; ctx.font = 'bold 14px ui-monospace,monospace';
    const words = NET.err.split(' '); let line = '', yy = 540;
    for (const w of words) { if ((line + w).length > 52) { ctx.fillText(line, W / 2, yy); yy += 22; line = ''; } line += w + ' '; }
    ctx.fillText(line, W / 2, yy);
  }
}

function formatChips(cx, y) {
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const cw = 152, gap = 12, total = FORMATS.length * cw + (FORMATS.length - 1) * gap;
  let x = cx - total / 2;
  for (const f of FORMATS) {
    const on = NET.format === f;
    ctx.fillStyle = on ? 'rgba(255,209,102,0.12)' : 'rgba(255,255,255,0.03)';
    ctx.beginPath(); ctx.roundRect(x, y, cw, 38, 9); ctx.fill();
    ctx.strokeStyle = on ? '#ffd166' : '#2a303c'; ctx.lineWidth = on ? 2.5 : 1.5; ctx.stroke();
    ctx.font = 'bold 16px ui-monospace,monospace';
    ctx.fillStyle = on ? '#ffd166' : '#5f6874';
    ctx.fillText(FORMAT_LABEL[f], x + cw / 2, y + 20);
    x += cw + gap;
  }
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText(FORMAT_BLURB[NET.format], cx, y + 58);
  ctx.font = 'bold 13px ui-monospace,monospace';
  ctx.fillStyle = isHost() ? '#5ee27a' : '#3a4150';
  ctx.fillText(isHost() ? 'M  change format' : 'the host picks the format', cx, y + 82);
}

function playerChip(x, y, w, h, p, color, extra) {
  ctx.fillStyle = p ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.015)';
  ctx.beginPath(); ctx.roundRect(x, y, w, h, 9); ctx.fill();
  ctx.strokeStyle = p ? color : '#262c36'; ctx.lineWidth = 2; ctx.stroke();
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 18px ui-monospace,monospace';
  ctx.fillStyle = p ? '#e8ecf1' : '#39414f';
  ctx.fillText(p ? p.name : 'waiting for a tank…', x + 14, y + h / 2);
  if (!p) return;
  let tag = x + 26 + ctx.measureText(p.name).width;
  ctx.font = 'bold 12px ui-monospace,monospace';
  if (p.id === NET.hostId) { ctx.fillStyle = '#ffd166'; ctx.fillText('HOST', tag, y + h / 2); tag += 46; }
  if (p.id === NET.id) { ctx.fillStyle = '#8b95a5'; ctx.fillText('you', tag, y + h / 2); }
  ctx.textAlign = 'right';
  ctx.font = 'bold 13px ui-monospace,monospace';
  ctx.fillStyle = p.ready ? '#5ee27a' : '#7f8896';
  ctx.fillText(extra != null ? extra : (p.ready ? 'READY' : 'not ready'), x + w - 14, y + h / 2);
  ctx.textAlign = 'left';
}

function drawLobby() {
  hideNameEntry();
  const CW = cv.width;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 44px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('TANK SLOP  ·  LAN LOBBY', CW / 2, 58);
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText('same wifi, this address:', CW / 2, 92);
  ctx.font = 'bold 22px ui-monospace,monospace'; ctx.fillStyle = '#5ee27a';
  ctx.fillText(location.origin, CW / 2, 118);

  formatChips(CW / 2, 146);

  const ps = allRacers();
  if (NET.format === 'teams') drawTeamLobby(CW, ps);
  else drawListLobby(CW, ps);

  const specs = NET.players.filter(p => !p.racer);
  ctx.textAlign = 'center';
  if (specs.length) {
    ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
    ctx.fillText('spectators: ' + specs.map(s => s.name).join(', ').slice(0, 90), CW / 2, 566);
  }

  const allReady = ps.length > 0 && ps.every(p => p.ready);
  // only the versus formats actually need an opponent
  const enough = (NET.format === 'bracket' || NET.format === 'teams') ? ps.length >= 2 : ps.length >= 1;
  ctx.font = 'bold 19px ui-monospace,monospace';
  ctx.fillStyle = NET.ready ? '#5ee27a' : '#ffd166';
  ctx.fillText(NET.racer ? (NET.ready ? 'SPACE  un-ready' : 'SPACE  ready up') : 'you are a spectator — sit tight', CW / 2, 596);
  if (isHost() && NET.racer) {
    ctx.fillStyle = !enough ? '#ff6b6b' : (allReady ? '#5ee27a' : '#7f8896');
    ctx.fillText(!enough ? 'need at least 2 players for ' + FORMAT_LABEL[NET.format]
      : (allReady ? 'ENTER  START' : 'ENTER  start anyway (' + ps.filter(p => p.ready).length + '/' + ps.length + ' ready)'), CW / 2, 626);
  } else if (NET.racer) {
    ctx.fillStyle = '#7f8896'; ctx.fillText('waiting for the host to start', CW / 2, 626);
  }
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('ESC  leave', CW / 2, 656);
  drawToasts(20, 60, 300);
}

function drawListLobby(CW, ps) {
  const lanes = NET.format === 'race' ? 4 : 8;
  const cols = lanes > 4 ? 2 : 1, rows = lanes / cols;
  const bw = cols === 2 ? 420 : 700, gap = 16, h = 44;
  const x0 = CW / 2 - (cols * bw + (cols - 1) * gap) / 2;
  for (let i = 0; i < lanes; i++) {
    const p = ps.find(q => q.slot === i);
    const cx = x0 + (i % cols) * (bw + gap), cy = 262 + Math.floor(i / cols) * (h + 10);
    playerChip(cx, cy, bw, h, p, slotColor(p));
    if (!p) {
      ctx.textAlign = 'right'; ctx.font = 'bold 12px ui-monospace,monospace'; ctx.fillStyle = '#2a303c';
      ctx.fillText('P' + (i + 1), cx + bw - 14, cy + h / 2);
    }
  }
  ctx.textAlign = 'center'; ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  const foot = 262 + rows * (h + 10) + 10;
  const notes = {
    bracket: 'the draw is shuffled when the host starts — byes go to whoever gets lucky',
    coop: 'one shared arena · the wave grows with the party · no respawns until the level ends',
    race: 'same 20 levels for everyone · 3 lives · furthest level wins, score breaks ties'
  };
  ctx.fillText(notes[NET.format] || notes.race, CW / 2, foot);
}

function drawTeamLobby(CW, ps) {
  const bw = 400, gap = 40, x0 = CW / 2 - bw - gap / 2;
  for (let s = 0; s < 2; s++) {
    const x = x0 + s * (bw + gap);
    ctx.textAlign = 'center'; ctx.font = 'bold 22px ui-monospace,monospace';
    ctx.fillStyle = TEAM_COLORS[s];
    ctx.fillText(TEAM_NAMES[s], x + bw / 2, 262);
    const side = ps.filter(p => (p.team ? 1 : 0) === s);
    for (let i = 0; i < 4; i++) {
      const p = side[i], y = 286 + i * 52;
      playerChip(x, y, bw, 44, p, TEAM_COLORS[s]);
    }
  }
  ctx.textAlign = 'center'; ctx.font = 'bold 14px ui-monospace,monospace';
  ctx.fillStyle = NET.racer ? '#5ee27a' : '#3a4150';
  ctx.fillText('T  switch sides', CW / 2, 512);
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('no respawns — wipe the other team to take the round. friendly fire is ON.', CW / 2, 538);
}

// ------------------------------------------------------------------ bracket art
function drawBracket(x, y, w, h) {
  const b = PVP.bracket;
  if (!b || !b.rounds.length) return;
  const cols = b.rounds.length;
  const colW = w / (cols + 0.6), boxW = Math.min(190, colW - 18), boxH = 44;
  for (let r = 0; r < cols; r++) {
    const ms = b.rounds[r], slotH = h / ms.length;
    ctx.textAlign = 'center'; ctx.font = 'bold 11px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
    ctx.fillText(r === cols - 1 ? 'FINAL' : (cols - r === 2 ? 'SEMIS' : 'ROUND ' + (r + 1)),
      x + r * colW + boxW / 2, y - 12);
    ms.forEach((m, i) => {
      const bx = x + r * colW, by = y + i * slotH + slotH / 2 - boxH / 2;
      const current = (r === b.ri && i === b.mi && !m.winner);
      ctx.fillStyle = current ? 'rgba(255,209,102,0.10)' : 'rgba(255,255,255,0.035)';
      ctx.beginPath(); ctx.roundRect(bx, by, boxW, boxH, 7); ctx.fill();
      ctx.strokeStyle = current ? '#ffd166' : '#2a303c'; ctx.lineWidth = current ? 2.5 : 1.2; ctx.stroke();
      ctx.font = 'bold 12px ui-monospace,monospace'; ctx.textAlign = 'left';
      [m.a, m.b].forEach((id, k) => {
        const ty = by + 14 + k * 18;
        const won = m.winner != null && m.winner === id;
        const lost = m.winner != null && id != null && m.winner !== id;
        ctx.fillStyle = id == null ? '#2f353f' : (won ? '#5ee27a' : (lost ? '#5f6874' : '#c3cad4'));
        ctx.fillText((id == null ? '— bye —' : playerName(id)).slice(0, 12), bx + 10, ty);
        if (id != null && (m.wins[0] || m.wins[1])) {
          ctx.textAlign = 'right';
          ctx.fillText(String(m.wins[k]), bx + boxW - 10, ty);
          ctx.textAlign = 'left';
        }
      });
      // elbow into the next round
      if (r < cols - 1) {
        const nx = x + (r + 1) * colW, ny = y + (Math.floor(i / 2) * (h / b.rounds[r + 1].length)) + (h / b.rounds[r + 1].length) / 2;
        ctx.strokeStyle = '#242a35'; ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(bx + boxW, by + boxH / 2);
        ctx.lineTo(bx + boxW + (nx - bx - boxW) / 2, by + boxH / 2);
        ctx.lineTo(bx + boxW + (nx - bx - boxW) / 2, ny);
        ctx.lineTo(nx, ny);
        ctx.stroke();
      }
    });
  }
}

const GAP_TITLE = { teams: 'TEAM BATTLE', coop: 'CO-OP CAMPAIGN', bracket: 'THE BRACKET' };

/** between matches: the bracket, the team sheet, or the party sheet */
function drawPvpGap() {
  const CW = cv.width;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 38px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText(GAP_TITLE[PVP.kind] || GAP_TITLE.bracket, CW / 2, 54);

  if (PVP.banner) {
    const b = PVP.banner;
    ctx.font = 'bold 26px ui-monospace,monospace'; ctx.fillStyle = b.color;
    ctx.fillText(b.big, CW / 2, 100);
    if (b.sub) { ctx.font = '14px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5'; ctx.fillText(b.sub, CW / 2, 126); }
  } else {
    ctx.font = '14px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
    ctx.fillText(pvpCoop() ? 'building level ' + (PVP.level + 1) + '…' : 'next match starting…', CW / 2, 104);
  }

  if (pvpCoop()) drawCoopSheet(CW);
  else if (PVP.kind === 'bracket') drawBracket(70, 190, CW - 140, 380);
  else {
    for (let s = 0; s < 2; s++) {
      const x = CW / 2 - 420 + s * 440;
      ctx.textAlign = 'center'; ctx.font = 'bold 24px ui-monospace,monospace'; ctx.fillStyle = TEAM_COLORS[s];
      ctx.fillText(TEAM_NAMES[s], x + 200, 210);
      const side = allRacers().filter(p => (p.team ? 1 : 0) === s);
      side.forEach((p, i) => playerChip(x, 240 + i * 52, 400, 44, p, TEAM_COLORS[s], p.frags + ' frags'));
    }
  }
  ctx.textAlign = 'center'; ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('ESC  leave', CW / 2, H - 30);
  drawToasts(20, 60, 300);
}

/** the party, in two columns: lives left and what each of you has actually shot */
function drawCoopSheet(CW) {
  const ps = allRacers();
  ctx.textAlign = 'center'; ctx.font = 'bold 20px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText('LEVEL ' + (PVP.level + 1) + ' OF ' + NET.totalLevels
    + '   ·   PARTY SCORE ' + PVP.partyScore, CW / 2, 186);
  const bw = 400, gap = 40, x0 = CW / 2 - bw - gap / 2;
  ps.forEach((p, i) => {
    const x = x0 + (i % 2) * (bw + gap), y = 226 + Math.floor(i / 2) * 52;
    const tag = p.lives > 0 ? p.lives + (p.lives === 1 ? ' life' : ' lives') : 'OUT';
    playerChip(x, y, bw, 44, p, PARTY_COLORS[p.slot % PARTY_COLORS.length],
      tag + '  ·  ' + p.frags + ' kills');
  });
}

function drawResults() {
  if (NET.resultKind === 'bracket') return drawBracketResults();
  if (NET.resultKind === 'teams') return drawTeamResults();
  if (NET.resultKind === 'coop') return drawCoopResults();
  const CW = cv.width;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 54px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('RACE OVER', CW / 2, 90);
  const medals = ['#ffd166', '#c3cad4', '#c08e4c', '#5f6874'];
  const bw = 700, bx = (CW - bw) / 2;
  let y = 170;
  ctx.textAlign = 'left';
  NET.standings.forEach((s, i) => {
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.beginPath(); ctx.roundRect(bx, y, bw, 62, 10); ctx.fill();
    ctx.strokeStyle = medals[Math.min(i, 3)]; ctx.lineWidth = i === 0 ? 3 : 1.5; ctx.stroke();
    ctx.font = 'bold 34px ui-monospace,monospace'; ctx.fillStyle = medals[Math.min(i, 3)];
    ctx.fillText('#' + s.place, bx + 20, y + 31);
    ctx.font = 'bold 24px ui-monospace,monospace';
    ctx.fillStyle = s.id === NET.id ? '#ffd166' : '#e8ecf1';
    ctx.fillText(s.name + (s.id === NET.id ? '  (you)' : ''), bx + 110, y + 31);
    ctx.textAlign = 'right';
    ctx.font = 'bold 18px ui-monospace,monospace';
    ctx.fillStyle = s.done ? '#5ee27a' : '#c3cad4';
    ctx.fillText((s.done ? 'CLEARED ALL ' + NET.totalLevels : 'level ' + (s.level + 1)) + '   ' + s.score + ' pts', bx + bw - 20, y + 31);
    ctx.textAlign = 'left';
    y += 72;
  });
  resultsFooter(CW, y + 30);
}

function drawBracketResults() {
  const CW = cv.width, r = NET.result || {};
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 46px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('CHAMPION', CW / 2, 66);
  ctx.font = 'bold 62px ui-monospace,monospace';
  ctx.fillStyle = r.champion === NET.id ? '#5ee27a' : '#e8ecf1';
  ctx.fillText((r.championName || '???').toUpperCase(), CW / 2, 126);

  drawBracket(70, 210, CW - 140, 300);

  const bw = 640, bx = (CW - bw) / 2;
  let y = 540;
  ctx.textAlign = 'left'; ctx.font = 'bold 13px ui-monospace,monospace';
  NET.standings.slice(0, 4).forEach((s, i) => {
    ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(bx, y - 11, bw, 24);
    ctx.fillStyle = ['#ffd166', '#c3cad4', '#c08e4c', '#5f6874'][Math.min(i, 3)];
    ctx.fillText('#' + s.place + '  ' + s.name + (s.id === NET.id ? ' (you)' : ''), bx + 10, y);
    ctx.textAlign = 'right'; ctx.fillStyle = '#8b95a5';
    ctx.fillText(s.frags + ' frags · ' + s.deaths + ' deaths', bx + bw - 10, y);
    ctx.textAlign = 'left';
    y += 28;
  });
  resultsFooter(CW, y + 16);
}

function drawCoopResults() {
  const CW = cv.width, r = NET.result || {};
  const cleared = !!r.cleared, level = r.level | 0;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 46px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('CO-OP CAMPAIGN', CW / 2, 62);
  ctx.font = 'bold 62px ui-monospace,monospace'; ctx.fillStyle = cleared ? '#5ee27a' : '#ff6b6b';
  ctx.fillText(cleared ? 'ALL ' + NET.totalLevels + ' CLEARED' : 'SLOPPED', CW / 2, 124);
  ctx.font = 'bold 22px ui-monospace,monospace'; ctx.fillStyle = '#c3cad4';
  ctx.fillText(cleared ? 'the party score was ' + (r.partyScore | 0)
    : 'the party got to level ' + (level + 1) + '   ·   ' + (r.partyScore | 0) + ' pts', CW / 2, 176);

  const bw = 720, bx = (CW - bw) / 2;
  let y = 232;
  ctx.textAlign = 'left'; ctx.font = 'bold 13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('KILLS', bx + bw - 300, y); ctx.fillText('DEATHS', bx + bw - 200, y);
  ctx.fillText('TEAMKILLS', bx + bw - 100, y);
  y += 22;
  NET.standings.forEach((s, i) => {
    ctx.fillStyle = 'rgba(255,255,255,0.04)';
    ctx.beginPath(); ctx.roundRect(bx, y - 15, bw, 34, 8); ctx.fill();
    ctx.strokeStyle = i === 0 ? '#ffd166' : '#2a303c'; ctx.lineWidth = i === 0 ? 2 : 1;
    ctx.stroke();
    ctx.font = 'bold 15px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
    ctx.fillText('#' + s.place, bx + 14, y);
    ctx.fillStyle = s.id === NET.id ? '#ffd166' : '#e8ecf1';
    ctx.fillText(s.name.slice(0, 12) + (s.id === NET.id ? '  (you)' : ''), bx + 66, y);
    ctx.fillStyle = '#c3cad4';
    ctx.fillText(String(s.frags), bx + bw - 300, y);
    ctx.fillText(String(s.deaths), bx + bw - 200, y);
    ctx.fillStyle = s.tk ? '#ff6b6b' : '#3a4150';
    ctx.fillText(String(s.tk || 0), bx + bw - 100, y);
    y += 40;
  });
  resultsFooter(CW, Math.min(y + 24, H - 60));
}

function drawTeamResults() {
  const CW = cv.width, r = NET.result || {}, wins = r.teamWins || [0, 0];
  const winner = wins[0] === wins[1] ? -1 : (wins[0] > wins[1] ? 0 : 1);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 46px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('TEAM BATTLE OVER', CW / 2, 70);
  ctx.font = 'bold 58px ui-monospace,monospace';
  ctx.fillStyle = winner < 0 ? '#8b95a5' : TEAM_COLORS[winner];
  ctx.fillText(winner < 0 ? 'DRAW' : TEAM_NAMES[winner] + ' WINS', CW / 2, 140);
  ctx.font = 'bold 30px ui-monospace,monospace'; ctx.fillStyle = '#c3cad4';
  ctx.fillText(wins[0] + '  —  ' + wins[1], CW / 2, 188);

  for (let s = 0; s < 2; s++) {
    const x = CW / 2 - 420 + s * 440;
    ctx.textAlign = 'center'; ctx.font = 'bold 22px ui-monospace,monospace'; ctx.fillStyle = TEAM_COLORS[s];
    ctx.fillText(TEAM_NAMES[s], x + 200, 240);
    const side = NET.standings.filter(p => p.team === s);
    ctx.font = 'bold 15px ui-monospace,monospace';
    side.forEach((p, i) => {
      const y = 274 + i * 30;
      ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(x, y - 13, 400, 26);
      ctx.textAlign = 'left'; ctx.fillStyle = p.id === NET.id ? '#ffd166' : '#e8ecf1';
      ctx.fillText(p.name.slice(0, 12), x + 12, y);
      ctx.textAlign = 'right'; ctx.fillStyle = '#8b95a5';
      ctx.fillText(p.frags + ' frags · ' + p.deaths + ' deaths', x + 388, y);
    });
  }
  resultsFooter(CW, 560);
}

function resultsFooter(CW, y) {
  ctx.textAlign = 'center'; ctx.font = 'bold 18px ui-monospace,monospace';
  ctx.fillStyle = isHost() ? '#5ee27a' : '#7f8896';
  ctx.fillText(isHost() ? 'ENTER  back to the lobby' : 'waiting for the host to reset', CW / 2, y);
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('ESC  leave', CW / 2, y + 28);
}
