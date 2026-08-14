# TANK SLOP

A top-down tank game in one HTML file, plus a zero-dependency LAN server.

Race twenty levels side by side in your own arenas, or drop everyone into **one**
arena — to fight it out in a single-elimination 1v1 bracket or blue vs red, or to
take the whole campaign on together.

![modes: solo, co-op, versus, LAN race, LAN pvp, LAN co-op](https://img.shields.io/badge/modes-solo%20%C2%B7%20co--op%20%C2%B7%20versus%20%C2%B7%20LAN%20race%20%C2%B7%20LAN%20pvp%20%C2%B7%20LAN%20co--op-informational)

---

## Just want to play?

Open `index.html` in a browser. That's it — no build, no install, no dependencies.

Press **1** for solo, **2** for two-player co-op, **3** for versus.

## Want to play your friends?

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

Everyone else opens that address in Chrome on the same network, presses **4**
(race), **5** (pvp) or **6** (co-op), types a name, and hits **SPACE** to ready up.

The first player in is the host. They pick the format with **M** — `RACE`,
`CO-OP`, `BRACKET` or `TEAMS` — and press **ENTER** to start.

| | players | shape |
|---|---|---|
| `RACE` | 4 (rest spectate) | own campaign each, identical levels |
| `CO-OP` | 8 | one arena, all twenty levels, everyone vs the AI |
| `BRACKET` | 8 | single-elimination 1v1, first to 3 rounds per duel |
| `TEAMS` | 8 | blue vs red, first to 5 rounds |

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

## The co-op campaign

Everyone spawns together at one end of **one shared arena** and the campaign wave
spawns at the other. Clear every enemy tank to move to the next level; clear
twenty and the party has won.

- **Three lives each**, the same as solo
- **No mid-level respawns.** Get hit and you watch the rest of the level from
  where you died — clear it and you are back for the next one
- Lose your last life and you spectate the rest of the run
- If the whole party goes down, that level **replays** — and it costs everybody
  another life
- The wave **scales with the party**: one extra tank per player past the second,
  built by repeating that level's own types, so level 3 with a crowd is still
  level 3 and not level 11
- **Friendly fire is on.** Teamkills get their own column on the results screen

The party is all blue, because nothing on the enemy ladder is blue and "blue means
friendly" needs no explaining. Your own tank has a chevron over it.

The server owns the lives, the levels and the score: the arena host reports
"this tank died" and "the wave is clear", nothing more. Kills are credited per
player, so the results screen settles who was actually shooting and who was
hiding behind the cork.

---

## The pvp formats

Everyone spawns in **one shared arena**. No lives, no respawns: get hit and you
watch the rest of the round from where you died.

**BRACKET** shuffles the entrants into a single-elimination draw — byes are spread
across the bracket rather than clumped — and runs 1v1 duels, first to 3 rounds.
Win and you advance; lose and you're out, but you keep watching. Between matches
everyone gets the live bracket with scores filled in.

**TEAMS** splits the room into blue and red (press **T** in the lobby to switch
sides). Wipe out the other team to take the round, first to 5 takes the match.
Rounds also have a 75-second clock — when it runs out, most tanks left standing
wins, and an even split is a draw that gets replayed.

Both formats are the same match engine: two sides, first to N. The bracket is
just a wrapper that feeds it pairs and advances the winner. Co-op is a second
engine over the same arena — rounds are campaign levels and progress only goes
forward — because the arena itself does not care who is shooting whom.

### How the shared arena works

One client is the **arena host** and runs the physics for everyone. The others
send their controls at 30 Hz and replay the host's world snapshots, interpolating
between the last two so motion stays smooth. Your own tank is simulated locally
as well, so aiming and driving are instant, then eased back onto whatever the
host says actually happened — on a LAN the correction is usually zero pixels.

The maze itself is never transmitted: every machine builds it from the round's
seed with the same PRNG, exactly like race mode. Only the blocks you shatter go
over the wire, plus a full list once a second so a dropped packet can't leave
someone shooting at a wall that isn't there.

In co-op the same trick covers the enemies: the wave falls out of the seed, the
level number and the party size, so nobody has to send a tank list either. AI
tanks then ride the existing snapshot — it carries every tank in the arena by
index and has never cared what kind they are.

The **server** owns tournament structure and every tally — the draw, round wins,
match wins, frags, who advances, and in co-op the lives, levels and party score.
The arena host reports "this side won the round" (or "the wave is clear") and
nothing more, so no client can talk itself into a trophy. If the arena host
disconnects, the server hands the arena to somebody else and replays the round;
if a player in a live match drops, their opponent takes it on forfeit. A co-op
player who drops leaves an undriven hulk in the arena until the level ends —
better than replaying a level because somebody's wifi blinked.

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

Anywhere: `P` pause (disabled in any shared arena — it would freeze your tank for
everyone else) · `R` restart level (disabled online) · `ESC` back out · `F3` fps /
frame-time readout

In the lobby: `SPACE` ready up · `M` change format (host) · `T` switch team ·
`ENTER` start (host)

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
| `net.js` | LAN client: lobby, race sync, shared arena, spectator views |
| `server.js` | the host: static file server, WebSocket relay, tournament state |

`server.js` implements the WebSocket handshake and framing directly against
RFC 6455 (~120 lines) specifically so that hosting a game never requires
`npm install`. Race clients stream a compact snapshot at 15 Hz — tank transforms,
bullets, mines, plus shattered-wall deltas so watchers see your cork disappear;
the arena host streams the same shape at 30 Hz. The server never simulates
anything. In race mode it purely relays; in a shared arena it additionally owns
the bracket, the campaign and every score.

---

## Gotchas

- **Keep the tab in the foreground.** Chrome throttles `requestAnimationFrame` in
  background tabs, so an alt-tabbed player's game crawls and their tile freezes for
  everyone watching. This is browser behavior, not something the game can override.
  It bites hardest in a shared arena: if the *arena host* alt-tabs, the match
  stalls for the whole room until they come back. Worse in co-op than in a duel,
  because a campaign run is twenty levels long rather than thirty seconds.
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
