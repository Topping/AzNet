# AzNet network simulator

A parameterised, scenario-driven simulator for the AzNet gossip mesh, plus a
replay viewer (`tools/viz/`). It answers two questions for any population you
can describe in a JSON file:

1. **Does it converge?** Posts, replies, votes, certs and digests, over time.
2. **What does it cost Blizzard's chat servers and each client?** Per-client
   TX/RX, total server deliveries by channel and by frame type, wasted whispers.

It complements `test/load-sim.js` (four fixed tiers, fully connected-ish
topology, post convergence only) and does not replace or modify it.

```
node test/sim/run.js --list
node test/sim/run.js --scenario single-guild
node test/sim/run.js --scenario large-realm --players 100000 --duration 600
node test/sim/run.js --scenario low-adoption --engine abstract --sweep adoption.rate=0.02,0.05,0.1,0.2,0.4,0.7,1
node test/sim/run.js --scenario single-guild --calibrate --seeds 3
node test/sim/run.js --scenario raid-night --trace --out out/      # then open tools/viz/index.html
node --test test/sim/sim.test.js
```

Requirements: Node 20+. The full-fidelity engine needs [fengari] (a Lua 5.1 VM
in JS). It is looked up in this order: `$AZNET_FENGARI`, `require('fengari')`,
`<repo>/node_modules/fengari`, then the copy `test/load-sim.js` already uses
under the live AddOns folder. The abstract engine and the tests need nothing.

[fengari]: https://github.com/fengari-lua/fengari

## How it is put together

```
scenario JSON ──► World (lib/world.js)            engine-independent, seeded
                    static : realms, factions, guilds, adoption, friend + BNet graphs, cells
                    dynamic: sessions, movement, parties/raids, combat, AFK, who posts/votes when
                        │ channel membership, events, user actions
                        ▼
              ┌─ LuaEngine (lib/engine-lua.js)       one real Lua VM per AzNet client,
              │                                       unmodified Base/Store/Wire/Sync
              └─ AbstractEngine (lib/engine-abstract.js)  struct-of-arrays model of the
                        │                                 same state machine, no VMs
                        ▼
                 Metrics (lib/metrics.js) ──► summary JSON, time series
                 Trace   (lib/trace.js)   ──► replay trace for tools/viz
```

Both engines are driven by the *same* world timeline for a given seed, and
report through the same `Metrics` object, so their numbers are directly
comparable (`--calibrate`).

### The world model

| Layer | Transport | What is modelled |
|---|---|---|
| Guilds | `GUILD` | Heavy-tailed sizes (`P(size) ∝ size^-alpha`, capped), a share of unguilded players, each guild confined to one realm and faction. |
| Character friends | `WHISPER` | Sparse clustered graph: lognormal degree, a share of edges inside the guild, triadic closure, same faction, optional cross-realm share. |
| Battle.net friends | `BNET` | Same generator, but crossing guilds, factions and realms. The addon only uses same-realm BNet links, and the sim reproduces that. |
| Groups | `PARTY`, `RAID` | Form and dissolve over time (Poisson, or `groups.scheduled`), seats filled from guild / friends / strangers (group finder, optionally cross-realm), instanced or not. |
| Proximity | `YELL` | Each realm has capital *hubs* and open-world zones made of yell-range *cells*. Players dwell, move, or pass through for a few seconds. Hubs are dense, the world is sparse. |
| Sessions | – | Login/logout with a diurnal curve, AFK sessions, *cold joiners* (first login mid-run with an empty store), returning players. |
| Combat | – | Solo bursts in the open world, synchronised group/raid encounters. Gossip is paused in combat exactly as the addon does it. |
| Activity | – | Zipf-distributed posters, many lurkers, per-post popularity with exponentially decaying reply and vote bursts. A vote or reply needs an actor who already *holds* the post. |
| Adoption | – | Only `adoption.rate` of players run AzNet; `guildCorrelation` clusters them in guilds. Non-adopters still occupy guild rosters, friend lists and group seats, and whispers to them are counted as waste. |

### Two fidelity levels, one scenario format

* **`--engine lua`** runs the real addon. `Crypto.lua` is swapped for a
  host-backed stand-in with identical wire sizes (same approach as
  `load-sim.js`); everything else is the shipped Lua. Compared with
  `load-sim.js` the WoW shim is dynamic (guild/group/instance/combat/friend
  status come from the world), whispers to offline players raise the real
  "No player named" system line, and stored items are reported through
  `AzNet.On(...)` rather than polled. Use `--addon-dir <checkout>` to run
  another branch's Lua against the same scenarios.
* **`--engine abstract`** is a JavaScript re-implementation of the protocol
  state machine: Trickle beacon timers and suppression, slotted sync election,
  Bloom summary exchange (per-peer cooldowns, 24-item cap, false positives from
  filter load, reciprocal summaries), cert memoisation, `W` requests, the
  pending-cert queue, dirty-bridge relay beacons, friend/BNet beacons, per-author
  quota, and Wire's priority queues, dedup keys, echo cancellation, chunking and
  600 B/s token bucket. Constants are the addon's; frame sizes come from
  `lib/calibration.json`, fitted from a Lua run (`--calibrate --fit`).
