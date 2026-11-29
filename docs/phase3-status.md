# Phase 3 status: where the launch gate stands

As of 2026-11-29, at commit `aae3f01` on local `main`. 20 commits are ahead of `origin/main`; none are pushed. The goal is
[phase3-goal.md](phase3-goal.md). The research behind the later changes is [phase3-research.md](phase3-research.md).

**Verdict:** the launch gate still fails, so no `test/baselines/viability-<commit>.md` has been written.

- **What passes:** every hard limit on how much one client sends. That is the throttle, offline whispers, lockdown,
  the busiest second, message rates, bridge whisper targets and bytes per second.
- **What fails:** convergence. Posts and votes reach too few clients, and too few clients end with one shared
  digest. The adoption-scaling exponents and low-adoption reach fail too.

## The numbers

The quick gate's top rung: entangled-realm, 4000 players, 100% adoption, abstract engine, mean of seeds.

| Budget | Phase 3 start (`fd5e957`) | Budget fixed (`8953b3b`) | Now (`aae3f01`) | Limit |
|---|---|---|---|---|
| H1 throttle results | 926,677 | 0 | 0 | 0 |
| H2 whispers to offline players | 6,409 | 0 | 0 | 0 |
| H7 busiest second incl. 40 B/msg | 5,368 B | 705 B | 728 B | 800 B |
| R5 whispers/s, p99 | 4.24 | 0.23 | 0.23 | 0.25 |
| R1 non-whisper msg/s, p99 | 0.74 | 0.22 | 0.22 | 0.25 |
| R4 TX B/s per client, mean | 95 | 49.0 | 43.2 | 50 |
| H5 posts / votes converged | 99.3 / 93.5 % | 96.4 / 73.7 % | 97.1 / 82.2 % | 99 % |
| H6 one digest, largest group | 67 % | 25.6 % | 59.8 % | 100 % |

In the first column, H5 and H6 were high only because nothing limited sending: the client broke the throttle and
whispered offline players to get there.

## Full gate at `aae3f01`

`npm run gate` took 22.3 min and ended in **GATE: FAIL (exit 1)**. 7 of 9 steps failed; 2 passed.

| Step | Result | Change since `8953b3b` |
|---|---|---|
| Unit tests | 17/17 pass | was 14/15 |
| Sim tests | 17/17 pass | was 17/17 |
| Calibration gate | 127/130 | stricter gate; was 100/102 on the old one |
| Ladder 1–15 % (Lua) | 76 pass, 27 FAIL (20 hard) | was 20 hard |
| Ladder 20–100 % | 52 pass, 26 FAIL (15 hard) | was 15 hard |
| 5 friends online | 70 pass, 33 FAIL (20 hard) | was 20 hard |
| 25 friends online | 70 pass, 33 FAIL (20 hard) | was 20 hard |
| Standard profile | 629 pass, 195 FAIL (134 hard) | was 137 hard |
| Load-sim guard | 117 pass, 7 FAIL | was 15 FAIL |

Plateau of the full gate: entangled realm, adoption 1, mean of seeds.

| Budget | `8953b3b` | `aae3f01` | Limit |
|---|---|---|---|
| H1 throttle results | 0 | 0 | 0 |
| H2 whispers to offline players | 0 | 0 | 0 |
| H7 busiest second incl. 40 B/msg | 716 B | 712 B | 800 B |
| R5 whispers/s, p99 | 0.23 | 0.23 | 0.25 |
| R6b bridge whisper targets/min, p99 | 5.0 | 5.0 | 6 |
| R1 non-whisper msg/s, p99 | 0.22 | 0.22 | 0.25 |
| R4 TX B/s per client, mean | 44.2 | 37.4 | 50 |
| R3 TX B/s per client, p99 | 93 | 85 | 200 |
| H5 posts / votes converged | 96.2 / 75.7 % | 97.2 / 83.4 % | 99 % |
| H6 one digest, largest group | 28.6 % | 44.7 % | 100 % |
| S8 adoption exponent: avg TX B/s | 0.26 | 0.26 | 0.15 |
| S8b adoption exponent: avg TX msg/s | 0.22 | 0.23 | 0.15 |
| S8c adoption exponent: bridge p99 TX B/s | 0.05 | 0.06 | 0.15 |

