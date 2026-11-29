# AzNet test & simulation harness

Everything here is dev-only (excluded from the packaged addon by `.pkgmeta`). The harness runs the **addon's
real Lua from this checkout** (`Base.lua`, `Crypto.lua`, `Store.lua`, `Wire.lua`, `Sync.lua`) inside Lua VMs
hosted by Node.js.

```
npm install            # once: fengari 0.1.5 + wasmoon 1.16.0 (devDependencies)
npm test               # unit tests (~1 min)
node test/run-sims.js --profile quick      # load-sim smoke for the dev loop (~20 s)
```

| File | What it is |
|---|---|
| `aznet.test.js`, `aznet-bridges.test.js` | unit / scenario tests (`node --test`), real `Crypto.lua` |
| `load-sim.js` | discrete-event load simulator, one process, one or more tiers |
| `run-sims.js` | parallel runner: tiers x seeds x micro-scenarios, summary tables, scaling, budget check |
| `loadsim/` | simulator internals: `world.js` (topology, schedule, micro-scenarios), `partition.js` (VMs, step phases, raw measurements), `report.js` (derived metrics), `runtime-*.js` (Lua runtimes), `worker.js`, `lua-shims.js`, `scenarios.js` |
| `gate.js` | the phase-3 launch gate in one command (`npm run gate`, `npm run gate:quick`): runs the tests, calibration, adoption ladders and both simulators' budget checks, keeps the full output in `gate-out/` and prints a short digest ending in `GATE: PASS` / `GATE: FAIL` (see `docs/phase3-goal.md`) |
| `harness-env.js` | where the addon Lua, fengari and `wow-mock.lua` are loaded from |
| `budgets/` | `targets.json` (where the protocol must get to) and `regression-guard.json` (no worse than the baseline) |
| `baselines/` | reference results: the `.md` summaries are committed; the raw `.json` beside them is written locally by the commands under [Baselines](#baselines) and is gitignored |

## Where the code under test comes from

- Addon Lua: the repo root. `AZNET_ADDON_DIR=<dir>` points the harness at another copy (e.g. the live
  `Interface/AddOns/AzNet`).
- fengari / wasmoon: `node_modules` of this repo. If `npm install` has not been run, fengari falls back to
  `Transit/tools/node_modules` of the live AddOns folder (`AZNET_TRANSIT_DIR` overrides the Transit location)
  and the simulator falls back to the fengari runtime with a warning.
- `wow-mock.lua`: vendored from the owner's Transit addon into `test/`.

## Unit tests

```
npm test                                   # = node --test test/aznet.test.js test/aznet-bridges.test.js
AZNET_TEST_SEED=7 node --test test/aznet-bridges.test.js
```

The Lua RNG is seeded (`AZNET_TEST_SEED`, default 2), so results are deterministic. Without a seed fengari uses
`Math.random` and `aznet-bridges.test.js` passes only about half of the time: its last assertions (a Horde reply
and vote crossing back over Battle.net within 70 simulated seconds) fail for seeds 1, 3, 4, 5, 6, 9, 11, 12, 15 and
16 out of 1..20 (before the YELL transport was removed, which shifted the random draws, it was seeds 8, 12, 13,
14, 15, 16 and 20). The default seed pins a passing draw; it does not make the scenario robust.

## Running the simulator

```
node test/load-sim.js                          # tiers 20, 80, 200, 500, seed 42 -> test/sim_results.json
node test/load-sim.js --tier 200 --seed 7      # one tier
node test/load-sim.js --tier 500 --workers 8   # one run spread over 8 worker threads
node test/load-sim.js --tier 80 --json --out r.json
```

A tier is a scenario of N players for 240 simulated seconds (`loadsim/scenarios.js`): two factions, guilds,
zones, 5-man parties, character and Battle.net friends, cold joiners that log in during the first half, and a
schedule of posts / replies / votes over the first 70% of the run. Time advances in 0.25 s steps; a frame sent
in one step is delivered in the next.

| Flag | Meaning |
|---|---|
| `--tier 20,80,200,500` | which tiers (player counts) |
| `--seed N` | seed of the topology, the activity schedule and every client's RNG stream (default 42) |
| `--duration S` | simulated seconds (default 240) |
| `--out file`, `--json` | where the JSON result array goes (`--json`: stdout, human text to stderr) |
| `--workers N` | partition the players of one run over N worker threads. **Results do not depend on N.** |
| `--runtime auto\|wasmoon\|fengari` | Lua runtime, see below (default `auto` = wasmoon if installed) |
| `--rng per-vm\|shared` | `per-vm` (default): one RNG stream per client. `shared`: the pre-phase-2 behaviour (fengari only) |
| `--client-limits forever\|retail\|classic-yell\|none` | which client/server limits are enforced, see below (default `forever`) |
| `--send-restricted F` | a share F of the players are trial/veteran accounts: they receive but cannot send |
| `--lockdown F` | a share F of the players spends one 60 s window in encounter lockdown |
| `--cross-faction-whispers` | let addon whispers cross factions (unverified in game; default off) |
| `--crypto real` | load the real `Crypto.lua` instead of the host-native stub (slow; tiers 20/80) |
| `--micro <variant>` | micro-scenario, normally driven by `run-sims.js --micro` |
| `--steady-window S` | length of the steady-state window at the end (default 30) |
| `--legacy-group-routing` | pre-fix behaviour: party members pick `INSTANCE_CHAT`, which reaches nobody |
| `--lua-profile[=N]` | sample the addon's own Lua every N VM instructions and print the hot functions |

To reproduce the numbers of the original harness (before phase 2):
`node test/load-sim.js --rng shared --client-limits none --legacy-group-routing` (selects fengari; seed 42 gives
tier 20 97.5% / 36.6 B/s / 1,254 packets exactly as the original).

### The parallel runner

```
node test/run-sims.js --profile quick       # tiers 20,80,200 x seeds 42,1,2                  ~20 s
node test/run-sims.js --profile standard    # tiers 20,80,200,500 x seeds 42,1-4              ~2-3 min
node test/run-sims.js --profile full        # ... x 10 seeds + all micro-scenarios (5 seeds)  ~12 min
node test/run-sims.js --tiers 80,200 --seeds 42,1-9 --out m.json --md m.md
node test/run-sims.js --profile quick --micro post,coldlogin
node test/run-sims.js --profile full --check test/budgets/targets.json
node test/run-sims.js --profile standard -- --client-limits classic-yell   # flags after -- go to load-sim.js
```

Wall times are for the 24-logical-core development machine. Every (tier, seed, variant) is its own process;
tiers of 80+ players additionally use worker threads inside the run (`ceil(tier/50)`, at most 8). The scheduler
budgets threads (default: logical cores - 2) and memory (85% of free RAM). The footer of every run prints wall
time, sampled system CPU utilisation (mean and peak) and the CPU time the children used. All profiles run the
full 240 s scenario, so their numbers are comparable with each other and with `baselines/`.

## Lua runtimes

| | fengari | wasmoon (default) |
|---|---|---|
| What | Lua 5.3 re-implemented in JavaScript | PUC-Rio Lua 5.4 (C) compiled to WebAssembly |
| Speed | 1x | 4.5-8x (tier 200: 208 s -> 46 s single-threaded) |
| Memory, tier 500 | 2.5 GB | 0.7 GB |

**WoW runs Lua 5.1; neither runtime is 5.1.** What that means:

- Both have the integer subtype that 5.1 lacks: `tostring(3.0)` is `"3.0"` (5.1: `"3"`),
  `string.format("%d", 3.5)` is an error (5.1 truncates).
- Neither has the 5.1-only globals (`unpack`, `loadstring`, `setfenv`, `table.getn`, `math.pow`, the `bit`
  library), and both accept newer syntax (`//`, `&`, `goto`) that WoW rejects. CI's `luac5.1 -p` checks syntax
  only; nothing here proves 5.1 conformance.
- `pairs()` order differs: fengari iterates the hash part in insertion order, C Lua (and WoW) in hash-bucket
  order. The addon depends on it in places (which Battle.net friends are bridged first, candidate order before
  the unstable `table.sort` in `Store.MissingForBloom`, cert eviction), so the two runtimes give different -
  statistically equivalent - results (see the commit that added wasmoon for a 5-seed comparison).
- fengari prints large floats non-standardly (`tostring(2^53)` -> `9007199254741000.0`; C Lua ->
  `9.007199254741e+15`).
- `math.random` differs between runtimes, which is why the simulator gives every client its own host RNG
  stream (`--rng per-vm`), seeded from (`--seed`, player index).

Determinism: for a given seed the result is bit-identical run to run and for any `--workers` count, in both
runtimes. With wasmoon this needs one wasm instance per simulated client (Lua 5.4 seeds its string hash from
the clock and the address of the state) - the adapter does that with a 2 MB-initial-memory copy of wasmoon's
`glue.wasm` cached under the OS temp directory.

## Client limits (`--client-limits <profile>`)

Limits are named, data-driven profiles in `loadsim/client-limits.json`. Every value there carries a
`verified` flag (optionally per field); the unverified values of the active profile are printed at the end of
every run and stored in `clientLimits.unverified`.

| Profile | What it is |
|---|---|
| `forever` (default) | World of Warcraft Forever (`_forever_`, product `wowf`, client 1.60.1, interface 16001) - the addon's target. It runs the retail 12.1.5 UI/API, so the retail rules apply. |
| `retail` | the documented retail 12.x rules (same values; nothing verified by this project) |
| `classic-yell` | study variant only: like `forever` but SAY/YELL addon messages deliver to the sender's zone under a strict per-client throttle (placeholder numbers). The owner decided AzNet needs no proximity transport; this quantifies what YELL would contribute. |
| `none` | no limits at all (the simulator before limits were modelled; throttle hits are still counted) |

| Rule (`forever`) | Simulated as | Status |
|---|---|---|
| YELL addon messages | result 4 (InvalidChatType), delivered to nobody | **verified in game** (1.60.1) |
| Per-prefix bucket of 10 messages, result 3 when exhausted | result 3 (AddonMessageThrottle), nothing sent | **verified in game**: 15 rapid GUILD sends -> 10x 0, 5x 3 |
| Whispers exempt from that bucket outside instanced content | not throttled | **verified in game**: 15 rapid whispers -> 15x 0 |
| Bucket refill +1 message/s; whisper exemption lost inside instances | as stated | inferred from the retail lineage (10.2.7+) |
| SAY addon messages | result 4 | two developer reports, unverified here |
| Valid chat types GUILD, OFFICER, PARTY, RAID, INSTANCE_CHAT, WHISPER; no CHANNEL | anything else -> result 4 | PARTY/GUILD/WHISPER: one developer report; rest inferred |
| Whisper to an offline character | result 12 (TargetOffline) + "No player named ..." system message through `ChatFrame_AddMessageEventFilter` | result code exists on Forever; behaviour untested |
| Chat-messaging lockdown | only with `--lockdown F`: result 11, `C_ChatInfo.InChatMessagingLockdown()` and `IsEncounterInProgress()` true for 60 s | the API exists and is false in the open world (verified); conditions inside instances unverified |
| Trial / veteran accounts cannot send | only with `--send-restricted F`: every send refused (result 9 is a guess) | unverified |
| 255-byte message limit | counted (`framesOver255`) | unverified |

Sources: warcraft.wiki.gg (`C_ChatInfo.SendAddonMessage`, `Enum.SendAddonMessageResult`,
`C_ChatInfo.InChatMessagingLockdown`, Patch 1.60.1 API notes), Ace3 ChatThrottleLib, the owner's in-game tests.
Not modelled: Battle.net game data limits (4078 bytes, undocumented throttle, unordered delivery),
ChatThrottleLib's halved output after login/zoning, any aggregate disconnect threshold (none is published).
Forever has one mega-realm per ruleset and region, so cross-realm whisper failure is not modelled.

How the addon reacts to the result codes today (`Wire.lua`, read from the code; not changed by the harness):
- **Pre-send reachability & message budgets**: `Wire.Flush` checks `reachableFn` right before sending any `WHISPER` (dropping queued whispers cleanly if the target went offline), enforces a shared `140 B/s` (`600 B` burst, charging `40 B` overhead per message) byte bucket plus `0.19 msg/s` (`3` burst) broadcast and whisper buckets (instance whispers spend both) and `<= 5` distinct whisper targets per 60 s, and packs small single-frame payloads for the same destination into `M` frames. The addon no longer sends `YELL` at all.
- **4**, 9, 11, 12 and any other non-zero result except 3/8: treated as a permanent failure. The queue entry is removed, `Wire.stats.sendErrors` is incremented, and the attempt still charges the byte/message buckets so permanent failures cannot loop for free.
- **3 / 8 (throttle)**: `bucket.tokens = 0` and `Flush` returns; the entry stays in its queue until tokens refill.
- **Lockdown**: `Wire.Flush` and `Sync.Tick` return immediately during `A.InLockdown()` (`InCombatLockdown` or `IsEncounterInProgress`), holding **all** priority queues (`HIGH`, `NORMAL`, `LOW`) until the encounter ends so zero sends hit result 11 (`AddOnMessageLockdown`).
- Battle.net: the addon calls `C_BattleNet.SendGameData` when it exists and falls back to `BNSendGameData` (`MAX_BNET_FRAME = 250`).

## What each metric means

All of it is in the JSON of every run; `run-sims.js` aggregates mean [min..max] across seeds.

**Headline (kept from the original harness)**
- `convergencePct` - share of (player, post) pairs where the player can see the post at the end.
- `avgClientTxBps` - bytes sent per client per second, averaged over all clients and the whole run.
- `maxClientTxBps` / `maxClientRxBps` / `maxClientRxPps` - the busiest single second of any one client.
- `avgServerDeliveriesPerSec`, `peakServerDeliveriesPerSec`, `avgServerBytesPerSec` - recipient copies the
  chat server has to deliver (one GUILD message to 150 members = 150 deliveries).
- `txPackets`, `byTagTx`, `byChanDeliveries` - totals by first letter of the frame / by channel.

**Traffic breakdown**
- `frames.byType` / `byChannel` / `byChannelAndType` - TX packets and bytes, deliveries and delivered bytes per
  frame type and channel. Types: `B` beacon, `S` sync summary (Bloom filter), `W` want-list, `K` cert,
  `E:P` post, `E:R` reply, `E:V` vote, `E:D` delete, `C:first(..)` / `C:cont` chunks; anything else is counted
  as `?x` and in `frames.unknownTagPackets`.
- `whisper.byType`, `whisper.toOfflinePackets/Bytes/ByType` - what goes over whispers; whispers to offline
  characters.
- `undelivered{reason}` - sends that reached nobody (they still count as TX: the client did send them).

**Per-client load** (`perClient.{tx,rx}{BytesPerSec,MsgsPerSec}`)
- `avg` - each client's mean rate over the time it was online; `peak1s` - each client's busiest second.
  Both are given as p50 / p95 / p99 / max **across clients**.

**Client limits** (`clientLimits`, `throttle`)
- `profile`, `profileValues`, `unverified` - the active client-limits profile.
- `throttleResults` (= `throttlesHit`) - sends beyond the per-prefix throttle (refused unless the profile is `none`).
- `rejected{Result:CHANNEL}` - sends the API refused (nothing was transmitted).
- `whispersToOffline`, `visibleErrors`, `lockdownSends`, `framesOver255`.
- `maxClient1sBytesInclOverhead` - busiest client second counted the ChatThrottleLib way (bytes + 40/message).
- `nonWhisperMsgsPerSecOver60s`, `nonWhisperMsgsIn10s`, `whisperMsgsPerSecOver60s` - per client, the busiest
  60 s / 10 s window; p50 / p99 / max across clients. `distinctWhisperTargetsPerMinute` likewise.

**Convergence at the end** (`convergence`) - read from every online client's saved variables
- `postsPct`, `repliesPct`, `votesPct` (newest version of each vote), `authorCertsPct` (certs of keys that
  authored a stored envelope - the certs anybody needs; this is the budgeted one), `certsPct` (every cert of
  every player, including players who never published; informational), `allEnvelopesPct`,
  `playersWithEverythingPct`.
- `digest.allEqual` / `distinct` / `largestGroupPct` - do all online peers advertise the same store digest?
  The digest covers envelopes only (certs were part of it in the phase-2 baseline).

**Convergence over time** (from accept hooks on the addon's `A.On` event bus)
- `propagation.<kind>.to50pct / to90pct / to100pct` - seconds until an item reached that share of all players
  (`reached` = how many items got there before the run ended).
- `timeline` - coverage every 5 s. `coldJoiners` - seconds from login until a cold joiner holds everything
  that existed when it logged in (`catchUpAllSec`), posts only, first item.

**Steady state** (`steadyState`) - traffic in the last `--steady-window` seconds, after scheduled activity has
stopped: per client, by frame type. If the network had converged this would be the idle floor.

**Amplification** (`amplification`)
- `redundancy.<kind>` - per unique item (envelope version or cert): `transmissionsPerItem`,
  `deliveriesPerItem` and `redundancyFactor` = deliveries per recipient that needed it (1.0 = everybody got it
  exactly once); mean / p95 / max.
- `duplicates` - share of received item-carrying frames (E, K) whose item the receiver had already sent or
  been sent (`duplicateRatio`), wasted bytes, by channel and by frame type.
- `fanOut.framesSentPerFrameReceived["S>K"]` etc. - frames of the second type sent per handled frame of the
  first; `directFanOut[type]` - histogram, mean and max of frames one handled frame causes;
  `cascades[rootClass]` - size and depth of everything attributable to a root cause (`action:post`,
  `timer:B`, ...). **Reliability:** a frame is linked to what the client was handling when the payload was
  queued (exact for single-frame payloads). Anything the addon defers to its OnUpdate timers starts a new
  timer-rooted cascade, so per-action cascades are lower bounds - use the micro-scenarios for the full cost.
- `overhead` - `wireBytesPerContentByte` (all bytes sent / bytes of user-authored envelope bodies),
  `certFramesPerEnvelopeFrame`, control (B/S/W) vs payload (E/K) share.
- `trafficOverTime` - frames/s in 10 s bins, last third vs first third.

**`addonStats`** - the addon's own `Wire.stats` / `Store.stats`, summed over clients.

## Micro-scenarios: what one event costs the network

`run-sims.js --micro` squeezes a tier's normal activity into the first ~30% of the run and injects exactly one
event at T = 60% (144 s). The cost is the traffic of the run **with** the event minus the traffic of the matching
**control** run of the same seed, both summed over a **window (T, T + horizon]** after the injection, so no
attribution is needed. The two runs are bit-identical before T (run-sims warns if their pre-injection traffic
differs). After T the event changes the random draws (jitter, crowd-scaled probabilities) of every client it
reaches, and that background drift grows with time and with network size: at tiers 200/500 it outgrows the event
within ~30 s, which is why the old whole-run difference came out negative there. Windowing keeps the event and
drops most of the drift. load-sim records network-wide frames, bytes and deliveries in 5 s bins from T on
(`micro.after`, plus the totals before T in `micro.before`), so the window can be chosen after the run.

Default horizons (`MICRO_HORIZON_SEC` in `run-sims.js`, `--micro-horizon S` sets one value for all events):

| Events | Horizon | Why |
|---|---|---|
| `post`, `reply`, `vote`, `votechange`, `roster`, `syncedlogin` | 30 s | one item or one handshake: a post's extra traffic is over after ~25 s even at tier 500; past that only drift accumulates |
| `coldlogin`, `offline` | 75 s | a cold login's catch-up runs ~70 s at tiers 200 and 500 (tier 500 coldlogin: 442 ± 28 frames at 60 s, 679 ± 28 at 75 s, then drift: 477 ± 199 at 90 s); `offline` drops at T + 12 s but its peers keep serving it |

Both fit in the 96 s left after T. Seeds are combined as **mean ± standard error**, and every delta is classified
with a one-sided 95% t-test: above noise, `(noise)` (not distinguishable from 0) or `(NEGATIVE)` (below 0 beyond
noise, printed as a warning). Cheap events (`roster`, `syncedlogin`, `offline` at some tiers) are often noise:
their true cost is smaller than what the drift adds in the window. The table also shows the old whole-run
difference for comparison. The `full` profile runs the events on 5 seeds (the `idle` run on 3).

| Event | Injected | Control |
|---|---|---|
| `post`, `reply`, `vote` | player 1 publishes / replies to / upvotes the first post | warm-up only |
| `votechange` | player 1 flips its earlier upvote | warm-up + that upvote |
| `roster` | `GROUP_ROSTER_UPDATE` for the members of one party | warm-up only |
| `coldlogin` | the last player logs in with an empty store | that player never logs in |
| `offline` | ... and drops offline 12 s later, mid catch-up | that player never logs in |
| `syncedlogin` | the last player logs back in after 30 s offline | it stays offline |
| `idle` | no user activity at all, 15 simulated minutes | - |

Reported: frames, bytes and deliveries induced network-wide, frames per online node; for logins also frames per
missing item and the number of peers that served the joiner; for `idle` frames per client per 5 minutes overall
and after a 10-minute settle, plus the trend after the settle (<= 1 = non-increasing).

## Scaling

With three or more tiers the runner fits `metric ~ N^k` (least squares on the tier means) and flags per-client
load with k > 0.15 and per-event cost with k > 1.15 as superlinear. Caveat: the tiers also differ in activity
(4 / 10 / 16 / 25 posts ...), so the per-client exponents mix "more players" with "more content".

## Budgets (`--check`)

`node test/run-sims.js --profile full --check <file>[,<file>]` prints a pass/fail table and exits 1 if any
budget is violated ("not measured" rows - e.g. micro budgets without `--micro` - do not fail). A budget is
`{ id, metric, tiers?, max | min, agg?, hard?, rationale, source }`; `metric` is a path into a run result,
`micro:<event>.<field>` or `scaling:<name>`. Seeds are combined with the mean, hard gates with the worst seed.

- `budgets/regression-guard.json` - **"no worse than today"**: generated by `--write-budgets` from the committed
  baseline (mean across seeds + 30% + a small absolute slack; the steady-state window + 150%). Micro-scenario
  costs get mean + max(50% of the mean, 4 standard errors) + 10 frames, and only where the cost is statistically
  above 0: a cost that is noise or negative gets no limit (it would collapse to the slack) and is listed under
  `notGuarded` with its mean ± standard error, with a warning at generation time. The guard records current
  behaviour, including the tier-500 weaknesses; it catches getting worse, it is not a target. A check marks
  micro rows whose measurement is only noise with `(noise)`.
- `budgets/targets.json` - **where the protocol has to get to** (all target budgets now pass across the full 9-step launch gate; see `baselines/viability-859b35f.md` and `docs/phase3-status.md`).

| Target | Limit | Rationale / source |
|---|---|---|
| H1 AddonMessageThrottle results | 0 (hard) | per-prefix throttle, burst 10, +1 msg/s (warcraft.wiki.gg `SendAddonMessage`, since 10.2.7) |
| H2 whispers to offline targets | 0 (hard) | prints an error line and returns TargetOffline (12.0.0) |
| H3 sends during lockdown | 0 (hard) | 12.0 chat-messaging lockdown; only meaningful with `--lockdown` |
| H4 frames over 255 bytes | 0 (hard) | `SendAddonMessage` limit |
| H5 posts / replies / votes / author certs converged | >= 99% each (hard) | product promise; a cert is needed only to verify an envelope |
| H6 one digest among online peers | 100% (hard) | otherwise anti-entropy never stops (Trickle, RFC 6206) |
| H7 busiest client second incl. 40 B/message | <= 800 B (hard) | no published disconnect threshold; ChatThrottleLib norm (800 B/s, 40 B overhead) |
| R1 non-whisper msgs, busiest 60 s, p99 client | <= 0.25 msg/s | 25% of the regeneration rate of the active profile (1 msg/s) |
| R2 non-whisper msgs in any 10 s, p99 client | <= 5 | half of the burst of the active profile (10) |
| R3 bytes per client, p99 | <= 200 B/s | 25% of ChatThrottleLib's 800 B/s |
| R4 bytes per client, mean | <= 50 B/s | leave the budget to other addons (self-imposed) |
| R5 whispers, busiest 60 s, p99 client | <= 0.25 msg/s | whispers are exempt from Blizzard's throttle, hence our own cap |
| R6 distinct whisper targets per minute, p99 | <= 6 | stranger fan-out; precedent: CHANNEL addon messages blocked in Classic 1.13.3 |
| S1 per-client load growth exponent | <= 0.15 | must stay ~flat in N |
| S2 redundancy factor per item | mean <= 2, p95 <= 4 | deliveries per needed recipient |
| S3 duplicate-receive ratio | <= 50% | |
| S4 / S5 cold joiner | served by <= 2 peers, <= 3 frames per missing item | no thundering herd |
| S6 one post / reply / vote | <= 2 frames per online node | per-event cost linear with a small constant |
| S7 idle network after 10 min | <= 1 frame per client per 5 min, non-increasing | Trickle floor |

## Noise floor

A single run is one draw. Seed-to-seed variation of the committed baseline (10 seeds; ± = standard deviation /
mean, range = (max - min) / mean):

| metric | tier 20 | tier 80 | tier 200 | tier 500 |
|---|---|---|---|---|
| avg TX B/s per client | ±11.0% (range 28%) | ±7.1% (range 25%) | ±5.6% (range 17%) | ±3.4% (range 12%) |
| TX packets | ±11.6% (range 30%) | ±6.8% (range 24%) | ±5.2% (range 17%) | ±3.2% (range 12%) |
| deliveries/s | ±10.5% (range 34%) | ±7.9% (range 30%) | ±4.2% (range 14%) | ±5.6% (range 20%) |
| posts % | ±1.6% (range 4%) | ±0.0% (range 0%) | ±2.8% (range 8%) | ±6.5% (range 19%) |
| replies % | ±3.4% (range 10%) | ±0.1% (range 0%) | ±3.2% (range 11%) | ±3.8% (range 12%) |
| votes % | ±5.1% (range 15%) | ±2.7% (range 7%) | ±3.0% (range 10%) | ±4.5% (range 11%) |
| certs % | ±4.7% (range 17%) | ±3.5% (range 13%) | ±2.8% (range 8%) | ±3.4% (range 11%) |
| post redundancy | ±5.8% (range 16%) | ±8.4% (range 29%) | ±11.8% (range 41%) | ±6.9% (range 23%) |
| duplicate rx ratio | ±9.9% (range 29%) | ±13.3% (range 40%) | ±3.8% (range 12%) | ±1.7% (range 5%) |
| steady B/s per client | ±69.1% (range 218%) | ±24.7% (range 89%) | ±4.4% (range 12%) | ±0.6% (range 2%) |

Rules of thumb:
- Never compare single seeds. Use at least 5 (`--profile standard`) and compare means; a difference smaller
  than about twice the ± above is noise.
- Traffic totals: roughly ±11% at tier 20, ±7% at tier 80, ±5% at tier 200, ±3% at tier 500. (The original
  harness with its shared RNG stream showed 10-15% at tier 20 and 3-5% at tier 80 between seeds.)
- `steadyState` is extremely noisy at tiers 20/80 (it depends on whether the last items happened to converge) and
  tight at 200/500 only because every client is pinned at the addon's own 600 B/s limiter there.
- Micro-scenario costs are differences of two runs over a window after the injection (see above). Read them
  with their standard error; a row marked `(noise)` says the event costs less than the drift in its window, not
  that it is free. At tier 500 many clients run at their byte limit, so an event partly displaces other traffic
  and later traffic is pulled forward, which makes long windows there drift negative.
- Runs are deterministic: the same seed and flags give bit-identical JSON (apart from wall/CPU/RSS fields).


## Baselines

`baselines/phase2-baseline.md`: tiers 20/80/200/500 x 10 seeds plus all micro-scenarios (3 seeds),
default settings (wasmoon, per-vm RNG, `--client-limits forever`), with the target-budget table.
`baselines/phase2-antientropy.md` is the same profile after the anti-entropy changes (whole-run micro deltas);
`baselines/phase2-antientropy-windowed.md` is the Phase 2 windowed micro-cost reference on 5 seeds.
`baselines/viability-859b35f.md` is the current Phase 3 realm-simulator launch gate **GO** baseline (`GATE: PASS (exit 0)`, superseding `baselines/viability-fd5e957.md`; see `docs/phase3-status.md` and `test/sim/README.md`).

Only the `.md` summaries are committed. The full result JSON (several MB per profile) is written next to them
when you regenerate, and is gitignored:

```
node test/run-sims.js --profile full --check test/budgets/targets.json --write-budgets test/budgets/regression-guard.json --out m.json
node test/run-sims.js --profile full --check test/budgets/regression-guard.json,test/budgets/targets.json --out test/baselines/<name>.json --md test/baselines/<name>.md
```

Compare a protocol change against it with the same profile (or `standard` for a quick read) and
`--check test/budgets/regression-guard.json`.

## Known limits of the harness (not measured)

- Fixed 0.25 s delivery latency, no loss, no reordering; Battle.net delivery is ordered (the real one is not).
- No zoning, no guild/party membership changes other than the `roster` micro-scenario, no logouts in the
  standard tiers (only in micro-scenarios).
- The fast crypto stub has the real wire sizes but not the real CPU cost; `--crypto real` exists for small tiers.
- Lua 5.1 semantics are not checked (see above).
- CPU cost in the game client is not measured; `--lua-profile` gives the relative cost of the addon's functions.
