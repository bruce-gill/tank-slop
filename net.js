/*
 * TANK SLOP — LAN race client.
 * Loaded AFTER the game script, so it can see its top-level bindings
 * (G, tanks, bullets, mines, grid, W, H, CELL, COLS, ROWS, TYPES, spawnLevel, VWset...).
 *
 * Race format: everyone runs their OWN campaign in parallel on identical
 * seeded levels. You watch the others live in the sidebar. Last tank
 * standing / furthest level wins.
 */
"use strict";

const PANEL = 320;
const TYPE_KEYS = Object.keys(TYPES);
const SLOT_COLORS = ['#4aa3ff', '#ff6ec7', '#ffd166', '#5ee27a'];

const NET = {
  on: false, ws: null, id: 0, slot: -1, racer: false, hostId: 0,
  name: '', phase: 'lobby', players: [], peers: new Map(),
  status: '', err: '', standings: [], totalLevels: 20,
  focus: null, ready: false, sendAcc: 0, broke: [], toasts: [], gridSent: -1
};
window.NET = NET;

// ------------------------------------------------------------------ plumbing
function netServed() { return location.protocol === 'http:' || location.protocol === 'https:'; }
function netOwnsScene(s) { return s === 'nameentry' || s === 'lobby' || s === 'spectate' || s === 'results'; }
window.netOwnsScene = netOwnsScene;

function netSend(o) { if (NET.ws && NET.ws.readyState === 1) NET.ws.send(JSON.stringify(o)); }

function peerOf(id) {
  if (!NET.peers.has(id)) NET.peers.set(id, { id, grid: null, snap: null, seen: 0 });
  return NET.peers.get(id);
}
function playerOf(id) { return NET.players.find(p => p.id === id) || null; }
function me() { return playerOf(NET.id); }
function otherRacers() { return NET.players.filter(p => p.racer && p.id !== NET.id); }
function allRacers() { return NET.players.filter(p => p.racer); }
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
  if (!netServed()) { NET.err = 'open the game from the race server (http://host:8080), not the local file'; return; }
  NET.status = 'connecting to ' + location.host + '…';
  let ws;
  try { ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host); }
  catch (e) { NET.err = 'bad server address'; return; }
  NET.ws = ws;
  ws.onopen = () => { NET.on = true; NET.status = ''; netSend({ t: 'hello', name: NET.name }); };
  ws.onerror = () => { NET.err = 'could not reach the race server'; NET.status = ''; };
  ws.onclose = () => {
    NET.on = false; NET.ws = null; NET.peers.clear(); NET.players = [];
    if (netOwnsScene(G.scene) || G.mode === 'race') { NET.status = 'lost the server'; G.scene = 'menu'; VWset(W); }
  };
  ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } netMsg(m); };
}
window.netConnect = netConnect;

function netMsg(m) {
  switch (m.t) {
    case 'welcome':
      NET.id = m.id; NET.slot = m.slot; NET.racer = !!m.racer;
      NET.hostId = m.hostId; NET.phase = m.phase; NET.players = m.players || [];
      NET.standings = m.standings || []; NET.totalLevels = m.totalLevels || 20;
      VWset(W + PANEL);
      G.scene = (m.phase === 'racing' && !NET.racer) ? 'spectate'
              : (m.phase === 'results' ? 'results' : (m.phase === 'racing' ? 'spectate' : 'lobby'));
      if (m.phase === 'racing' && NET.racer) toast('race already running — you are in next round', '#ff9c3d');
      break;
    case 'roster': {
      NET.players = m.players || NET.players;
      NET.hostId = m.hostId; NET.phase = m.phase; NET.totalLevels = m.totalLevels || NET.totalLevels;
      const mine = me(); if (mine) { NET.racer = mine.racer; NET.slot = mine.slot; }
      break;
    }
    case 'lobby':
      NET.phase = 'lobby'; NET.ready = false; NET.peers.clear();
      G.scene = 'lobby'; VWset(W + PANEL);
      break;
    case 'start':
      NET.phase = 'racing'; NET.totalLevels = m.totalLevels || 20; NET.peers.clear(); NET.ready = false;
      NET.toasts.length = 0;
      if (NET.racer) netStartRace(m.seed);
      else { G.scene = 'spectate'; VWset(W + PANEL); }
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
      NET.phase = 'results'; NET.standings = m.standings || [];
      G.scene = 'results';
      break;
    case 'bye':
      NET.peers.delete(m.id);
      if (NET.focus === m.id) NET.focus = null;
      break;
  }
}

// ------------------------------------------------------------------ race hooks
function netStartRace(seed) {
  G.mode = 'race'; G.raceSeed = seed >>> 0;
  G.level = 0; G.lives = 3; G.score = 0; G.vsScore = [0, 0];
  G.levelClear = 0; G.roundEnd = 0;
  NET.gridSent = -1; NET.broke.length = 0; NET.focus = null;
  G.scene = 'play'; VWset(W + PANEL);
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
  if (NET.on && G.mode === 'race') NET.broke.push(r * COLS + c);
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
  G.scene = 'spectate';
  toast('you are out at level ' + (G.level + 1) + ' — watching the rest', '#ff6b6b');
}
window.netOut = netOut;

function netDone() {
  netSend({ t: 'done', level: G.level, score: G.score });
  G.scene = 'spectate';
  toast('YOU CLEARED ALL ' + NET.totalLevels + ' LEVELS', '#5ee27a');
}
window.netDone = netDone;

