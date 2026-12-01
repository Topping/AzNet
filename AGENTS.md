# AzNet Workspace Agent Rules

## 1. Orchestration & Narrow Main Context

- **Keep the coordinator thin.** Main plans, delegates bounded slices, and tracks pass/fail status. Never dump raw test logs, full diffs, sim tables, or multi-paragraph research essays into Main.
- **Push inner loops down (no star-topology bounces).** A feature-owner subagent owns the full `implement → run targeted tests → nested review/fix → return green` loop. Do not bounce `Main → Coder → Main → Reviewer → Main → Fixer` on every iteration.
- **Strict 5-line return contract.** Subagents must reply to Main with only:
  1. `Status`: PASS / BLOCKED
  2. `Files`: list of modified/created paths
  3. `Verification`: exact command run + one-line verdict
  4. `Artifact`: path to any detailed log/report on disk (if needed)
  5. `Blockers / Decisions`: none, or concrete items needing Main/user input
- **One slice per session.** Land work in small, independently committable milestones (target 30–90 min). Do not bundle harness changes, multiple Lua subsystems, abstract-engine parity, K-sweeps, and giant conformance suites into one run.
- **Use parallelism only for decoupled work.** Parallelize independent research, scenarios, or disjoint modules. For tightly coupled edits (`Store.lua` ↔ `Sync.lua` ↔ `Wire.lua` ↔ `engine-abstract.js`), use a single focused owner (plus at most one nested reviewer).

## 2. Fast Verification Loop & Gate Discipline

- **Inner loop (required during iteration):**
  - Targeted unit test: `node --test test/<file>` (~3–5s)
  - Quick gate: `npm run gate:quick` (~25s)
- **Full gate (`npm run gate`, ~12 min) & `test/sim/k-sweep.js`:**
  - **Never** run full `npm run gate` or `k-sweep.js` inside a worker subagent or mid-debugging.
  - Run full `npm run gate` **once** at the end of a wave as final sign-off, after `gate:quick` is green.

## 3. Right-Sized Tests & Abstract-Engine Parity

- **Focused tests:** Aim for 50–300 lines of behavioral tests per feature reusing `test/harness-env.js` and existing test files (`test/aznet.test.js`, `test/aznet-sdk.test.js`, `test/aznet-bridges.test.js`, `test/sim/sim.test.js`). Do not write multi-thousand-line standalone conformance files or re-implement crypto/wire oracles from scratch per step.
- **Selective `engine-abstract.js` parity:** Only mirror Lua changes into `test/sim/lib/engine-abstract.js` and re-calibrate when the change affects realm-scale traffic, framing/sizes, bridge selection, Trickle/backoff, or GC. Pure local safety guards (e.g., return-code checks, local caps, tie-breakers) do not need abstract-engine rewrites.
