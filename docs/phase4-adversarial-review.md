# AzNet Phase 4 Research — Adversarial Review Report

**Review Date:** 2026-11-30  
**Target Repository:** `f:\code\AzNet` (`main` at HEAD `8cde5ccb212ee0b2ba8de1156891d55a0f1c461d` / `8cde5cc`)  
**Verification Mode:** Strictly static inspection (`R2`: **zero** scripts, tests, prototypes, or Lua/Node/Python commands executed; read-only `git status` and source/artifact inspection only)  
**Repository Integrity:** Only this new review file (`docs/phase4-adversarial-review.md`) was added; all pre-existing codebase, test, doc, and `docs/phase4-research/` files are untouched (`R3`).

---

## 1. Executive Verdict & Methodology

### 1.1 Top-Level Verdict (Pyramid Summary)

1. **The overarching architectural thesis of Phase 4 holds:** AzNet's scaling bottleneck is the realm-wide rate of globally replicated content (`~0.346` realized gate items/s, `~0.34–0.58 items/s` sustained ceiling under `R4 = 50 B/s` at `G = 0.50–0.84`), not app count `N` (`5-traffic-model.md` §0, §4). Scoping (`guild`/`group`/`friends`), an unstored ephemeral class, per-app scheduling fairness, and receive-side quotas are the primary scaling levers (`1-multiapp-governance.md`, `3-reconciliation-data-model.md`, `4-prior-art-extensibility.md`). Wire-density encoding is a constant-factor (~1.4×) multiplier, not a scaling fix (`density/0-wire-density-spec.md` §1).
2. **Almost all code-level failure modes are genuine and urgent:** Static inspection of `Base.lua`, `Crypto.lua`, `Store.lua`, `Wire.lua`, and `Sync.lua` confirms the mechanisms of all 11 latent bugs in `0-proposal.md` §2, all 4 new protocol issues in `density/0-wire-density-spec.md` §6 (including unthrottled `MissingForBloom` shard `0.0` SHA-256 CPU DoS and 16-key `DIGEST_MOD=65521` zero-sum collisions), and all 7 verifier fixes in `density/5-integrated-v2.md` §6—**plus uncovers a previously unreported bug at `Wire.lua:364–372`**, where `C_BattleNet.SendGameData` numeric `Enum.SendAddonMessageResult` throttle codes (`3`, `8`) are misclassified as success (`resB == false` check only).
3. **Both summary documents (`0-proposal.md` and `density/0-wire-density-spec.md`) and several detailed passes contain material contradictions, broken proposals, or unarchived claims:**
   - **Broken or Contradicted Proposals:** `0-proposal.md` §6 Step 1 (`"pre-launch, cheap, no wire break"`) illegally places `E2` (chunk tail in `M` + drop beacon `kid`, refuted by `Wire.lua:617–665` and `Sync.lua:1316–1319`), puts `val` in `V`'s `itemKey` digest key (breaks v1 digests, `Store.lua:145`), and strips `TRUST_DIRECT` priority from GC (violates `docs/wave0-api-contract.md:431`); `2-wire-encoding.md` E7 / `density/2` keyless `(R, s)` signature is **cross-key malleable** (`verify/v_env.lua:15–32`, replaced in `density/5`); `density/4` 4-bit beacon counts break `Sync.lua:1495`'s `% 256` check; `2-wire-encoding.md` synthetic Huffman (`52–57%`) and `author=sender` / intra-`M` back-ref (`69.7 → 45.4 B`) savings are refuted on real WoW text (`61.5%` Huffman o0) and corpus traffic (`0.4–1.0%` applicability).
   - **Cross-Doc Capacity & Determinism Contradictions:** Reports 1 and 3 (`0.489 items/s`, `72 B/item`, `51 min` store fill, `0.3 B/s` idle) conflate *scheduled* items (`440/900`) with *realized* items (`312–316/900 = 0.346–0.351 items/s` in `5-traffic-model.md` and `gate.summary.json`) and zero-churn `--probe` idle (`0.3 B/s`) with active `C_ctl` (`9.6–11.0 B/s`). `5-traffic-model.md` §1 blames `±2%` variation on `engine-abstract.js`, which is statically 100% deterministic, and understates `S` summary size (`154 B` vs `159.5 B` due to `Wire.Esc` escaping `0x80` Bloom bytes).
   - **Severe Archival & Modeling Gaps:** All 14 scripts of `2-wire-encoding.md` §11, all `decomp.js`/`model.js`/`out*` runs of `5-traffic-model.md` §7 (`K ≠ 1` and `1,800 s`), `3-reconciliation-data-model.md`'s SHA micro-bench, `0-proposal.md` §7's mesh experiments, `corpus/*.jsonl` (`~554 MB`), `envelope/data/`, `text/corpus.json` & `prat_list.tsv` & `lua_test.js` logs, `integrated/data/`, and `verify/` stdout logs are **missing/unarchived** in the repo. Furthermore, `integrated/sim/sim-int-sizes.js` compounds `calibration.json`'s understated `P_ratio=0.743` with `0.421` (`0.313` coded ratio vs `0.393` real), `control/sim/simrun.js` uses a god's-eye `pinAt`/`loginAt` oracle for broadcast `pub` suppression, and `control/run.js` `BIT_SHIM` inflated `86 ms` Bloom CPU.
   - **Unverified Forever `1.60.1` Platform Assumptions:** Only 4 facts are owner-verified in-game (`YELL=4`, `GUILD` burst `10`, open-world `WHISPER` exempt, `InChatMessagingLockdown()` exists); 8 load-bearing runtime assumptions (`BNSendGameData` `4078 B`/throttles/high bytes, Trial/Veteran send block, `1/s` prefix refill, Lua 5.1 C-`bit` speed, `GetServerTime` skew, CTL coexistence, `unpack` 200 args) remain unverified in-game.

### 1.2 Scope & Methodology

- **Research Scope Audited (`docs/phase4-research/`, 204 files):**
  - 6 top-level documents (`4,448` lines): `0-proposal.md` (`551`L), `1-multiapp-governance.md` (`873`L), `2-wire-encoding.md` (`730`L), `3-reconciliation-data-model.md` (`686`L), `4-prior-art-extensibility.md` (`1,019`L), `5-traffic-model.md` (`589`L).
  - 6 density documents (`2,831` lines): `density/0-wire-density-spec.md` (`276`L), `density/1-corpus-entropy.md` (`436`L), `density/2-envelope-header.md` (`542`L), `density/3-text-coding.md` (`496`L), `density/4-control-framing.md` (`499`L), `density/5-integrated-v2.md` (`582`L).
  - `192` prototype/output files across 6 subtrees: `prototypes/corpus/` (`22`), `prototypes/envelope/` (`14`), `prototypes/text/` (`27`), `prototypes/control/` (`82`), `prototypes/integrated/` (`34`), `prototypes/verify/` (`13`).
- **Codebase & Test Baseline Cross-Checked (`8cde5cc`):**
  - 5 Lua 5.1 addon files (`6,447` lines total) + `AzNet.toc`: `Base.lua` (`611`L), `Crypto.lua` (`772`L), `Store.lua` (`2,006`L), `Wire.lua` (`667`L), `Sync.lua` (`2,391`L).
  - Specs & status docs: `SDK.md`, `WHITEPAPER.md`, `docs/wave0-api-contract.md`, `docs/phase3-status.md`, `docs/phase3-research.md`.
  - Test & simulation suite: `test/aznet-sdk.test.js` (`101` tests), `test/aznet.test.js` (`16` tests), `test/aznet-bridges.test.js` (`2` tests), `test/sim/sim.test.js` (`18` tests), `test/sim/lib/{world,engine-abstract,engine-lua,metrics,limits,rng,scenario,probe,calibration.json}`, `test/sim/scenarios/entangled-realm.json`, `test/loadsim/client-limits.json`, `test/budgets/targets.json`, `test/baselines/viability-859b35f.md`, `test/gate-out/sim-quick/profile-quick.{json,md}`, `test/gate-out/digest.txt`.

### 1.3 Classification Taxonomy & Scorecard

Every material architectural, protocol, and quantitative claim in §4 is classified into one of four categories:

| Verdict | Definition |
|---|---|
| **`Verified`** | Confirmed directly by exact AzNet source code, prototype scripts, mathematical derivation, and/or archived JSON outputs in the repository. |
| **`Overstated/Unproven`** | Plausible or partially supported, but overstated in scope/magnitude, missing archived primary data/scripts/logs, relying on unverified Forever `1.60.1` assumptions, or using mismatched/optimistic models. |
| **`Contradicted`** | Directly refuted by AzNet source code, frozen contract invariants, another authoritative detailed doc, prototype math, or archived outputs. |
| **`Hallucinated/Invalid`** | Non-existent file/line/symbol reference, impossible behavior under Lua 5.1 / Forever `1.60.1` / AzNet code, or mathematically/cryptographically broken. |

**High-Level Scorecard Across Material Claims (Ledger §4 — 112 Rows Exact):**

*(Counting rule: every row in §4.1–§4.12 maps to exactly one column. Single-verdict rows—even with parenthetical caveats—count under their verdict; compound rows carrying two verdicts separated by `/` count under **`Mixed / Split`**.)*

| Document / Subtree | `Verified` | `Overstated/Unproven` | `Contradicted` | `Hallucinated/Invalid` | `Mixed / Split` | `Total Rows` | Key Structural Takeaway |
|---|---:|---:|---:|---:|---:|---:|---|
| `0-proposal.md` | 12 | 2 | 3 | 0 | 3 | 20 | Latent bugs mostly verified (with 2 line typos + count typo); §6 Step 1 (`E2`, `itemKey`, `A5` trust) & §1 (`0.49` consensus, `154 B` `S`, `67%/31%` splice, `"bridges=5%"`) contradicted; §4/§6 inherits unarchived `K`-sweep & superseded levers. |
| `1-multiapp-governance.md` | 3 | 5 | 4 | 0 | 1 | 13 | DRR/quotas/inbound shield/buggy-voter loop hold; §1 `Wire.rawSend` BNET `3`/`8`, §2 `0.489`/`72 B`/`0.69`/`51m`/`0.3 B/s`, & `M6` burst-break contradicted; `M7`/`M8`/`M9`/`M12`/`M13` unproven or flawed. |
| `2-wire-encoding.md` | 3 | 5 | 2 | 1 | 0 | 11 | Byte map & short-Schnorr caveats hold; **0/14 scripts archived**; `D3` (chunk-in-`M` v1-compat) contradicted by `Wire.lua:617`; `E7` `(R,s)` invalid (cross-key malleable); synthetic Huffman & `author=sender` applicability refuted. |
| `3-reconciliation-data-model.md` | 4 | 3 | 1 | 0 | 3 | 11 | GC `RebuildIndex()`, local-eviction divergence, & §5 bundle caveats verified; `W0=0.49`/`51m` contradicted; SHA micro-bench unarchived; `B3` ledgers & `D1` backward-compat caveats unproven. |
| `4-prior-art-extensibility.md` | 7 | 0 | 0 | 0 | 2 | 9 | Strict parsers, version-skew storm, `M1`–`M7` principles verified; Trial/Veteran `"Yes"` & `4,078 B` BNet / CTL coexistence stated too strongly vs `client-limits.json`. |
| `5-traffic-model.md` | 6 | 2 | 2 | 0 | 1 | 11 | Best traffic model (`K=1` corroborated by `gate.summary.json`, with undisclosed `70.7%/27.5%` vs `67%/31%` estimator switch in §2.1); `±2%` engine non-determinism & `S=154 B` contradicted; all `K≠1` / `1,800 s` runs unarchived. |
| `density/0-wire-density-spec.md` | 4 | 2 | 1 | 0 | 2 | 9 | §6 4 protocol issues & §5 corrections verified; §7 staging conflicts with `0-proposal.md` §6; headline gains inherit unarchived `integrated/data/` & `sim-int-sizes.js` bias. |
| `density/1-corpus-entropy.md` + `corpus/` | 1 | 2 | 0 | 0 | 0 | 3 | `audit*.json` matches §3–§6 1:1 (469k frames); `.jsonl` unarchived, runs congested (`21.6k` flood drops), `weigh.js` uses `0.55` synthetic text & 20k abstract mix. |
| `density/2-envelope-header.md` + `envelope/` | 1 | 2 | 2 | 1 | 0 | 6 | 5-bit names & PoW-in-`ts` math hold; `data/*.json` unarchived; keyless R-form `(R,s)` malleable/invalid, `E2.Mask` 251 B overflow, `E2.Canon` collision, `ts10` slack < `MAX_SKEW=300 s`, `W=5.3s` oracle optimistic. |
| `density/3-text-coding.md` + `text/` | 2 | 3 | 1 | 0 | 0 | 6 | `results.json`/`robust.json`/`lengths.json` verify `93.2%` PackText / `39.3–39.8%` PPM-lite o2 M; `corpus.json`/`prat_list.tsv`/`lua_test.js` logs unarchived; `wire.js` mixes `o2m` + `0.743` baseline; `0x01`/radix-254 marker superseded. |
| `density/4-control-framing.md` + `control/` | 3 | 2 | 1 | 0 | 0 | 6 | `bench_s.json`, `bench_misc.json`, `corpus_ctl.json`, `g3_summary.json` match tables; 4-bit beacon counts contradicted by `Sync.lua:1495`; `86 ms` CPU inflated by `BIT_SHIM`; `simrun.js` uses omniscient `pinAt`/`loginAt` oracle. |
| `density/5-integrated-v2.md` + `integrated/` + `verify/` | 4 | 2 | 0 | 0 | 1 | 7 | `wire2.lua` & `verify/` cleanly close all 7 verifier flaws; `integrated/data/` & `verify/` logs completely unarchived; `sim-int-sizes.js` compounds `0.743 × 0.421 = 0.313` & omits GC. |
| **Total (Ledger §4.1–§4.12)** | **50** | **30** | **17** | **2** | **13** | **112** | `50 + 30 + 17 + 2 + 13 = 112` rows across all 12 research passes (`100%` reconciled with §4). |

