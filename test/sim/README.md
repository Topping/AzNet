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
                "dwellHubSec": 300, "dwellWorldSec": 120, "transitShare": 0.25, "transitDwellSec": [3, 15],
                "cellCap": 150 },                 // layering: max players expected in one yell-range cell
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

Error of the abstract model relative to the real addon (negative = abstract is lower). Columns are
`--list-metrics` names: server deliveries/s, frames sent/s, mean and p99 client TX, mean client RX,
deliveries/s on GUILD and WHISPER, `B` and `S` frame deliveries/s, final coverage, median time for a post
to reach 90% of online clients, median cold-join catch-up time.

| scenario | AzNet clients | sim s | seeds | Lua wall s | abstract wall s | srv.deliv/s | srv.frames/s | tx.avg | tx.p99 | rx.avg | GUILD/s | WHISPER/s | B/s | S/s | conv.posts | conv.votes | conv.certs | post.t90.p50 | cold.p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| tiny-friends | 8 | 600 | 3 | 2 | 0.00 | +1.0% | +1.0% | +1.9% | -6.1% | +1.8% | – | +0.5% | +1.5% | +3.4% | +0.0% | +0.5% | +0.0% | +2.2% | – |
| single-guild | 60 | 600 | 3 | 49 | 0.02 | +1.2% | +3.8% | +4.1% | +13.0% | +1.8% | -1.1% | +4.1% | -3.2% | +4.8% | +0.0% | +0.0% | +0.0% | +25.0% | +4.8% |
| bnet-bridge | 120 | 900 | 2 | 144 | 0.07 | +4.6% | +1.9% | +2.3% | -7.0% | +4.2% | +5.7% | +1.8% | +6.0% | +4.1% | +0.2% | +0.3% | +0.2% | -14.5% | – |
| backlog-catchup | 150 | 900 | 2 | 297 | 0.08 | +8.6% | +11.2% | +10.3% | +16.0% | +11.0% | +3.6% | +13.7% | +2.7% | +3.8% | +0.0% | +0.0% | -0.0% | +12.3% | +56.2% |
| capital-rush | 180 | 600 | 2 | 205 | 0.07 | +0.8% | +2.0% | +1.5% | -14.8% | +1.5% | -1.9% | +2.8% | -2.0% | +2.8% | +1.2% | +2.6% | +2.0% | -5.9% | +23.0% |
| raid-night | 192 | 900 | 1 | 373 | 0.11 | -0.0% | +0.1% | -0.4% | -10.9% | -0.3% | +0.1% | +0.2% | -0.1% | -2.0% | -0.1% | +0.2% | +0.1% | -3.0% | – |
| launch-day-390 | 390 | 600 | 1 | 529 | 0.18 | -8.6% | -15.3% | -15.3% | -3.5% | -9.6% | -0.0% | -17.9% | -0.3% | -14.3% | +0.1% | +0.3% | -0.7% | +11.6% | -2.4% |

How to read this:

* **Traffic** (deliveries, frames, client TX/RX): within about 5% for the five scenarios up to 192
  clients, about +10% for `backlog-catchup`, and 9-18% **low** for the 390-client cold start. The
  shortfall there is whisper traffic: Bloom summaries (`S`) and the certs/envelopes they pull. Most
  `S` frames are reciprocal replies to another `S`, so that loop amplifies any small bias; expect the
  abstract model to *under*-state whisper-driven load in dense, churning meshes, and treat its
  large-scale traffic numbers as a floor rather than a ceiling.
* **Convergence**: final coverage of posts, replies, votes and certs is within 3 percentage points
  everywhere.
* **Latency**: medians are within roughly 15% in most rows but individual ones are off by more
  (cold-join catch-up +56% in `backlog-catchup`, +23% in `capital-rush`; first hop into another
  guild is sub-second in `raid-night` so its -75% is 0.6 s). Use latency from the abstract model
  for trends, not absolute values.
* **Tail metrics**: worst-second TX is within 5%; per-client p99 RX rate is off by up to 34%.
* Digest agreement is near zero in both engines beyond a handful of nodes, so its relative
  error is noise.
* Rows with one seed carry no error bar. `lua sd across seeds` in the per-scenario files shows the
  addon's own run-to-run spread, which for several metrics is as large as the model error.

The per-scenario files have every compared metric (channels, frame types, percentiles, whispers).

## Measured scale and runtime

Measured on this machine (Ryzen 9 7900, 31 GB RAM, Node 26, single thread per run; several runs
were sharing the machine, so treat wall times as upper-ish bounds, not benchmarks).

Full-fidelity engine (real Lua)

| AzNet clients (VMs) | scenario | sim time | wall time | RSS | note |
|---|---|---|---|---|---|
| 8 | tiny-friends | 600 s | 2 s | – | |
| 60 | single-guild | 600 s | 31-49 s | – | |
| 120 | bnet-bridge | 900 s | ~144 s | – | |
| 192 | raid-night | 900 s | 373 s | – | |
| 390 | launch-day, 1,300 players | 600 s | 529 s | 1.2 GB | **largest complete Lua run** |
| 1,020 | launch-day, 3,400 players | 20 s | 32 s (10 s boot) | 2.5 GB | boots and runs; a full 600 s run was not attempted |

Lua cost grows with traffic as well as VM count (every delivered frame is a Lua call), roughly
0.2-0.5 s of wall time per VM per 100 simulated seconds. A few hundred clients is the practical
ceiling for routine use.

Abstract engine

| players | AzNet clients | scenario | sim time | wall time | RSS |
|---|---|---|---|---|---|
| 8 | 8 | tiny-friends | 600 s | 0.01 s | 48 MB |
| 1,000 | 200 | large-realm | 900 s | 0.13 s | 72 MB |
| 10,000 | 2,000 | large-realm | 900 s | 4.5 s | 371 MB |
| 20,000 | 3,000 | multi-realm (5 realms) | 900 s | 2.5 s | 306 MB |
| 30,000 | 6,000 | large-realm | 900 s | 23 s | 0.9 GB |
| 100,000 | 20,000 | large-realm | 900 s | 97 s | 2.5 GB |
| 100,000 | **100,000** | large-realm, `--adoption 1` | 600 s | **1,007 s (16.8 min)** | **16.6 GB** |

The last row is the largest run made: 100,000 protocol nodes (55,100 online on average),
93.5 million frames sent, 157 million server deliveries, 1x real time
(`test/sim/results/large-realm.100k-adopters.summary.json`). It needs
`node --max-old-space-size=24000`. Memory, not time, is the limit on this machine: at 100% adoption
every client's low-priority queue backs up behind the 600 B/s token bucket (15 million frames were
still queued at the end), and those queued frames are what fill RAM. Nothing larger was attempted.

Cost grows faster than linearly in clients because guild and proximity broadcasts fan out.

Trace sizes: 60-node Lua trace 0.24 MB; 5,000-node trace 1.5 MB (45,000 sampled messages);
100,000-player trace aggregated to 1,200 clusters 1.4 MB. The viewer renders the 5,000-node trace
and the 1,200-cluster trace in about 4-5 ms per frame (measured with `window.__step` in Chromium).

## Modelling simplifications (read before trusting a number)

World
* Yell range is a set membership ("same cell"), not geometry; cells are
  realm-local and YELL is faction-local. Crowded cells are split into layers so
  the busiest one holds about `world.cellCap` (150) players; that cap is an
  assumption, and YELL load at large scale scales with it.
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
