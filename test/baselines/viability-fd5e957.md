# Launch viability at fd5e957: entangled realm across adoption

Addon at `fd5e957` (AE-4 protocol, `621840d`, plus the integer-timestamp fix in `Wire.lua`). Realm simulator
preset `entangled-realm`: one ruleset, 20,000 characters (about 10,000 online), guilds of 10-200, about 14
friends online per player, 3/4 of friend links leave the guild, 40% stranger seats in parties, churn,
diurnal curve, cold joiners. Fixed content (40 posts, 2 replies and 8 votes per post) at every rung, 900 s.

Commands (machine: Ryzen 9 7900, 24 logical cores):

```
node test/sim/run.js --calibrate-all
node test/sim/run.js -s entangled-realm --set engine=lua --sweep adoption.rate=0.01,0.05,0.1,0.15 --seeds 3 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm --sweep adoption.rate=0.01,0.05,0.1,0.15,0.2,0.5,1 --seeds 3 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm-low  --sweep adoption.rate=0.05,0.15,0.5,1 --seeds 2 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm-high --sweep adoption.rate=0.05,0.15,0.5,1 --seeds 2 --check test/budgets/targets.json
node test/sim/run.js --profile standard --check test/budgets/targets.json
```

Note: the preset pins `"engine": "abstract"`; the real-Lua rungs need `--set engine=lua`.

## Verdict: no-go for the protocol as it stands

Per-client cost does not grow without bound: it rises while the mesh connects (5-20% adoption) and levels
off from 50%. But the level it settles at is several times over the per-client limits, and the hard
gates (throttle results, offline whispers, the 800 B peak second) fail from 5% adoption on.

## Engine trust

* Calibration gate (abstract vs real Lua, 7 scenarios): **106/108** checks within tolerance. Out:
  capital-rush `conv.replies` -3.4%, launch-day-390 `conv.votes` -3.8%.
* On the entangled realm itself, real Lua at 10-15% adoption shows 10-30% *more* traffic and whispers than
  the abstract engine (below). The abstract rungs above 15% are therefore, if anything, optimistic.

| adoption | engine | posts conv. | TX B/s avg | TX B/s p99 | whispers/s p99 (60 s) | whisper targets/min p99 |
|---|---|---|---|---|---|---|
| 10% | lua | 59.6% | 25.9 | 124 | 2.41 | 9 |
| 10% | abstract | 46.4% | 19.7 | 113 | 2.17 | 7.3 |
| 15% | lua | 83.7% | 42.8 | 179 | 3.29 | 9 |
| 15% | abstract | 77.7% | 35.6 | 164 | 3.04 | 8.3 |

## Adoption ladder (mean of 3 seeds; Lua up to 15%, abstract above)

| adoption | AzNet online | AzNet friends online | bridges | posts conv. | votes conv. | TX B/s avg | TX B/s p99 | busiest 1 s incl. 40 B/msg, max | whispers/s p99 | non-whisper msg/s p99 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1% | 104 | 0.19 | 23% | 1.4% | 1.8% | 3.3 | 16 | 1,919 | 0.18 | 0.10 |
| 5% | 488 | 0.76 | 64% | 7.2% | 10.7% | 4.9 | 29 | 1,920 | 0.67 | 0.09 |
| 10% | 994 | 1.6 | 85% | 59.6% | 47.8% | 25.9 | 124 | 2,547 | 2.41 | 0.21 |
| 15% | 1,497 | 2.4 | 95% | 83.7% | 68.3% | 42.8 | 179 | 3,929 | 3.29 | 0.38 |
| 20% | 1,991 | 3.2 | 97% | 90.6% | 68.4% | 51.7 | 193 | 3,892 | 3.76 | 0.51 |
| 50% | 4,966 | 7.4 | 100% | 98.9% | 92.0% | 78.6 | 256 | 4,822 | 4.26 | 0.89 |
| 100% | 9,937 | 13.8 | 100% | 99.3% | 93.5% | 94.7 | 272 | 5,368 | 4.24 | 0.74 |

