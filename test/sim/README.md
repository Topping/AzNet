# AzNet network simulator

A parameterised, scenario-driven simulator for the AzNet gossip mesh, plus a
replay viewer (`tools/viz/`). For any population you can describe in a JSON
file it answers:

1. **Does it converge?** Posts, replies, votes, certs and digests, over time.
2. **What does it cost?** Per-client TX/RX, server deliveries by channel and
   frame type, throttle results, wasted whispers.
3. **How much of that is waste?** Deliveries per recipient that needed an item,
   duplicate ratio, wasted bytes, protocol bytes per byte of user content.
4. **What does one event cost the whole network, and how does that grow?**
   Idle traffic, the cost of one post / vote / login, growth exponents.

It complements `test/load-sim.js` (four fixed tiers) and does not modify it.

```
node test/sim/run.js --profile quick                       # dev-loop check, about 30 s
node test/sim/run.js --profile standard --check test/budgets/targets.json   # launch gate: exit 1 on any FAIL
node test/sim/run.js -s entangled-realm --sweep adoption.rate=0.01,0.05,0.2,0.5,1   # adoption ladder
node test/sim/run.js --scenario single-guild               # one run, text report
node test/sim/run.js --scenario large-realm --players 100000
node test/sim/run.js --scenario large-realm --sweep players=1000,3000,10000,30000,100000
node test/sim/run.js --scenario single-guild --calibrate --seeds 3
node test/sim/run.js --scenario single-guild --probe --seeds 24
node test/sim/run.js --scenario raid-night --trace --out out/   # then open tools/viz/index.html
node --test test/sim/sim.test.js
```

Requirements: Node 20+ and `npm install` in the repo root (dev-only: wasmoon and fengari, pinned in
`package.json`). The full-fidelity engine runs the addon on **wasmoon** (PUC-Rio Lua 5.4 in WebAssembly)
by default and on fengari (Lua 5.3 in JS) with `--runtime fengari`; both sit behind the runtime adapter
shared with `test/load-sim.js` (`test/loadsim/runtime-*.js`, see `lib/lua-host.js`). The addon Lua is
always loaded **from this checkout** (or `--addon-dir <other checkout>` / `AZNET_ADDON_DIR`), never from
the installed copy. The abstract engine needs no Lua at all.

Shared with `test/load-sim.js` rather than duplicated: the Lua runtimes and fast-crypto stub
(`test/loadsim/`), the client-limit profiles (`test/loadsim/client-limits.json`) and the budgets
(`test/budgets/targets.json`). Every summary also carries a `shared` block that exposes this simulator's
numbers under load-sim's metric names (`test/README.md` documents them), which is what the budgets are
scored on.

## How it is put together

```
scenario JSON ──► World (lib/world.js)            engine-independent, seeded
                    static : realms, factions, guilds, adoption, friend + BNet graphs, cells
                    dynamic: sessions, movement, parties/raids, combat, AFK, who posts/votes when
                        │ channel membership, events, user actions
                        ▼
   ClientLimits (lib/limits.js)  ◄── asked before every send by both engines
                        ▼
              ┌─ LuaEngine (lib/engine-lua.js)       one real Lua VM per AzNet client,
              │                                       unmodified Base/Store/Wire/Sync;
              │   lib/lua-par.js                       the same VMs split over worker threads
              └─ AbstractEngine (lib/engine-abstract.js)  struct-of-arrays model of the
                        │                                 same state machine, no VMs
                        ▼
                 Metrics (lib/metrics.js) ──► summary JSON, time series, budgets
                 Trace   (lib/trace.js)   ──► replay trace for tools/viz

   lib/pool.js runs many of these as parallel worker processes (sweeps, seeds, profiles, probes).
```

Both engines replay the *same* world timeline for a given seed, obey the same
client rules and report through the same `Metrics`, so their numbers are
directly comparable (`--calibrate`).

### The world model

| Layer | Transport | What is modelled |
|---|---|---|
| Guilds | `GUILD` | Heavy-tailed sizes (`P(size) ∝ size^-alpha`, capped), a share of unguilded players, each guild confined to one realm and faction. |
| Character friends | `WHISPER` | Sparse clustered graph: lognormal degree, a share of edges inside the guild, triadic closure, same faction. |
| Battle.net friends | `BNET` | Same generator, crossing guilds, factions and realms. The addon only uses same-realm BNet links; the sim reproduces that. |
| Groups | `PARTY`, `RAID` | Form and dissolve over time (Poisson, or `groups.scheduled`), seats from guild / friends / strangers (group finder), instanced or not. |
| Proximity | `YELL` | Capital hubs and open-world zones made of yell-range cells; players dwell, move, pass through. **Off by default** (see client rules): kept for the `classic-yell` study variant and for the viewer's world layout. |
| Sessions | – | Login/logout with a diurnal curve, AFK, *cold joiners* (first login mid-run with an empty store), returning players. |
| Combat | – | Solo bursts in the open world, synchronised group/raid encounters. Gossip pauses in combat as in the addon; instanced group combat is an *encounter* (sends fail under the `forever` rules). |
| Activity | – | Zipf-distributed posters, many lurkers, per-post popularity with decaying reply and vote bursts. A vote or reply needs an actor who already holds the post. |
| Adoption | – | Only `adoption.rate` of players run AzNet (`guildCorrelation` clusters them); non-adopters still fill guild rosters, friend lists and group seats. `adoption.receiveOnlyShare` models trial/veteran accounts that can receive but not send. |

### Client rules (`client.limits`, `--limits`)

Data in `test/loadsim/client-limits.json` (shared with `test/load-sim.js`); [`lib/limits.js`](lib/limits.js)
only applies it. The report prints which values are unverified.

| Profile | YELL | Per-prefix bucket | Offline whisper | Encounter lockdown |
|---|---|---|---|---|
| `forever` (default) = `retail` | fails (`InvalidChatType`, verified in-game) | burst 10, +1/s; whispers outside instances exempt (bucket on GUILD and the whisper exemption verified; refill rate and BNet exemption inferred) | send fails + system line (unverified) | sends fail during instanced group combat (unverified) |
| `classic-yell` | delivers | same bucket | fails | none |
| `none` | delivers | counted, never refused | per the data file | none |

A throttled send returns `AddonMessageThrottle`; `Wire.lua` then empties its own
token bucket and retries, and every retry that is refused again counts as one
*throttle result*.

### Two engines, one scenario format

* **`--engine lua`** runs the real addon, one Lua VM per client, on wasmoon (default) or fengari.
  `Crypto.lua` is swapped for the shared host-backed stand-in with identical wire sizes; everything
  else is the shipped Lua. The WoW shim is dynamic (guild / group / instance / combat / friend status
  from the world), each VM has its own seeded random stream, and stored / received items are observed
  by wrapping the addon's public tables, not by editing it.
