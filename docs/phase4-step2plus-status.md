# Phase 4 Step 2+ Status Summary: Scoping, Fairness, Wire-v2 & Control-Plane Density

## 1. Completed Slices & Commit History

| Slice | Commit | Scope & Delivered Protocol Changes |
|---|---|---|
| **Slice 1** | `5174fb8` | **Scoping (`realm`, `guild`, `group`, `friends`) & `E0` Ephemeral Class:** Hard scope boundaries across publish, relay, serve, and anti-entropy; `G\tB` / `G\tS` intra-guild sync; 1-hop `OwnFriendsEnvelopes` direct-friend delivery & catch-up; `BumpGroupEpoch()` outbound/pull fencing on group leave/relog + `PurgeScope("guild")` on guild leave/switch; unstored `E0` (`SendEphemeral` / `OnEphemeral`) with `1.0 s` coalescing and zero Store/SV/digest/GC footprint. |
| **Slice 2** | `18ea916` | **Multi-App Store Fairness, `V`/`D` Attribution & `M13` Interest Ordering:** `targetApp` ring (`<= 2000` entries) + `_appHint` + rebinding on late `P`/`R` arrival so `V`/`D` attribute to their target app's DRR child (`"__unscoped__"` fallback for v1); `1.5 s` `Vote()` outbound debounce + in-place unsent `V` replacement; author-first max-min GC (`computeAuthorWaterLevel` Sybil multi-slug cap + `70%` installed-app reservation + `95%` hysteresis + `TRUST_DIRECT` retention priority); `80%` receive-side soft-quota trim on foreign apps; `M13` two-pass interest-ordered `MissingForBloom`/`MissingForGcs`. |
| **Slice 3** | `6b1401e` | **Wire-v2 Mask Framing, Bundles, `CHUNK+` & `v2T` Envelopes:** Non-zero `0x80..0xFF` 1-byte mask framing (`1..249 B` raw -> `2..250 B` wire, plus `W.FRAME_ESC = 0x02` 2-byte escape for `1..248 B` raw -> `3..250 B` wire when no free high byte exists; pathological `249 B` zero-free-high-byte slices chunk cleanly; strict `<= 250 B` wire ceiling, zero `NUL` bytes); self-delimiting multi-item bundles (`0 B` per-item framing behind an `APPS` head); `CHUNK` (`246 B` slice) + `CHUNK+` tail packing with `45 s` monotonic reassembly TTL (`<= 3` open per sender); canonical `v2T` binary envelope bijection (`ToV1`/`FromV1` preserving exact v1 `id`, Schnorr signature, and `TEXT_CAP <= 1400`). |
| **Slice 4** | `886f8df` | **Binary `BEACON`, Dual-Stack v1/v2 Negotiation, `GCS` & `D1` Partitions:** Compact binary `BEACON` (`8`-bit bucket counts, `16`-bit feature word, unicast `holdKey` `pub` elision, full `pub` on `GUILD` broadcast beacons for cold-joiner pinning); `GUILD` v2 default (`ALLOW_GUILD_V2_UPGRADE = true` pre-release default when no v1 peer is seen, immediately pinning `guildHasV1Peer = true` and falling back to v1 if any v1-only peer speaks) with per-peer `WHISPER`/`BNET` v2 + `GCS` upgrade; Golomb-coded set (`GCS`) `SUMMARY` (`P = 7..10`, `~33 B` typical vs `160 B` v1 Bloom); keyed non-linear `Store.Digest` (`V1Digest` dual-maintained for mixed cohorts) + `D1` `(scope, app)` partition digests (`exclParts` summary elision). |
| **Slice 5** | `cba5c4c` | **Pre-Release Default `AzText` Codec & Live Forever Probe:** Static PPM-lite order-2 range coder (`AzText.lua` + `AzTextModel_o2m.lua`) enabled by default pre-release (`W.FEAT_AZTEXT = true` / `A.FEAT_AZTEXT = true`, `LocalFeatures() == 43` advertising model 5, with `AzNet.SetAzTextEnabled(false)` instant kill switch and `PackText + 1 B` literal fallback for mixed peers or incompressible/control bytes); `/aznet probe` (`AzNet.RunPlatformProbe()`) live Forever `1.60.1` wire validation harness (`WHISPER` self-loopback + first online `BNET` friend across bytes `0x01..0xFF` and `250 B` frames). |
| **Slice 6** | *this commit* | **Simulator Parity (`engine-abstract.js` & `engine-lua.js`), Pre-Release Defaults, Calibration & Gate Sign-Off:** Full behavioral & byte-level Wire-v2 / `AzText` / `GUILD` v2 / `GCS` / `D1` / scoping / `E0` / author-first GC / soft-quota parity in `engine-abstract.js` and `LuaEngine.dissectV2`; pre-release defaults (`ALLOW_GUILD_V2_UPGRADE = true`, `FEAT_AZTEXT = true`) enabled across Lua & Abstract; Windows commit-aware Lua VM memory admission in `run.js` / `pool.js` / `run-sims.js` / `gate.js`; `130/130` `--calibrate-all` pass; focused parity tests in `test/sim/sim.test.js`. |