function netTick(dt) {
  for (let i = NET.toasts.length - 1; i >= 0; i--) { NET.toasts[i].t -= dt; if (NET.toasts[i].t <= 0) NET.toasts.splice(i, 1); }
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

// ------------------------------------------------------------------ input
const nameEl = () => document.getElementById('nameInput');
function showNameEntry() {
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
    if (pressed('Escape')) { hideNameEntry(); G.scene = 'menu'; VWset(W); }
    return true;
  }
  if (G.scene === 'lobby') {
    if (pressed('Space')) { NET.ready = !NET.ready; netSend({ t: 'ready', v: NET.ready }); }
    if (pressed('Enter') || pressed('NumpadEnter')) { if (NET.id === NET.hostId) netSend({ t: 'start' }); }
    if (pressed('Escape')) { netLeave(); }
    return true;
  }
  if (G.scene === 'spectate') {
    if (pressed('Tab')) cycleFocus(1);
    if (pressed('Escape')) netLeave();
    return true;
  }
  if (G.scene === 'results') {
    if (pressed('Enter') || pressed('NumpadEnter')) { if (NET.id === NET.hostId) netSend({ t: 'lobby' }); }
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
function slotColor(p) { return p && p.slot >= 0 ? SLOT_COLORS[p.slot % 4] : '#8b95a5'; }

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

/** right-hand rail during your own run */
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

function drawNameEntry() {
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 54px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('LAN RACE', W / 2, 190);
  ctx.font = '15px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText('four separate runs · same levels · watch each other suffer', W / 2, 232);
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

function drawLobby() {
  hideNameEntry();
  const CW = cv.width;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = 'bold 46px ui-monospace,monospace'; ctx.fillStyle = '#ffd166';
  ctx.fillText('RACE LOBBY', CW / 2, 74);
  ctx.font = '14px ui-monospace,monospace'; ctx.fillStyle = '#8b95a5';
  ctx.fillText('tell your friends to open this in a browser on the same wifi:', CW / 2, 116);
  ctx.font = 'bold 26px ui-monospace,monospace'; ctx.fillStyle = '#5ee27a';
  ctx.fillText(location.origin, CW / 2, 152);

  const bw = 720, bx = (CW - bw) / 2;
  let y = 200;
  ctx.textAlign = 'left';
  for (let i = 0; i < 4; i++) {
    const p = allRacers().find(q => q.slot === i);
    ctx.fillStyle = p ? 'rgba(255,255,255,0.045)' : 'rgba(255,255,255,0.015)';
    ctx.beginPath(); ctx.roundRect(bx, y, bw, 52, 10); ctx.fill();
    ctx.strokeStyle = p ? slotColor(p) : '#262c36'; ctx.lineWidth = 2; ctx.stroke();
    ctx.font = 'bold 15px ui-monospace,monospace';
    ctx.fillStyle = p ? slotColor(p) : '#3a4150';
    ctx.fillText('P' + (i + 1), bx + 18, y + 26);
    ctx.font = 'bold 20px ui-monospace,monospace';
    ctx.fillStyle = p ? '#e8ecf1' : '#39414f';
    ctx.fillText(p ? p.name : 'waiting for a tank…', bx + 66, y + 26);
    if (p) {
      ctx.font = 'bold 14px ui-monospace,monospace';
      if (p.id === NET.hostId) { ctx.fillStyle = '#ffd166'; ctx.fillText('HOST', bx + 330, y + 26); }
      if (p.id === NET.id) { ctx.fillStyle = '#8b95a5'; ctx.fillText('you', bx + 400, y + 26); }
      ctx.textAlign = 'right';
      ctx.fillStyle = p.ready ? '#5ee27a' : '#7f8896';
      ctx.fillText(p.ready ? 'READY' : 'not ready', bx + bw - 18, y + 26);
      ctx.textAlign = 'left';
    }
    y += 62;
  }
  const specs = NET.players.filter(p => !p.racer);
  if (specs.length) {
    ctx.textAlign = 'center'; ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
    ctx.fillText('spectators: ' + specs.map(s => s.name).join(', '), CW / 2, y + 10);
  }

  ctx.textAlign = 'center';
  const rs = allRacers();
  const allReady = rs.length > 0 && rs.every(p => p.ready);
  ctx.font = 'bold 20px ui-monospace,monospace';
  ctx.fillStyle = NET.ready ? '#5ee27a' : '#ffd166';
  ctx.fillText(NET.racer ? (NET.ready ? 'SPACE  un-ready' : 'SPACE  ready up') : 'you are a spectator — sit tight', CW / 2, 508);
  if (NET.id === NET.hostId && NET.racer) {
    ctx.fillStyle = allReady ? '#5ee27a' : '#7f8896';
    ctx.fillText(allReady ? 'ENTER  START THE RACE' : 'ENTER  start anyway (' + rs.filter(p => p.ready).length + '/' + rs.length + ' ready)', CW / 2, 544);
  } else if (NET.racer) {
    ctx.fillStyle = '#7f8896'; ctx.fillText('waiting for the host to start', CW / 2, 544);
  }
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('same 20 levels for everyone · 3 lives · furthest level wins, score breaks ties', CW / 2, 592);
  ctx.fillText('ESC  leave the race', CW / 2, 616);
  drawToasts(20, 60, 300);
}

function drawResults() {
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
  ctx.textAlign = 'center'; ctx.font = 'bold 18px ui-monospace,monospace';
  ctx.fillStyle = NET.id === NET.hostId ? '#5ee27a' : '#7f8896';
  ctx.fillText(NET.id === NET.hostId ? 'ENTER  back to the lobby' : 'waiting for the host to reset', CW / 2, y + 30);
  ctx.font = '13px ui-monospace,monospace'; ctx.fillStyle = '#5f6874';
  ctx.fillText('ESC  leave', CW / 2, y + 58);
}
