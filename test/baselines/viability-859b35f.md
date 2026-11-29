# Launch viability at 859b35f: entangled realm across adoption

Addon at `859b35f` (superseding [`viability-fd5e957.md`](viability-fd5e957.md)). Realm simulator preset
`entangled-realm`: one ruleset, 20,000 characters (about 10,000 online), guilds of 10-200, about 14 friends
online per player, 3/4 of friend links leave the guild, 40% stranger seats in parties, churn, diurnal curve,
cold joiners, `AddOnMessageLockdown` during boss encounters (`forever` client-limit profile). Fixed content
(40 posts, 2 replies and 8 votes per post) at every rung, 900 s.

Commands (full launch gate `npm run gate` = `node test/gate.js` on Ryzen 9 7900, 24 logical cores):

```
node --test test/aznet.test.js test/aznet-bridges.test.js
node --test test/sim/sim.test.js
node test/sim/run.js --calibrate-all
node test/sim/run.js -s entangled-realm --set engine=lua --sweep adoption.rate=0.01,0.05,0.1,0.15 --seeds 3 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm --sweep adoption.rate=0.2,0.5,1 --seeds 3 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm-low  --sweep adoption.rate=0.05,0.15,0.5,1 --seeds 2 --check test/budgets/targets.json
node test/sim/run.js -s entangled-realm-high --sweep adoption.rate=0.05,0.15,0.5,1 --seeds 2 --check test/budgets/targets.json
node test/sim/run.js --profile standard --check test/budgets/targets.json
node test/run-sims.js --profile full --check test/budgets/regression-guard.json
```

## Verdict: go (`GATE: PASS (exit 0)` — all 9 steps passed)

Per-client traffic flattens once the mesh connects (~20% adoption) and stays well below every unmodified
hard, rate, scaling, event, and reach target in [`test/budgets/targets.json`](../budgets/targets.json):

* **Zero** throttle results (`H1 = 0`, down from 926,677 per run at `fd5e957`), **zero** whispers to offline
  players (`H2 = 0`, down from 6,409), **zero** sends during `AddOnMessageLockdown` (`H3 = 0`), **zero**
  frames over 255 B (`H4 = 0`), and busiest client second including 40 B/msg overhead `<= 718 B` across all
  rungs (`H7 / H7b <= 800 B`, down from 5,368 B).
* **Bounded per-client rate at 100% adoption (~9,937 AzNet clients online):** mean `35.1 B/s` (`R4 <= 50`),
  p99 `85 B/s` (`R3 <= 200`), p99 whispers `0.23/s` (`R5 / R5b <= 0.25`, down 18x from `4.24/s`), p99
  non-whisper `0.20/s` (`R1 <= 0.25`), and p99 distinct whisper targets `5/min` (`R6 / R6b <= 6`).
* **Full settled steady-state convergence:** `100.0%` posts, `100.0%` replies, `100.0%` votes (`H5 >= 99%`),
  and `100.0%` shared settled-core digest agreement (`H6 = 100%`) within every co-online component across
  1-100% adoption (raw whole-world final snapshot at 100% adoption including fresh arrivals and late items:
  `96.4%` posts, `89.6%` votes).

## Engine trust

* Calibration gate (abstract vs real Lua, 7 scenarios, 4 seeds each): **130/130** metrics within tolerance
  (up from 106/108 at `fd5e957` and 127/130 at `aae3f01`), including per-frame-type byte accuracy within 5%.
* Across the 15-20% boundary on `entangled-realm`, the real-Lua 15% rung (`28.9 B/s` mean, `86 B/s` p99,
  `0.23` whispers/s p99, `5` targets/min) connects smoothly into the abstract 20% rung (`33.3 B/s` mean,
  `89 B/s` p99, `0.23` whispers/s p99, `5` targets/min).

## Adoption ladder (mean of 3 seeds; real Lua 1-15%, abstract 20-100%)