---

## 2. Guardrails & Hard Invariants Upheld

1. **Dual-Stack v1↔v2 Compatibility:** `GUILD` uses Wire-v2 by default (`ALLOW_GUILD_V2_UPGRADE = true` pre-release default, intersecting active guild peer features via `FeatOfAudience` and always carrying `pub` on `GUILD` beacons for cold joiners) and immediately pins `guildHasV1Peer = true` and falls back to v1 if any v1-only peer speaks (`ALLOW_GUILD_V2_UPGRADE = false` also remains available as an instant kill switch); `WHISPER` and `BNET` negotiate `FEAT_V2` + `FEAT_GCS` + `AzText` per peer while maintaining `Store.V1Digest()` / `Store.V1GuildDigest()` so mixed v1 + v2 guilds converge without split-brain or sync loops.
2. **Pre-Release `FEAT_AZTEXT = true` Default & Unverified Transport Limits Respected:** `AzText` is enabled by default pre-release (`W.FEAT_AZTEXT = true`, `A.FEAT_AZTEXT = true`, `LocalFeatures() == 43`) with `AzNet.SetAzTextEnabled(false)` preserved as an instant runtime kill switch and automatic `PackText + 1 B` literal fallback; `BNET` remains capped at `MAX_BNET_FRAME = 250 B` (`BIGBN` disabled), and `> 250 B` assumptions are never relied upon prior to live Forever `1.60.1` client verification.
3. **Banned Proposals Excluded:** Zero dictionary-compressed metadata, zero cross-frame stateful codecs, zero topology-triggered unauthenticated resets, zero dynamic mid-fight token scaling, zero unverified global app mute lists, and zero `E0` persistence or multi-hop store pollution.
4. **Retention & Frame Safety Invariants:**
   - `TRUST_DIRECT` envelopes retain strict eviction priority ahead of unverified traffic, with `70%` `MAX_ENVS` installed-app floor protection and `95%` GC hysteresis (`1500 -> 1425`).
   - Mask framing strictly enforces `1..249 B` raw (`2..250 B` wire) under 1-byte high-bit masks (`0x80..0xFF`) and `1..248 B` raw (`3..250 B` wire) under `W.FRAME_ESC = 0x02` escape (`249 B` zero-free-high-byte slices chunk via `splitV2ItemBytes`; `0` `NUL` bytes, `0` frames `> 250 B`).
   - Canonical `TEXT_CAP <= 1400` bytes and `REASSEMBLY_TTL = 45 s` monotonic (`<= 3` concurrent open reassemblies per sender).
   - Monotonic vs wall-clock discipline preserved: `deferredIn` records `at = A.MonoTime()` for queue/TTL aging and `wallAt = A.Now()` for envelope timestamp validation after combat lockdown.

---

## 3. Calibration Parity & Exploratory Scenario Results

### 3.1 Standing Calibration Suite (`--calibrate-all`)

Refitted `test/sim/lib/calibration.json` on pure-v1 `single-guild` (`B=78, S=160, W=25, K_base=95, V_base=87, P_base=90, P_ratio=0.78, R_base=110, R_ratio=0.707, chunkHeader=10`), with Wire-v2 / binary `BEACON` / `GCS SUMMARY` / `D1` partition byte formulas computed directly in `AbstractEngine`.

**Result (with `ALLOW_GUILD_V2_UPGRADE = true` and `FEAT_AZTEXT = true` defaults):** **PASS — `130/130` gated metric checks within tolerance** across all 7 scenarios (`4` seeds each, `56` runs):

