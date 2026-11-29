# Phase 3 goal: a protocol that stays polite at any adoption

> **Status (2026-11-29): ACHIEVED (`GATE: PASS (exit 0)` at `859b35f`).** All 9 steps of `npm run gate` pass against unmodified `targets.json` and `client-limits.json`; see [phase3-status.md](phase3-status.md) and [`test/baselines/viability-859b35f.md`](../test/baselines/viability-859b35f.md).

## Why

Phase 2 built a harness that can answer the launch question, and its answer at `fd5e957` is **no-go**
([viability report](../test/baselines/viability-fd5e957.md)). On a realistic entangled realm, per-client
traffic rises while AzNet users connect into one mesh (5-20% adoption), then levels off from 50%. But it
levels off several times over the per-client limits, and the hard limits fail from 5% adoption on. A launch
would look fine at first and turn into chat-infrastructure abuse as adoption grows: exactly the failure the
project must not have.

Phase 3 changes the protocol until the same harness says **go**.

## The goal

**The launch gate passes on a committed state of the addon:**

```
npm run gate        # = node test/gate.js, about 30 min on 24 cores
```

It must print `GATE: PASS (exit 0)` as its last line. [`test/gate.js`](../test/gate.js) runs, in order:
unit and sim tests, the abstract-vs-Lua calibration gate, the adoption ladder on real Lua (1-15%) and on the
abstract engine (20-100%), the 5- and 25-friends-online variants, the realm sim's standard profile against
`targets.json`, and load-sim's full profile against the regression guard (the profile the guard is
generated from). It prints a fixed digest (one
line per step, the plateau numbers against their limits, the adoption exponents, the real-Lua ladder) and
keeps the full logs and JSON in `test/gate-out/`. The result is then written up as a new
`test/baselines/viability-<commit>.md` that supersedes the `fd5e957` one.

### What "pass" means, against where we are

At 100% adoption on `entangled-realm` (about 10,000 AzNet clients online, about 14 friends online each).
Limits are from [`test/budgets/targets.json`](../test/budgets/targets.json).

| | budget | limit | now (fd5e957) |
|---|---|---|---|
| **Hard** | H1 throttle results (`AddonMessageThrottle`) | 0 | 926,677 per run (~93 per client) |
| | H2 whispers to offline players | 0 | 6,409 |
| | H3 sends during lockdown | 0 | 14 |
| | H5 posts / replies / votes / author certs converged | >= 99% | 99.3 / 96.8 / 93.5 / 94.2% |
| | H6 one digest in steady state | 100% | 67% |
| | H7 / H7b busiest second per client, incl. 40 B/msg (all / bridges) | <= 800 B | 5,368 B |
| **Rate** | R1 non-whisper msg/s over 60 s, p99 | <= 0.25 | 0.74 |
| | R3 / R4 TX bytes per client, p99 / mean | <= 200 / 50 B/s | 272 / 95 |
| | R5 / R5b whispers per second over 60 s, p99 (all / bridges) | <= 0.25 | 4.24 / 4.37 |
| | R6 / R6b distinct whisper targets per minute, p99 | <= 6 | 11.3 / 12.3 |
| **Scaling** | S8 / S8b / S8c per-client cost exponent against adoption, 20-100% (as the gate measures) | <= 0.15 | 0.38 / 0.34 / 0.22 (over 1-100%: 0.84 / 0.72 / 0.73) |
| | S1 per-client cost exponent against realm size | <= 0.15 | ~0.21 |
| **Events** | S6 frames per online client for one post / reply / vote | <= 2 | 2.5 / 2.7 / 2.5 |
| | S7 / S7b idle frames per client per 5 min / idle trend | <= 1 / <= 1 | 6.8 / 2.2 (rising) |
| **Reach** | C1 posts reach the guilds the friend graph connects (real Lua) | >= 90% | 5.5% at 5%, 46% at 10%, 71% at 15% adoption |

Item redundancy (S2) and duplicate receives (S3) already pass: content is not being copied wastefully. The
cost is sync and control traffic, mostly whispers.

## What the data points at

These are leads, not a prescribed design:

* **Whispers are the binding constraint** (R5 is 17x over the limit), and their volume tracks how many of a
  client's contacts run AzNet. Per-client sync work needs a fixed budget (peers per interval, whispers per
  minute) that does not grow with adoption.
