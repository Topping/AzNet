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
node test/sim/run.js --profile quick                       # dev-loop check, well under a minute
node test/sim/run.js --scenario single-guild               # one run, text report
node test/sim/run.js --scenario large-realm --players 100000
node test/sim/run.js --scenario large-realm --sweep players=1000,3000,10000,30000,100000
node test/sim/run.js --scenario single-guild --calibrate --seeds 3
node test/sim/run.js --scenario single-guild --probe --seeds 24
node test/sim/run.js --scenario raid-night --trace --out out/   # then open tools/viz/index.html
node --test test/sim/sim.test.js
```

Requirements: Node 20+. The full-fidelity engine needs [fengari] (Lua 5.1 in
JS), looked up as `$AZNET_FENGARI`, `require('fengari')`,
`<repo>/node_modules/fengari`, then the copy under the live AddOns folder that
`test/load-sim.js` uses. The addon Lua itself is always loaded **from this
checkout** (or `--addon-dir <other checkout>`), never from the installed copy.
The abstract engine and the tests need nothing.

[fengari]: https://github.com/fengari-lua/fengari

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
              │                                       unmodified Base/Store/Wire/Sync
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

Data in [`lib/limits.js`](lib/limits.js); the report prints which values are unverified.

| Profile | YELL | Per-prefix bucket | Offline whisper | Encounter lockdown |
|---|---|---|---|---|
| `forever` (default) = `retail` | fails (`InvalidChatType`, verified in-game) | burst 10, +1/s; whispers outside instances exempt (bucket on GUILD and the whisper exemption verified; refill rate and BNet exemption inferred) | send fails + system line (unverified) | sends fail during instanced group combat (unverified) |
| `classic-yell` | delivers | same bucket | fails | none |
| `none` | delivers | none | "succeeds" | none |

A throttled send returns `AddonMessageThrottle`; `Wire.lua` then empties its own
token bucket and retries, and every retry that is refused again counts as one
*throttle result*.

### Two engines, one scenario format

* **`--engine lua`** runs the real addon. `Crypto.lua` is swapped for a
  host-backed stand-in with identical wire sizes (as `load-sim.js` does);
  everything else is the shipped Lua. The WoW shim is dynamic (guild / group /
  instance / combat / friend status from the world), each VM has its own seeded
  random stream (fengari shares one `math.random` state across all VMs in a
  process), and stored / received items are observed by wrapping the addon's
  public tables, not by editing it.
* **`--engine abstract`** re-implements the protocol state machine in
  JavaScript: Trickle beacon timers and suppression, slotted sync election,
  Bloom summary exchange (cooldowns, 24-item cap, false positives from filter
  load, reciprocal summaries), cert memoisation, `W` requests, pending-cert
  queue, dirty-bridge relay, friend/BNet beacons, per-author quota, and Wire's
  queues, dedup keys, echo cancellation, chunking and token bucket. Frame sizes
  come from `lib/calibration.json` (`--calibrate --fit`).
* **`--engine auto`** (default): `lua` up to `luaMaxAdopters` (400) clients, else `abstract`.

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
  --probe                 idle traffic and cost of single events (--probe-gap S = horizon)
  --seeds N               repeat over seeds (calibrate, sweep, probe)
  --jobs N                worker processes (default: logical cores - 2, limited by free memory)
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
| `quick` | 2 short real-Lua runs + every preset on the abstract engine (600 s) + a 30,000-player realm | dev-loop check |
| `standard` | 5 real-Lua runs at full length + every preset + a 100,000-player realm | before merging a protocol change |
| `full` | adds the classic-yell and 390-client Lua runs, 3 seeds of every preset, 100,000 *clients* | large-scale confidence |

Measured on this machine (Ryzen 9 7900, 24 logical cores, 31 GB):

* `quick`: 13 runs, **21.5 s wall**, 37.8 s CPU, 1.8 cores busy on average (13 workers)
* `standard`: 16 runs, **540.7 s wall**, 1299.6 s CPU, 2.4 cores busy on average (10 workers)
* `full`: not run end to end; its largest member (100,000 clients) is timed below.

The wall time of a profile is set by its slowest real-Lua run, which is single-threaded; that is why
"cores busy" is low. Faster dev loops need a faster Lua host or in-run partitioning, not more workers.

A single simulation is still single-threaded. Splitting one large run across
`worker_threads` is **not implemented**: clients now draw from per-client
random streams (a precondition for order-independent results), but the world,
channel and metrics state is shared and would have to be partitioned first.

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

## Metrics

Per run (and per sweep point) the summary JSON contains:

* **Convergence** for posts, replies, votes and author certs: final coverage
  among online clients, coverage of items older than 120 s ("settled"),
  coverage counting offline clients, time for each item to reach 50/90/99% of
  online clients, time-to-converge after the last publish. **Digest agreement**
  is the share of online clients on the most common store digest.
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
  the other faction, other realms, and the share ever reached.
* **Budgets** (`budgets`, [`lib/budgets.js`](lib/budgets.js)): pass/fail
  against the targets being committed on `perf/polite-gossip-phase2` (zero
  throttle results, zero offline whispers, ≥ 99% convergence, client p99
  ≤ 0.25 msg/s and ≤ 200 B/s over 60 s, mean ≤ 50 B/s, ≤ 6 whisper targets per
  minute, ≤ 2 deliveries per needed recipient). Size sweeps add the growth
  exponent of per-client load (budget ≤ 0.15).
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

## Calibration: abstract model vs the real addon

`--calibrate` runs both engines on the same scenario and seeds under the same
client rules. Raw files: `test/sim/results/*.calibration.{md,json}`.

Error of the abstract model relative to the real addon (negative = abstract is lower), all under the
`forever` rules except `capital-rush` (`classic-yell`). Columns are `--list-metrics` names.

| scenario | AzNet clients | sim s | seeds | Lua wall s | abstract wall s | srv.deliv/s | tx.avg | tx.p99 | msg60.p99 | wtargets.p99 | WHISPER/s | GUILD/s | S/s | amp.deliv/needed | amp.dup | bytes/content | conv.posts | conv.votes | post.t90.p50 | cold.p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| tiny-friends | 8 | 600 | 3 | 7 | 0.04 | -3.9% | -4.3% | -0.4% | +0.8% | +0.0% | -3.1% | – | -5.9% | -3.9% | -11.4% | -3.8% | +0.0% | +0.0% | +120.6% | – |
| single-guild | 60 | 600 | 3 | 78 | 0.09 | -0.1% | +1.2% | +14.0% | -6.5% | +0.0% | +0.3% | -0.2% | +3.1% | -0.5% | -1.4% | +1.2% | +0.0% | +0.0% | +0.0% | -19.1% |
| bnet-bridge | 120 | 900 | 3 | 220 | 0.21 | +6.4% | +7.5% | +41.5% | +7.5% | +6.4% | +6.8% | +6.2% | +8.4% | +2.8% | +12.6% | +6.6% | +0.4% | +0.6% | -14.9% | – |
| backlog-catchup | 150 | 900 | 3 | 557 | 0.52 | +6.1% | +8.2% | +12.3% | +11.1% | +0.0% | +10.1% | +0.4% | +1.4% | +12.9% | +11.4% | +8.5% | +0.0% | +0.0% | +13.2% | +48.7% |
| capital-rush | 180 | 600 | 2 | 361 | 0.51 | +6.3% | +8.6% | -6.4% | +6.3% | +0.0% | +10.6% | +4.7% | +13.0% | +0.0% | +2.1% | +8.2% | +1.7% | +3.1% | -25.2% | +23.8% |
| raid-night | 192 | 900 | 2 | 594 | 0.93 | -0.4% | -1.0% | -6.0% | -0.2% | -1.6% | -0.8% | +0.2% | +4.0% | -1.6% | -0.7% | -0.6% | +0.0% | +0.1% | +1.9% | – |
| launch-day-390 | 390 | 600 | 2 | 592 | 0.63 | -14.6% | -25.3% | -43.4% | -22.3% | -15.0% | -28.4% | -7.8% | -22.1% | -18.0% | -27.7% | -20.2% | +0.4% | -0.3% | +2.7% | -4.5% |

How to read this:

* **Traffic and amplification** (deliveries, client TX, 60 s message rate, whisper fan-out, deliveries per
  needed recipient, bytes per content byte): mostly within 10% (worst 13%) for the six scenarios up to
  192 clients. Tail figures are looser: p99 client TX is off by up to 41%.
* **The 390-client cold start is 15-28% low** on traffic (deliveries -15%, mean client TX -25%, whispers
  -28%, Bloom summaries -22%). Most `S` frames are reciprocal replies to another `S`, so that loop
  amplifies any small bias. Expect the abstract model to *under*-state whisper-driven load in dense,
  churning meshes and treat its large-scale traffic numbers as a floor, not a ceiling.
* **Convergence**: final coverage is within 3 percentage points everywhere.
* **Latency**: use for trends only. Sub-second medians make some relative errors meaningless
  (the +121% for tiny-friends is on a sub-second value); cold-join catch-up is off by up to 49%.
* **Throttle results** agree within about 12% in backlog-catchup, raid-night and launch-day; in the
  other scenarios the count is dominated by seed-to-seed noise in the real addon (see the per-scenario
  files), so treat it as an order of magnitude.
* `lua sd across seeds` in the per-scenario files is the addon's own run-to-run spread, which for
  several metrics is as large as the model error.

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

The same probe on the **real addon** (6 seeds, so wider error bars): idle 3.49 frames/s and 522 B/s network-wide, i.e. 9.8 B/s and 3.94 frames/min per client, 0.085 server deliveries/s per client.

| event | frames | bytes | server deliveries | bytes per client |
|---|---|---|---|---|
| one post | 104 ± 43 | 14970 ± 7150 | 120 ± 75 | 282.4 |
| one reply | 55 ± 20 | 7477 ± 3498 | 46 ± 38 | 141.1 |
| one vote | 61 ± 17 | 8079 ± 3180 | 52 ± 36 | 152.4 |
| one vote change | 51 ± 21 | 6917 ± 3807 | 29 ± 37 | 130.5 |
| one cold login (empty store) | 256 ± 110 | 29579 ± 13654 | 280 ± 128 | 558.1 |
| one logout | -25 ± 5 | -3860 ± 768 | -31 ± 5 | -72.8 |
| one synced login (client returns) | 4 ± 27 | -1172 ± 4561 | 9 ± 34 | -22.1 |
| one 5-player party formed | 9 ± 14 | 820 ± 2259 | 19 ± 22 | 15.5 |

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

Measured on this machine (Ryzen 9 7900, 24 logical cores, 31 GB RAM, Node 26). Each simulation is one
single-threaded process; the figures below are per run, taken while the other runs of the `standard`
profile were executing alongside.

| run | AzNet clients | wall s | CPU s | RSS MB |
|---|---|---|---|---|
| tiny-friends [lua] | 8 | 5.52 | 5.92 | 153 |
| single-guild [lua] | 60 | 66.25 | 66.5 | 406 |
| bnet-bridge [lua] | 120 | 143.09 | 146.61 | 603 |
| backlog-catchup [lua] | 150 | 438.94 | 459.73 | 829 |
| raid-night [lua] | 192 | 540.39 | 562.3 | 1692 |
| tiny-friends [abstract] | 8 | 0.03 | 0.06 | 42 |
| single-guild [abstract] | 60 | 0.11 | 0.14 | 44 |
| raid-night [abstract] | 192 | 1.03 | 0.83 | 96 |
| capital-rush [abstract] | 180 | 0.42 | 0.49 | 67 |
| low-adoption [abstract] | 100 | 0.08 | 0.16 | 52 |
| bnet-bridge [abstract] | 120 | 0.49 | 0.28 | 55 |
| launch-day [abstract] | 180 | 0.33 | 0.38 | 58 |
| backlog-catchup [abstract] | 150 | 0.35 | 0.5 | 62 |
| large-realm [abstract] | 2000 | 4.77 | 3.97 | 220 |
| multi-realm [abstract] | 3000 | 2.67 | 2.52 | 174 |
| large-realm 100000 [abstract] | 20000 | 47.21 | 49.25 | 1015 |

Real-Lua cost grows with traffic as well as VM count (every delivered frame is a Lua call), and the
`forever` rules make it slower still because throttled sends are retried. The largest complete Lua run
is 390 clients (launch-day with 1,300 players, 600 s simulated, about 590 s wall, 1.2 GB); 1,020 VMs boot
in 10 s and use 2.5 GB, but a full-length run at that size was not attempted.

**Largest run made**: `large-realm --players 100000 --adoption 1 --duration 600` (abstract engine, `forever` rules): 100,000 protocol nodes, 55,105 online on average, 59.3 million frames sent, **574.11 s wall**, 9,673 MB RSS (needs `node --max-old-space-size=24000`). Nothing larger was attempted.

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
* fengari is used directly inside `engine-lua.js` (`_vm`); it is not yet behind
  a host interface that a faster Lua runtime could be swapped into.

Abstract engine
* A listener's view of who spoke on a broadcast channel is kept per channel and
  corrected for the listener's login or arrival time, not kept per listener.
* Bloom false positives are drawn from the analytic rate for the filter load.
* Retention priority (which 24 items go first) ignores trust and vote score.
* A vote change is modelled as a new vote item rather than an in-place replace.
* `MAX_ENVS` eviction / GC / TTL, the inbound flood limit and mute lists are
  not modelled (a warning is printed past 1,400 items in play).
* Frame sizes come from a fitted linear model, not real text.

## Regenerating the checked-in results and demo traces

```
node test/sim/run.js -s <preset> --calibrate --seeds 3 --out test/sim/results
node test/sim/run.js --profile standard --out test/sim/results
node test/sim/run.js -s large-realm --sweep players=1000,3000,10000,30000,100000 --out test/sim/results
node test/sim/run.js -s large-realm --engine abstract --probe --seeds 6 --sweep players=1000,3000,10000,30000 --out test/sim/results
node test/sim/run.js -s single-guild --probe --seeds 24 --engine abstract --out test/sim/results
node --max-old-space-size=12000 tools/viz/make-demos.js
```