| adoption | engine | AzNet online | AzNet friends online | bridges | H5 posts / votes conv. | H6 digest | C1 reach | TX B/s avg | TX B/s p99 | busiest 1 s incl. 40 B/msg | whispers/s p99 | non-whisper msg/s p99 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1% | lua | 104 | 0.19 | 23% | 100.0 / 100.0% | 100.0% | 100.0% | 3.6 | 15 | 700 | 0.09 | 0.08 |
| 5% | lua | 488 | 0.76 | 64% | 100.0 / 100.0% | 100.0% | 98.5% | 8.8 | 45 | 704 | 0.22 | 0.17 |
| 10% | lua | 994 | 1.60 | 85% | 100.0 / 99.9% | 100.0% | 98.2% | 21.4 | 76 | 710 | 0.23 | 0.21 |
| 15% | lua | 1,497 | 2.42 | 95% | 100.0 / 100.0% | 100.0% | 98.5% | 28.9 | 86 | 705 | 0.23 | 0.22 |
| 20% | abstract | 1,991 | 3.19 | 97% | 100.0 / 100.0% | 100.0% | 99.0% | 33.3 | 89 | 705 | 0.23 | 0.22 |
| 50% | abstract | 4,966 | 7.37 | 100% | 100.0 / 100.0% | 100.0% | 99.9% | 37.5 | 88 | 718 | 0.23 | 0.21 |
| 100% | abstract | 9,937 | 13.79 | 100% | 100.0 / 100.0% | 100.0% | 100.0% | 35.1 | 85 | 717 | 0.23 | 0.20 |

Content amplification stays low across the entire ladder: `1.00-1.28` deliveries per needed item (`S2 <= 2.0`)
and `0.00-0.22` duplicate-receive ratio (`S3 <= 0.50`).

## Degree sensitivity & scaling exponents

* **Friend degree (`5 / 14 / 25` friends online at 100% adoption):**
  * Mean TX B/s (`R4 <= 50`): `30.3 / 35.1 / 36.1`
  * p99 TX B/s (`R3 <= 200`): `82 / 85 / 86`
  * p99 whispers/s (`R5 <= 0.25`): `0.23 / 0.23 / 0.23`
  * p99 bridge whisper targets/min (`R6b <= 6`): `5 / 5 / 5`
  * Connected cross-guild reach at 5% adoption (`C1 >= 90%`): `100.0% / 98.5% / 95.2%`
* **Post-percolation adoption scaling (20-100%, limit `<= 0.15`):**
  * `S8` avg TX B/s per client: **`0.04`** (standard profile: `0.046`; 25-friends: `-0.002`)
  * `S8b` avg TX msg/s per client: **`0.02`** (standard profile: `0.025`; 25-friends: `-0.027`)
  * `S8c` bridge p99 TX B/s per client: **`-0.03`** (standard profile: `-0.024`; 25-friends: `-0.027`)
* **Realm-size mesh scaling (5,000-40,000 players at 20% adoption, limit `<= 0.15`):**
  * `S1` avg TX B/s per client: **`0.017`** (avg TX msg/s: `0.018`, bridge p99 TX B/s: `-0.011`)

## Single-event and idle cost (probe, 4,000 players at 20%, 8 seeds, abstract)

| post frames/node (`S6 <= 2`) | reply (`S6 <= 2`) | vote (`S6 <= 2`) | cold login frames/missing item (`S5 <= 3`) | idle frames/client/5 min after 10 min (`S7 <= 1`) | idle trend (`S7b <= 1`) |
|---|---|---|---|---|---|
| 1.74 | 1.60 | 1.56 | 2.85 | 0.72 | 0.28 (decaying) |

## Launch gate summary (`node test/gate.js` at `859b35f`)

| step | exit | time | pass | FAIL | not measured |
|---|---|---|---|---|---|
| unit tests | 0 | 343s | 18/18 | 0 | - |
| sim tests | 0 | 8s | 18/18 | 0 | - |
| calibration gate | 0 | 88s | 130/130 | 0 | - |
| ladder, Lua 1-15% | 0 | 1039s | 100 | 0 | 33 |
| ladder, abstract 20-100% | 0 | 129s | 78 | 0 | 25 |
| 5 friends online (`degree-low`) | 0 | 69s | 100 | 0 | 33 |
| 25 friends online (`degree-high`) | 0 | 106s | 103 | 0 | 30 |
| `--profile standard` | 0 | 108s | 824 | 0 | 179 |
| `load-sim` regression guard (`full`) | 0 | 458s | 122 | 0 | 0 |

The raw sweep logs and JSON (`test/gate-out/`) are gitignored; rerun `npm run gate` to reproduce them.