| Scenario | Clients | Sim (s) | Gate | `tx.avg` Err | `tx.p99` Err | `srv.deliv/s` Err | `conv.posts` Err | `conv.votes` Err |
|---|---:|---:|---|---:|---:|---:|---:|---:|
| `tiny-friends` | 8 | 600 | **18/18 pass** | -1.7% | -2.7% | -0.8% | +0.0% | +0.7% |
| `single-guild` | 60 | 600 | **19/19 pass** | +8.4% | +29.3% | -3.9% | -0.1% | +0.5% |
| `bnet-bridge` | 120 | 900 | **18/18 pass** | -8.0% | -14.9% | -29.2% | +0.0% | -0.2% |
| `backlog-catchup` | 150 | 900 | **19/19 pass** | -2.9% | +0.7% | -3.9% | +0.0% | +0.1% |
| `capital-rush` | 180 | 600 | **19/19 pass** | -4.2% | -0.7% | -3.6% | -1.4% | +0.7% |
| `raid-night` | 192 | 900 | **18/18 pass** | -8.0% | -2.3% | -8.3% | +1.5% | +2.3% |
| `launch-day-390` | 390 | 600 | **19/19 pass** | -1.1% | -0.4% | -5.9% | +0.1% | +2.1% |

### 3.2 Exploratory Multi-App & Mixed-Version Comparison (Step 0 vs Step 1 vs Step 2+)

Comparison of `--profile exploratory` (`test/gate-out/exploratory/profile-exploratory.json`) against Step 0 (`test/sim/results/step0-multiapp.md`) and Step 1 (`test/sim/results/step1-multiapp.md`) baselines:

| Scenario | Players | Step 0 TX Mean | Step 1 TX Mean | **Step 2+ TX Mean** | Δ vs Step 0 | Step 0 p99 B/s | **Step 2+ p99 B/s** | Key Step 2+ Outcome |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `mixed-version` | 4,000 | 26.5 B/s | 26.1 B/s | **20.1 B/s** | **-24.2%** | 71.6 | **91.2** | `rejSchema` drops `5,339 -> 156` (-97.1%); dual-stack v1/v2 clean |
| `multiapp-noisy` | 4,000 | 41.3 B/s | 39.6 B/s | **32.3 B/s** | **-21.8%** | 91.9 | **79.5** | `scrolls` `finalP = 0.967`, `C1 = 100%`, `0` budgets failed |
| `multiapp-niche (D3)` | 4,000 | 37.8 B/s | 37.0 B/s | **29.0 B/s** | **-23.3%** | 88.3 | **72.8** | `niche-3pct` `instP = 0.909`, `niche-10pct` `0.938`, `0` budgets failed |
| `multiapp-niche (D2)` | 4,000 | 29.7 B/s | 29.0 B/s | **21.6 B/s** | **-27.3%** | 73.3 | **55.0** | Confirms D2 installer-only relay partitions niche apps (`instP < 0.11`) |
| `multiapp-raidnight (realm)` | 20,000 | 49.9 B/s | 48.3 B/s | **45.1 B/s** | **-9.6%** | 106.0 | **100.8** | Unscoped raid spam baseline (`scrolls` `finalP = 0.631`, `C1 = 92.9%`) |
| `multiapp-raidnight (group)` | 20,000 | 31.7 B/s | 30.6 B/s | **22.9 B/s** | **-27.8%** | 82.1 | **63.9** | `group` scope cuts TX **-49.2%** vs `realm`; `scrolls` `finalP = 0.966` (`C1 = 100%`) |
| `multiapp-sybil-slugs` | 2,000 | 52.9 B/s | 51.6 B/s | **47.6 B/s** | **-10.0%** | 108.0 | **102.1** | `scrolls` `C1 = 95.7%` (+5.9 pp vs Step 1); author-first GC caps multi-slug Sybils under pressure |
| `multiapp-store-full` | 2,000 | 57.2 B/s | 51.7 B/s | **50.6 B/s** | **-11.5%** | 106.0 | **99.2** | `99.9–100%` item retention across all 4 apps (`C1 = 94.9%`); evictions `-65.6%` vs Step 0 (`562k` vs `1.64M`) |

On the `entangled-realm-scaled` adoption ladder (`20,000` players, constant per-capita load `a = 0.01 .. 1.0`), every rung passes **all** client/bridge/throttle/convergence budgets (`0` budgets failed across all 5 rungs; at `a = 1.0` / `9,811` online adopters: `tx.avg = 23.6 B/s`, `tx.p99 = 63.1 B/s`, `max1s+40 = 705 B <= 800 B`, `conv.posts = 0.968`, `C1 = 100%`).

---

## 4. Forever `1.60.1` Live-Client `/aznet probe` Sign-Off Checklist

Before public release (with `W.FEAT_AZTEXT = true` and `Y.ALLOW_GUILD_V2_UPGRADE = true` enabled by default; `AzNet.SetAzTextEnabled(false)` and `Y.ALLOW_GUILD_V2_UPGRADE = false` remain instant kill switches) or before enabling `> 250 B` Battle.net frames (`BIGBN`), execute the following live-client verification on a real Forever `1.60.1` client pair:

- [ ] **High-Byte & Arbitrary Binary Safety (`byteSafety.invalidUtf8`):** Run `/aznet probe` (`AzNet.RunPlatformProbe()`, testing `WHISPER` self-loopback + first online `BNET` friend) plus live two-client `GUILD` / `PARTY` / `RAID` masked sends; confirm `100%` byte-exact round-trip of masked frames containing arbitrary non-UTF-8 byte sequences (`0x01..0xFF`, `0x00` excluded) with zero truncation, replacement characters (`U+FFFD`), or client disconnects.
- [ ] **Exact Frame Ceiling (`maxFrameBytes` & `bnet.maxFrameBytes`):** Verify `250 B` masked Wire-v2 payloads (`1 B` `0x80..0xFF` mask + `249 B` body) and `250 B` `0x02`-escaped frames (`2 B` escape header + `248 B` body) deliver intact across all channels; only evaluate `> 250 B` `BNET` frames if live `C_BattleNet.SendGameData` / `BNSendGameData` confirms lossless delivery and return codes.
- [ ] **Throttle & Instance Prefix Behavior (`prefixThrottle.*`, `bnet.throttleCodes`):** Confirm `SendAddonMessage` / `BNSendGameData` return codes under burst load in open world vs instanced combat/boss encounters match `test/loadsim/client-limits.json`, then flip the corresponding `verified.*` flags in `client-limits.json`.
- [ ] **Live `FEAT_AZTEXT` & Kill-Switch Verification:** On two live Forever clients (with default `FEAT_AZTEXT = true`), publish mixed ASCII/UTF-8/punctuation posts + replies up to `TEXT_CAP = 1400 B`, and verify `ToV1` canonical signature verification (`rejectedSig = 0`, `rejectedSchema = 0`) across a mixed guild where at least one client runs `/run AzNet.SetAzTextEnabled(false)`.

---

## 5. Verification Gate

- **Unit & Parity Tests (`node --test test/sim/sim.test.js`):** **PASS** (`33/33` tests green, including Slice 6 scoping isolation, `E0` coalescing across Lua & Abstract, author-first Sybil-slug GC, dual-stack `v1Only`↔`v2` convergence, Wire-v2/`GCS` frame-size parity, and commit-aware memory admission).
- **Standing Calibration Gate (`node test/sim/run.js --calibrate-all --out test/gate-out/calibration`):** **PASS** (`130/130` gated metric checks within tolerance across all 7 scenarios).
- **Standard Realm Budget Suite (`node test/sim/run.js --profile standard --check test/budgets/targets.json --out test/gate-out/standard`):** **PASS** (`105/105` runs, `852/852` budget checks, `0` failures across `H1`–`H7b`, `R1`–`R6b`, `S2`–`S3`, `Q1`–`Q5`, `C1`).
- **Exploratory Multi-App & Scaled Suite (`node test/sim/run.js --profile exploratory --out test/gate-out/exploratory`):** **PASS** (`13/13` runs completed; `test/gate-out/exploratory/profile-exploratory.{json,md}`).
- **Quick Gate (`npm run gate:quick`):** **PASS** (`QUICK: PASS (exit 0) - all 4 steps passed`: `149/149` unit, `33/33` sim, `597/597` realm-quick, `75/75` load-sim guard).
- **Final Full Gate (`npm run gate`):** **PASS (`GATE: PASS (exit 0) - all 10 steps passed`, `34.8 min`)** — `149/149` unit tests (`35s`), `33/33` sim tests (`47s`), `130/130` calibration gate (`91s`), `100/100` Lua 1–15% ladder (`370s`), `78/78` abstract 20–100% ladder (`84s`), `100/100` 5-friends ladder (`87s`), `103/103` 25-friends ladder (`114s`), `852/852` standard profile (`100s`), `13/13` exploratory (`210s`), `122/122` full load-sim guard (`1438s`). Entangled-realm plateau (`a = 1`): `H1 = 0`, `H2 = 0`, `H7 = 716 B <= 800 B`, `R4 = 26.2 B/s <= 50`, `R3 = 69 B/s <= 200`, `H5 = 100.0% / 100.0%`, `Q1/Q2 = 100.0% / 96.2%`, `Q3/Q4 = 131.0s / 129.9s <= 180s`, `H6 = 100.0%`, scaling exponents `S8 = -0.03`, `S8b = -0.03`, `S8c = -0.07` (all `<= 0.15`).