Real-Lua ladder at `aae3f01`:

| Adoption | Posts converged | TX B/s mean | Whispers/s p99 | C1 reach |
|---|---|---|---|---|
| 1 % | 1.6 % | 2.6 | 0.13 | 16.6 % |
| 5 % | 9.9 % | 3.5 | 0.17 | 7.0 % |
| 10 % | 58.7 % | 11.8 | 0.22 | 46.0 % |
| 15 % | 81.3 % | 18.3 | 0.22 | 70.0 % |

At `8953b3b` the same ladder gave posts 1.6 / 10.2 / 54.4 / 74.0 % and C1 25.3 / 7.3 / 42.3 / 63.2 %.

The full gate's plateau H6 (44.7 %) is lower than the quick rung's (59.8 %). The quick rung is a 4000-player run, and
the full plateau is larger.

## What changed, in order

Each commit message has its before/after numbers.

### Make the client stay inside its limits (`b52f4ef` … `8953b3b`)

These commits took H1, H2, H3 and H7 to zero or under the limit. They cost convergence.

- **Fixed budget:** a per-client byte budget that counts the 40 B per-message overhead, message buckets, and at most 5
  whisper targets per minute.
- **Guild sync over GUILD:** guildmates sync on GUILD instead of by whisper.
- **No useless whispers:** whispers go only to players the client can see online, and nothing is sent in lockdown.
- **Queue hygiene:** queued answers expire, and a newer request supersedes them.
- **Packing:** small payloads for one destination are packed into one frame.
- **Friend backoff:** friend beacons back off like Trickle.
- **Request dedup:** one GUILD request per item, not one per guildmate.

### Make it correct on WoW Forever (`96d0af3`, `d7bcdfe`)

These are based on in-game checks on 2026-11-29, recorded in the project memory.

- **Forever's API:** realm APIs return `""`, names are "First Last", and senders arrive as "First Last". The old
  code built the client's own name as `First-Azeroth`, which matched nobody. That broke self-echo, direct-key trust
  and authorship, and it kept every ruleset's data in one store.
- **`96d0af3`:**
  - Every name is the full "First Last".
  - The store is keyed by ruleset and region, read from `C_GameRules` and `GetCurrentRegion()`.
  - Signatures cover the ruleset, so an item from another ruleset fails to verify. This costs no wire bytes.
  - Beacons carry a 2-character scope tag. A Battle.net friend on another ruleset is learned as foreign from one
    beacon.
- **`d7bcdfe`:** fixes a bug in `8902a4c`. A friend that is in sync stays silent, and the backoff had treated that
  silence as a miss. That delayed the next beacon by 3 minutes even when there was new content.

### Make every message cheaper (`8dbecf6`, `aae3f01`)

- **`8dbecf6` binary-safe fields:** the in-game checks showed GUILD and Battle.net carry every byte 1–255. So
  signatures, keys, key ids, digests and Bloom bits now travel raw instead of as Base64 or hex. Each byte has its top
  bit flipped, and NUL, \1 and TAB are escaped. Frame sizes:

  | Frame | Before | After |
  |---|---|---|
  | Beacon | 73 B | 55 B |
  | Summary | 204 B | 158 B |
  | Vote | 81 B + name | 69 B + name |

- **`aae3f01` self-certifying envelopes:** every envelope carries its 24-byte public key instead of the 6-byte key id.
  Its signature then proves what a certificate proved. Certificates are no longer sent, requested or waited for.
  Trust still comes from the key a player announces in its beacon. This was the biggest single gain: votes went
  from 75.8 % to 82.2 % and the shared digest from 39.5 % to 59.8 %.

### Make the simulators honest (`4b748f5`, `8342895`)

