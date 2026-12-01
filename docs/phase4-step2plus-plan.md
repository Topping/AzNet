# Phase 4 Step 2+ Overnight Implementation Plan

**Goal:** Implement multi-app scaling (**scoping**, **ephemeral message class**, **per-app scheduling & quotas**) and the **coordinated v2 wire wave** (**mask framing, self-delimiting bundles, binary beacon, GCS control plane, keyed digest, and feature-flagged `AzText` text coding**) on top of committed Step 0/1 (`df4d89a`).

**Execution Model:** Strictly follows `AGENTS.md` and `.agents/skills/aznet-orchestrate/SKILL.md`:
- **6 independently committable slices** — each slice commits cleanly on green `npm run gate:quick` (~25s), so progress is checkpointed throughout the night.
- **Narrow coordinator context:** Each slice is owned by a single feature-owner subagent running `implement → targeted tests → nested review/fix → return 5-line contract`.
- **Right-sized tests:** 50–300 lines of focused behavioral tests per slice reusing `test/harness-env.js` (no multi-thousand-line standalone conformance files or from-scratch crypto/wire oracles).
- **Single final full gate:** `npm run gate` (~12 min) runs **once** in Slice 6 after all slices are green.

---

## Key Guardrails & Defaults (From `docs/phase4-adversarial-review.md` §6)

1. **Dual-stack v1/v2 safe by default:** `AzNet.PREFIX = "AzNet1"` remains unchanged; v2 framing/control (`FEAT_V2`, `FEAT_GCS`) is negotiated via the beacon feature word so v1 and silent/Trickle-suppressed guildmates continue operating cleanly.
2. **Feature-flagged `AzText` (`FEAT_AZTEXT = false` default):** Plumb the `1-bit Tx + 4-bit table id` envelope hook, `AzText.lua` codec, and `PackText + 1 B` literal fallback now (tested end-to-end), but keep `FEAT_AZTEXT` opt-in until Forever `1.60.1` in-game probes verify high-byte pass-through, Lua 5.1 `unpack(t, i, i+199)`, and real in-game text.
3. **Explicitly banned proposals (DO NOT implement):**
   - No keyless `(R, s)` signatures (cross-key malleable).
   - No 4-bit beacon bucket counts (breaks `% 256` peel math — keep 8-bit).
   - No `M6` 8-entry `(nil, "busy")` synchronous rejection or `M8` UTC day-buckets.
   - No `BIGBN` (`560 B` BNET frames) — deferred until live `1.60.1` BNET probe.
4. **Hard implementation invariants:**
   - Keep `deferredIn.at = A.MonoTime()` (required by `pruneServingPeers` in `Sync.lua`); add a **separate** `wallAt = A.Now()` field for `ts10` decoding.
   - Mask frame escape cap `<= 248 B`; `TEXT_CAP <= 1400`; clear `pendingExt` on every item; enforce `45 s` `Feed` reassembly TTL.
   - Preserve Wave-0 `TRUST_DIRECT` retention priority in `Store.GarbageCollect()` (`docs/wave0-api-contract.md:431`).

---

## Slice Breakdown (6 Committable Checkpoints)

### Slice 1 — Scoping (`guild` / `group` / `friends` / `realm`) & Ephemeral (`E0`) Class
- **Files:** `Base.lua`, `Store.lua`, `Sync.lua`, `test/aznet-sdk.test.js`
- **Deliverables:**
  - Additive `scope` option (`"realm"` default, `"guild"`, `"group"`, `"friends"`) on publish/query APIs and envelope metadata; enforce scope-bounded relay & serve filtering in `Sync.lua` (`GUILD` only for `guild`, `PARTY`/`RAID` only for `group`, direct `WHISPER`/`BNET` friends only for `friends`).
  - Unstored ephemeral message class (`E0`, additive `AzNet.SendEphemeral(app, scope, payload)` + `ON_EPHEMERAL` callback): bounded coalescing, zero `Store` persistence, zero anti-entropy/GC cost.
  - 100–200 lines of behavioral tests verifying scope isolation (no cross-guild leak of `guild`/`group` items), ephemeral delivery/coalescing, and Wave-0 backward compatibility.
- **Verify & Commit:** `node --test test/aznet-sdk.test.js` + `npm run gate:quick` → commit.