* **`--engine auto`** (default) picks `lua` up to `luaMaxAdopters` (400) AzNet
  clients and `abstract` above.

## CLI

```
node test/sim/run.js --scenario <preset|file.json> [options]

  --players N  --seed S  --duration T  --adoption R  --engine lua|abstract|auto
  --set path=value        override any scenario field (repeatable)
  --addon-dir DIR         Lua sources from another checkout (lua engine)
  --out DIR               write <name>.<engine>.summary.json (summary + time series + scenario)
  --trace [FILE]          write a replay trace (.json and a .js wrapper the viewer can load from file://)
  --json | --quiet
  --sweep path=v1,v2,..   one run per value; lo:hi:step also works; give twice for a 2-D grid
  --cols a,b,c            sweep columns (--list-metrics shows the names)
  --calibrate [--seeds N] [--fit]   lua vs abstract on the same scenario
  --list | --list-metrics | --help
```

Same seed ⇒ same world ⇒ identical summary (covered by `sim.test.js`).

## Scenario format

A scenario is a JSON object merged over the defaults in
[`lib/scenario.js`](lib/scenario.js). `"extends": "<preset>"` inherits from
another scenario. Every field can be overridden from the CLI with `--set`.

```jsonc
{
  "name": "my-scenario", "description": "…",
  "seed": 1, "players": 2000, "duration": 900, "engine": "auto", "step": 0.25,

  "realms":   { "count": 1, "allianceShare": 0.5, "sizeSkew": 0 },
  "adoption": { "rate": 0.2, "guildCorrelation": 0.6 },
  "guilds":   { "guildedShare": 0.8, "sizeAlpha": 1.6, "minSize": 2, "maxSize": 600,
                "fixed": null },                 // e.g. [60] or [{ "size": 60, "realm": 0, "faction": 1 }]
  "friends":  { "meanDegree": 4, "degreeSigma": 0.8, "inGuildShare": 0.4, "closure": 0.3, "crossRealmShare": 0 },
  "bnet":     { "meanDegree": 5, "degreeSigma": 0.9, "inGuildShare": 0.3, "closure": 0.3,
                "crossFactionShare": 0.3, "crossRealmShare": 0.15 },
  "groups":   { "partyRatePerPlayerHour": 0.4, "raidRatePerPlayerHour": 0.02, "partySize": 5, "raidSize": [10, 40],
                "fromGuild": 0.4, "fromFriends": 0.2, "partyDurationMin": 25, "raidDurationMin": 120,
                "inInstanceShare": 0.8, "crossRealm": true, "crossFaction": false,
                "scheduled": [ { "at": [40, 90], "kind": "raid", "size": [15, 25], "count": 3, "guild": "top" } ] },
  "world":    { "hubsPerFaction": 2, "hubCells": 3, "zones": 12, "cellsPerZone": 6, "hubShare": 0.45,
                "dwellHubSec": 300, "dwellWorldSec": 120, "transitShare": 0.25, "transitDwellSec": [3, 15] },
  "sessions": { "initialOnline": 0.9, "meanSessionMin": 0,          // 0 = no login/logout churn
                "diurnal": { "amplitude": 0, "startHour": 20, "peakHour": 21 },
                "coldJoin": { "share": 0, "window": [0.1, 0.5] }, "afkShare": 0.08 },
  "behaviour": { "combat": { "soloDuty": 0.2, "soloBurstSec": 20, "groupDuty": 0.5, "groupBurstSec": 60, "raidBurstSec": 240 } },
  "activity": { "posts": null, "postsPerAdopterHour": 0.6,          // exact count, or a rate
                "repliesPerPost": 2, "votesPerPost": 6, "popularitySigma": 1.0, "replyTauSec": 180, "voteTauSec": 90,
                "posterZipf": 1.1, "lurkerShare": 0.7, "activeWindow": [0.02, 0.7],
                "preseed": { "posts": 0, "votesPerPost": 0 } },     // history that exists before t=0
  "protocol": { "beaconGuildSec": null, "beaconYellSec": null, "beaconFriendsSec": null,
                "syncPeerCooldown": null, "rateBytesPerSec": null, "burstBytes": null },
  "metrics":  { "sampleSec": 5, "trackedPosts": 64, "coldConvergeShare": 0.95 },
  "trace":    { "maxNodes": 6000, "maxClusters": 1500, "maxMessages": 60000, "featured": 6 }
}
```

`protocol.*` overrides are applied to the real Lua (`Sync.BEACON_*`,
`Sync.SYNC_PEER_COOLDOWN`, `Wire.RATE_BYTES_PER_SEC`, `Wire.BURST_BYTES`) and
to the abstract model, so tuning ideas can be swept before touching the addon.

