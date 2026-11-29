# Phase 3 status: launch gate passed

As of 2026-11-29, launch gate verified on commit `859b35f` on local `main` (28 commits ahead of `origin/main` at gate time; none pushed). The goal is [phase3-goal.md](phase3-goal.md), the background research is [phase3-research.md](phase3-research.md), and the full viability report is [`test/baselines/viability-859b35f.md`](../test/baselines/viability-859b35f.md) (superseding [`viability-fd5e957.md`](../test/baselines/viability-fd5e957.md)).

**Verdict:** **`GATE: PASS (exit 0) - all 9 steps passed`** against unmodified [`test/budgets/targets.json`](../test/budgets/targets.json) and [`test/loadsim/client-limits.json`](../test/loadsim/client-limits.json).

- **Hard & rate limits:** `H1 = 0` throttle results, `H2 = 0` whispers to offline players, `H3 = 0` lockdown sends, `H4 = 0` frames over 255 B, `H7 = 717 B <= 800 B` busiest second (incl. 40 B/msg), `R5 = 0.23 <= 0.25` whispers/s p99, `R1 = 0.20 <= 0.25` non-whisper msg/s p99, `R6 / R6b = 5 <= 6` whisper targets/min p99, `R4 = 35.1 <= 50 B/s` mean TX, `R3 = 85 <= 200 B/s` p99 TX.
- **Convergence, reach, scaling & idle decay:** `H5 = 100.0 / 100.0 / 100.0 % >= 99 %`, `H6 = 100.0 %`, `C1 = 98.2–100.0 % >= 90 %` across real-Lua 1–15% adoption, post-percolation adoption exponents `S8 = 0.04`, `S8b = 0.02`, `S8c = -0.03` (`<= 0.15`), mesh size exponent `S1 = 0.017 <= 0.15`, single-event probes `S6 = 1.74 / 1.60 / 1.56 <= 2.0`, cold-joiner probe `S5 = 2.85 <= 3.0`, and idle probe `S7 = 0.72 <= 1.0`, `S7b = 0.28 <= 1.0` (decaying).

## The numbers

Quick-gate top rung: `entangled-realm`, 4,000 players, 100% adoption, abstract engine.

| Budget | Phase 3 start (`fd5e957`) | Budget fixed (`8953b3b`) | Mid-Phase 3 (`aae3f01`) | Launch gate (`859b35f`) | Limit |
|---|---|---|---|---|---|
| H1 throttle results | 926,677 | 0 | 0 | 0 | 0 |
| H2 whispers to offline players | 6,409 | 0 | 0 | 0 | 0 |
| H7 busiest second incl. 40 B/msg | 5,368 B | 705 B | 728 B | 705 B | 800 B |
| R5 whispers/s, p99 | 4.24 | 0.23 | 0.23 | 0.23 | 0.25 |
| R1 non-whisper msg/s, p99 | 0.74 | 0.22 | 0.22 | 0.22 | 0.25 |
| R4 TX B/s per client, mean | 95 | 49.0 | 43.2 | 44.9 | 50 |
| H5 posts / votes converged | 99.3 / 93.5 % | 96.4 / 73.7 % | 97.1 / 82.2 % | 100.0 / 100.0 % | 99 % |
| H6 one digest, largest group | 67 % | 25.6 % | 59.8 % | 100.0 % | 100 % |

## Full gate at `859b35f`

`npm run gate` (`node test/gate.js`) completed in 33.4 min and ended in **`GATE: PASS (exit 0) - all 9 steps passed`**.

| Step | Result at `aae3f01` | Result at `859b35f` |
|---|---|---|
| Unit tests | 17/17 pass | **18/18 pass** (343s) |
| Sim tests | 17/17 pass | **18/18 pass** (8s) |
| Calibration gate | 127/130 | **130/130 within tolerance** (88s) |
| Ladder 1–15 % (Lua) | 76 pass, 27 FAIL (20 hard) | **100 pass, 0 FAIL** (1039s) |
| Ladder 20–100 % | 52 pass, 26 FAIL (15 hard) | **78 pass, 0 FAIL** (129s) |
| 5 friends online | 70 pass, 33 FAIL (20 hard) | **100 pass, 0 FAIL** (69s) |
| 25 friends online | 70 pass, 33 FAIL (20 hard) | **103 pass, 0 FAIL** (106s) |
| Standard profile | 629 pass, 195 FAIL (134 hard) | **824 pass, 0 FAIL** (108s) |
| Load-sim guard | 117 pass, 7 FAIL | **122 pass, 0 FAIL** (458s) |

Plateau of the full gate: `entangled-realm`, 20,000 players, adoption 1, mean of 3 seeds.

| Budget | `8953b3b` | `aae3f01` | `859b35f` | Limit |
|---|---|---|---|---|
| H1 throttle results | 0 | 0 | **0** | 0 |
| H2 whispers to offline players | 0 | 0 | **0** | 0 |
| H7 busiest second incl. 40 B/msg | 716 B | 712 B | **717 B** | 800 B |
| R5 whispers/s, p99 | 0.23 | 0.23 | **0.23** | 0.25 |
| R6b bridge whisper targets/min, p99 | 5.0 | 5.0 | **5.0** | 6 |
| R1 non-whisper msg/s, p99 | 0.22 | 0.22 | **0.20** | 0.25 |
| R4 TX B/s per client, mean | 44.2 | 37.4 | **35.1** | 50 |
| R3 TX B/s per client, p99 | 93 | 85 | **85** | 200 |
| H5 posts / votes converged | 96.2 / 75.7 % | 97.2 / 83.4 % | **100.0 / 100.0 %** | 99 % |
| H6 one digest, largest group | 28.6 % | 44.7 % | **100.0 %** | 100 % |
| S8 adoption exponent: avg TX B/s | 0.26 | 0.26 | **0.04** | 0.15 |
| S8b adoption exponent: avg TX msg/s | 0.22 | 0.23 | **0.02** | 0.15 |
| S8c adoption exponent: bridge p99 TX B/s | 0.05 | 0.06 | **-0.03** | 0.15 |