* **Most whispers at low adoption go nowhere.** At 1% adoption, 3,001 of 3,050 WHISPER + Battle.net frames
  went to friends who are offline or don't run AzNet (5%: 13,877 of 17,846). Knowing who runs AzNet before
  whispering them would cut that and H2 at once.
* **Broadcast channels are cheap per recipient and already work.** Inside a guild, posts reach 92-100% at
  every adoption level. Crossing from one guild to the next is what fails at 5-10%. Bridges (players linked
  into more than one guild) are where cross-guild relay should be shaped.
* **Idle traffic is still rising after 10 minutes.** A converged, quiet network should go silent.

## Constraints

* Never look like abuse of Blizzard's chat infrastructure: hard limits are hard, and targets are not
  loosened to make a run pass. A target may only change with evidence, such as an in-game measurement,
  recorded in `test/loadsim/client-limits.json` (7 of its `forever` values are still unverified).
* The addon runs on Lua 5.1 in the game client; frames stay within 255 B.
* **Keep the engines honest.** Every protocol change in the Lua is ported to `test/sim/lib/engine-abstract.js`
  in the same change, and `node test/sim/run.js --calibrate-all` must keep passing its gate. The abstract
  engine is the only way to measure adoption above 15%, and phase 2 showed what happens when it drifts.
* Each change is its own commit, so a regression can be reverted alone.
* Regression guard: `node test/run-sims.js --profile full --check test/budgets/regression-guard.json` (part
  of the gate) stays green, or the guard is regenerated deliberately in its own commit with the reason. A
  protocol change that improves things will often trip it in the "better" direction too (minimums such as
  convergence are guarded, maximums with headroom): regenerate it then, and say so.
* Turnaround stays a requirement: the simulators' quick profiles run in well under a minute.

## Working loop

1. Measure first: break down the traffic at the 50-100% plateau by frame type, channel and trigger, and find
   what produces the throttle results, the offline whispers and the 5 KB busiest seconds.
2. Make one change at a time, in the addon Lua and the abstract engine together.
3. `npm run gate:quick` for every change (about 4 min, set by the unit tests; the simulator part takes well
   under a minute). Its digest is the before/after record.
4. `npm run gate` for changes that move the plateau, and before calling the phase done.
5. Commit each change with its before and after numbers, copied from the digests.

**Keeping the orchestrating context small.** Never read simulator output directly in the main
conversation: the gate's digest is the pass/fail record, and the full logs and JSON stay in `test/gate-out/`.
Questions that need the detail ("which frame types make up the whispers at 100% adoption?", "what changed
between these two runs?") go to the `sim-analyst` sub-agent (`.claude/agents/sim-analyst.md`, a cheaper
model), which reads the output and returns a short report with its numbers and commands.

### Running it unattended

In a fresh Claude Code session in this repo, in auto mode:

```
/goal Work through docs/phase3-goal.md until the launch gate passes. Done when, on a committed state, the transcript shows the full digest of `npm run gate` ending in "GATE: PASS (exit 0)", and a new test/baselines/viability-<commit>.md is committed. Rules: never edit test/budgets/targets.json or test/loadsim/client-limits.json to make a check pass; port every Lua protocol change to test/sim/lib/engine-abstract.js in the same commit; one commit per change, with before/after digest numbers in the message; regenerate test/budgets/regression-guard.json only in its own commit with the reason; use `npm run gate:quick` per change and the sim-analyst sub-agent for any analysis of simulator output, never reading that output yourself; never push. Start by having sim-analyst break down what causes the whispers, throttle results and peak seconds at 50-100% adoption. Stop and report where things stand after 30 turns, or after three changes in a row that don't reduce whispers or throttle results at 100% adoption.
```

## Open questions

* Peak concurrent population of one WoW Forever ruleset realm. The ladder assumes 10,000 online; the
  verdict should hold at the real number.
* How long are real play sessions and how often do players group across guilds? The 15-minute runs cannot
  show how far posts spread over a whole evening at low adoption.
* The 7 unverified `forever` client limits, especially the prefix throttle rate and Battle.net exemption,
  which decide H1, R1 and R2.

## Out of scope

Features beyond posts, replies, votes and certs; UI work; cryptography changes. Phase 3 is about the cost of
moving the existing content.