### Slice 2 — Full Per-App Scheduling (`M1`–`M3` DRR) & Author-First Max-Min GC + Quotas
- **Files:** `Store.lua`, `Wire.lua`, `Sync.lua`, `test/aznet.test.js`
- **Deliverables:**
  - Carry `app` attribution on `V` and `D` metadata (with `"__unscoped__"` fallback for v1-wire peers) so `Wire.Enqueue` DRR attributes 100% of v2 traffic to its owning app instead of falling back to `"__unscoped__"`.
  - Upgrade `Store.GarbageCollect()` with **author-first max-min fairness** (preventing a single author/sybil-slug flood from evicting other apps' posts) + **installed-app reservation** while preserving `TRUST_DIRECT` priority and `indexRemove()` + 95% hysteresis.
  - Per-app receive-side soft quotas + interest-ordered `MissingForBloom` prioritization for locally registered apps (`M13`).
  - 100–200 lines of behavioral tests covering noisy-app isolation, sybil-slug resistance, and `TRUST_DIRECT` retention.
- **Verify & Commit:** `node --test test/aznet.test.js test/aznet-sdk.test.js` + `npm run gate:quick` → commit.

### Slice 3 — Wire-v2 Framing, Self-Delimiting Bundles & `v2T` Envelopes
- **Files:** `Wire.lua`, `Store.lua`, `AzNet.toc`, `test/aznet.test.js`
- **Deliverables:**
  - Integrate mask framing (`<= 248 B` escape cap), self-delimiting multi-item bundles, `CHUNK+` tail packing, and `45 s` reassembly TTL (porting the vetted design from `docs/phase4-research/density/prototypes/integrated/wire2.lua`).
  - Add separate `wallAt = A.Now()` field to `Wire.deferredIn` (keeping `at = A.MonoTime()` intact) for `ts10` decoding.
  - Implement `v2T` envelope encode/decode carrying `app` on `V`/`D`, scope/class bits, compact app tag, `TEXT_CAP <= 1400`, and `pendingExt` per-item clearing; keep full v1 encode/decode path for v1 peers.
  - 150–250 lines of round-trip, edge-case (`0x00`/`0x01`/248 B mask/45s TTL/mixed v1↔v2), and fuzz-sanity tests.
- **Verify & Commit:** `node --test test/aznet.test.js` + `npm run gate:quick` → commit.

### Slice 4 — Binary `BEACON`, `GCS` Control Plane & Keyed Digest
- **Files:** `Store.lua`, `Sync.lua`, `Wire.lua`, `test/aznet-bridges.test.js`
- **Deliverables:**
  - Binary `BEACON` with **8-bit** bucket counts, 16-bit feature word (`FEAT_V2`, `FEAT_GCS`, `FEAT_AZTEXT`), and safe dual-stack v1/v2 peer capability negotiation (conservative fallback on `GUILD` broadcasts whenever any active/unheard v1 peer may be present).
  - Golomb-Coded Sets (`GCS`, `P=6..15`, `n<=255`, keyed `Mix` over `idx.hk` avoiding the `2^53` overflow) replacing Bloom `S` frames on v2 links (`-33%` `S` bytes, `~100×` faster build/query).
  - Non-linear/keyed `Store.Digest` fix (eliminating the 16-key `DIGEST_MOD = 65521` zero-sum Wagner collision) + `(scope, app)` digest partition support (`D1`) on v2 links.
  - 100–200 lines of behavioral tests for v1↔v2 interop, GCS sync convergence, and keyed-digest collision resistance.
- **Verify & Commit:** `node --test test/aznet.test.js test/aznet-bridges.test.js` + `npm run gate:quick` → commit.

### Slice 5 — Feature-Flagged `AzText` Codec Plumbing + `1.60.1` Probe Command
- **Files:** `AzText.lua` *(new)*, `AzTextModel_o2m.lua` *(new, ported from `docs/phase4-research/density/prototypes/text/lua/`)*, `AzNet.toc`, `Wire.lua`, `Sync.lua`, `test/aznet.test.js`
- **Deliverables:**
  - Wire `1-bit Tx + 4-bit table id` in `v2T` envelope headers to `AzText.Encode`/`AzText.Decode` with mandatory `PackText + 1 B` literal fallback (and `0x00`/`0x01` safety). Keep `FEAT_AZTEXT = false` by default until Forever `1.60.1` in-game probes pass.
  - Add a lightweight `/aznet probe` diagnostic command (and `AzNet.RunPlatformProbe()`) to test high-byte pass-through, `BNSendGameData` return codes/sizes, `unpack(t, i, i+199)`, and Lua 5.1 C-`bit` timings in a 60-second live Forever `1.60.1` session.
  - 80–150 lines of round-trip & fallback tests (with `FEAT_AZTEXT` toggled on and off).
- **Verify & Commit:** `node --test test/aznet.test.js` + `npm run gate:quick` → commit.

### Slice 6 — `engine-abstract.js` Parity, Calibration & Final Full Gate Sign-Off
- **Files:** `test/sim/lib/engine-abstract.js`, `test/sim/lib/calibration.json`, `test/sim/sim.test.js`, `docs/phase4-step2plus-status.md` *(new)*
- **Deliverables:**
  - Mirror the realm-scale traffic changes from Slices 1–4 into `engine-abstract.js` (scoping, ephemeral `E0`, author-first max-min GC, v2T/GCS frame sizes) and refresh calibration.
  - Re-run the Step 0 exploratory multi-app scenarios (`multiapp-noisy`, `multiapp-raidnight`, `multiapp-sybil-slugs`, `multiapp-store-full`, `mixed-version`) to measure the Phase 4 Step 2+ improvement.
  - Run **one** final `npm run gate` (~12 min) and verify `GATE: PASS (exit 0)`.
  - Write a concise status summary in `docs/phase4-step2plus-status.md` and commit.