*(Note: several `Contradicted` items in early docs—such as `D3`, `E7` R-form, `4`-bit bucket counts, and `251 B` mask fallback—were self-corrected by the Phase 4 density/verify passes in `density/4` and `density/5`, while remaining uncorrected in `0-proposal.md`, `2-wire-encoding.md`, or `density/2`.)*

---

## 2. Scope Coverage Matrix & Evidence / Archival Audit

### 2.1 Top-Level Research Documents (`docs/phase4-research/`, 6 files)

| # | Document | Lines | Primary Sources / Scripts Cited | Archived in Repo? | Missing / Unarchived Evidence |
|---|---|---:|---|---|---|
| 1 | `0-proposal.md` | 551 | Reports 1–5, `density/0`, AzNet `.lua`, `test/sim/lib/*`, two §7 mesh-harness scripts (`:535`) | Codebase only | §7 mesh-harness scripts (`item 2` and `item 10` experiments) live outside repo. |
| 2 | `1-multiapp-governance.md` | 873 | AzNet `.lua`, `SDK.md`, `docs/phase3-*`, `viability-859b35f.md` | Codebase & docs only | No prototype scripts; §2 & M12 rely on analytical formulas & cited gate report. |
| 3 | `2-wire-encoding.md` | 730 | **14 scratchpad scripts** (`bus.js`, `frames.js`, `dissect.js`, `bench.js`, `bench2.js`, `corpus.js`, `compress.js`, `huffpack.js`, `tok.js`, `huffbench.js`, `huffbench2.js`, `model2.js`, `model3.js`, `model4.js`, `:673–682`) | **0 / 14 archived** | **All 14 scripts and all outputs** (`C:\Users\Nikolai\AppData\Local\Temp\claude\...\scratchpad\wire\`) are missing from repo. |
| 4 | `3-reconciliation-data-model.md` | 686 | AzNet `.lua`, `test/sim/lib/*`, `SDK.md`, `WHITEPAPER.md`, wasmoon SHA micro-bench (`:102–109`) | Codebase only | Session scratchpad SHA-256 micro-bench script (`0.26`/`0.57 ms/op`) is unarchived. |
| 5 | `4-prior-art-extensibility.md` | 1,019 | AzNet `.lua`, `SDK.md`, `client-limits.json`, 29 external URLs (`warcraft.wiki.gg`, RFCs, etc.) | Codebase & `client-limits.json` | External web citations (cached at research time; not re-fetched here per `R2`). |
| 6 | `5-traffic-model.md` | 589 | `test/sim/lib/*`, `profile-quick.json`, `calibration.json`, `decomp.js`, `model.js`, `out*/`, `q4000.json` (`:529–589`) | Baseline `test/` only | **All new runs (`K=0, 2..20`, `1,800 s`, `bcn2x`, `bcnhalf`, `a=0.1`)**, `decomp.js`, `model.js`, and `out*/` are unarchived. |

### 2.2 Wire-Density Documents & Prototype Subtrees (`docs/phase4-research/density/`, 6 docs + 192 files)

| # | Document & Subtree | Doc Lines | Subtree Files | Archived Code & Outputs in `prototypes/` | Missing / Unarchived Artifacts |
|---|---|---:|---:|---|---|
| 7 | `density/0-wire-density-spec.md` | 276 | *(synthesizes 1–5 + `verify/`)* | References all 6 `prototypes/` subtrees | Inherits missing data from `corpus/`, `envelope/`, `text/`, `integrated/`, `verify/`. |
| 8 | `density/1-corpus-entropy.md` + `prototypes/corpus/` | 436 | **22** | `README.md`, `runall.sh`, `capture.js`, `decode.js`, `combine.js`, `audit.js`, `weigh.js`, `cats.js`, `causes.js`, `escx.js`, `mdtables.js`, `show.js`, `audit*.json` (4), `runs/*.{meta,summary}.json` (6) | Raw `frames.jsonl`, `fields.jsonl`, `runs/{guild,bnet,gate}.{frames,fields}.jsonl` (~554 MB); `causes.js` / `escx.js` cannot be re-verified without `.jsonl`. |
| 9 | `density/2-envelope-header.md` + `prototypes/envelope/` | 542 | **14** | `env2.lua`, `crypto3.lua`, `host.js`, `prep.js`, `corpus.lua`, `run.js`, `v3test.lua`, `v3test.js`, `lint51.js`, `stats.js`, `cap.js`, `fill.js`, `smoke.js`, `t_chunk.js` | **All `data/` outputs** (`<run>.payloads.txt`, `<run>.today.json`, `<run>.result.json`, `v3test.json`) are missing. |
| 10 | `density/3-text-coding.md` + `prototypes/text/` | 496 | **27** | `fetch_*.js/.sh` (5), `build_corpus.js`, `packtext.js`, `data.js`, `codecs.js`, `bench.js`, `tune.js`, `t_quick.js`, `gen_lua.js`, `lua_test.js`, `lengths.js`, `robust.js`, `wire.js`, `{results,lengths,robust,wire}.json` (4), `lua/AzText.lua`, `lua/AzTextModel_*.lua` (5) | `raw/{forums,reddit,chat2}/`, `prat_list.tsv`, `corpus.json`, `bench.out`, and **stdout-only** `lua_test.js` / `tune.js` results (`0.45/0.62 ms`, `0.67 MB`, `4,713` exact match log). |
| 11 | `density/4-control-framing.md` + `prototypes/control/` | 499 | **82** | `proto.lua`, `run.js`, `bench_s.{lua,json}`, `bench_misc.{lua,json}`, `corpus_ctl.{js,json}`, `ride.{js,json}`, `sim/{mkengine,engine-v2,simrun,cmp,cmp3}.js`, `sim/rungate{,2}.sh`, `sim/{g3_summary,q_base}.json`, `sim/g/*` (12), `sim/g3/*` (36), `sim/q/*` (15) | **Complete archive** of scripts & JSON outputs (consumes unarchived `corpus/runs/*.jsonl` only if re-running `corpus_ctl.js`/`ride.js`). |
| 12 | `density/5-integrated-v2.md` + `prototypes/integrated/` + `prototypes/verify/` | 582 | **34** (`integrated/`) + **13** (`verify/`) | `integrated/`: `wire2.lua`, `host.js`, `runlua.js`, `prep2.js`, `realpool.js`, `corpus2.lua`, `run2.js`, `fuzz.{lua,js}`, `smoke.{lua,js}`, `dbg.lua`, `count.js`, `lint51.js`, `summarize.js`, `{head,layouts,tail}.md`, `sim/{mkint,sim-int-sizes,engine-int,simint,cmp}.js`, `sim/rungate.sh`, `sim/summary.json`, `sim/g/*` (9). `verify/`: `sha_time.js`, `v_digest.js`, `v_digest_check.js`, `zero_set.json`, `zero_set16.json`, `v_{env,gcs,text,text2}.{js,lua}` | **All `integrated/data/` outputs** (`<run>.payloads.txt`, `.keys.txt`, `.prep.json`, `realpool.txt`, `*.int.json`, `fuzz_s*.json`, `tables.md`, `proj.json`) are missing! `verify/` has **no archived stdout logs** (only `zero_set*.json`). |

---

## 3. Cross-Cutting Contradictions, Newly Discovered Bugs & Modeling Biases

### 3.1 Cross-Document Contradictions & Numerical Mismatches

1. **Scheduled vs. Realized Item Rate (`0.489` vs. `0.346 items/s`) & Per-Item Cost (`72 B` vs. `101 / 114 B`):**
   - `entangled-realm.json:21` schedules `40 posts + 80 replies + 320 votes = 440` items in `900 s` (`0.489 items/s`). However, `World._buildActions` (`test/sim/lib/world.js:300–313`) drops `R`/`V` whose delay pushes `t > 899 s`, and `_doAction` (`world.js:673–694`) skips actions when none of 8 candidate actors is online, non-AFK, non-combat, and holds the target post.
   - Realized items are **`~312` (`0.346 items/s`)** across 3 abstract seeds (`5-traffic-model.md:151`) and **`316` (`0.351 items/s`)** in the archived real-Lua gate capture (`prototypes/corpus/runs/gate.summary.json:22–26`: `38 P + 59 R + 219 V`).
   - `1-multiapp-governance.md:25, 130–145` (`35.1 / 0.489 = 72 B/item`, `R4 = 0.69 items/s`, `51 min` store fill) and `3-reconciliation-data-model.md:17–26, 117–133` (`0.49 items/s`, `51–71 B/item`, `W_max = 0.70`, `51 min` fill) both divide total TX by scheduled items instead of marginal content TX by realized items. `0-proposal.md:25–27` claims `"reports 1, 3, 5 agree"` on `0.49 items/s`, masking the 41% gap (`0.346` realized; `0.344–0.578 items/s` ceiling at `G = 0.84–0.50` derived from Profile A `0.1255/hr` and `K = 0.99 / 1.67` in `5-traffic-model.md:391, 421`; `72 min` store fill at peak).
2. **Idle Floor (`0.3 B/s`) vs. `K=0` Churn (`1.8 B/s`) vs. Active Control `C_ctl` (`9.6–11.0 B/s`) & Weighting-Definition Splice (`70.7%/27.5%` vs `67%/31%`):**
   - `1-multiapp-governance.md:133–134` extrapolates `0.72 frames/5 min × 140 B = 0.34 B/s` from `test/baselines/viability-859b35f.md:82` (`S7` post-600 s silence `--probe`, `test/sim/lib/probe.js:27, 37`, Trickle backed off to `1,800 s`, zero `S` frames) and infers `"nearly all of the 35.1 B/s is driven by content"`.
   - In reality, `K = 0` with session churn is `1.8 B/s` (`5-traffic-model.md:123`), and active sync resets Trickle (`Sync.lua:1362–1365`) and sends `S` summaries, raising `B+S+W` control traffic to **`9.64 B/s` (`27.5%`)** under Table 2.1's time-weighted means (`P+R+V = 24.77 / 35.03 = 70.7%`, `M = 0.62 = 1.8%`, `44.01 B/s` charged at `5-traffic-model.md:100–110`) or **`11.00 B/s` (`31%`)** under the rightmost `mean of client ratios` column (`23.45 = 67%` content, `0.58 = 2%` framing, `44.2 B/s` charged at `5-traffic-model.md:115–119`), matching **`9.56 B/s` (`26.8%`)** in real-Lua `audit_gate.json:73, 91, 115`.
   - **Undisclosed Estimator Splice:** `5-traffic-model.md:115–119` switches silently from Table 2.1's time-weighted column (`70.7%/27.5%`) to `mean of client ratios` (`67%/31%`), and `0-proposal.md:61–71` splices Table 2.1's time-weighted rows (`35.0` payload / `44.0` charged) directly beside the client-weighted `"67% content / 31% control"` summary.
3. **`0-proposal.md` §6 Step 1 ("No Wire Break") vs. `Wire.lua`, `Sync.lua`, `docs/wave0-api-contract.md`, and `density/4`:**
   - `0-proposal.md:504` puts **`E2` ("last chunk in M, drop `kid`")** in Step 1 (`"pre-launch, cheap, no wire break"`), despite `0-proposal.md:409` noting `density/` corrected `E2`. In fact, `Wire.lua:617–665` checks `C\t` only on outer frames (`M\t` calls `deliverBounded` directly into `Sync.handlePayload`, silently dropping `C\t`), and `Sync.lua:1317` returns `nil` if beacon `kidF` is missing—dropping the entire beacon (`density/4:33, 354–357`, `density/0:197`).
   - `0-proposal.md:502` puts **"value in the digest key"** (`Store.lua:145`) in Step 1; changing `itemKey` alters `Store.Digest()`, `Bloom`, and `8-bucket` hashes for every `V`, breaking v1 digest parity. (Only deterministic `ts`-tiebreak without altering `itemKey` is wire-compatible.)
   - `0-proposal.md:503` puts **`A5` ("correct GC", removing `TRUST_DIRECT` retention priority + per-partition floor watermark)** in Step 1; stripping `TRUST_DIRECT` retention priority violates **`docs/wave0-api-contract.md:431`**, and floor watermarks require wire-wave `D1`/`D2` (Step 3/4 in §6D). Only `indexRemove()` + 95% hysteresis (`1,425`) is safe in Step 1.
   - `0-proposal.md` §6 vs `density/0-wire-density-spec.md` §7 also disagree on staging: `0-proposal.md:516–523` splits `E4` (Step 2) from `E5` beacon & `E3` Huffman (Step 3), whereas `density/0:229–237` bundles `v2` framing + `v2T` + `BEACON` + `GCS SUMMARY/PULL` into one wire wave (`Stage 2`), defers `AzText` until real in-game text is collected (`Stage 3`), and pairs `v3` + vote ledgers (`Stage 5`).
4. **`S` Summary Size (`154 B` vs. `159.5 B` Actual):**
   - `5-traffic-model.md:253, 257` and `0-proposal.md:86` state `"a sparse Bloom rarely escapes"` → `S = 154 B` unicast. Directly refuted by `Wire.lua:89–92` (`XOR 0x80` maps every `0x80` Bloom byte—common in 21%-full Blooms—to `\1\2`) and `density/1-corpus-entropy.md:46, 252–266` (`5.28–5.37 B` escapes/S), giving `159.5 B` (`gate.summary.json:270`, `calibration.json:9` `160 B`).
5. **Claimed `±2%` Non-Determinism in `engine-abstract.js` (`5-traffic-model.md:80–82`):**
   - `5-traffic-model.md:80–82` reports seed-1 20k-player runs giving `37.4 B/s (342 items)` vs `38.0 B/s (350 items)` `"three batches apart"`. Static inspection of `test/sim/lib/{sim,world,engine-abstract,metrics,limits,rng,pool}.js` confirms **zero** `Math.random()`, zero `Date.now()` in sim logic, deterministic FNV-1a/mulberry32 `substream` PRNGs (`rng.js:6–27`), and deterministic `.sort()` tie-breakers (`test/sim/sim.test.js:16–24` asserts bit-identical JSON). Any discrepancy must originate in the unarchived `decomp.js` wrapper/CLI overrides.
6. **`0-proposal.md` `"Bridges = Top 5%"` Mislabeling (`0-proposal.md:75`):**
   - `0-proposal.md:75` describes `5-traffic-model.md:153–163`'s `"Heaviest 5% of clients"` (`78 B/s`) as `"(bridges)"`, whereas `metrics.js:535, 560` and `5-traffic-model.md:155` show `roles.bridge` comprises **100%** of clients at `100%` adoption (`85%` at `10%` adoption).
7. **Text Ratio Mismatches (`0.904` vs `0.932` vs `0.743` & `0.313` Compounding):**
   - `2-wire-encoding.md:311` measures `PackText = 90.4%` on 30 synthetic posts and `0.55` Huffman; `density/1` (`audit.js:310–316`) hardcodes `0.55` for `"realistic text"`; `density/3` (`results.json:164, 238`) measures real WoW `PackText = 93.2%` and Huffman o0 = `61.5%`.
   - Meanwhile, `test/sim/lib/calibration.json:14, 16` uses `P_ratio = 0.743` and `R_ratio = 0.692`. `density/3`'s `wire.js:82` applies a `-35.5%` delta (measured against `0.932` `PackText`) onto Report 5's `9.59 B/s` (generated with `0.743`), and `density/5`'s `sim-int-sizes.js:13–14` multiplies `0.743 × 0.421 = 0.313` of raw text instead of `0.932 × 0.421 = 0.392`!
8. **Static Mix Mismatches & Simulator Oracles:**
   - `density/5` (`summarize.js:41–71`) pools `guild+bnet+gate` for the §5.5 waterfall (`-39.9% / -34.3%`) while scaling Report 5's abstract gate mix by `gate`-run-only ratios (`-38% / -33%`) for §0 / §5.3.
   - `density/4` (`simrun.js:49–55, 80`) computes broadcast `pub` suppression using a **god's-eye `pinAt` / `loginAt` oracle** across `w.audience` and hardcodes broken 4-bit beacon sizes (`56 / 32 / 11 B`).
   - `density/4` (`control/run.js:11–24`) injects `BIT_SHIM` wrapping every `bit.*` call in `math.floor`/`&`/`%`, inflating Bloom build CPU to **`86 ms`** (`verify/sha_time.js`; `density/0:198` revises to `25–45 ms` in-game estimate).

### 3.2 Newly Surfaced Codebase Bugs, Prototype Defects & Citation Typos

1. **NEW CODEBASE BUG — `Wire.lua:364–372` (`C_BattleNet.SendGameData` Throttle Misclassification):**
   - `Wire.lua:364`: `local bnSend = (C_BattleNet and C_BattleNet.SendGameData) or BNSendGameData`.
   - `Wire.lua:369`: `if not okB or resB == false then ...`. While legacy `BNSendGameData` returned boolean, Forever `1.60.1`'s retail 12.x `C_BattleNet.SendGameData` returns numeric `Enum.SendAddonMessageResult` (`0` = Success, `3` = `AddonMessageThrottle`, `8` = `ChannelThrottle`, per `4-prior-art-extensibility.md:103`). Unlike `SendAddonMessage` (`Wire.lua:392–397`), `Wire.lua:369` ignores numeric `resB ~= 0`, counting throttled/rejected BNET sends as `framesSent + 1` with zero `throttledOut` or backoff! (`1-multiapp-governance.md:116–117` falsely claims `"Wire.rawSend already handles both codes"`.)
2. **CODEBASE GAP — `Wire.lua:556` (`deferredIn` Clock Domain vs `Sync.lua:178`):**
   - `Wire.lua:549, 556` stores `at = A.MonoTime()` (session uptime) in `deferredIn`, and `Wire.lua:575` passes `item.at` as `arrivedAt` to `Sync.lua:1303` (`handlePayload`) → `Sync.lua:1378, 1464, 1591, 1616` (`noteInboundAt`, `Sync.lua:231–239`) → `Sync.lua:174–178` (`pruneServingPeers`, comparing `mNow - lastIn >= 25.0` where `mNow = A.MonoTime()`).
   - **Critical constraint:** `deferredIn.at` **MUST keep `A.MonoTime()`** so `pruneServingPeers` (`Sync.lua:178`) does not compute negative deltas (`~ -1.7e9 < 25.0`) and stall catch-up! `density/5` §2.8 / §6 #2 (`density/5:524`) requires adding a **separate** `wallAt = A.Now()` field (deferred to Step 3 with `v2T`'s `ts10` decoder).
3. **CODEBASE QUIRK — `Wire.lua:73` vs `Wire.lua:344` (`CanWhisperTarget`):**
   - `CanWhisperTarget` (`Wire.lua:73`) checks `n < W.WHISPER_TARGETS_PER_MIN - 1` (`< 4`, reserving 1 of 5 slots for bridges in `Sync.lua:607`), while `msgBudgetOk` (`Wire.lua:344`) enforces `n >= 5`. Intentional, but undocumented in `0-proposal.md`.
4. **`wire2.lua` Prototype Edge Cases (`prototypes/integrated/wire2.lua` & `control/proto.lua`):**
   - `wire2.lua:284` (`W2.TEXT_CAP = { title=400, body=1400, reply=1400 }`) permits `400 + 1400 = 1800 B` for `P` (`> MAX_BODY_WIRE_INGEST = 1400` in `Base.lua:28`).
   - `wire2.lua:559` does not pre-reject `0x00` before `AzText.Decode` (fails/corrupts safely without crashing, then fails signature).
   - `wire2.lua:749` (`EXT` `pendingExt`) persists across non-`E` items (`EXT`, `BEACON`, `E`), and consecutive `EXT`s overwrite without warning.
   - `wire2.lua:908` (`W2.Feed`) keys reassembly on `senderKey:msgId:tot` and lacks `Wire.lua:581`'s `45 s` TTL pruning.
   - `proto.lua:115, 145`: `floor(Mix(...) * F / TWO32)` reaches `~2^55 > 2^53` for adversarial `n=255, P=15` (`v_gcs.lua:45`).
5. **Exact Citation & Counting Typos Found in Research Docs:**
   - `0-proposal.md:143` cites `Store.lua:483` (`isValidId`) instead of **`Store.lua:492`** (`parsePayload` `P` pattern).
   - `0-proposal.md:145` cites `Wire.lua:41` (`LOW_TTL_BCAST = 60`) instead of **`Wire.lua:43`** (`INBOUND_MAX_BYTES = 8000`).
   - `0-proposal.md:538` writes **`Confirmed (7): items 1, 3, 4, 5, 6, 7, 8 and 11`** (8 items, not 7).
   - `3-reconciliation-data-model.md:28, 495` cites `engine-abstract.js:2108` (`preseed`) instead of **`engine-abstract.js:2103`** (`>1400 items` GC warning).
   - `density/3-text-coding.md:404, 459` skips `§7` and `§8` (`## 6` → `## 9`).

---

## 4. Document-by-Document Classified Claim Ledger

### 4.1 `docs/phase4-research/0-proposal.md` (`551` lines)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0:25–27 | Realm capacity `0.5–0.7 items/s` (`46–78 B/s`); Scrolls uses `~0.49 items/s` (`"reports 1, 3, 5 agree"`) | **Contradicted** *(on consensus & `0.49` realized)* | `world.js:285–313, 673–694`; `gate.summary.json:22–26` (`316/900 = 0.351`); `5-traffic-model.md:151, 412` (`0.346` realized, `0.344` sustained at `G=0.84`). Only Reports 1 & 3 used scheduled `440/900 = 0.489`. |
| §0:28–31 | Gate flat-with-adoption comes from fixed 440 items; per-player rates grow linearly | **Verified** | `test/sim/lib/world.js:285–287`; `entangled-realm.json:21`. |
| §0:32–36, §1.4:104–112 | `K=2` timely delivery collapses (`79–96% → 31–33%`); `R4` fails `K=4` (`50.2`); `H5` fails `K=5` (`1,800 s`); Profiles A–D | **Overstated/Unproven** | Mechanisms (`metrics.js:973–989`, `world.js:673–684`) & Profile arithmetic verified, but all `K≠1` & `1,800 s` runs live in unarchived `decomp.js`/`out*` (`5-traffic-model.md` §7). |
| §1.1:61–76 | Gate mix `35.0 B/s` (`44.0` charged), `67%/31%/2%`, `61%` BNET / `33%` WHISPER / `6%` bcast, `1.8 B/s` `K=0` | **Verified** *(raw totals)* / **Contradicted** *(67%/31% splice & bridges mislabel)* | `viability-859b35f.md:58` (`35.1 B/s`); `gate.summary.json:148–164` (`34.91 B/s`, `0.227/s`); `audit_gate.json:40–52`. **Splice:** `:61–69` prints Table 2.1 time-weighted rows (`24.77 / 35.03 = 70.7%` content, `9.64 / 35.03 = 27.5%` control, `44.01` charged) alongside `:71`'s client-weighted `67%/31%` (`5-traffic-model.md:100–119`). **Error at `:75`:** labels `"top 5% of clients"` as `"(bridges)"` (`metrics.js:535, 560`: `100%` of clients at `a=1`). |
| §1.2:80–89 | `V=98–106 B`, `R=155–160 B`, `P=203–239 B`, `B=76–84 B`, `S=154/165 B`, `PackText` `90%`, `XOR 0x80` `1.2%` | **Contradicted** *(for `S=154 B` & `PackText 90%`)* | `Wire.lua:89–98, 181–227`, `Store.lua:545–578`, `calibration.json:8–22` confirm `V/R/P/B`; **but** `S` is `159.5–160 B` (`5.3 B` `XOR 0x80` escapes, `audit_gate.json:451`, `gate.summary.json:270`) and real `PackText` is `93.2%` (`results.json:164`). |
| §2.1:138 | No `A.Vote` rate limit; `V` replacements skip quotas (`Store.lua:1057`, `Sync.lua:2156`) | **Verified** | `Store.lua:998–1006, 1057, 1086–1096, 1212–1216`; `Sync.lua:2156–2166`. (Even initial attached votes lack quotas.) |
| §2.2:139, §7:540–541 | `Wire.Enqueue` keeps stale `V` (`Wire.lua:242`); `CancelEcho` (`Wire.lua:257`) only affects relays; `pendingGuildRelay` (`Sync.lua:1622`) lacks `ts` | **Verified** | `Wire.lua:242–244, 259`; `Sync.lua:1622–1628, 2163`. (`§7:540–541` correction holds.) |
| §2.3:140 | Strict `PRI_HIGH > NORMAL > LOW` stalls anti-entropy; `LOW` expires `60/90 s`; no `app` on queue (`Wire.lua:422–484`) | **Verified** | `Wire.lua:40–41, 249–250, 295–307, 422–484`; `Sync.lua:2130–2180`. |
| §2.4:141 | Full store runs `GarbageCollect()` → `RebuildIndex()` (1,500 SHA-256) on every accept > 1,500; local trust/mute/score causes `5–20 B/s` divergence | **Verified** *(mechanism)* / **Overstated/Unproven** *(`5–20 B/s`)* | `Store.lua:703–721, 736–787, 802–944, 1167`; `Sync.lua:910–977`. `5–20 B/s` ignores `pairKey` resets & `25 s` interval. |
| §2.5:142 | `V`/`D` carry no `app`; applied `D` & unattached `V` fall back to `"__unscoped__"` (`Store.lua:772–779`) | **Verified** | `Store.lua:514–524, 772–779, 1163`. |
| §2.6:143 | Strict anchored parsers (`B`, `E`, `P`); `verS` unread; extra `P` field negative-cached 3,600 s | **Verified** *(line typo)* | `Sync.lua:1316`; `Wire.lua:193`; `Store.lua:492, 507, 515, 521, 1041`. (`0:143` cites `Store.lua:483`=`isValidId` instead of `492`.) |
| §2.7:144 | `BNET` has no message bucket (`Wire.lua:337, 352`) | **Verified** *(+ new bug)* | `Wire.lua:337, 352, 364–372`. Also `Wire.lua:369` ignores numeric `3`/`8` from `C_BattleNet.SendGameData`. |
| §2.8:145 | Fixed `8 KB / 10 s` shield; 64-entry `deferredIn`; unjittered lockdown exit (`Sync.lua:2385`) | **Verified** *(line typo)* | `Wire.lua:19, 42–43, 530–565, 602–612`; `Sync.lua:2289–2293, 2385–2389`. (`0:145` cites `Wire.lua:41` instead of `43`.) |
| §2.9:146, §7:542 | Beacon `kid` redundant, unchecked on `TouchPeer`, skipped only in `PinDirectKey` (`Sync.lua:489`) | **Verified** | `Sync.lua:489, 520, 1317–1336`; `Store.lua:343`; `Wire.lua:199`. |
| §2.10:147, §7:543 | Same-second `V` tie leaves equal digests & opposite scores (`Store.lua:145`) | **Verified** | `Store.lua:135–147, 230, 998–1006, 1690, 1804`. |
| §2.11:148, §7:538 | Abstract engine lacks GC; `H5` drops active `S` senders (`engine-abstract.js:27, 2103`, `metrics.js:973–989`) | **Verified** | Exact match to `engine-abstract.js:27, 2103` & `metrics.js:973–989`. (`0:538` miscounts `Confirmed (7)` for 8 items.) |
| §3 Levers A–E (`160–429`) | `B1` `charged ≈ 13.2 + 31·f`; `E2–E7` superseded by `density/0` (`407–410`); `D2+M13` cold join `17–50 → 4–17 min` | **Verified** *(A2, B1, C1–C4, D1)* / **Overstated** *(cold join conflation, `E` text/E7)* | `5-traffic-model.md:496` confirms `13.2 + 31·f`; `:387` conflates `1:764` (`6–17m`) and `3:581` (`4–12m`); `E` prose retains synthetic Huffman (`52–57%`) & `author=sender` (`70→45 B`) refuted by `density/1,3` despite callout `:407–410`. |
| §6 Step 0 (`481–498`) | Add GC, per-adopter rate, `q90`, `receiveOnlyShare`, BNET throttle, multiapp scenarios | **Verified** | `engine-abstract.js:27`, `limits.js:26`, `targets.json` confirm gaps (`world.js:287`, `limits.js:60`, `metrics.js:205` already exist as unused hooks). |
| §6 Step 1 (`500–506`) | `"no wire break"` includes **`E2` (chunk-in-M, drop `kid`)**, **value in digest key**, **`A5` GC** (content-only + floor), **`A1` local** | **Contradicted** | `Wire.lua:617–665` & `Sync.lua:1316–1319` prove `E2` breaks v1; `Store.lua:145` proves `val` in `itemKey` breaks v1 digests; `docs/wave0-api-contract.md:431` forbids removing `TRUST_DIRECT` priority in `A5`; `A1` receive quotas need Step 3 `V`/`D` `app`. |
| §7 (`533–551`) | Re-checked all 11 §2 claims via code + 2 off-repo mesh-harness experiments | **Overstated/Unproven** *(experiments unarchived)* | Code checks confirmed directly against Lua sources; the 2 mesh-harness scripts are unarchived. |

---

### 4.2 `docs/phase4-research/1-multiapp-governance.md` (`873` lines)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §1 (`:116–117`) | Throttled sends return `AddonMessageThrottle` (`3`) or `ChannelThrottle` (`8`); `"Wire.rawSend already handles both codes"` | **Contradicted** | `Wire.lua:392–397` (`SendAddonMessage`) handles `3`/`8`, **but** `Wire.lua:364–376` (`BNET`) checks only `resB == false` and treats numeric `3`/`8` as success. |
| §0, §2.1–2.2, §2.6 (`:25–30, 129–153, 194–204`) | Gate rate `0.489 items/s` (`440/900`), `72 B/item`, ceiling `0.69 items/s`, store fills `51 min` (`36 min` ceiling) | **Contradicted** | Uses scheduled `440/900` (`entangled-realm.json:21`) instead of realized `312–316/900 = 0.346–0.351 items/s` (`world.js:300–313, 673–694`, `gate.summary.json:22–26`) & total vs marginal TX. |
| §2.1 (`:133–134`) | Idle cost `0.3 B/s` (`0.72 fr/5m × 140 B`), so `"nearly all of 35.1 B/s is content"` | **Contradicted** | Conflates post-600 s silence `--probe` floor (`probe.js:27, 37`) with active `9.56–11.0 B/s` (`27–31%`) `B+S+W` control (`audit_gate.json`, `5-traffic-model.md:100–116`). |
| §2.4–2.5 (`:166–193`) | Buggy `Vote()` loop adds `+19–29 B/s` across realm (`54–64 B/s`); raid app group scope `200 → 4 B/s` | **Verified** | `Store.lua:1057`, `Sync.lua:2156`, `Wire.lua:37` (`0.38 V/s` GUILD). (`+19–29 B/s` is conservative vs Report 5's `~82 B` marginal vote cost.) |
| §3 M1–M3 (`:226–362`) | Budget-seconds DRR (`max(B/140, msgs/0.19)`), policed CONTROL lane, `__foreign__` pool, per-neighbour sub-queues | **Verified** *(with caveats)* | `Wire.lua:33–38` matches DRF weights. **Caveats:** `:242` assumes no BNET msg bucket (`0:144` adds one); `Wire.Enqueue` (`Wire.lua:237`) lacks `app`/`fromNeighbour`, and full app attribution for `V`/`D` requires Step 3 `app` tags (`Store.lua:514–524, 772–779`). |
| §3 M6 (`:438–480`) | `"nothing frozen changes"`; 8-entry / 1.2 KB per-app queue cap returns `(nil, "busy", etaSec)` | **Contradicted** | `Base.lua:11` (`API_VERSION=1`); rejecting >8 synchronous calls breaks existing burst callers (`test/aznet.test.js:718, 755, 841, 937, 1107`). |
| §3 M7 (`:481–508`) | 2-bit ECN congestion signal in beacon (`0–1 B`, median over `>=3` peers) drives `M6` bulk deferral | **Overstated/Unproven** | Depends on `M6` and unallocated beacon wire bits, inherits pre-Phase-3 `43%` waste framing, and is unprototyped/unsimulated. |
| §3 M8 (`:509–560`) | Deterministic UTC day-bucket quotas (`Q_pr=24`, `Q_v=200`, keep smallest `(ts, id)`) cut buggy voter `24–260×` | **Overstated/Unproven** | Midnight-UTC `GetServerTime` skew splits buckets across peers; backdated items evict live UI posts (`:553`); cross-day LWW `V` migration unaddressed; fails completely if `Base.lua:109` `1.7e9` fallback triggers. |
| §3 M9 (`:561–594`) | GossipSub-style per-sender `Reject`-only scoring & 1 h graylisting | **Overstated/Unproven** | Requires `M8` + versioned rules first so honest older relays aren't penalized; `:580–581` assumes `"up to 5 E/s"` under today's shield whereas `Wire.lua:43` (`8,000 B / 10 s`) permits `~8 V/s` of small votes, and `"1 ms"` verify CPU is unmeasured on Forever Lua 5.1. |
| §3 M10 (`:595–625`) | Inbound shield `8,000 → 2,500 B/10 s`, per-sender `deferredIn` cap 8/64, `0–8 s` post-lockdown jitter | **Verified** | Addresses verified defects at `Wire.lua:43, 530–565, 603–612`, `Sync.lua:2385–2389`. |
| §3 M11 (`:626–675`) | Author-first max-min GC (`16% → <2%`), installed-app reservation, deterministic GC | **Verified** *(11.1)* / **Contradicted** *(11.3 pre-Wave-0)* | `Store.lua:69, 833–923` confirms 240/1500=16% slug-split; `docs/wave0-api-contract.md:431` forbids removing `TRUST_DIRECT` priority in 11.3 without Wave-0 amendment. |
| §3 M12 (`:676–752`) | Installer-only `D2` fragments below `q ≈ 4.4–7%`; `a = 5%` is `"fragmented"`; keep bounded `D3` | **Overstated/Unproven** *(qualitative `D3 > D2` Verified; `4.4–7%` model flawed)* | `viability-859b35f.md:53` shows `a=5%` at `98.5% C1 / 100% H5`; M12 omits heavy-tailed guild sizes (`[10,200]` median `~12`, `entangled-realm.json:9`), parties, churn, and `Sync.lua:644` blind `selectBridges` (which hurts `D2` even worse). |
| §3 M13 (`:753–771`) | Interest-ordered `MissingForBloom` cuts time-to-useful cold join `17–50 → 6–17 min` (1/3 apps) | **Overstated/Unproven** | Uses Report 1's `0.5–1.5 items/s` & `1/3` arithmetic; `MissingForBloom` sorting (`Store.lua:1731–1743`) is feasible in Step 3 once `V`/`D` carry `app`. |

---

### 4.3 `docs/phase4-research/2-wire-encoding.md` (`730` lines; **0/14 scripts archived**)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §11 (`:671–682`), §0 (`:14`) | All 14 scripts (`bus.js`, `frames.js`, `dissect.js`, `bench*.js`, `corpus.js`, `compress.js`, `huff*.js`, `tok.js`, `model2–4.js`) live in temp scratchpad | **Overstated/Unproven** | **0 / 14 scripts and 0 outputs** are archived in `f:\code\AzNet` (non-reproducible). |
| §1 (`:83`), §6 D4 (`:543`), §10 (`:652`) | `BNSendGameData` retail 4,078 B; receiver accepts `4,096 B`; `560 B` BNET cuts post msgs `-32.4%` | **Overstated/Unproven** | `Wire.lua:595` (`4096` receiver Verified); `client-limits.json:68–71` (`255 B` unverified); `560 + 40 = 600 B == W.BURST_BYTES` (`Wire.lua:34, 484`) risks stalling `Wire.Flush` whenever `bucket.tokens < 600`. |
| §1 (`:88, 92`) | `W.Esc` (`XOR 0x80`) overhead is `1.18%`, `"within 0.4% of optimal"` | **Overstated/Unproven** | True (`3/256 = 1.17%`) for uniform random bytes (`Wire.lua:90–92`), **refuted** for sparse `S` Blooms (`0x80` → `\1\2` = `5.28–5.37 B` / `4.1–4.2%`, `audit.json:562`, `escx.js:7`). |
| §2.1–§2.3 (`:114–183`) | `V=106 B`, `R=155 B`, `P=203 B`, `809 B` 4×C, `B=76–84 B`, `S~155`, `W`, `C`, `M`, `K` ingress-only, `1.542` msgs/post | **Verified** *(minor arithmetic slip at `:27, 145`)* | `Wire.lua:181–227, 457–482`, `Store.lua:455–581`, `Sync.lua:568–575, 786–799, 1028–1040, 1588`, `calibration.json:12–17`. (`:27, 145` double-counts 2 B escapes as `"104 B + 8 tabs"` instead of `98 + 8 = 106`.) |
| §3.1–§3.3 (`:211–295`) | v2 header + `author=sender` elision + intra-`M` back-ref (`V`: `100.7 → 84.7 → 69.7 → 45.4 B`, `5–6 votes/msg`) | **Overstated/Unproven** *(~1% applicability)* | Byte formulas hold conditionally, but `author=sender` fires on only **`0.6–1.0%`** of items (`0.4%` in `M`) and intra-`M` pub repeats only **`0.4%`** (`audit.json:249, 338, 419, 765–767`, `density/2:473`), as `~98–99%` are serves/relays. |
| §4.1–§4.4 (`:300–397`) | `PackText = 90.4%` (30 synthetic posts); static Huffman o0/o1 = `57.4% / 51.9%` (`0.15 ms`, `-25%` charged / `-22%` msgs) | **Contradicted** | Refuted on 755,930 B real held-out WoW text (`results.json:164, 238`, `density/3:15–21`): `PackText = 93.2%`, Huffman o0 = `61.5%`; superseded by PPM-lite o2 M (`39.3–39.8%`). |
| §5.1–§5.7 (`:402–533`) | 72-bit IDs (`2^36` equivocation); 64-bit `e` short Schnorr (`Neven-Smart-Warinschi` caveat); reject batch/EC/PoW | **Verified** *(with unarchived bench)* | `Store.lua:140, 145–147, 230`, `Crypto.lua:20–29, 178–195, 699–715`, `Base.lua:31, 58`. |
| §5.4 (`:466–492`), §10 (`:658`) | Key-recovering Schnorr `(R, s)` (`40 B`, no `pub`, `e = H8(R \|\| author \|\| ...)`) | **Hallucinated/Invalid** *(cryptographically broken)* | `prototypes/verify/v_env.lua:15–32` & `density/5:525` prove keyless `(R, s)` has **free cross-key malleability** (`s' = s - e*5`, `Y' = Y * g^5`) and random-`(R,s)` key recovery, creating unlimited distinct envelope IDs/vote slots. Replaced in `density/5`. |
| §6 D3 (`:542`), §10 (`:653`) | `"D3: pack C tails into M ... works within v1 framing"` | **Contradicted** | `Wire.lua:617–665` only matches `C\t` on outer frames; `M\t` parts go straight to `deliverBounded` → `Sync.handlePayload`, which drops `C\t` (`density/4:354–357`). |
| §6 D1/D2/D5, §7–§8 | 1 B `M` len, `4 B` `C` + `246 B` slice, drop redundant `B` `kid`, reject CBOR/ROHC/21-bit ts | **Verified** | `Base.lua:55`, `Sync.lua:573`, `Store.lua:350–366`. |
| §9.1 (`:624–643`) | Combined T1 (`-18 to -25%` charged, `-20 to -27%` w/ short Schnorr, `R4` `35 → 27–29 B/s`) | **Overstated/Unproven** | Unarchived `model2–4.js` inference built on synthetic Huffman (`52–57%`) & overstated `author=sender`; superseded by `density/5` (`-25.2% / -28.7%` sim). |

---

### 4.4 `docs/phase4-research/3-reconciliation-data-model.md` (`686` lines)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0:28, §1 (`:70–101`), §4.1 (`:455–468`) | Additive digest, 8-bucket IBLT (`<=8`/`<=6`), Bloom `6.9%`, `envApp` `"__unscoped__"`, `GC → RebuildIndex()`, `engine-abstract` lacks GC | **Verified** *(minor line offset `:28`)* | `Store.lua:218–259, 703–721, 772–779, 781–945, 957, 1068–1096, 1167, 1657–2006`; `Crypto.lua:720–755`; `Wire.lua:193`; `engine-abstract.js:2103` (`3:28, 495` cites `2108`). |
| §0:30–32, §1 (`:102–109`), §4.1 (`:459–468`) | `0.26 ms/op` SHA-256 (`0.57` arith) in wasmoon → `75–225 ms` per GC in game → `1–3 ms` w/ `indexRemove` + 95% hysteresis | **Overstated/Unproven** *(mechanism Verified; timings unproven)* | `Store.lua:245–259, 717, 944, 1167` confirms `1,500`-hash cliff & `indexRemove`; wasmoon micro-bench script is unarchived (`control/bench_s.json` recorded `0.597 ms` w/ `BIT_SHIM`), and `2–5×` Lua 5.1 factor is unmeasured. |
| §0:16–26, §2.0 (`:115–133`) | `W0 = 0.49 items/s` (`440/900`), `51–71 B/item`, `W_max = 0.70`, `51 min` store fill (`3.4 h` day) | **Contradicted** | Conflates `440/900` scheduled vs `312–316/900 = 0.346–0.351` realized (`world.js:300–313, 673–694`, `gate.summary.json:22–26`) & total vs marginal TX. |
| §2.1–§2.5 (`:139–296`) | Generic class/scope header (`E0`, `R1`, `L1`, `C1`, `B1`), replica vs cache tier, reject relay-aggregated counts | **Verified** *(design)* / **Overstated** *(`11.8 KB/s` baseline)* | `E0` `1.33 → 0.4 B/s` coalesced math consistent; `"11.8 KB/s if stored"` (`:579`) uses `71 B/item` (`15.4 KB/s` under Report 5's `92.4 B/item`). |
| §3.2 D1 (`:315–360`) | `(scope, app)` additive digest partitions (`mod 65521` linear) + `3 B/app` beacon (`80 → 95 B` for 5 apps); 16-app birthday `37%` | **Verified** *(math)* / **Overstated/Unproven** *(backward compat)* | `65521` sum linearity & `1 - exp(-16*15/512) = 37.4%` exact; **caveat (`:320`):** backward-compatible global digest fails if two peers store different carried app subsets. |
| §3.3–§3.5 (`:361–448`) | Time × app range tree (`6.4 → 0.3–0.5 KB` control); reject MST/Prolly at `n<=1500`; rateless IBLT `1.35–1.72` sym/diff (`~190 B` at `d=10`) | **Verified** *(analytical / cited)* | Literature citations & `Store.lua:159–160` (`16` shards × `2` × `~200 B` = `6.4 KB`) consistent; IBLT small-`d` failure rate & SipHash grinding caveat rightly flagged at `:442–446`. |
| §4.1(2) (`:469–498`) | Local trust/mute/score eviction causes `5–20 B/s` divergence churn; fix via content-only GC + floor watermark | **Overstated/Unproven** *(divergence Verified; `5–20 B/s` & Step 1 safety overstated)* | `Store.lua:781–787` & `Sync.lua:910–977` confirm divergence & `300 s` `peerStalePair` backoff; `5–20 B/s` ignores `pairKey` resets & `25 s` sync interval; trust-free GC violates `docs/wave0-api-contract.md:431`. |
| §4.3 B3 (`:512–540`) | Hybrid vote ledgers (`~20 B/vote`, `6 B` targets `4e-9` collision, `4–6×` wire / `5–50×` slot savings) | **Overstated/Unproven** | `1500^2 / 2^49 = 4.0e-9` exact, **but** weakens `QUOTA_UNATTACHED_VOTE` (`Store.lua:73`) & exposes 48-bit prefix collisions/grinding; unprototyped. |
| §4.4 (`:541–549`) | `target.ts` (`6 B`) in `D` tombstone frees slots up to 13 d earlier | **Verified** *(mechanism)* | `Store.lua:521, 1163` confirms `D` lacks `target.ts` today; saves slots only when store retains >1 day (not when full in `72 min`). |
| §5 (`:552–560`) | Per-author bundles (`~70 B` saved per extra item for homogeneous ledger batches; warns bundles break per-item eviction/superseding unless per-item hashes/storage remain) | **Verified** *(design analysis)* | Accurately identifies reconciliation/eviction constraints later addressed in `density/2` (`cap.js`) & `density/5`. |
| §6 (`:572–586`) | Scenario matrix (`cold join 270 → 65 KB`, `17–50 → 4–12 min`) | **Verified** *(arithmetic)* / **Overstated** *(unimplemented)* | Follows from stated assumptions (`1500 × 180 B = 270 KB`, `2/5` apps + `40%` ledger cut). |

---

### 4.5 `docs/phase4-research/4-prior-art-extensibility.md` (`1,019` lines)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0:30–44, §5.1 (`:645–671`) | Anchored `B` (`Sync.lua:1316`), `E` (`Wire.lua:193`), `P` (`Store.lua:492`) parsers; `P` extra field negative-cached 3,600 s (`Store.lua:1041`); `R` absorbs tabs (`:507`); `verS` unread; version-skew sync storm | **Verified** | `Sync.lua:1315–1321`, `Wire.lua:193`, `Store.lua:492, 507, 515, 521, 957, 1041`. |
| §1 (`:94–105`) | Forever `1.60.1` transport facts: `10` burst / `1/s` refill, open-world whisper exempt, `SendAddonMessageResult` `3`/`4`/`8`/`11`/`12`, `C_BattleNet.SendGameData` returns `3`/`8`, `BNSendGameData` `4078 B` unverified | **Verified** *(enum & checked items)* / **Overstated/Unproven** *(Trial/Veteran & `1/s`)* | `test/loadsim/client-limits.json:17–71` confirms `YELL=4`, `burst=10`, open-world `WHISPER`; **however**, `:101` writes `**Yes.**` for Trial/Veteran send block while `client-limits.json:63–67` explicitly flags `restrictedAccounts` `verified: false`! |
| §1.1 (`:107–118`) | Treat `3`/`8` as congestion on all channels including `BNET`; add `BNET` msg bucket | **Verified** | `Wire.lua:337, 352, 369` confirms `BNET` lacks a msg bucket and drops numeric `3`/`8` returns. |
| §2.1 (`:123–184`), §6 #6 (`:939`) | `ChatThrottleLib` single arbiter (`800 B/s` across 3 priorities); add read-only CTL politeness hook | **Verified** *(design)* / **Overstated/Unproven** *(in-game coexistence)* | `Wire.lua:33–35` (`140 B/s`, `600 B` burst, `40 B` overhead) aligns with CTL model; CTL raid/city coexistence is unverified in-game (`0-proposal.md:154`). |
| §5.2 M1 (`:680–719`) | Must-ignore trailing fields on `B/S/W/E/P/R/V/D`, keep unknown `bodyWire` intact, no `rejectRemember` on extra fields; ship **before launch** | **Verified** | Directly fixes strict patterns at `Sync.lua:1316`, `Store.lua:492, 515, 521, 1041` with 0 wire bytes. |
| §5.2 M2 (`:720–760`) | Kind ranges carrying storage class + opaque relay (regular, replaceable, tombstone, ephemeral) | **Verified** | Maps cleanly onto `Store.lua:957` (`IngestEnvelope`) and `docs/wave0-api-contract.md` Wave-2 boundary. |
| §5.2 M3 (`:761–794`) | Compact app tag: 1 B static table + escape, or 2–3 B signed hash (50 apps: `1.9%` at 2 B, `0.007%` at 3 B) | **Verified** | Birthday math `1 - exp(-50*49/(2*65536)) = 1.85%`, `1 - exp(-50*49/(2*2^24)) = 0.0073%`; `V`/`D` `+1–3 B` cost accurately noted. |
| §5.2 M4–M5 (`:795–839`) | Feature bits & `verS` in beacon (`2–5 B`, `< 1 B/s`); keep `AzNet1` prefix forever | **Verified** *(except silent-peer edge)* | `Sync.lua:1316` confirms `verS` slot; `density/5:271–272` adopts 16-bit feature word (`wire2.lua:255–263` `W2.FeatOfAudience` must account for both unverified silent Trial/Vet peers and newly logged-in / Trickle-suppressed v1 guildmates at `Sync.lua:1357, 2353`). |
| §5.2 M6–M7 (`:840–896`), §5.3–§5.4 | GREASE on beacons/ephemeral only (never signed stored items); conformance vectors + mixed-version sim; RFC 7606 treat-as-withdraw (never punish relays) | **Verified** | Sound ossification & relay-poisoning defenses; directly addresses `Store.lua:1041` / `Sync.lua` single-version sim gap. |

---

### 4.6 `docs/phase4-research/5-traffic-model.md` (`589` lines; **all new scripts/outputs unarchived**)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0, §1, §2.1–2.2 (`:12–17, 77–79, 94–151`) | `K=1` gate: `35.0 B/s` payload (`44.0/44.2` charged), `0.229 msg/s`, `67%/31%/2%`, `61%` BNET / `33%` WHISPER / `6%` bcast; `44.92 B/s` quick rung | **Verified** *(gate totals)* / **Overstated/Unproven** *(undisclosed 70.7%/27.5% vs 67%/31% estimator switch)* | `profile-quick.json:306` (`44.92`); `viability-859b35f.md:58` (`35.1`, `85` p99); `gate.summary.json:148–164` (`34.91 B/s`, `0.227/s`); `audit_gate.json:40–52` (`61% / 32.4% / 6.6%`). **Undisclosed splice:** Table 2.1 (`:100–110`) time-weighted means give `P+R+V = 24.77 / 35.03 = 70.7%` content, `B+S+W = 9.64 / 35.03 = 27.5%` control (`44.01 B/s` charged), whereas prose `:115–119` switches without disclosure to `mean of client ratios` (`23.45 = 67%`, `11.00 = 31%`, `44.2 B/s` charged). |
| §1 (`:80–82`) | Seeded 20k `engine-abstract.js` runs exhibit `±2%` non-determinism (`37.4 B/s, 342 items` vs `38.0 B/s, 350 items`) | **Contradicted** | `test/sim/lib/{sim,world,engine-abstract,metrics,limits,rng,pool}.js` are 100% deterministic (`sim.test.js:16–24`). Difference must come from unarchived `decomp.js` / CLI flags. |
| §2.3 (`:153–163`) | Top 5% by TX send `78.4 B/s` (`57.5 B/s`, `0.343 msg/s` on BNET) | **Overstated/Unproven** | Unarchived `decomp.js` output (`out/`); plausible vs `gate.summary.json:150` (`p95=70.38`, `p99=84.13`). |
| §2.5 (`:178–191`) | `R5=0.233`, `R6=5` pinned; `R1=0.200→0.217`; `H7<=740`; `R3=200` unreachable (`~105 B/s` cap); BNET unbucketed | **Verified** | `Wire.lua:33–38, 337, 344, 352` (`floor(3+0.19*60)/60 = 0.2333/s`, `WHISPER_TARGETS_PER_MIN=5`, `140 B/s` + `40 B/msg`). |
| §3.1–3.2, §3.4–3.5 (`:193–245, 267–286`) | `W.Esc +3/256`; `E` hdr `83.9/84.3 B`; `V=97.9` (`M[V,V]=205`); `R=160`; `P=239` (7 chunks max); `B=79.7+digits`; `W=14..131`; `C<=10` | **Verified** | Exact match to `Wire.lua:89–98, 181–227, 461–480`, `Store.lua:56, 138–140, 545–578, 1208`, `Sync.lua:568–575, 1028–1040`, `calibration.json:8–22`. |
| §3.3 (`:246–260`) | `"a sparse Bloom rarely escapes"` → `S = 154 B` unicast / `165 B` GUILD | **Contradicted** | `Wire.lua:89–92` (`XOR 0x80`) escapes `0x80` Bloom bytes (`+5.28–5.4 B` in `audit_gate.json:451`, `density/1:46`), making unicast `S = 159.5–160 B` (`gate.summary.json:270`, `calibration.json:9`). |
| §3.3 (`:262–264`) | Bloom FP `1.4%` at 1,500 keys (16 shards, `94/shard`), `6.9%` at `180/shard` | **Verified** | `Store.lua:159–160`; `(1-exp(-3*94/1024))^3 = 1.40%`, `(1-exp(-3*180/1024))^3 = 6.88%`. |
| §0, §4.1 (`:24–31, 297–363`) | `K=0` idle `1.8/1.4 B/s`; `K=2` timely collapse (`79–96% → 31–33%`); `R4` fails `K=4`; `H5` fails `K=5` (`1,800 s`); `C_ctl` flat `11.4–11.7` | **Overstated/Unproven** | Mechanisms (`metrics.js:973–989`, `world.js:289–292, 673–684`) Verified, **but** all `K≠1` & `1,800 s` outputs reside in unarchived `decomp.js`/`out*`. |
| §4.2–4.3, §5 (`:367–455, 487–515`) | `payload = C_ctl + G·Λ`, `Λ_max = 46–78 B/s`; Profiles A–D; `charged ≈ 13.2 + 31.0·f`; `f` #1 lever, beacons #4 (`±0`) | **Verified** *(algebra; `G=0.84` & `bcn2x` unarchived)* | Algebraic identities from Table 2.1 (`13.2 + 31.0·f`) and Profiles A–D exact; `G=0.84`, `p99=2.4*mean`, & beacon sweeps unarchived. |
| §4.4 (`:42–45, 457–479`) | `MAX_ENVS=1500` fills in `72 min` (`3.6 h` effective TTL); `retentionPriority` formula; unmodelled GC | **Verified** | `Store.lua:61, 64, 781–787`; `1500 / 1247 items/h = 72.2 min`; `engine-abstract.js:27, 2103`. |
| §7 + Appendix (`:527–589`) | `decomp.js`, `model.js`, `out*/` outside repo; hook signatures | **Verified** *(hooks match; artifacts missing)* | `_rawSend` (`engine-abstract.js:585`) & `_tx` (`metrics.js:321`) match Appendix; scripts/outputs missing from repo. |

---

### 4.7 `docs/phase4-research/density/0-wire-density-spec.md` (`276` lines)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §1 (`:26–32`), §5.6 | 48% information share (`16.8 / 35.0 B/s`); practical floor `≈ 18.3 B/s`, today `52%`, v3 `85%` (`21.6 B/s`) | **Overstated/Unproven** | Arithmetic matches `density/1` & `density/5:488–508`, but blends synthetic-text/abstract-mix `audit.json`, scraped non-AzNet text (`density/3`), and unarchived `integrated/data/`. |
| §1 (`:35–53`) | Static gate mix `23.1/21.6 B/s` (`-34%/-38%`) payload, `31.3/29.8` (`-29%/-33%`) charged; sim paired `-28.1%/-25.2%/-14.2%` (v2T) & `-32.2%/-28.7%/-15.5%` (v3), `v3+560 B` `≈ -25%` msgs | **Overstated/Unproven** | Matches `integrated/sim/summary.json:45–115` (note `560 B` is 1 seed only!), **but** static mix relies on unarchived `integrated/data/` & `gate`-only ratio on Report 5 mix, and dynamic sim relies on `sim-int-sizes.js` (`0.743 × 0.421 = 0.313`) + oracle `pinAt`/`loginAt` + no GC. |
| §3 (`:93–150`) | One-page v2T/v3 spec (mask `<=248 B`, 3-bit kinds, `e8 = H8(R\|\|pub\|\|canon)`, PPM-lite o2, 16-bit feature word) | **Verified** *(against `wire2.lua`)* | Accurately summarizes `wire2.lua` & `density/5` §2 (note `wire2.lua:255–263` `FeatOfAudience` still leaves silent Trial/Vet receive-only peers and newly logged-in / Trickle-suppressed v1 guildmates at `Sync.lua:1357, 2353` unaddressed). |
| §5 (`:185–200`) | Corrections to lanes (drop author/compress pub/recompute PoW rejected; keyless R-form rejected; 248 B mask; `ts10` at send/arrival; `0x01`/2.63× text; 8-bit buckets; D3 not v1-compat; `86 ms` → `25–45/50–90 ms`) | **Verified** *(86 ms shim bias)* / **Overstated/Unproven** *(game ms)* | All technical corrections verified by `Wire.lua`, `Sync.lua:1495`, `verify/{v_env,v_text,sha_time}`. In-game `25–45 / 50–90 ms` unmeasured in Lua 5.1. |
| §6.1 (`:206–209`) | Untrusted `S` shard `0.0` triggers `MissingForBloom` over `<= 1,500` items (`200–400 ms` freeze) | **Verified** *(mechanism)* / **Overstated/Unproven** *(`200–400 ms`)* | `Sync.lua:904–908, 1463, 1476`; `Store.lua:1688–1690`; `Crypto.lua:727, 752`. Real Lua 5.1 timing unmeasured. |
| §6.2 (`:210–213`) | 16-key `DIGEST_MOD=65521` zero-sum collision stalls sync (`2^20` hashes in `2.3 s`) | **Verified** *(with `2^19` note)* | `Store.lua:218–243`, `Sync.lua:852, 1339, 1468`, `verify/v_digest.js`, `zero_set16.json`. (`v_digest.js:4` runs `16 * 2^15 = 2^19` hashes, not `2^20`.) |
| §6.3–6.4 (`:214–217`) | `maxTs` unread & never lowered (`"A"` saves `4.2 B`); `A.Now()` falls back to `GetTime() + 1.7e9` | **Verified** | `Sync.lua:1315–1321`; `Store.lua:242, 245–259`; `Base.lua:105–111`. |
| §7 (`:224–238`) | Staging: `maxTs="A"` + `MissingForBloom` cap first → Wire wave (`v2T` + `BEACON` + `GCS`) → Text table on real AzNet text → `BIGBN` → `v3` + ledgers | **Contradicted** *(cross-doc conflict with `0-proposal.md` §6)* | Directly conflicts with `0-proposal.md:500–523` (which puts `E2` in Step 1, splits `E4` from `E5`, and bundles `E3` in Step 3). `density/0` §7 is technically sounder on wire sequencing. |
| §9 (`:264–276`) | 8 open Forever `1.60.1` runtime questions | **Verified** | Accurately identifies unverified Forever `1.60.1` dependencies. |

---

### 4.8 `docs/phase4-research/density/1-corpus-entropy.md` (`436` lines) & `prototypes/corpus/` (`22` files)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0, §1.1, §3, §5, §6 | 469,095 frames (`75.3 MB`), `EV=98.22 B`, `ER=157.22`, `EP=234.2`, `B=81.04`, `S=159.52` (`5.37 B` esc; `5.28 B` gate), `W=23.34`, `C=9.98`, `M=9.41` (`99.97%` 2-part), `author=sender` `0.6–1.0%`, `mRepeatPub=0.4%`, `uniDup 20–25%` | **Verified** *(exact match to `audit*.json`)* | `runs/{guild,bnet,gate}.meta.json:20–21` (`84,038 + 140,666 + 244,391 = 469,095` frames, `75,321,565 B`), `audit.json:169–887`, `audit_gate.json:451` (`5.281 B` esc), `escx.js:7`. |
| §1.2–1.3 (`:85–140`) | Representative real-Lua captures; `frames.jsonl`/`fields.jsonl` schema; `sendEnvelopeTo@Sync:1023` = `68.6%` bytes / `59.9%` msgs | **Overstated/Unproven** | **Missing data:** `*.jsonl` (~554 MB) are unarchived, so `causes.js` & `escx.js` cannot be re-verified. **Bias:** `guild`/`bnet` override `adoption=0.5`, `posts=60`; `gate` uses `2,400` players (`12%` of 20k) and had `21,606` `droppedInFlood` (`runs/gate.meta.json:23`); `capture.js` uses stand-in crypto & synthetic 60-word text. |
| §0 (`:21–32`), §4 (`:278–322`) | Weighted information share `16.8 / 35.0 B/s = 48%` std, `13.4 = 38%` state, `19.7 = 56%` realistic text | **Overstated/Unproven** | `weigh.js:4–16` & `cats.js:3–4` multiply pooled 1k–2.4k `audit.json` ratios by Report 5's 20k abstract mix, and `audit.js:310–316` hardcodes `0.55` synthetic Huffman (`results.json:238` is `0.615` o0 / `0.398` o2 M). |

---

### 4.9 `docs/phase4-research/density/2-envelope-header.md` (`542` lines) & `prototypes/envelope/` (`14` files)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0 (`:19–21, 35–40`), §8.3, §10 | `data/<run>.result.json` & `v3test.json`: 395k envs, 3.41M decodes, 0 errors; `W=5.3s` `-16.7 to -18.5%` (v2T) / `-21.7 to -23.7%` (v3); `PoW-in-ts` `57–61%` | **Overstated/Unproven** | **All `envelope/data/` files are unarchived.** Moreover, `corpus.lua:218–220` (`W=5.3s`) packs future items in stream `[t, t+5.3]` ignoring queue/token limits (optimistic upper bound). |
| §0 (`:17, 25–27`), §5.3 (`:300–350`) | Keyless v3 `(R, s)` (`40 B`, `e = H8(R \|\| canon)`) recovers `Y` safely at `+5%` CPU | **Hallucinated/Invalid** *(cryptographically broken)* | `crypto3.lua:122, 145` hashes without `pub`; `verify/v_env.lua:15–32` & `density/5:525` prove **cross-key malleability** (`s'=s-e*5`, `Y'=Y*g^5`) and random-`(R,s)` recovery. Rejected in `density/5`. |
| §2.1 (`:86–123`) | Mask frame `k \|\| (raw XOR k)` stays `<= 250 B` | **Contradicted** | `env2.lua:607` (`maxRaw = 249`) emits `2 + 249 = 251 B` when all 128 high bytes `0x80..0xFF` occur (`verify/v_env.lua:4–9`; fixed to `248 B` in `density/5:523`). |
| §5.4 | `E2.Canon` concatenates `nonce` and `ext` unambiguously | **Contradicted** | `env2.lua:796–797` lacks a presence byte / length prefix: `verify/v_env.lua:33–35` proves `Canon(nonce=7) == Canon(ext="N\0\0\0\7")`. Fixed in `density/5:525`. |
| §3.3 (`:165–205`) | `ts10` (`167 s` back / `196 s` forward slack) is safe at `±150 s` skew | **Overstated/Unproven** | `Base.lua:33` allows `MAX_SKEW_SECONDS=300 s`, plus `Wire.lua:40` (`LOW_TTL=90 s`) & `InLockdown()` delays (`Wire.lua:554`) & `A.Now()` `1.7e9` fallback (`Base.lua:105–111`); `corpus.lua:243` omitted enqueue-to-send / `deferredIn` drift (`density/5:524`). |
| §4.2, §6, §8.2, §10 | 5-bit names (`-2 B` sim / `-6.3 B` real), PoW-in-`ts` `1-(63/64)^61=61.7%`, `cap.js` votes/msg (`2→3→4`, `6` same-author, `21/31` ledger), `lint51.js` | **Verified** *(math & `env2.lua`/`cap.js`)* | `env2.lua:160–209`, `crypto3.lua:158–162`, `v3test.lua:37–48`, `cap.js:7–26`, `lint51.js:4–10`. *(Note dropping R-form in `density/5` cuts distinct v3 votes/msg back to `3`, `71.4*4 > 249`.)* |

---

### 4.10 `docs/phase4-research/density/3-text-coding.md` (`496` lines) & `prototypes/text/` (`27` files)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0 (`:16–21`), §2 (`:113–141`) | `PackText = 93.2%`, Huffman o0 = `61.5%`, PPM-lite o2 M = `39.8%` (`38.3 KiB` / `52.5 KB` Lua), over PackText = `39.3%` (`44.3 KiB` / `60.8 KB` Lua), o3 M = `35.6%` | **Verified** | `results.json:164, 238, 978, 1348, 1126`; `AzTextModel_*.lua` (`39195/45378/88015 B` bin; `52493/60750/117653 B` files). *(Unit mix: KiB bin vs KB Lua; skips `§7`–`§8` numbering.)* |
| §1.1 (`:51–79`) | `"3.4 MB real WoW text corpus"` (`2.63 MB` train, `756 KB` test) represents AzNet posts | **Overstated/Unproven** | `fetch_{forums,reddit,chat2}.js` & `build_corpus.js`: Blizzard forums (only 3 Forever cats), Reddit, & unarchived GitHub Prat (`prat_list.tsv` & `corpus.json` missing); **0 real AzNet posts**; OOD chat drops to `61.4%` (`robust.json:119`). |
| §0 (`:24–25`), §3 (`:222–233`) | `4,713` units round-trip byte-identical JS↔Lua (`0.45 / 0.62 ms`, `0.67 MB` RAM) | **Overstated/Unproven** | `AzText.lua` (pure Lua 5.1 doubles) & `lua_test.js:10–86` (`823+2102+1788=4,713`) verified, **but** `lua_test.js` logs only to stdout (unarchived) and ran in wasmoon Lua 5.4 (`AzText.lua:214` uses 200-arg `unpack`, unverified on Forever 5.1). |
| §0 (`:34–38`), §4.2 (`:272–280`) | Multi-locale o2 M (`44.7 KB` / `43.7 KiB`) gets `33.9%` RU, `39.8%` EN; fallback caps at `PackText + 1 B` | **Verified** *(with `robust.js` quirk)* | `robust.json:338–395` confirms `33.9%` RU / `39.8%` EN. Note `robust.js:25` uses `+ 0` instead of `+ 1` for fallback (`wire.js:35` & `wire2.lua:373` correctly enforce `+ 1`). |
| §0 (`:26–32`), §5 (`:354–396`) | Sim length model: `P -35.5%` charged (`-30.2%` msgs), `R -16.2%`, `-4.4 B/s` per client | **Overstated/Unproven** | Matches `wire.json:398–410, 466–470`, **but** `wire.js:15, 22` ran raw-domain `o2m` (not `o2m_pack`) and `wire.js:82` scaled `-35.5%` (against `0.932` `PackText`) onto Report 5's `9.59 B/s` (which used `calibration.json` `P_ratio=0.743`!). |
| §4.4 (`:322`), §6.1 (`:417–418`) | 1 B codec marker (`0x01`/`0x02..0x0F`) and radix-254 for v1 | **Contradicted** *(superseded)* | `density/5:66` & `wire2.lua:400–401` replace the 1 B marker with `1-bit Tx + 4-bit table id` in the envelope header and keep radix-255 under mask framing. |

---

### 4.11 `docs/phase4-research/density/4-control-framing.md` (`499` lines) & `prototypes/control/` (`82` files)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0 (`:29`), §3.1 (`:202–218`) | Bloom `S` CPU is `86 ms` build / `0.48 ms/item` query vs GCS `0.5 ms` / `1.75 µs` (`~170×`) | **Overstated/Unproven** *(ratio & bottleneck Verified; `86 ms` inflated)* | `bench_s.json:1` matches `86 / 0.478 / 0.5 / 1.75`; `Crypto.lua:726–755` & `Store.lua:1690, 1801` verify bottleneck, **but** `control/run.js:11–24` `BIT_SHIM` wraps every bit op in Lua `math.floor`/`&`/`%` (`verify/sha_time.js`; revised to `25–45 ms` in `density/0:198`). |
| §0 (`:30`), §2.3 (`:118–120`) | Binary `b` beacon (`80.9 → 39.0 B`, `-52%`) uses **4-bit bucket counts** (`% 16`) | **Contradicted** | `proto.lua:306` & `corpus_ctl.js:19` break `Sync.lua:1487–1499` (`pCnt = (pCnt + pb.b.cnts[b]) % 256 == remShardCnt` at `Store.lua:1762`). Reverted to 8-bit in `density/5:64, 527`. |
| §0 (`:42–43`), §6.2 (`:407–428`) | Dynamic `all-v2` sim: `-13.8%` payload, `-12.0%` charged, `-5.5%` msgs, `-41.2%` control (`92.2%` conv); `+bnet560` `-21.4%` msgs | **Overstated/Unproven** *(JSON math Verified; oracle + 4-bit bias)* | `g3_summary.json` & `g3/*.json` match every digit (`q_base.json:25`=`44.92`), **but** `simrun.js:80` uses broken 4-bit `B` sizes (`56/32/11`), `simrun.js:49–55` uses a **god's-eye `pinAt`/`loginAt` oracle** on broadcasts, and `bnet560` rests on unverified Forever limits & `600 B` stall risk (`mkengine.js:71–72` also leaves serve cap at `250`). |
| §2.4 (`:128–131`), §2.5 (`:134–144`) | 16-bit digest collision (`2^13`); 16-bit sketch sums fail `12%` of 2-item peels at 1,500 items | **Verified** *(`2^19–2^20` for digest)* | `bench_misc.json:1` (`0.12067`), `Store.lua:1971–1981`; `verify/v_digest.js` runs `16 * 2^15 = 2^19` hashes (`zero_set.json`), higher than `2^13` stated in `density/4:130`. |
| §0 (`:29, 31, 33`), §3.2, §5.3 (`:354–357`) | GCS `P=6` `-33%` (`159.4 → 106.4 B`); `maxTs="A"` saves `4.2 B` v1-compat; chunk tail in `M` **not** v1-compat (`Wire.lua:618`) | **Verified** | `corpus_ctl.json:21–24` (`159.44 → 106.38 B`), `bench_s.json`, `Sync.lua:1316`, `Wire.lua:617–665`. *(Fuse/ribbon/quotient/PinSketch are literature-cited, not in `proto.lua`.)* |
| §4, §5.3, §5.6 (`:309–383`) | Rice ID lists; `tailm` `-1.4%` msgs (`73%` queued vs `6.0%` same-tick); `ride.js` `-3.7%` at `±5 s` | **Verified** *(minor 1 B / `B_V2=39` caveats)* | `bench_misc.json:1` (`585/4299 B` vs `584/4300 B`), `g3_summary.json:288`, `corpus_ctl.json:66–67`, `ride.json:24, 31` (`ride.js:10` hardcodes 4-bit `B_V2=39`). |

---

### 4.12 `docs/phase4-research/density/5-integrated-v2.md` (`582` lines), `integrated/` (`34` files) & `verify/` (`13` files)

| Ref | Material Claim | Verdict | Exact Repo Evidence & Rationale |
|---|---|---|---|
| §0 (`:21–29`), §3.3, §4, §5.1–5.3, §5.5 | Corpus RT (`3,018,005` frames, `0` err, `6,311,014` GCS hits, `72,721` Bloom match), Fuzz (`330,000` frames, `1.91 ms`, `0` sig accepts), static gate (`-34%/-38%` payload, `-29%/-33%` charged) & waterfall (`-39.9%/-34.3%`) | **Overstated/Unproven** | Logic verified in `prep2.js`, `corpus2.lua`, `fuzz.lua`, `summarize.js`, `wire2.lua`, **but** `prototypes/integrated/data/` (`*.int.json`, `fuzz_s*.json`, `tables.md`, `proj.json`) is **completely unarchived**; `summarize.js:41–71` mixes 3-run pool (waterfall) vs `gate`-only ratios (headline). |
| §0 (`:38–39`), §5.4 (`:452–459`) | Sim 3-seed paired: v2T `-28.1%/-25.2%/-14.2%`, v3 `-32.2%/-28.7%/-15.5%`, `bnet560` `-25%` msgs | **Overstated/Unproven** | `integrated/sim/summary.json:45–115` matches every digit (`bnet560` seed 1 only!), **but** `sim-int-sizes.js:11–16, 36` compounds `0.743 × 0.421 = 0.313` (vs `0.392`), uses `0.4485` frac nonce, omits `I=1/2/3`, uses `18 B` `S` hdr (19 B at `body>=128`), keeps `pinAt`/`loginAt` oracle, and omits GC (`engine-abstract.js:27`). |
| §6 (`:519–530`) | All 7 verifier fixes folded cleanly into `wire2.lua` | **Verified** *(with 4 minor prototype gaps)* | `wire2.lua:57, 68, 367–373, 423–425, 618, 657–672, 826–846, 1063` & `crypto3.lua:128–136`. Gaps: `Wire.lua:556` uses `MonoTime()`, `W2.TEXT_CAP` `{400,1400}` > `1400`, `EXT` persists across non-E items, `Feed` lacks 45s TTL. |
| §2.6, §6 #3 (`verify/v_env.lua`) | Keyless R-form cross-key malleable & `Canon` ambiguous; fixed by key-prefixed `pub \|\| e8 \|\| s16` (`48 B`) + `presence` byte | **Verified** | `verify/v_env.lua:15–35`; `wire2.lua:423–425, 1063–1065`; `fuzz.lua:64–77`. |
| §2.5, §6 #4 (`verify/v_text*.lua`) | `0x01` in signed `bodyWire` fails `AzText.Encode` → literal fallback; worst expansion `2.63×` | **Verified** *(`0x01`)* / **Unproven** *(`2.63×` stdout)* | `Store.lua:498–500, 967` & `AzText.lua:117` confirm `0x01`; `wire2.lua:367–373, 558–559` implement fallback & caps; `v_text.lua` has no archived stdout log for `2.63×` (`robust.json:406` = `2.008×`). |
| `verify/{v_digest*,zero_set*}` | 16-key Wagner tree breaks `Store.Digest` mod `65521` | **Verified** | `v_digest.js`, `v_digest_check.js`, `zero_set.json`, `zero_set16.json`, `Store.lua:218–243`, `Sync.lua:1339, 1468`. |
| `verify/v_gcs.{js,lua}` | GCS `P=6` (`1..1500` items), `n<=255`, flags `Mix*F > 2^53` at `P=15, n=255` | **Verified** | `v_gcs.lua:1–46`, `proto.lua:115, 145`, `corpus2.lua:46–51`, `wire2.lua:657–672`. |

---

## 5. Forever `1.60.1` Platform Assumptions Matrix

Derived from `test/loadsim/client-limits.json:6–71`, `docs/phase3-status.md:104–107`, `Wire.lua:7–9, 364–372`, `Base.lua:105–111`, `4-prior-art-extensibility.md` §1, and `density/0-wire-density-spec.md` §9:

| Platform Property | Status on Forever `1.60.1` | Evidence in Repo | Research Claims Depending On It |
|---|---|---|---|
| `YELL` disabled (`result = 4`) | **Owner-Verified (`true`)** | `client-limits.json:20–26` | Already removed from AzNet (`Base.lua:216`). |
| `GUILD` burst `10` → `result = 3` | **Owner-Verified (`true`)** | `client-limits.json:34–49` | Safe margin check for `0.19 msg/s`, `3` burst (`Wire.lua:36–37`). |
| Open-world `WHISPER` exempt (`15× result = 0`) | **Owner-Verified (`true`)** | `client-limits.json:37–49` | Bridge whisper tolerance (`Wire.lua:338–347`). |
| `C_ChatInfo.InChatMessagingLockdown()` exists (`false` open world) | **Owner-Verified (`true`)** | `client-limits.json:6, 57–61` | Combat deferral (`Wire.lua:554`, `Sync.lua:2385`). |
| Prefix refill `1 msg/s` & instance whisper exemption lift | **Unverified (`false`)** | `client-limits.json:36, 40, 46–47` | `1-multiapp` & `4-prior-art` §1.1 throttle margin claims. |
| `SAY = 4` & `maxFrameBytes = 255` (`WHISPER`/`GUILD`/`PARTY`/`RAID`) | **Unverified (`false`)** | `client-limits.json:27–32, 68–71` | `2-wire` §1, `density/2` & `density/5` 250 B framing. |
| **Trial / Veteran receive-only send block** (`result = 9`) | **Unverified (`false`)** | `client-limits.json:63–67` | **`4:101` overstates `**Yes.**`**; breaks `density/5` `FeatOfAudience` (`271–272`, `wire2.lua:255–263`) alongside newly logged-in / Trickle-suppressed v1 guildmates (`Sync.lua:1357, 2353`). |
| **`C_BattleNet.SendGameData` / `BNSendGameData` `4,078 B` cap & throttles (`3`/`8`)** | **Unverified (`false`)** | `client-limits.json` omits BNET; `Wire.lua:30, 364–372` | `2-wire` D4, `density/4` `bnet560` (`-21%` msgs), `Wire.lua:369` bug! |
| **High bytes (`0x80–0xFF`), `\|`, `\t`, invalid UTF-8 on `SendAddonMessage` & `BNSendGameData`** | **Unverified** | `Wire.lua:7–9` comment only (`density/5:535–539`) | Entire `wire2.lua` mask framing & radix-255 `AzText` output. |
| **Lua 5.1 C-`bit` library speed** (`SHA-256`, `Crypto.Verify`, `AzText.Decode` < `2 ms`, `GC`) | **Unverified** | All runs used `wasmoon` (Lua 5.4 Wasm) or `fengari` | `3:108` (`0.05–0.15 ms`), `density/0:198` (`25–45 ms`), `density/5:543–545`. |
| **`string.char(unpack(t, i, i+199))`** on WoW Lua 5.1 | **Unverified** | `AzText.lua:214`, `density/5:549` | `AzText` decoder chunk assembly. |
| **`GetServerTime()` cross-client skew & lockdown duration** | **Unverified** | `Base.lua:105–111`, `density/5:541–542` | `M8` UTC day buckets (`1:513`), `ts10` (`167 s` slack < `MAX_SKEW=300 s`). |
| **`ChatThrottleLib` (`800 B/s`) coexistence & `C_FriendList`/BNET fields** | **Unverified** | `phase3-status.md:104–107`, `0-proposal.md:154` | `4:123–184` CTL hook & `0-proposal.md` raid/city budgets. |

---

## 6. Prioritized Picture of What Next Work Should Be

### A. Validated Gains, Issues & Improvements to Keep

1. **Immediate Pre-Launch Correctness & CPU Fixes (Zero Wire/Digest Break):**
   - **`C1` Must-Ignore Parsing (`Sync.lua:1316`, `Store.lua:492, 507, 515, 521, 1041`):** Accept trailing fields cleanly; stop 3,600 s negative-caching of extended items. Mandatory before any client ships.
   - **Fix `Wire.lua:369` BNET Throttle Bug + Add BNET Msg Bucket (`Wire.lua:337, 352, 364–372`):** Handle numeric `Enum.SendAddonMessageResult` (`3`/`8`) from `C_BattleNet.SendGameData` and add a conservative BNET message bucket.
   - **Fix Stale Vote Queue & Relay Cancel (`Wire.lua:242, 257`, `Sync.lua:1622`):** Replace queued `V` payloads in-place on higher `ts`; compare `ts` before cancelling `pendingGuildRelay` or `CancelEcho`.
   - **Deterministic Same-Second Vote Tiebreak (`Store.lua:998–1006`):** Break `ts == existing.ts` ties deterministically (e.g., higher `val` or `sig`) **without** altering `itemKey` in Step 1.
   - **Throttle `MissingForBloom` Shard `0.0` (`Sync.lua:904–908, 1444–1501`, `Store.lua:1679–1764`):** Truncating `Store.MissingForBloom` mid-scan breaks `commonDigest`/`remShardSum` (`Store.lua:1744–1762`), so Step 1 hardening should add a **per-sender `S\tQ` cooldown** in `Sync.lua:1444–1476` (or run the full shard scan via an async coroutine across frames) rather than partial-shard answers (and switch to keyed `Mix` over `idx.hk` in Step 3).
   - **Fix `GarbageCollect()` `RebuildIndex()` Cliff (`Store.lua:802–803, 944, 1167`):** Use `indexRemove()` + 95% hysteresis (`1,425`) while preserving Wave-0 `TRUST_DIRECT` retention priority (`docs/wave0-api-contract.md:431`).
   - **Cheap Hardening:** Non-breaking `A.Vote` outbound coalescing/debounce (`Sync.lua:2156`; `docs/wave0-api-contract.md:284–288, 440–463` defines no rate-limit error return on `AzNet.Vote`, so hard-rejecting would require a Wave-0 amendment); `maxTs = "A"` in `B` (`-4.2 B/beacon`, v1-compatible); guard `Sync.lua:1326–1336` `TouchPeer` (`Sync.lua:520`) against untrusted wire `kid` when `Store.PinDirectKey` (`Store.lua:343`, which already verifies `Crypto.KeyId(pub) == kid`) rejects it, while keeping `kidF` in `MakeBeacon` (`Sync.lua:573`) until Step 3 so v1 receivers (`Sync.lua:1319`) do not drop beacons; per-sender `deferredIn` fairness while **keeping `deferredIn.at = A.MonoTime()`** (`Wire.lua:556`, required by `Sync.lua:174–178` `pruneServingPeers` `mNow - lastIn >= 25.0`, deferring a separate `wallAt = A.Now()` field to Step 3 for `ts10`) + `0–8 s` lockdown-exit jitter (`Sync.lua:2385`).
2. **Validated Architectural & Wire-Density Gains (For Coordinated Wire Wave):**
   - **Scope Classes (`guild`/`group`/`friends`/`realm`) + Ephemeral (`E0`) Class + Bounded Relay-All (`D3`):** The only true scaling lever (`charged ≈ 13.2 + 31·f`, `M4`/`B1`/`M12`).
   - **Hierarchical Budget-Seconds DRR Scheduler (`M1`–`M3`) & Generic Kind-Range Opaque Relay (`M2`):** Step 1 can perform per-peer + best-effort `envApp` DRR (`"__unscoped__"` fallback for unattached `V` / applied `D`, adding optional metadata to `Wire.Enqueue` at `Wire.lua:237`); full app-level DRR lands in Step 3 once `V`/`D` carry `app` (`Store.lua:514–524, 772–779`). Prevents noisy/buggy apps from starving control or niche apps.
   - **Integrated v2T Wire + Control Plane (`wire2.lua`):** Mask frame (`<= 248 B` escape cap), self-delimiting bundle, `CHUNK+` tails, binary `BEACON` (`8`-bit bucket counts + 16-bit feature word), and `GCS` (`P=6..15`, `n<=255`, keyed `Mix` over `idx.hk`, `-33%` `S` bytes + `~170×` lower CPU).

### B. Rejected / Contradicted / Broken Proposals NOT to Pursue

1. **DO NOT put `E2` (chunk-in-`M` + drop `kid`), `val` in `V`'s `itemKey`, or trust-stripping `A5` in "no wire break" Step 1** (`0-proposal.md:502–504` contradicts `Wire.lua:617–665`, `Sync.lua:1316–1319`, `Store.lua:145`, and `docs/wave0-api-contract.md:431`).
2. **DO NOT use keyless `(R, s)` v3 signatures** (`2-wire-encoding.md` E7, `density/2` §5.3) — cross-key malleable (`verify/v_env.lua:15–32`). Keep `pub` (`48 B` key-prefixed) if v3 is ever adopted.
3. **DO NOT use 4-bit beacon bucket counts** (`density/4` §2.3) — breaks `Sync.lua:1495` `% 256` check.
4. **DO NOT chase `author=sender` elision / intra-`M` back-references or static Huffman (`52–57%`)** (`2-wire-encoding.md` §3–§4) — `<1%` applicability and superseded by `PPM-lite o2`.
5. **DO NOT use installer-only replication (`D2`), per-app prefixes, relay-aggregated votes, MST/Prolly trees, or GREASE in signed stored items** (`1-multiapp` M12, `3-reconciliation` §3.3/§4.3, `4-prior-art` M6).
6. **DO NOT ship `M6` 8-entry `(nil, "busy")` queue cap as an "additive" Wave-0 change** (`1-multiapp:440, 452` breaks burst callers in `test/aznet.test.js`), nor ship **`M8` UTC day-buckets** without solving midnight-UTC skew, UI post vanishing, cross-day `V` migration, and `Base.lua:109` `1.7e9` fallback.

### C. Unproven / Unarchived Claims & Probes Required Before Committing

1. **Reproduce & Archive Missing Quantitative Baselines:** Re-run and commit `K`-sweep / `1,800 s` `test/sim/run.js` baselines (verifying `0.346 items/s` realized capacity), fix `sim-int-sizes.js` (`P_ratio=0.932` instead of `0.743`, remove `pinAt`/`loginAt` oracle, model `MAX_ENVS=1500` GC in `engine-abstract.js`), and archive `integrated/data/` & `verify/` outputs if relied upon for gate sizing.
2. **Collect Real In-Game AzNet Text & Names:** Wait to freeze any `AzTextModel` table until real in-game AzNet posts exist (`density/3` used Discourse/Reddit/Prat).
3. **Execute the Forever `1.60.1` In-Game Probes (`density/0` §9, `client-limits.json`):** High-byte / `\t` / `|` / invalid-UTF-8 pass-through on `SendAddonMessage` and `BNSendGameData`; `BNSendGameData` max frame size (`250` vs `560` vs `4,078 B`) and throttles; Trial/Veteran send block & `FeatOfAudience` fallback (covering both silent Trial/Vets and newly logged-in / Trickle-suppressed v1 guildmates at `Sync.lua:1357, 2353`); Lua 5.1 C-`bit` timings (`SHA-256`, `Verify`, `AzText.Decode` vs `2 ms` budget); `unpack` 200-arg safety; `1/s` refill & CTL coexistence.

### D. Reconciled Staged Roadmap

| Step | Scope & Goal | Concrete Deliverables | Gate / Exit Criteria |
|---|---|---|---|
| **Step 0: Harness & Reproducibility** | Make the test/sim harness see multi-app & full-store failures | Model `MAX_ENVS=1500` GC/TTL in `engine-abstract.js`; fix `P_ratio` & remove `pinAt` oracle in sim extensions; add per-adopter-rate ladder, timely-delivery `q90` gate, mixed-version (`M6`) & `multiapp-*` scenarios; archive `K`-sweep & density verification logs. | Reproducible `K`-sweep & `multiapp-*` runs committed; `npm run gate:quick` green. |
| **Step 1: Pre-Launch Zero-Wire-Break Fixes** | Ship all safety, correctness & CPU fixes before any client ships | `C1` must-ignore parsers (`B/S/W/E/P/R/V/D`, no 3,600 s negative-cache on extra fields); fix `Wire.lua:369` BNET throttle handling + add BNET msg bucket; fix `Wire.lua:242` stale vote & `Sync.lua:1622` `ts` check; deterministic same-second `V` tiebreak (keeping `itemKey`); per-sender `S\tQ` cooldown at `Sync.lua:1444–1476` (or async coroutine keeping full `commonDigest`/`remShardSum` at `Store.lua:1744–1762`); `Store.GarbageCollect()` `indexRemove` + 95% hysteresis (keeping `TRUST_DIRECT` priority); non-breaking `A.Vote` coalescing/debounce (`docs/wave0-api-contract.md` defines no rate-limit error on `Vote`); `maxTs="A"` in `B`; guard `Sync.lua:1326–1336` `TouchPeer` against untrusted `kid` (keeping `kidF` in `MakeBeacon` until Step 3); keep `deferredIn.at = A.MonoTime()` for `Sync.lua:178` + `0–8 s` lockdown jitter; per-peer + best-effort `envApp` `M1`–`M3` DRR (`"__unscoped__"` fallback until Step 3) & `M10` shield (`2,500 B / 10 s`). | `119+` unit/SDK tests + `18+` sim tests + mixed-version conformance test green; zero wire break with v1. |
| **Step 2: Forever `1.60.1` In-Game Field Probes** | Replace unverified retail/Wasm assumptions with live `1.60.1` measurements | Probe `SendAddonMessage` & `BNSendGameData` byte safety (`0x01–0xFF`, `\|`, `\t`), `BNET` max frame & throttle codes, Trial/Veteran behavior, Lua 5.1 C-`bit` `SHA256`/`Verify`/`AzText` ms, `unpack(t, i, i+199)`, `GetServerTime()` skew, and CTL coexistence. | `test/loadsim/client-limits.json` `verified: true` on Forever `1.60.1` profile. |
| **Step 3: Coordinated Wire-v2 + App-Scoping Wave** | Single coordinated wire bump (after Step 2 validates bytes & CPU) | Mask frame (`<= 248 B` escape) + self-delimiting item bundle (`wire2.lua` with `TEXT_CAP <= 1400`, `EXT` clearing, `45 s` `Feed` TTL) + separate `wallAt = A.Now()` field in `deferredIn` (keeping `at = A.MonoTime()`) + `v2T` envelopes (carry `app` on `V`/`D` enabling full app-level `M1–M3` DRR, scope/class `B1`/`C2`, compact app tag `C4`) + binary `BEACON` (8-bit counts, 16-bit feature word, negotiation safe for silent Trial/Vet & newly logged-in / Trickle-suppressed v1 guildmates at `Sync.lua:1357, 2353`) + `GCS` (`P=6..15`, keyed `Mix` over `idx.hk`) + `D1` `(scope, app)` digest partitions + `Store.Digest` non-linear/keyed fix + Wave-1/2 SDK budget/GC contract updates. | Dual-stack v1/v2 conformance + `multiapp-*` gate pass; zero digest divergence. |
| **Step 4: Post-Wave Extensions (Feature-Gated)** | Ship heavy/optional wins after real traffic & telemetry | `BIGBN` (`~560 B` BNET frames, if Step 2 passes & `BURST_BYTES` adjusted); `AzText` PPM-lite o2 model trained on real in-game AzNet posts; `v3` key-prefixed 48 B signatures + `B3` hybrid vote ledgers + `D2` time×app range tree / floor watermarks (`D3` IBLT only if needed). | Real-corpus compression & live `M4` version-mix telemetry confirm safe rollout. |
