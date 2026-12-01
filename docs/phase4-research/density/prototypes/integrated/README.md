# Integrated v2T / v3 Prototypes (`docs/phase4-research/density/prototypes/integrated`)

## Reproducible Offline Scripts

All commands below assume working directory `f:\code\AzNet` (repo root):

- **Lua 5.1 static lint**:
  ```powershell
  node docs\phase4-research\density\prototypes\integrated\lint51.js docs\phase4-research\density\prototypes\integrated\wire2.lua docs\phase4-research\density\prototypes\integrated\corpus2.lua docs\phase4-research\density\prototypes\integrated\fuzz.lua docs\phase4-research\density\prototypes\integrated\smoke.lua docs\phase4-research\density\prototypes\integrated\dbg.lua
  ```
- **Smoke & Lua unit checks** (`logs/smoke.log`, `logs/runlua_smoke.log`, `logs/runlua_dbg.log`):
  ```powershell
  node docs\phase4-research\density\prototypes\integrated\smoke.js
  node docs\phase4-research\density\prototypes\integrated\runlua.js docs\phase4-research\density\prototypes\integrated\smoke.lua
  node docs\phase4-research\density\prototypes\integrated\runlua.js docs\phase4-research\density\prototypes\integrated\dbg.lua
  ```
- **Fuzz harness** (`data/fuzz_s11.json`, `data/fuzz_s12.json`, `logs/fuzz_s{11,12}.log`):
  ```powershell
  node docs\phase4-research\density\prototypes\integrated\fuzz.js 165000 3000 11 _s11
  node docs\phase4-research\density\prototypes\integrated\fuzz.js 165000 3000 12 _s12
  ```
- **Integrated simulation regeneration & comparison** (`sim/g/`, `sim/summary.json`, `sim/logs/cmp.log`):
  *(Requires `control/sim/engine-v2.js`, `control/sim/simrun.js`, and `control/sim/g3/` to be generated first.)*
  ```powershell
  node docs\phase4-research\density\prototypes\integrated\sim\mkint.js
  node docs\phase4-research\density\prototypes\integrated\sim\rungate.js
  node docs\phase4-research\density\prototypes\integrated\sim\cmp.js
  ```
  `sim/rungate.js` is the pure-Node equivalent of `sim/rungate.sh` for Windows environments and also runs `base-real_s1` (`P_ratio=0.932`, `R_ratio=0.932`) alongside `base_s1` (`calibration.json` `0.743`/`0.692`) for apples-to-apples real-text comparisons.

## Scripts Requiring Unarchived External Corpus Data

The following scripts require unarchived external files (`corpus/runs/*.{frames,fields}.jsonl` and `text/corpus.json`) that are not committed to the repository:

| Script | Missing External Input | Override Env Var | Downstream Effect |
|---|---|---|---|
| `prep2.js` | `../corpus/runs/{guild,bnet,gate}.{frames,fields}.jsonl` | — | Cannot generate `data/<run>.payloads.txt`, `.keys.txt`, `.prep.json`. |
| `count.js` | `../corpus/runs/<run>.fields.jsonl` | `AZNET_CORPUS_RUNS` | Exits in preflight check when `.fields.jsonl` is absent. |
| `realpool.js` | `../text/corpus.json` | `AZNET_TEXT_CORPUS` | Exits in preflight check; cannot generate `data/realpool.txt`. |
| `run2.js` + `corpus2.lua` | `data/<run>.payloads.txt`, `data/<run>.keys.txt`, `data/realpool.txt` | — | Cannot generate `data/<run>.int.json` or `.wf.int.json`. |
| `summarize.js` | `data/{guild,bnet,gate}.int.json` | — | Cannot generate `data/tables.md` or `data/proj.json`. |
