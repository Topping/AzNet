---
name: aznet-orchestrate
description: >-
  Runbook for orchestrating multi-step AzNet implementation work with a narrow
  main context, nested subagent inner loops, and fast verification. Use when
  planning or executing a multi-file AzNet feature, Phase 4 step, or refactor.
---

# AzNet Slice Orchestration Runbook

Use this procedure whenever implementing a multi-file AzNet change so main context stays narrow and wall-clock time stays under 30–90 minutes per slice.

## 1. Slice the Work Before Spawning Anyone

Break a wave into independently committable slices — **commit after each slice**:

1. **Harness / Scenario Slice:** Simulator metrics, scenarios, or budget configs only → verify with `node --test test/sim/sim.test.js` + `npm run gate:quick` → commit.
2. **Lua Subsystem Slice(s):** One subsystem at a time (`Store.lua`, `Wire.lua`, or `Sync.lua`) + 50–300 lines of focused behavioral tests → verify with targeted `node --test` + `npm run gate:quick` → commit.
3. **Abstract-Engine Parity Slice (only if needed):** Mirror realm-scale protocol changes in `test/sim/lib/engine-abstract.js` and re-calibrate → verify with `node --test test/sim/sim.test.js` + `npm run gate:quick` → commit.
4. **Wave Sign-Off:** Run `npm run gate` **once** at the end of the wave.

## 2. Subagent Brief Template

When delegating a slice to a feature-owner subagent, include these explicit guardrails:

```text
Own the full inner loop for <slice>: implement → run targeted tests → fix → return green.
Do NOT bounce back to Main for intermediate failures or routine review; spawn a nested
reviewer/fixer subagent if you need a second pass.

Scope:
- Files owned: <explicit list>
- Out of scope: <explicit exclusions, e.g., engine-abstract.js / k-sweep.js / full gate>

Test & Verification Rules:
- Reuse test/harness-env.js; keep new tests focused (50–300 lines, no from-scratch oracles).
- Run only targeted `node --test <file>` and `npm run gate:quick`.
- NEVER run full `npm run gate` or `test/sim/k-sweep.js`.

Return Contract (MAX 5 LINES — no raw logs or diffs):
- Status: PASS | BLOCKED
- Files: <paths>
- Verification: <command> -> <pass/fail summary>
- Artifact: <path to any written report, or none>
- Blockers: <none, or specific decision needed>
```

## 3. Coordinator Rules

- Never paste full file contents or raw command logs into Main; pass file paths + line ranges in briefs.
- If a subagent returns `BLOCKED`, resolve only the decision and `send_message` to the same subagent rather than spawning a duplicate worker.
- If a wave spans multiple milestones, commit and start a fresh session (or `/compact`) between milestones.
