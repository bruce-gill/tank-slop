# TANK SLOP

A top-down tank game in one HTML file, plus a zero-dependency LAN race server.

Four people, four separate runs, the same twenty levels — and live windows into
everyone else's arena so you can watch exactly how far ahead or behind you are.

![modes: solo, co-op, versus, LAN race](https://img.shields.io/badge/modes-solo%20%C2%B7%20co--op%20%C2%B7%20versus%20%C2%B7%20LAN%20race-informational)

---

## Just want to play?

Open `index.html` in a browser. That's it — no build, no install, no dependencies.

Press **1** for solo, **2** for two-player co-op, **3** for versus.

## Want to race your friends?

One person hosts. You need [Node](https://nodejs.org) 18+ (no `npm install` — there
are no dependencies):

```bash
node server.js          # or: npm start
node server.js 3000     # pick a port
```

It prints the URLs to hand out:

```
  you:              http://localhost:8080
  friends (en0):    http://192.168.1.42:8080
```

Everyone else opens that address in Chrome on the same network, presses **4**,
types a name, and hits **SPACE** to ready up. The host presses **ENTER** to start.

Up to 4 racers; anyone beyond that joins as a spectator and gets a 2×2 wall of all
four runs at once.

---

## The race format

Everyone plays their **own** campaign, at the same time, on **identical** levels.
You are not sharing an arena — you are racing through the same twenty mazes
separately, watching each other struggle.

- Same seeded levels for every player, so it's a fair race
- 3 lives each; run out and you're eliminated
- When you're out, your view flips to full-screen spectate of whoever's leading
  (**TAB** or click a tile to switch racer)
- Furthest level wins, score breaks ties

Level geometry is generated from a seeded PRNG keyed on `race seed + level index`,
so every machine builds byte-identical mazes and enemy placements without the
server having to send a map. Runtime jitter stays unseeded, so the tanks still
behave like tanks.

---

## Controls

| | Player 1 | Player 2 |
|---|---|---|
| Drive | `W` `A` `S` `D` | arrow keys |
| Aim | mouse | movement direction |
| Shoot | click or `Space` | `Right Shift` |
| Mine | `E` | `/` |

Gamepads work too: left stick drives, right stick aims, `RT` shoots, `B` drops a
mine. Pad 1 is player 1, pad 2 is player 2. Keyboard and mouse take priority over
an idle stick, so a drifting controller won't fight you for the turret.

Anywhere: `P` pause · `R` restart level (disabled in a race) · `ESC` back out ·
`F3` fps / frame-time readout

---

## Rules of engagement

- Bullets **bounce off steel** and are consumed by **wood**, which shatters
- Bullets collide with each other
- Mines have a proximity trigger and chain-detonate
- **Friendly fire is on.** Your own mine will absolutely kill you
- Clear every enemy tank to advance

Ten enemy classes on an escalating ladder — brown (turret only) → ash → teal
(fast ricochet) → yellow / purple / white (mine layers) → green (two-bounce
sniper) → black (fast, rapid, two-bounce). The smart ones genuinely solve bank
shots: they sample firing angles, simulate the bounce path, and won't shoot
through a teammate.

Twenty authored waves, then it escalates forever.

---

## Files

| | |
|---|---|
| `index.html` | the whole game — rendering, physics, AI, audio |
| `net.js` | LAN race client: lobby, state sync, spectator views |
| `server.js` | the host: static file server + WebSocket relay |

`server.js` implements the WebSocket handshake and framing directly against
RFC 6455 (~120 lines) specifically so that hosting a game never requires
`npm install`. Clients stream a compact snapshot at 15 Hz — tank transforms,
bullets, mines, plus shattered-wall deltas so watchers see your cork disappear.
No game state is authoritative on the server; it only relays and tracks progress.

---

## Gotchas

- **Keep the tab in the foreground.** Chrome throttles `requestAnimationFrame` in
  background tabs, so an alt-tabbed player's game crawls and their tile freezes for
  everyone watching. This is browser behavior, not something the game can override.
- **Firewall / client isolation.** If nobody can reach your address, either macOS is
  prompting for an incoming-connection allow, or the wifi has client isolation
  turned on (common on guest and corporate networks). A wired connection or a
  phone hotspot both work around it.

---

## Legally distinct

An affectionate tribute to *Wii Play*'s Tanks!, containing zero Nintendo assets —
every sprite is drawn with canvas primitives and every sound is synthesized at
runtime with the Web Audio API. There isn't an image or audio file in the repo.

MIT licensed. Go nuts.