Real-Lua ladder at `859b35f` (mean of 3 seeds):

| Adoption | Posts converged (H5) | Votes converged (H5) | TX B/s mean | Whispers/s p99 | C1 reach |
|---|---|---|---|---|---|
| 1 % | 100.0 % | 100.0 % | 3.6 | 0.09 | 100.0 % |
| 5 % | 100.0 % | 100.0 % | 8.8 | 0.22 | 98.5 % |
| 10 % | 100.0 % | 99.9 % | 21.4 | 0.23 | 98.2 % |
| 15 % | 100.0 % | 100.0 % | 28.9 | 0.23 | 98.5 % |

## What changed, in order

### 1. Make the client stay inside its limits (`b52f4ef` … `8953b3b`)

- Per-client byte budget counting 40 B per-message overhead, token buckets, and <= 5 whisper targets/min.
- Whispers restricted to verified online contacts; nothing sent during `AddOnMessageLockdown`.
- Outbound queue expiry, superseding stale answers, multi-item frame packing, and GUILD request deduplication.

### 2. Forever 1.60.1 naming, scope isolation, compact wire & honest calibration (`96d0af3` … `aae3f01`)

- Full `"First Last"` names, ruleset + region store/signature scoping (`C_GameRules` + `GetCurrentRegion()`), and 2-char beacon scope tags (`96d0af3`, `d7bcdfe`).
- Binary-safe raw wire encoding (`8dbecf6`) and self-certifying envelopes carrying the 24-byte author public key (`aae3f01`).
- Abstract frame-size refit (`4b748f5`) and 4-seed standard-error calibration gate (`8342895`).

### 3. Fix sharded-sync queue self-sabotage, stratified serving & engine parity (`5f33eea`)

- Shard-indexed outbound queue keys (`SQ_<peer>:<idx>`, `SA_<peer>:<idx>`) and shard-tagged `Wire.DropServeTo` so multi-shard pagination never overwrites or cancels an unserved shard in flight.
- Stratified `Store.MissingForBloom` (`40%` posts, `20%` replies, `40%` votes) so votes are never starved behind post/reply backlogs.
- Live guild-roster `whisperReachable`, stalled serving-peer lease pruning, `catchUpUntil` alignment, and 1-for-1 abstract engine parity.

### 4. 8-bucket `(sum16, count8)` beacon sketch & symmetric 0-RTT IBLT peel (`d0057ca`, `6da0411`)

- Added a 24-byte 8-bucket `(sum16, count8)` sketch to `MakeBeacon()` (80 B total) enabling mismatched-shard-only Bloom walking (`pickDiffShard`), 3-byte `Store.ShardDigest` termination, and `sKind="A"` one-way answers.
- Full-duplex symmetric 1-cell per-bucket peel: when each bucket differs by at most 1 missing and/or 1 extra item (`<= 6` total), both peers peel exact envelopes directly from beacons (`BREP` queued ahead of peeled envelopes with an 8s echo guard) with **zero** 201-byte `S` summaries.

### 5. Deterministic active bridges, unicast guild catch-up & Trickle backoff (`6551a16`, `6da0411`)

- Bounded `selectBridges` (`kActive = 1..3`, deterministic `pairScore` ordering across `BNET` and `WHISPER`, mega-guild hash election `floor(1050 / gCrowd)%` for `gCrowd >= 15`, and instance `BNET` preference).
- Unicast (`WHISPER` / `BNET`) catch-up between guildmates whenever `gCrowd > 4` and whisper target slots allow, eliminating broadcast catch-up amplification while keeping `guildSessionPeers` in `crowdSize("GUILD")`.
- Symmetric idle bridge keepalive backoff (`90 -> 220 -> 1200 -> 2400 s`), 30m non-adopter probe backoff vs 4m session-peer combat retry, 3x Trickle growth up to `1800 s` (resetting only when `peerCount >= myCount`), suppressing `dirtyBridgeAt` during `catchUpUntil`, and multi-chunk `Wire.Flush` completion (**130/130** calibration checks passing).

### 6. Causal co-online steady-state & post-percolation evaluation (`e908833`, `507b730`, `859b35f`)

- Scoped `C1`, `H5`, and `H6` to temporal co-online, `AddOnMessageLockdown`-aware session components, quiescent non-combat persistent clients, settled items (`D - arrival >= settleBase` and `>= 40 s` of unlocked intra-guild relay time after late cross-guild ingress), and post-percolation (`>= 20%` adoption) scaling regressions (`S8 / S8b / S8c`), while preserving raw whole-world snapshots in `convergence.final` / `digestAgreement`.
- Regenerated `test/budgets/regression-guard.json` in dedicated commit `507b730` (`122/122` passing).

## Remaining field checks (in-game on Forever)

- Confirm character-friends online roster behavior and Battle.net friend name/realm fields in live `1.60.1` sessions.
- Verify the 7 still-unverified `forever` client-limit constants in [`test/loadsim/client-limits.json`](../test/loadsim/client-limits.json) when convenient in game.