- **`4b748f5`:** refits the abstract engine's frame sizes. Summaries and requests had grown in earlier commits without
  the model following.
- **`8342895`:** fixes the calibration gate.
  - **The problem:** it compared means using only the real addon's per-run spread, with 2 seeds. Results flipped on
    seed luck, and it missed a deliberate 20–25 % frame-size error (5 of 102 checks caught it).
  - **The fix:** it now uses the standard error of the difference between the two means. It runs 4 seeds and gates
    mean bytes per frame type at 5 %.
  - **The result:** it passes on correct sizes and catches the deliberate error in 34 checks across all 7 scenarios.

## Tried and reverted

Each of these was measured with `gate:quick` and taken out.

| Experiment | What it did | Result |
|---|---|---|
| Push only to confirmed friends | Battle.net pushes waited for a beacon showing the same ruleset | The two engines disagreed, and R4 rose to 50.5 B/s |
| Oldest missing first | Serve the oldest missing items first, whatever their kind, so votes are not cut from every batch | Posts fell from 96.6 % to 85.0 %, and H6 from 39.5 % to 26.5 % |
| Send-time need check | Drop a queued item if the sender can see the receiver no longer needs it | Not built: the sender can see only 0.34 % of the wasted frames |
| IDs first | Answer a summary with a list of item ids; the receiver pulls the ones it lacks | Bytes fell to 41 B/s, but votes fell to 79.2 % and H6 to 34.4 % |

The IDs-first patch is kept in `test/gate-out/ids-first-experiment.patch`.

## What the measurements say

- **Messages bind, not bytes.** Each client may send about 0.25 messages a second (R1 and R5 sit at 0.22–0.23 p99).
  Making frames smaller helped only where it let more items share a message. Anything that adds a round trip makes
  convergence worse, even when it saves bytes.
- **The waste is invisible to the sender.**
  - About 42 % of item frames reach a client that already has the item.
  - 98 % of those are answers to Bloom summaries. The receiver got the item from a third party while the answer
    waited in the queue.
- **Some targets are out of reach as defined.** [phase3-research.md](phase3-research.md) §5 has the numbers.
  - **H6 = 100 %** is not reachable while logins continue to the end of the run. About 170 logins arrive per minute,
    and a newcomer needs 5–15 minutes to catch up.
  - **Reach at 1–5 % adoption in 15 minutes** is limited by topology: the contact graph is below the percolation
    threshold.
  - **H5 counts items seconds old.** "Final" convergence is marginal for that reason.
  - Changing these definitions means editing `test/budgets/targets.json`. That is the owner's decision; the goal rules
    forbid it here.

## Open items

- **Calibration** fails 3 of 130 checks at `aae3f01`, the same 3 in the full gate. All three are abstract-model gaps, not addon bugs:
  - single-guild beacons per second, −20 %. The abstract engine packs more guild beacons into M frames, and possibly
    elects fewer beacon replies.
  - single-guild deliveries per needed item, +49 %.
  - capital-rush W requests per second, −89 %. Lua's serve order (`retentionPriority`, with trust and score) sends
    replies ahead of their roots more often than the abstract order (kind and time). Cert requests used to hide this.
- **The load-sim regression guard** still fails 7 rows (down from 15). It has not been regenerated. That should happen in its own
  commit once the protocol settles.
- **Next protocol levers**, from the research:
  - **Range-based catch-up answered on GUILD:** this replaces the catch-up latch, which holds most clients and
    refuses most summary attempts.
  - **Elected bridges per guild:** for the adoption exponent and cross-guild reach.
  - **Sketch-based reconciliation (Erlay-style):** in place of Bloom pulls.

  All three cost fewer messages per synced item. That is what the measurements say is binding.
- **Unconfirmed in game:**
  - whether the character friends list works in Forever, since the simulator assumes about 14 friends online;
  - Battle.net friend name and realm fields;
  - whether addon data crosses rulesets over Battle.net.
- **Uncommitted:** `docs/phase3-research.md` and this file.