Limits (`test/budgets/targets.json`): TX mean <= 50 B/s (R4), p99 <= 200 B/s (R3), busiest second <= 800 B
(H7), whispers <= 0.25/s (R5), non-whisper <= 0.25/s (R1), <= 6 whisper targets/min (R6), convergence >= 99%
(H5), 0 throttle results (H1), 0 whispers to offline players (H2).

At 100% adoption, per run: 926,677 throttle results (about 93 per client online), 6,409 whispers to
offline players. Item redundancy is fine everywhere (1.3x per item, duplicate ratio 0.22): the protocol does
not waste copies of content; the volume is sync and control traffic.

## Low adoption: topology or protocol?

Spread of each post, split by where the reader sits, against what the graph links at the end of the run
(online AzNet users only; links = guild, character friends, same-realm Battle.net friends, current
party/raid). Posts published in the first 300 s, so each had at least 600 s to spread. Seed 1.

| adoption | engine | largest linked group | own guild | other guilds | guildless | of users linked to the author |
|---|---|---|---|---|---|---|
| 1% | abstract | 5.8% (81 groups) | 100% | 0.3% | 0.7% | 83% |
| 5% | abstract | 52.9% | 91.7% | 6.7% | 2.2% | 14.6% |
| 5% | lua | 52.9% | 97.2% | 9.0% | 3.7% | 19.7% |
| 10% | abstract | 90.5% | 95.0% | 37.0% | 19.7% | 50.3% |
| 10% | lua | 90.5% | 100% | 54.6% | 31.7% | 71.3% |
| 20% | abstract | 97.9% | 98.2% | 93.3% | 76.4% | 96.4% |

* **1% is topology.** 57 of 104 online users have no other AzNet guildmate online, 0.23 AzNet friends
  online each, and only 2 of 200 adopters shared a party with another AzNet user during the run.
* **5-10% is the protocol.** Guild chat works (92-100% inside the author's guild), and half (5%) to nine
  tenths (10%) of online users are linked, but posts reach only 15-20% (5%) and 50-71% (10%) of the users
  linked to their author: crossing a guild boundary through a friend or a party is what fails or is slow.
* **Caveats.** "Linked" is a snapshot of who is online at the end, so it overstates what is linked at any
  one moment. The run is 15 minutes: parties that form over a whole evening, and slow multi-hop spread,
  are not covered. A long low-adoption run (hours, abstract engine) would measure the eventual reach.
* At 1% adoption, 3,001 of the 3,050 WHISPER + BNet frames went to friends who are offline or don't run
  AzNet (5%: 13,877 of 17,846).

## What does and does not drive the cost

* **Friend degree barely matters at the plateau.** 100% adoption: TX p99 273 / 272 / 299 B/s and whispers
  4.28 / 4.24 / 4.23 per s with about 5 / 14 / 25 friends online.
* **Realm size at fixed adoption (20%) matters little.** Mesh sweep 5,000-40,000 players: exponent about
  0.21-0.23 for per-client bytes (limit 0.15); whisper targets flat (0.04).
* **What drives it is the share of a client's contacts that run AzNet:** cost climbs from about 5% to about
  50% adoption and then flattens.

## Single-event and idle cost (probe, 4,000 players at 20%, abstract)

| post frames/node | reply | vote | cold login frames/missing item | idle frames/client/5 min after 10 min | idle trend |
|---|---|---|---|---|---|
| 2.52 | 2.66 | 2.50 | 4.72 | 6.84 | 2.24 (rising) |

Targets: <= 2 frames per online node per event (S6), <= 3 per missing item (S5), <= 1 idle frame per client
per 5 min (S7), non-increasing idle traffic (S7b).

## Budget totals

| run | pass | FAIL | not measured |
|---|---|---|---|
| ladder, Lua 1-15% | 48 | 59 | 26 |
| ladder, 1-100% (abstract above 15%) | 70 | 115 | 38 |
| low degree | 35 | 72 | 26 |
| high degree | 36 | 71 | 26 |
| `--profile standard` | 394 | 462 | 147 |

The raw sweep JSON (`--out <dir>` on the commands above) is not committed; rerun them to get it.