* **`--engine abstract`** re-implements the protocol state machine of `Sync.lua`, `Store.lua` and
  `Wire.lua` (ported 1-for-1 through Phase 3, `859b35f`) in JavaScript, struct-of-arrays so 10^5 clients fit in one process:
  * Trickle beacon timers (3x backoff up to 1,800 s, resetting only when `peerCount >= myCount`) and suppression on GUILD and PARTY/RAID (no YELL transport); slotted volunteer election with crowd size tracking known session guildmates; deterministic `pairScore` active bridge selection (`kActive = 1..3`, mega-guild hash election `floor(1050 / gCrowd)%` for `gCrowd >= 15`, instance `BNET` preference) and symmetric idle bridge keepalive backoff (`90 -> 220 -> 1200 -> 2400 s`).
  * Store digest over envelopes only, additive (O(1) add/remove) plus a 24-byte 8-bucket `(sum16, count8)` sketch in every 80 B beacon enabling **symmetric 0-RTT single-item peeling** (`<= 1` missing/extra per bucket, `<= 6` total) without `S` frames; one version per vote slot; per-author quota counting posts + replies; bounded negative cache (512 items, 1 h) advertised in Bloom summaries.
  * `S` (~201 B) as request (`Q`) or response (`A`) with a 3-byte `ShardDigest` `(sum16, cnt8)`: mismatched-shard-only walking (`pickDiffShard`), stratified `MissingForBloom` (`40% P / 20% R / 40% V`), at most 10 items / 14 wire frames per batch, Bloom sharding past 180 keys (up to 16 shards), and shard-indexed outbound queue keys (`SQ_<peer>:<idx>`, `SA_<peer>:<idx>`).
  * Unicast (`WHISPER` / `BNET`) catch-up between guildmates when `gCrowd > 4` and whisper target slots allow; newcomer catch-up from at most 2 serving peers with stalled-peer pruning; echo-cancelled off-guild unicast relays onto GUILD (`dirtyBridgeAt` suppressed during `catchUpUntil`).
  * Self-certifying envelopes carrying the author's 24-byte public key (`K` certs are local records, no longer transmitted or requested).
  * `W` root-post requests, dirty-bridge relay, lonely-node probe with 30 m non-adopter backoff vs 4 m session-peer combat retry, and Wire's `140 B/s` (`600 B` burst incl. `40 B/msg`), `0.19 msg/s` buckets, `<= 5` whisper targets/min, `M` frame packing, multi-chunk priority completion, echo cancellation, and full `AddOnMessageLockdown` pause.

  Frame sizes come from `lib/calibration.json` (`--calibrate --fit`).
* **`--engine auto`** (default): `lua` up to `luaMaxAdopters` (3,000) clients, else `abstract`.

### The real-Lua engine on many cores (`--workers N`, `luaWorkers`)

Above a few dozen clients the Lua engine splits its VMs over worker threads (`lib/lua-par.js`,
adopter slot mod N), and **the summary is byte-identical for any N**, including N = 1, which is the
plain in-process `LuaEngine` (`sim.test.js` compares 1 and 4 workers; tiny-friends, single-guild and
backlog-catchup were checked at 1, 2, 4 and 8). How:

* Every worker and the coordinator (main thread) build the same seeded World and advance it in
  lockstep. The World asks the engine two things: `has(player, item)`, answered from a
  SharedArrayBuffer of holdings that each worker writes for its own clients, and the outcome of a
  publish (or a preseeded item), which the owning worker posts on a small Atomics channel the other
  workers wait on. Engine-wide random streams (login tick offsets, post text) are drawn by every
  worker for every event, so they stay in step.
* Each 0.25 s step is phase A (`world.advance`: logins, roster changes and publishes run on the
  owning worker) and phase B (deliver everything sent since the last delivery, then tick every
  online client), as in the single-process engine. Each frame carries an order key: phase, cause (a
  global activation number in phase A, the delivery rank of the frame being handled, or the client's
  position in the online list for a tick) and the send number within that cause. The coordinator
  ranks each delivery batch by that key, so every client gets its frames in single-process order.
* Workers do not keep metrics. They record the calls the engine makes into `Metrics` and the
  coordinator replays them (`Metrics.replay`) into one `Metrics` at the same point of its own World:
  phase-A records at their activation, phase-B records after the world step.
* `pairs()` order is identical in every worker: wasmoon writes `process.argv[1]` into each instance's
  C environment before `lua_newstate`, which moves the `lua_State`, and Lua 5.4 mixes that address
  into its string-hash seed. The runtime pins that name while creating instances (see the
  simplifications below), so neither the worker's script nor the checkout path changes results.

`luaWorkers: "auto"` (the default) uses one worker per `luaMinPerWorker` (48) clients, at most the
core budget minus one for the coordinator. The core budget is `AZNET_SIM_CORES` if set, else the
logical cores; `lib/pool.js` sets it to cores / concurrent jobs for every child, so sweeps and profiles
that run several simulations at once do not oversubscribe the machine. `summary.timing` reports the
worker count and where the wall time went (`coordinatorSec`, `workerSec`).

## CLI

```
node test/sim/run.js --scenario <preset|file.json> [options]
node test/sim/run.js --profile quick|standard|full

  --players N  --seed S  --duration T  --adoption R  --engine lua|abstract|auto  --limits PROFILE
  --set path=value        override any scenario field (repeatable)
  --addon-dir DIR         addon Lua from another checkout (lua engine)
  --out DIR  --trace [FILE]  --json  --quiet
  --sweep path=v1,v2,..   one run per value (lo:hi:step works); twice for a 2-D grid
  --cols a,b,c            table columns (--list-metrics)
  --calibrate [--fit]     lua vs abstract on the same scenario and seeds
  --calibrate-all         the whole standing calibration set in one command
  --no-gate               with --calibrate(-all): report the calibration gate, exit 0 anyway
  --runtime R             Lua runtime for the lua engine: wasmoon (default) | fengari
  --workers N             Lua engine worker threads (default auto; any N gives the same summary)
  --probe                 idle traffic and cost of single events (--probe-gap S = horizon)
  --seeds N               repeat over seeds (calibrate, sweep, probe)
  --jobs N                worker processes (default: logical cores - 2, limited by free memory)
  --check FILE            score a budget file (repeatable); exit 1 on any FAIL   (see "The launch gate")
  --check-all             also list the budgets that could not be measured
  --write-budgets FILE    write "no worse than this run" regression budgets (--margin 0.3)
  --list | --list-metrics | --help
```

Same seed ⇒ same world ⇒ identical summary (covered by `sim.test.js`).

### Turnaround and run profiles

Every experiment that consists of more than one simulation (`--sweep`,
`--seeds`, `--calibrate`, `--probe`, `--profile`) runs as parallel worker
processes with memory-aware admission, and prints wall time, CPU time and
cores busy. A single run prints its own wall and CPU time.

| Profile | What it runs | Purpose |
|---|---|---|
| `quick` | 2 short real-Lua runs + every preset on the abstract engine (600 s) + a 30,000-player realm + the entangled-realm gate at 2,000 online (ladder, mesh sweep, 4-seed probe, one 100-client Lua run) | dev-loop check |
| `standard` | 5 real-Lua runs at full length + every preset + a 100,000-player realm + the entangled-realm gate at 10,000 online (ladder, mesh sweep up to 40,000 players, low/high degree, the crossRealm x crossFaction grid, 8-seed probe, 200- and 400-client Lua runs) | before merging a protocol change; the launch go/no-go |
| `full` | adds the classic-yell and 390-client Lua runs, 3 seeds of every preset, 100,000 *clients* | large-scale confidence |

Measured on this machine (Ryzen 9 7900, 24 logical cores, 31 GB):

* `quick`: 59 runs (23 simulations + a 36-run probe), **30 s wall**, 80 s CPU (22 workers); the slowest member is the
  100%-adoption ladder rung (4,000 clients, 29 s)
* `standard`: 105 runs (33 simulations + a 72-run probe), **239 s wall**, 573 s CPU (22 workers); the slowest member is the
  100%-adoption ladder rung (20,000 abstract clients, 192 s while the rest of the profile runs)
* `full`: not run end to end; its largest member (100,000 clients) is timed below.