## Presets (`test/sim/scenarios/`)

| Preset | Players / adoption | What it stresses |
|---|---|---|
| `tiny-friends` | 8 / 100% | No guild at all: a friend clique plus one party. The smallest possible mesh. |
| `single-guild` | 60 / 100% | One guild; GUILD chat does the work. |
| `raid-night` | 240 / 80% | Three guild raids forming at once: instanced, long synchronised combat, RAID bursts. |
| `capital-rush` | 300 / 60% | Everyone idling in two capital cells with constant passers-by: YELL proximity. |
| `low-adoption` | 2,000 / 5% | Adopters as islands in guilds of non-users; dead-end friend lists. |
| `bnet-bridge` | 120 / 100% | Two factions whose only link is a handful of cross-faction BNet friendships. |
| `launch-day` | 600 / 30% | Cold start: 90% of adopters install and log in during the run. |
| `backlog-catchup` | 150 / 100% | 40 posts of history; cold joiners must pull the backlog through Bloom sync. |
| `large-realm` | 10,000 / 20% | A full realm with churn and a diurnal curve. Scale with `--players 100000`. |
| `multi-realm` | 20,000 / 15% | Five-realm region; cross-realm reach via group finder and friends only. |

## Metrics

Per run (and per sweep point) the summary JSON contains:

* **Convergence** for posts, replies, votes and (author) certs: final coverage
  among online clients, coverage of items older than 120 s, coverage counting
  offline clients, time for each item to reach 50/90/99% of online clients,
  and time-to-converge after the last publish. **Digest agreement** is the
  share of online clients on the most common store digest.
* **Per-client traffic**: TX and RX bytes/s and messages/s as avg, p50, p95,
  p99, max across clients (each over its own online time), plus each client's
  worst single second.
* **Server load**: deliveries/s (one per recipient copy, including the echo to
  the sender on broadcast channels) and bytes/s, in total, per online client,
  by channel and by frame type (`B S W K P R V D C`); peak second; channel
  members the server had to consider including non-adopters.
* **Whispers** to offline players, to players without AzNet, and unreachable.
* **Cold join**: time for a cold joiner (and separately a returning player) to
  hold 95% of the content that existed when it logged in.
* **Boundaries**: latency from publish to the first copy inside every *other*
  guild, the other faction, and other realms, and the share ever reached.
* A time series (default every 5 s) of all of the above for charts.

`--trace` additionally writes a compact replay trace. Up to `trace.maxNodes`
players every player is a node; above that, guilds become the nodes, messages
become per-interval flows and the epidemic state becomes per-cluster coverage.
Message events are down-sampled by stride doubling to `trace.maxMessages`.

## Calibration: abstract model vs the real addon

`--calibrate` runs both engines on the same scenario and seeds. Tables below
are the abstract model's error on this machine; the raw files are in
`test/sim/results/*.calibration.{md,json}`.

<!-- CALIBRATION -->

## Measured scale and runtime

<!-- SCALE -->

## Modelling simplifications (read before trusting a number)

World
* Yell range is a set membership ("same cell"), not geometry; cells are
  realm-local (no sharding / cross-realm zones); YELL is faction-local.
* Whispers do not cross factions; cross-faction contact is BNet only.
* All groups use `PARTY` / `RAID` (never `INSTANCE_CHAT`).
* Non-adopters have sessions, guild seats, friend edges and group seats but no
  position, so "channel members considered" for YELL is an estimate
  (adopters in range ÷ adoption rate).
* The server is assumed to deliver addon frames only to clients that registered
  the prefix (`server.deliverToNonAdopters: false`).
* Frames sent in one 0.25 s step are delivered at the start of the next; there
  is no loss, reordering or server-side throttling.

Full-fidelity engine
* Crypto is a host-backed stand-in with real wire sizes; signature *cost* and
  the 2 ms verify budget are therefore not exercised.
* A player who logs out and back in keeps its Lua VM (session state such as
  queues and cooldown tables is not reset the way a real relog would).

Abstract engine
* A listener's view of who spoke on a broadcast channel is kept per channel
  (guild / cell / group) and corrected for the listener's login or arrival
  time, instead of per listener.
* Bloom false positives are drawn from the analytic rate for the filter load.
* Retention priority (which 24 items go first) ignores trust and vote score.
* `MAX_ENVS` eviction / GC / TTL, the inbound flood limit and mute lists are
  not modelled (a warning is printed past 1,400 items in play).
* Frame sizes come from a fitted linear model, not real text.

## Regenerating the checked-in results and demo traces

```
node test/sim/run.js -s <preset> --calibrate --seeds N --out test/sim/results
node test/sim/run.js -s low-adoption --engine abstract --sweep adoption.rate=0.02,0.05,0.1,0.2,0.4,0.7,1 --seeds 3 --out test/sim/results
node tools/viz/make-demos.js            # all demo traces (the 100k one needs: node --max-old-space-size=12000 …)
```