The wall time of a profile is set by its slowest single run, so "cores busy" stays low; seeds, sweeps
and probes are where the extra cores get used (the 108-run real-Lua probe kept 18 of 24 busy). (These
profile timings predate the multi-threaded Lua engine; the pool now splits the cores between concurrent
runs, see "The real-Lua engine on many cores".)

A single real-Lua simulation with more than 48 clients runs on several threads (`lib/lua-par.js`, same
lockstep idea as load-sim's `--workers N`, rebuilt for this simulator's dynamic world and metrics). The
abstract engine is single-threaded.

## Scenario format

A scenario is a JSON object merged over the defaults in
[`lib/scenario.js`](lib/scenario.js). `"extends": "<preset>"` inherits from
another scenario; `--set` overrides any field.

```jsonc
{
  "name": "my-scenario", "description": "…",
  "seed": 1, "players": 2000, "duration": 900, "engine": "auto", "step": 0.25,

  "realms":   { "count": 1, "allianceShare": 0.5, "sizeSkew": 0 },
  "adoption": { "rate": 0.2, "guildCorrelation": 0.6, "receiveOnlyShare": 0 },
  "client":   { "limits": "forever", "overrides": null },   // e.g. { "yell": true }
  "guilds":   { "guildedShare": 0.8, "sizeAlpha": 1.6, "minSize": 2, "maxSize": 600,
                "fixed": null },                 // e.g. [60] or [{ "size": 60, "realm": 0, "faction": 1 }]
  "friends":  { "meanDegree": 4, "degreeSigma": 0.8, "inGuildShare": 0.4, "closure": 0.3, "crossRealmShare": 0 },
  "bnet":     { "meanDegree": 5, "degreeSigma": 0.9, "inGuildShare": 0.3, "closure": 0.3,
                "crossFactionShare": 0.3, "crossRealmShare": 0.15,
                "offRealm": false },              // true (one realm only): crossRealmShare of the list is on rulesets
                                                  // that are not simulated - list slots the addon can never use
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
                "preseed": { "posts": 0, "votesPerPost": 0 },       // history that exists before t=0
                "script": null },                 // [{ "t": 600, "kind": "P" }] single events; see lib/probe.js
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
| `tiny-friends` | 8 / 100% | No guild: a friend clique plus one party. The smallest possible mesh. |
| `single-guild` | 60 / 100% | One guild; GUILD chat does the work. |
| `raid-night` | 240 / 80% | Three guild raids at once: instanced, long encounters, RAID bursts between pulls. |
| `capital-rush` | 300 / 60% | **`classic-yell` study variant**: crowds in two capital cells, YELL delivers. |
| `low-adoption` | 2,000 / 5% | Adopters as islands in guilds of non-users; dead-end friend lists. |
| `bnet-bridge` | 120 / 100% | Two factions whose only link is a handful of cross-faction BNet friendships. |
| `launch-day` | 600 / 30% | Cold start: 90% of adopters install and log in during the run. |
| `backlog-catchup` | 150 / 100% | 40 posts of history; cold joiners pull the backlog through Bloom sync. |
| `large-realm` | 10,000 / 20% | One realm with churn and a diurnal curve; scale with `--players 100000` (Forever has one mega-realm per region, so this is the realistic case). |
| `multi-realm` | 20,000 / 15% | Five realms; cross-realm reach via group finder and friends only. |
| `entangled-realm` | 20,000 (≈10,000 online) / 20% | **The launch gate's realm.** One ruleset; guilds of 10-200 linked into one mesh by friends (3/4 of links leave the guild), Battle.net friends and parties (40% stranger seats); ≈14 friends online. Run it as the adoption ladder. |
| `entangled-realm-low` / `-high` | as above | ≈5 / ≈25 friends online per player. |

## Metrics

Per run (and per sweep point) the summary JSON contains:

* **Convergence** for posts, replies, votes and author certs: raw whole-world
  `final` coverage among online clients, `settled` coverage (>120 s old),
  `steady` coverage (evaluated by `H5` on quiescent non-combat persistent clients
  over causally reachable, `AddOnMessageLockdown`-aware co-online components),
  coverage counting offline clients, time for each item to reach 50/90/99% of
  online clients, and time-to-converge after the last publish. **Digest agreement**
  reports both raw `digestAgreement` across all online clients and `steadyDigestAgreement`
  (`H6`, settled-core digest agreement within each co-online steady component).
* **Per-client traffic**: TX/RX bytes/s and messages/s (avg, p50, p95, p99,
  max over clients), each client's worst single second, and `window60s`:
  per-client message and byte rates over 60 s windows, and **distinct whisper
  targets per client per minute** (stranger-to-stranger fan-out).
* **Server load**: deliveries/s (one per recipient copy, including the echo to
  the sender on broadcast channels), bytes/s, per online client, by channel and
  by frame type (`B S W K P R V D C`), peak second.
* **Amplification** (`amplification`):
  * per kind (P/R/V/K): *needed deliveries* (a recipient stored the item),
    *duplicate deliveries*, *rejected or parked* (missing cert, quota), frames
    sent, **deliveries per needed recipient**, frames per needed recipient,
    duplicate ratio, wasted (duplicate) bytes;
  * wasted bytes by channel and as a share of delivered bytes;
  * share of frames that are pure control (`B`/`S`/`W`);
  * **protocol bytes sent per byte of user content**.
* **Client rules** (`limits`): throttle results, sends on an invalid chat type,
  sends blocked by lockdown, sends from receive-only accounts.
* **Whispers** to offline players and to players without AzNet.
* **Reachability**: share of clients in the largest component of the static
  guild + friends + same-realm-BNet graph (an upper bound on who gossip can
  reach without groups).
* **Cold join / rejoin**: time to hold 95% of what existed at login.
* **Boundaries**: latency from publish to the first copy in every other guild,
  the other faction, other realms, and the share ever reached. `boundary.guild.reachedOfConnected` counts only
  the guilds whose AzNet members are in the author's static component, so topology islands (common at low
  adoption) are not held against the protocol.
* **Roles** (`roles`): the per-client figures split by where a client sits in the graph (see "The launch gate").
* **Budgets** (`budgets`): pass/fail against `test/budgets/targets.json`, evaluated on the `shared`
  block (load-sim's metric names: `clientLimits.throttleResults`, `clientLimits.framesOver255`,
  `clientLimits.maxClient1sBytesInclOverhead`, `clientLimits.nonWhisperMsgsPerSecOver60s`,
  `convergence.postsPct`, `amplification.redundancy.<kind>.redundancyFactor.mean`, …), plus the sim-only
  `roles.<group>.clientLimits.*` / `roles.<group>.perClient.*` and `boundary.*`. The per-run `budgets` list
  skips `micro:` and `scaling:` budgets; `--check` scores those from `--probe` and from sweeps. Per-item
  redundancy p95 is not tracked here (the mean is an aggregate over items of a kind).
* A time series (default every 5 s) of coverage, deliveries and traffic.

`--probe` adds (see [`lib/probe.js`](lib/probe.js)):

* **Idle traffic** of a settled, inactive network (frames, bytes, deliveries;
  per client).
* **Network-wide cost of one event** — post, reply, vote, vote change, cold
  login, logout, synced login, party formed — as extra frames / bytes / server
  deliveries over the next 300 s. It is a counterfactual measurement: the same
  seed is simulated with and without the event and the difference is averaged
  over seeds, reported with its standard error.
* With `--sweep players=…`: the **growth exponent** of idle load and of each
  per-event cost against network size, flagging anything superlinear.

Not measured: causal fan-out by frame-type pair and cascade depth per root
event (frames carry no cause tag in the real Lua), and "logout mid-transfer"
as its own event.

`--trace` writes a compact replay trace. Up to `trace.maxNodes` players every
player is a node; above that, guilds become the nodes, messages become
per-interval flows and the epidemic state becomes per-cluster coverage.

## The launch gate: an entangled realm across adoption levels

The real network is not guild-shaped. Guilds are linked through members' character friends, Battle.net friends
and cross-guild parties into one realm-wide mesh, and the clients whose links span guilds (*bridges*) are where
cost concentrates. Launch adoption will be tiny, but the protocol has to stay within the per-client limits
months later at high adoption. The gate checks exactly that, with a machine-readable verdict:

```
node test/sim/run.js --profile standard --check test/budgets/targets.json    # exit 1 on any FAIL
node test/sim/run.js --profile quick --check test/budgets/targets.json       # same gate, 2,000 online, ~30 s
```

### The preset (`scenarios/entangled-realm*.json`)

| | value | why |
|---|---|---|
| realms | 1 | one realm = one ruleset; Forever has one mega-realm per region |
| population | `players` 20,000, `sessions.initialOnline` 0.5 → ≈10,000 online | set the online count with `--players <2 × online>` |
| guilds | 85% guilded, `P(size) ∝ size^-1.5` on [10, 200] (median ≈24) | heavy-tailed, no 600-member mega-guilds |
| friends | `inGuildShare` 0.25, `closure` 0.3 (character and BNet) | three quarters of friend links leave the guild |
| BNet | `crossFactionShare` 0.2, `crossRealmShare` 0.2 with `offRealm` | a fifth of the BNet list is on other rulesets and unusable |
| parties | 0.6 per player-hour, seats 0.3 guild / 0.3 friends / 0.4 strangers | players party outside their guild more often than not |
| sessions | 60 min mean session, diurnal amplitude 0.3, 4% cold joiners over 5-95% of the run | churn and installs throughout |
| content | 40 posts, 2 replies and 8 votes per post, fixed | the same content at every adoption level, so the ladder measures protocol cost, not content volume |

**Degree.** `friends.meanDegree` / `bnet.meanDegree` count *all* friends, offline players and non-adopters
included. The target is the number of friends *online*, so the degrees are derived from the online share:
in-realm friends online ≈ (character degree + BNet degree × (1 − off-realm share)) × online share, where the
realised degree is about 10% below `meanDegree` (duplicate and capped edges). The three variants:

| preset | `friends.meanDegree` | `bnet.meanDegree` | friends online (character + same-realm BNet) |
|---|---|---|---|
| `entangled-realm-low` | 6 | 9 | ≈5 |
| `entangled-realm` | 15 | 25 | ≈14 |
| `entangled-realm-high` | 27 | 44 | ≈25 |

The same with `--set` on the mid preset: `--set friends.meanDegree=6 --set bnet.meanDegree=9` (low) or `=27` / `=44`
(high). Only *AzNet* friends matter for gossip, so a client's online AzNet degree is roughly friends online ×
adoption (≈0.15 at 1%, ≈14 at 100%).

**Uncertain parameters.** Sweep them rather than trusting one value (the standard profile runs the 2 × 2 grid at
20% adoption):

```
node test/sim/run.js -s entangled-realm --sweep bnet.crossRealmShare=0.1,0.3 --sweep bnet.crossFactionShare=0.1,0.3
```

`bnet.offRealm` makes `crossRealmShare` the share of each BNet list that sits on rulesets that are not simulated:
those friends use up list slots but the addon can never reach them (it only uses same-realm links, `Sync.lua`).
Off by default, so the other presets draw the same graph as before.

**Adoption ladder** at a fixed realm (default 20,000 players):

```
node test/sim/run.js -s entangled-realm --sweep adoption.rate=0.01,0.05,0.2,0.5,1 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm --sweep players=5000,10000,20000,40000      # mesh size at fixed local degree
```

The 100% rung is 20,000 abstract clients: 135 s and 2.7 GB on this machine. The real addon runs the low rungs:
`--engine lua --adoption 0.01` (200 clients) takes 8 s, 400 clients 23 s.

### Graph roles (`summary.roles`)

Every AzNet client gets a role key from its place in the graph:

* **degree**: expected number of *online* AzNet neighbours (character friends + same-realm BNet friends, each
  weighted by the share of the run it was online), bucketed `0`, `1-2`, `3-5`, `6-10`, `11-20`, `21+`;
* **bridge**: at least one AzNet friend or BNet neighbour in another guild or the other faction (for an unguilded
  player every neighbour counts); **span**: how many distinct foreign clusters a bridge touches (`1`, `2-3`,
  `4-9`, `10+`);
* **channels**: how many of GUILD PARTY RAID YELL WHISPER BNET the client sent or received on.

For each group (`all`, `bridge`, `nonBridge`, `span:*`, `degree:*`, `channels:*`) and each full key
(`byKey`, e.g. `deg3-5/bridge/ch4`) the summary has p50 / p95 / p99 / max of TX and RX B/s and msg/s, the busiest
second (raw and incl. 40 B per message), and, for the sampled clients, the busiest-60 s non-whisper and whisper
rates and the distinct whisper targets per minute. The text report prints the group table; sweeps and profiles
print one row per run comparing bridges with everyone. `summary.shared.roles.<group>` exposes them under
load-sim's `clientLimits.*` / `perClient.*` names, which is what the bridge budgets score.

### Scaling (`scaling`)

A 1-D sweep over `adoption.rate` or `players` with at least 3 points, and every profile, fits the growth exponent
b in cost ∝ (AzNet clients online)^b for mean / p99 / bridge-p99 TX, TX messages, RX, bridge whisper targets and
server deliveries per client:

* **vs adoption at a fixed realm** (`scaling:adoption: …`): each player's AzNet degree grows with adoption;
* **vs mesh size at fixed local degree** (`scaling:…`, players at fixed adoption; same names as
  `test/run-sims.js`'s player tiers, budgets S1 / S1b).

### `--check` and `--write-budgets`

Same semantics as `test/run-sims.js`. Each run.js mode (single run, sweep, probe, profile) collects what it
measured and scores every `--check` file against it:

* plain metric paths are scored on every run (`summary.shared`, then the summary itself); `maxFromProfile`
  limits come from the run's client-limits profile; optional `"runs": [labels]` / `"scenarios": [names]`
  restrict a budget;
* `micro:` budgets on `--probe` points, under load-sim's names: `post/reply/vote.framesPerOnlineNode`,
  `coldlogin.framesPerMissingItem`, `idle.after10MinFramesPerClientPer5Min`, `idle.after10MinTrend`
  (`coldlogin.servedByPeers` and `offline.*` are not measured here and show as not measured);
* `scaling:` budgets on the sweep / profile exponents;
* budgets bound to load-sim tiers (`"tiers"`, as in `regression-guard.json`) are listed as ignored.

Any FAIL sets exit code 1; unmeasured rows are SKIP (`--check-all` lists them). `--write-budgets FILE`
writes a "no worse than this run" guard (bound to each run label, 30% margin, `--margin`) that the same command
can then `--check`.

Budgets added to `test/budgets/targets.json` for this (existing ids unchanged; load-sim reports them as not measured):

| id | metric | limit |
|---|---|---|
| H7b | `roles.bridge.clientLimits.maxClient1sBytesInclOverhead` | ≤ 800 (hard) |
| R1b | `roles.bridge.clientLimits.nonWhisperMsgsPerSecOver60s.p99` | ≤ 0.25 × profile refill |
| R5b | `roles.bridge.clientLimits.whisperMsgsPerSecOver60s.p99` | ≤ 0.25 |
| R6b | `roles.bridge.clientLimits.distinctWhisperTargetsPerMinute.p99` | ≤ 6 |
| S8 / S8b / S8c | `scaling:adoption: avg TX B/s per client` / `… msg/s …` / `bridge p99 TX B/s per client` | exponent ≤ 0.15 |
| C1 | `boundary.guildReachedOfConnectedPct` | ≥ 90 |

### Historical snapshot: the adoption ladder before Phase 3 (`8c55071`)

> **Current Phase 3 status (`859b35f`):** All 9 steps of `node test/gate.js` now **PASS (`GATE: PASS`, 0 FAIL across all ladders, degree sweeps, `standard`, and `130/130` calibration checks)**; see [`../baselines/viability-859b35f.md`](../baselines/viability-859b35f.md) and [`../../docs/phase3-status.md`](../../docs/phase3-status.md) for current numbers, and `test/sim/results/*.md` for refreshed calibration tables. The subsections below preserve the original Phase 2 diagnostic measurements (`8c55071` / `621840d` / `c364a12`) that motivated Phase 3.

`entangled-realm`, 20,000 players, 900 s. deg = online AzNet degree; br = bridge clients (p99 over bridges unless
noted); reach = `boundary.guild.reachedOfConnected`.

| adoption | engine | online | deg | bridges | posts conv. | votes conv. | reach | TX B/s avg | TX B/s p99 | br TX p99 | br 1 s +40 B max | br whisper/s 60 s p99 | br whisper targets/min p99 | throttled | whispers to offline |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1% | lua | 103 | 0.18 | 23% | 1.3% | 1.5% | 41% | 3.4 | 16 | 19 | 1830 | 0.28 | 4 | 0 | 2 |
| 1% | abstract | 103 | 0.18 | 23% | 1.4% | 1.7% | 41% | 4.0 | 19 | 19 | 1883 | 0.27 | 5 | 0 | 2 |
| 5% | abstract | 500 | 0.73 | 64% | 7.9% | 9.7% | 7% | 8.5 | 52 | 53 | 1950 | 1.25 | 10 | 1,239 | 30 |
| 20% | abstract | 2,031 | 3.1 | 97% | 90% | 68% | 83% | 104 | 389 | 389 | 7752 | 4.45 | 26 | 332,465 | 4,695 |
| 50% | abstract | 4,987 | 7.4 | 100% | 97% | 84% | 98% | 212 | 490 | 490 | 12137 | 4.68 | 34 | 1,137,420 | 35,577 |
| 100% | abstract | 9,811 | 13.7 | 100% | 96% | 79% | 100% | 282 | 516 | 516 | 11536 | 4.67 | 43 | 2,625,444 | 129,612 |
| 10% (4,000 players, 600 s) | lua | 196 | 1.6 | 89% | 41% | 50% | 31% | 29 | 136 | 136 | 2043 | 3.33 | 12 | 3,495 | 8 |

Limits: br 1 s ≤ 800 B (H7b), br whispers ≤ 0.25/s (R5b), br targets ≤ 6/min (R6b), reach ≥ 90% (C1).

| exponent b (cost ~ clients online^b) | vs adoption (fixed realm) | vs mesh size (adoption 0.2, 5,000-40,000 players) |
|---|---|---|
| mean TX B/s per client | **1.03** | 0.155 |
| mean TX msg/s per client | **0.95** | 0.164 |
| mean RX B/s per client | **1.44** | 0.171 |
| p99 TX B/s per client | 0.80 | 0.05 |
| bridge p99 TX B/s | **0.80** | 0.05 |
| bridge p99 whisper targets/min | 0.49 | 0.09 |
| server deliveries per online client | 1.33 | 0.19 |

Probe at 4,000 players / 20% adoption, about 400 AzNet clients online (8 seeds): one post / reply / vote costs 5.6 / 5.6 / 5.3 frames per online
client (S6 ≤ 2); a cold login costs 5.2 frames per missing item (S5 ≤ 3); the idle network after 10 minutes sends
11.9 frames per client per 5 min (S7 ≤ 1), still rising (trend 1.57; S7b ≤ 1).

What the gate says today (exit code 1; 477 of 856 measured rows FAIL across the whole profile):

* **Per-client cost grows about linearly with adoption** (S8 / S8b / S8c FAIL at b ≈ 0.8-1.0, against ≤ 0.15). Against
  mesh size at fixed local degree the growth is near the limit (b ≈ 0.16), so what drives cost is each client's
  *AzNet degree*, not the realm size. Launch numbers say little about month three: between 1% and 100% mean TX
  goes from 4 to 282 B/s and the bridge p99 from 19 to 516 B/s.
* **Bridges are almost everyone** once adoption passes about 20% (97-100% of clients), so bridge-role p99 matches
  the population p99. At 1% they are a minority (23%), at 5% about two thirds.
* **Whisper fan-out is the binding limit**: bridge whispers reach 4.5/s in the busiest minute (R5b ≤ 0.25) and
  26-43 distinct targets per minute (R6b ≤ 6) from 20% adoption on. The non-whisper rate (R1b) passes everywhere.
* **Every rung breaks H7/H7b** (worst second 1.8-12 KB incl. overhead against 800 B), even at 1% adoption.
* **At 1-5% adoption nothing converges** (1-10% coverage): AzNet clients have 0.2-0.7 online AzNet friends and are
  topology islands. Cross-guild reach of statically connected guilds is 41% / 7% there, and 83% / 98% / 100% at
  20 / 50 / 100%.
* The crossRealmShare × crossFactionShare {0.1, 0.3} grid at 20% adoption moves convergence by a few points
  (posts 82-92%) and per-client cost by about ±10%; the low / high degree variants cost less per client than the
  mid one at 20% adoption, with lower (low) or higher (high) convergence.

## Calibration: abstract model vs the real addon

`--calibrate` runs both engines on the same scenario and seeds under the same client rules.
`--calibrate-all` re-runs the whole standing set (seven scenarios) in one command and rewrites
`test/sim/results/*.calibration.{md,json}` and `calibration-summary.md`; run it after every protocol change.

**The gate.** `lib/calibration-gate.json` lists the gated metrics and their tolerance. A gated metric passes
when `|abstract - lua| <= max(rel * |lua|, k * sd, abs)`, where `sd` is the addon's own standard deviation
across the seeds of that run (so a metric the addon itself cannot reproduce is not held to a tighter bound
than its noise). Gated: convergence of posts, replies, votes and certs; cold catch-up p50; client TX and RX
mean and p99; the frame rates `B/s`, `S/s`, `W/s`, `K/s` and `E/s` (every envelope frame: P + R + V + D);
redundancy (`amp.deliv/needed`); throttle results. Per-scenario overrides go under `scenarios`. Both commands
print a `tolerance` and `gate` column, a pass summary naming every metric that is out, and exit with code 1
if any is; `--no-gate` reports without failing. Re-run with more seeds before tightening a tolerance.

Frame sizes were refitted against the current addon (`--calibrate --fit` on launch-day-390: S is 200 B).

Result at the current addon (621840d, `forever` rules except `capital-rush` = `classic-yell`; error of the
abstract model relative to the real addon, negative = abstract lower):

| scenario | gate | passed | conv.posts | conv.replies | conv.votes | conv.certs | tx.avg | tx.p99 | rx.avg | rx.p99 | B/s | S/s | W/s | K/s | E/s | amp.deliv/needed | throttled | cold.p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| tiny-friends | PASS | 15/15 | +0.0% | +0.0% | +0.0% | +0.0% | +2.7% | +7.1% | +3.4% | +14.1% | +4.3% | +4.2% | +0.0% | +2.6% | +3.1% | +3.4% | n/a | – |
| single-guild | PASS | 16/16 | +0.0% | +0.0% | +0.0% | +0.0% | -1.2% | +21.3% | +0.0% | +6.0% | +3.2% | -4.4% | +0.0% | -1.0% | -0.1% | -0.8% | +53.7% | +3.8% |
| bnet-bridge | PASS | 14/14 | +0.0% | +0.0% | +0.0% | +0.0% | -7.3% | -0.9% | -12.3% | -13.7% | -4.3% | -7.9% | +3.1% | -2.4% | -11.8% | -9.0% | – | – |
| backlog-catchup | PASS | 16/16 | +0.0% | +0.0% | -0.0% | -0.0% | -4.8% | +4.1% | -8.8% | -4.2% | -12.2% | -8.7% | -19.9% | +3.2% | -11.3% | -6.5% | +16.6% | +1.8% |
| capital-rush | FAIL | 14/16 | -1.6% | **-5.1% FAIL** | -2.5% | -2.5% | -10.5% | -11.6% | -14.8% | -14.7% | **-15.8% FAIL** | -15.0% | +32.5% | -10.9% | -13.7% | -4.9% | -15.4% | -33.0% |
| raid-night | FAIL | 14/15 | +0.0% | +0.0% | +0.0% | +0.0% | -0.6% | -4.6% | -17.0% | -10.2% | -14.4% | -1.7% | -93.2% | +2.0% | -16.5% | **-13.2% FAIL** | -20.6% | – |
| launch-day-390 | FAIL | 14/16 | -1.0% | -1.7% | **-2.8% FAIL** | **-2.6% FAIL** | -7.9% | -7.0% | -8.7% | -8.1% | -2.0% | -9.9% | -52.1% | -5.5% | -12.7% | -5.3% | -2.3% | -35.0% |

103 of 108 checks pass. What the five misses are:

* **raid-night redundancy (and most of the GUILD / envelope deficit everywhere) is a Lua 5.3/5.4 artefact of
  the reference engine, not a model error.** `Wire.DecodeEnvelope` returns `ts` as a float
  (`A.DecodeInt` accumulates in `0.0`), and Sync's E handler hashes it into `Store.MakeEnvId` unfloored. On
  Lua 5.1 (the game) `tostring(1234.0)` is `"1234"`; on wasmoon (5.4) and fengari (5.3) it is `"1234.0"`, so
  for posts, replies and deletes neither `Wire.CancelEcho` nor the guild-relay cancel ever matches: in
  raid-night every post and reply went out about twice on GUILD (107 duplicate same-guild relays against 4).
  The abstract engine models the game. With a scratch copy of the addon that floors that one `ts`
  (`--addon-dir`), raid-night passes 15/15 (redundancy -1.1%, GUILD/s -4.7%) and the set passes 104/108.
* **launch-day-390 vote / cert convergence (-3 to -4%) and capital-rush reply convergence (-5%)** stay out
  with the fixed reference too, as does launch-day's `W/s` (-51%, a small absolute rate). In the dense
  cold-start scenarios the model also sends about 10% less overall while catching cold joiners up faster
  (cold p50 -35 to -44%, inside the addon's seed noise). No cause is confirmed yet; candidates are the
  shared per-channel view of broadcast peers and the missing per-listener peer table (see the
  simplifications), and the Lua engine keeping a VM's session state across a relog. Treat abstract
  convergence in cold-start crowds as a few points optimistic-to-low and its traffic there as a floor.
* **capital-rush B/s (-16%)**: same cold-start traffic deficit; the addon's seed spread there is tiny
  (sd 0.19), so the 15% bound decides.

Other things to know when reading the per-scenario files:

* Mean client TX is within 11% everywhere; p99 tails are looser (up to +21% in single-guild, where the p99
  is one or two clients).
* **Latency**: use for trends only; sub-second medians make relative errors meaningless (tiny-friends
  `post.t90.p50` +104% is on a sub-second value).
* **Throttle results** are dominated by the addon's own seed-to-seed noise in the small scenarios.
* `lua sd across seeds` is the addon's own run-to-run spread, which for several metrics is as large as the
  model error.

## Measured results under the `forever` rules

These are simulator outputs for the addon as of commit c364a12; they will move as protocol fixes land.
Files are in `test/sim/results/`.

**With and without proximity** (`large-realm`, 10,000 players / 2,000 clients, 900 s, abstract engine):

| client.limits | conv.posts | conv.votes | post.t90.p50 | guild.hop.p50 | guild.reached | tx.avg | msg60.p99 | srv.per-adopter | YELL/s | throttled | wall.s |
|---|---|---|---|---|---|---|---|---|---|---|---|
| forever | 0.669 | 0.676 | 0 | 187 | 0.436 | 89.7 | 4.150 | 1.301 | 0 | 182841 | 3.480 |
| classic-yell | 0.945 | 0.829 | 204 | 97.6 | 0.737 | 202 | 4.733 | 2.258 | 29.3 | 232507 | 15.4 |
| none | 0.967 | 0.866 | 188 | 92.4 | 0.760 | 226 | 4.683 | 2.554 | 30.0 | 0 | 17.6 |

Under the `forever` rules a post reaches the first member of 44% of other guilds within the run, against
74-76% when yell-range messages deliver, and no post reaches 90% of online clients (`post.t90.p50` = 0
means "never"). The addon still attempts YELL sends; they fail and cost nothing on the wire.

**Per-client load against network size** (`large-realm`, 20% adoption, 900 s):

| players | adopters | online | conv.posts | conv.votes | tx.avg | rx.avg | msg60.p99 | wtargets.p99 | srv.per-adopter | amp.deliv/needed | throttled | wall.s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1000 | 200 | 108 | 0.657 | 0.534 | 50.4 | 72.3 | 2.317 | 10 | 0.555 | 1.356 | 12791 | 0.210 |
| 3000 | 600 | 332 | 0.672 | 0.587 | 81.5 | 121 | 4.067 | 19 | 1.049 | 1.792 | 48596 | 0.950 |
| 10000 | 2000 | 1098 | 0.669 | 0.676 | 89.7 | 140 | 4.150 | 22 | 1.301 | 1.993 | 182841 | 3.740 |
| 30000 | 6000 | 3307 | 0.504 | 0.702 | 68.7 | 118 | 3.217 | 19 | 1.104 | 1.777 | 521141 | 11.8 |
| 100000 | 20000 | 10968 | 0.625 | 0.641 | 76.6 | 141 | 3.950 | 20 | 1.413 | 1.864 | 1565697 | 61.4 |

| metric | growth exponent vs clients online |
|---|---|
| tx.avg | 0.058 |
| rx.avg | 0.113 |
| txmsg.avg | 0.054 |
| srv.per-adopter | 0.166 |
| msg60.p99 | 0.072 |
| wtargets.p99 | 0.120 |

**Linking clusters without proximity**: share of clients in the largest static component, share of other
guilds reached, and guild-crossing latency, against Battle.net degree and group-finder activity
(`large-realm`, 10,000 players, 2 seeds):

| bnet.meanDegree | groups.partyRatePerPlayerHour | reach.share | guild.reached | guild.hop.p50 | guild.hop.p95 | conv.posts | conv.votes | tx.avg | srv.per-adopter |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 0 | 0.410 | 0.097 | 221 | 577 | 0.194 | 0.259 | 18.3 | 0.293 |
| 0 | 0.500 | 0.410 | 0.106 | 227 | 544 | 0.190 | 0.278 | 16.6 | 0.260 |
| 0 | 2 | 0.410 | 0.131 | 212 | 500 | 0.227 | 0.293 | 18.6 | 0.285 |
| 1 | 0 | 0.791 | 0.236 | 214 | 485 | 0.407 | 0.515 | 41.4 | 0.641 |
| 1 | 0.500 | 0.791 | 0.224 | 250 | 542 | 0.350 | 0.495 | 29.5 | 0.435 |
| 1 | 2 | 0.791 | 0.244 | 271 | 555 | 0.370 | 0.518 | 28.6 | 0.405 |
| 3 | 0 | 0.842 | 0.264 | 196 | 525 | 0.428 | 0.638 | 47.5 | 0.741 |
| 3 | 0.500 | 0.842 | 0.302 | 206 | 559 | 0.440 | 0.613 | 38.5 | 0.556 |
| 3 | 2 | 0.842 | 0.279 | 245 | 507 | 0.426 | 0.506 | 33.8 | 0.467 |
| 6 | 0 | 0.894 | 0.309 | 142 | 395 | 0.483 | 0.646 | 59.4 | 0.907 |
| 6 | 0.500 | 0.894 | 0.320 | 170 | 456 | 0.473 | 0.638 | 47.5 | 0.674 |
| 6 | 2 | 0.894 | 0.342 | 241 | 513 | 0.521 | 0.523 | 43.8 | 0.573 |
| 12 | 0 | 0.952 | 0.338 | 134 | 466 | 0.482 | 0.720 | 69.1 | 1.005 |
| 12 | 0.500 | 0.952 | 0.351 | 160 | 454 | 0.480 | 0.707 | 51.8 | 0.738 |
| 12 | 2 | 0.952 | 0.360 | 226 | 523 | 0.528 | 0.602 | 47.7 | 0.608 |

Battle.net degree is what links clusters (largest component 41% → 95% of clients as mean degree goes
0 → 12); a higher party rate adds little reach inside a 15-minute run.

**Idle traffic and the cost of one event** (`single-guild`, 60 players, abstract engine, 24 seeds).
A settled, silent guild still sends 3.59 frames/s and 538 B/s network-wide, i.e. 10.1 B/s and 4.06 frames/min per client, 0.086 server deliveries/s per client.
Extra network-wide traffic over the 300 s after one event:

| event | frames | bytes | server deliveries | bytes per client |
|---|---|---|---|---|
| one post | 55 ± 18 | 6802 ± 2886 | 60 ± 25 | 128.3 |
| one reply | 48 ± 16 | 5561 ± 2617 | 58 ± 25 | 104.9 |
| one vote | 47 ± 13 | 5140 ± 2230 | 60 ± 22 | 97.0 |
| one vote change | 67 ± 22 | 8084 ± 3567 | 84 ± 32 | 152.5 |
| one cold login (empty store) | 293 ± 32 | 38518 ± 4553 | 343 ± 37 | 726.8 |
| one logout | -21 ± 4 | -3256 ± 622 | -24 ± 6 | -61.4 |
| one synced login (client returns) | 39 ± 11 | 4334 ± 1691 | 47 ± 17 | 81.8 |
| one 5-player party formed | 35 ± 9 | 5835 ± 1465 | 54 ± 15 | 110.1 |

The same probe on the **real addon** (12 seeds, so wider error bars): idle 3.63 frames/s and 546 B/s network-wide, i.e. 10.2 B/s and 4.07 frames/min per client, 0.087 server deliveries/s per client.

| event | frames | bytes | server deliveries | bytes per client |
|---|---|---|---|---|
| one post | 58 ± 31 | 7423 ± 5025 | 52 ± 50 | 137.5 |
| one reply | 35 ± 18 | 4067 ± 2999 | 21 ± 29 | 75.3 |
| one vote | 28 ± 20 | 2746 ± 3283 | 14 ± 30 | 50.8 |
| one vote change | 20 ± 22 | 1548 ± 3771 | -5 ± 30 | 28.7 |
| one cold login (empty store) | 282 ± 73 | 32895 ± 8880 | 310 ± 84 | 609.2 |
| one logout | -26 ± 3 | -4215 ± 541 | -32 ± 3 | -78.0 |
| one synced login (client returns) | 13 ± 18 | 457 ± 2992 | 9 ± 24 | 8.5 |
| one 5-player party formed | 19 ± 13 | 2748 ± 2067 | 31 ± 19 | 50.9 |

**How per-event cost grows** (`large-realm`, 20% adoption, abstract engine, 6 seeds per size). In these
runs the mesh had only reached 43-55% post coverage when the event fired, so the "idle" baseline still
contains catch-up traffic, and the 300 s horizon truncates slow cascades.

| clients online | idle B/s per client | one post: bytes | one vote: bytes | one cold login: bytes |
|---|---|---|---|---|
| 109 | 4.1 | 37574 ± 12872 | 38610 ± 12110 | 3786 ± 2482 |
| 338 | 4.4 | 139299 ± 6732 | 106721 ± 47552 | 8048 ± 2204 |
| 1096 | 4.9 | 682129 ± 162877 | 485088 ± 166456 | 7212 ± 3582 |
| 3306 | 4.9 | 2104073 ± 504166 | 1519848 ± 485481 | 16289 ± 13821 |

| quantity | growth exponent | |
|---|---|---|
| idle: bytes sent per client per second | 0.06 | ok |
| idle: server deliveries per client per second | 0.16 | over budget |
| one post: network-wide bytes | 1.2 | SUPERLINEAR |
| one reply: network-wide bytes | 1.11 | SUPERLINEAR |
| one vote: network-wide bytes | 1.1 | SUPERLINEAR |
| one vote change: network-wide bytes | 1.38 | SUPERLINEAR |
| one cold login (empty store): network-wide bytes | 0.37 | ok |
| one logout: network-wide bytes | n/a | n/a (non-positive or missing values) |
| one synced login (client returns): network-wide bytes | 0.25 | ok |
| one 5-player party formed: network-wide bytes | 0.09 | ok |

## Measured scale and runtime

Measured on this machine (Ryzen 9 7900, 24 logical cores, 31 GB RAM, Node 26). In this first table each simulation is one
single-threaded process; the figures below are per run, taken while the other runs of the `standard`
profile were executing alongside.

| run | AzNet clients | wall s | CPU s | RSS MB |
|---|---|---|---|---|
| tiny-friends [lua] | 8 | 0.52 | 0.63 | 65 |
| single-guild [lua] | 60 | 6.92 | 7.39 | 165 |
| bnet-bridge [lua] | 120 | 14.61 | 15.39 | 264 |
| backlog-catchup [lua] | 150 | 53.75 | 57.49 | 343 |
| raid-night [lua] | 192 | 63.33 | 67.17 | 388 |
| tiny-friends [abstract] | 8 | 0.03 | 0.02 | 41 |
| single-guild [abstract] | 60 | 0.08 | 0.11 | 45 |
| raid-night [abstract] | 192 | 0.48 | 0.64 | 99 |
| capital-rush [abstract] | 180 | 0.31 | 0.52 | 70 |
| low-adoption [abstract] | 100 | 0.08 | 0.13 | 52 |
| bnet-bridge [abstract] | 120 | 0.14 | 0.25 | 55 |
| launch-day [abstract] | 180 | 0.23 | 0.31 | 58 |
| backlog-catchup [abstract] | 150 | 0.26 | 0.34 | 60 |
| large-realm [abstract] | 2000 | 1.96 | 2.44 | 220 |
| multi-realm [abstract] | 3000 | 1.28 | 1.73 | 176 |
| large-realm 100000 [abstract] | 20000 | 28.51 | 31.77 | 1014 |

The table above is from single-threaded runs. **Real Lua on worker threads** (`lib/lua-par.js`, default
`--workers auto`), `large-realm` at 20% adoption scaled with `--players`, 900 s simulated, run one at a
time on an otherwise quiet machine (wall includes VM boot):

| AzNet clients | players | workers | wall s | CPU s | RSS MB | frames sent |
|---|---|---|---|---|---|---|
| 400 | 2,000 | 1 (in-process) | 32.4 | 33.5 | 612 | 64,512 |
| 400 | 2,000 | 8 | **14.6** | 51.0 | 508 | 64,512 |
| 1,000 | 5,000 | 20 | **22.1** | 169.2 | 1,227 | 177,338 |
| 2,000 | 10,000 | 23 | **36.1** | 347.1 | 1,427 | 319,392 |
| 3,000 | 15,000 | 23 | **38.6** | 420.3 | 2,783 | 379,644 |

The two 400-client runs give byte-identical summaries. Scaling is limited by the per-step barrier:
every 0.25 s step waits for the slowest worker, and with ~100 clients per worker the slowest is
typically 1.5-2x the average (`timing.coordinatorSec.slowestB` against `workerSec.B`); messaging,
routing and metric replay together are a few percent. 12, 16 and 23 workers on 2,000 clients were
within noise of each other while other simulations shared the machine (54-64 s), so the CPU is
12 cores / 24 threads and SMT gives little extra. Contended machines roughly double these times.

Real-Lua cost grows with traffic as well as VM count (every delivered frame is a Lua call). The same
390-client run (launch-day with 1,300 players, 600 s simulated) takes **64 s and 0.6 GB on wasmoon** against
301 s and 2.0 GB on fengari. **Largest real-Lua run made**: 1,020 clients (launch-day with 3,400 players, 600 s simulated) in 105.8 s wall, 1,207 MB RSS.

**Largest run made**: `large-realm --players 100000 --adoption 1 --duration 600` (abstract engine, `forever` rules): 100,000 protocol nodes, 55,105 online on average, 59.3 million frames sent, **574.11 s wall**, 9,673 MB RSS (needs `node --max-old-space-size=24000`). Nothing larger was attempted.

**Abstract engine before / after the port to the current protocol** (`large-realm --engine abstract
--players 100000`, 20,000 clients, 900 s; the two versions run alternately three times on the same, busy
machine): 43.1 / 47.5 / 44.9 s run wall (CPU ~46 s, RSS ~1,020 MB) before, 28.1 / 26.7 / 33.0 s (CPU ~29 s,
RSS ~885 MB) after. The extra per-peer state costs less than the traffic the current protocol no longer
sends (about half the deliveries). The figures in the table above predate the port.

Abstract-engine cost grows faster than linearly in clients because guild broadcasts fan out; memory is
the limit at 100% adoption, where every client's low-priority queue backs up behind the token bucket.

Trace sizes: 60-node Lua trace 0.2 MB; 5,000-node trace 0.9 MB; 100,000-player trace aggregated to 1,200
clusters 1.4 MB. The viewer draws the 5,000-node and the 1,200-cluster traces in about 4-5 ms per frame.

## Modelling simplifications (read before trusting a number)

World
* Yell range is "same cell", not geometry. Crowded cells are split into layers
  so the busiest holds about `world.cellCap` (150) players; that cap is an
  assumption (it only matters in `classic-yell` / `none`).
* Whispers do not cross factions; cross-faction contact is BNet only.
* All groups use `PARTY` / `RAID` (never `INSTANCE_CHAT`).
* An "encounter" is any combat phase of an instanced group; Mythic Keystone
  runs and PvP matches are not modelled separately.
* The per-prefix bucket is per client, applied at send time; server-side
  per-channel throttles (`ChannelThrottle`) are not modelled.
* Frames sent in one 0.25 s step are delivered at the start of the next; there
  is no loss or reordering.
* Non-adopters have sessions, guild seats, friend edges and group seats but no
  position.

Full-fidelity engine
* Crypto is a stand-in with real wire sizes; signature cost and the 2 ms verify
  budget are not exercised.
* A player who logs out and back in keeps its Lua VM (queues and cooldown
  tables are not reset as a real relog would).
* The default runtime is Lua 5.4 (wasmoon); the game client runs Lua 5.1. Table iteration order and
  number formatting can differ between Lua versions; `--runtime fengari` (5.3) gives a cross-check.
* On wasmoon, `pairs()` order (and so which peers a client beacons or syncs with first) follows
  Lua 5.4's string-hash seed, which mixes in the `lua_State` address. Emscripten stores
  `process.argv[1]` on each instance's heap before the state is allocated, so the runtime
  (`test/loadsim/runtime-wasmoon.js`) pins it to a fixed name while it creates instances: results no
  longer depend on where the checkout lives. They still differ from Lua 5.1's order in the game.

Abstract engine
* A listener's view of who spoke on a broadcast channel is kept per channel and
  corrected for the listener's login time, not kept per listener. The same
  shared tracker stands in for Sync's peer table when counting known online
  peers on a channel (crowd size) and for "heard this cert / pinning beacon on
  this channel" (the per-channel cert memo).
* Per-peer state (digest, count, cert memo, follow-ups, shard cursor) exists
  only for peers this node has had unicast contact with, or that it syncs
  with; a relay heard only on a broadcast channel is not remembered as holding
  the cert it used. Without such a record the last digest / count the peer
  announced anywhere is used.
* The peer table is not capped at `MAX_PEERS` (120) rows and peers are not
  evicted; only the known-peer crowd count is capped at 120.
* Bloom false positives are drawn from the analytic rate for the filter load;
  the shard of an item comes from a fixed hash, not SHA-256(id:ts).
* Retention priority (which items go first in a batch) ignores trust and vote score.
* A vote change is a new metrics item (the new version), so `conv.votes` counts
  it separately; the store keeps one version per slot as the addon does. (The
  Lua engine reports a changed vote under the old item.)
* Mutes are not modelled (since 2ee446c the addon serves muted authors anyway,
  so nothing on the wire depends on them).
* `MAX_ENVS` eviction / GC / TTL, the inbound flood limit, cert eviction
  (`MAX_CERTS`), refused / shadowed certs (`REJECT_KEYS`) and timestamp-window
  refusals are not modelled (a warning is printed past 1,400 items in play).
* `/aznet sync` (`SyncNow`, forced requests) is not modelled.
* Frame sizes come from a fitted linear model, not real text.

## Regenerating the results and demo traces

`test/sim/results/` keeps only the `.md` tables in git; the `.json` each command writes next to them, and the
viewer's demo traces in `tools/viz/demo/`, are generated locally and gitignored.

```
node test/sim/run.js --calibrate-all --out test/sim/results          # every calibration scenario + gate, ~3 min
node test/sim/run.js --profile quick --out test/sim/results
node test/sim/run.js --profile standard --out test/sim/results
node test/sim/run.js -s large-realm --sweep players=1000,3000,10000,30000,100000 --out test/sim/results
node test/sim/run.js -s large-realm --engine abstract --probe --seeds 6 --sweep players=1000,3000,10000,30000 --out test/sim/results
node test/sim/run.js -s single-guild --probe --seeds 24 --engine abstract --out test/sim/results
node test/sim/run.js -s single-guild --probe --seeds 12 --engine lua --out test/sim/results
node --max-old-space-size=12000 tools/viz/make-demos.js
```
