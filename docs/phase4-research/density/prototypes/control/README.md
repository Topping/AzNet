# Control-Lane Prototypes (`docs/phase4-research/density/prototypes/control`)

## Reproducible Offline Scripts

All commands below assume working directory `f:\code\AzNet` (repo root):

- **Lua benchmarks** (`logs/bench_s.log`, `logs/bench_misc.log`):
  ```powershell
  node docs\phase4-research\density\prototypes\control\run.js docs\phase4-research\density\prototypes\control\bench_s.lua --crypto
  node docs\phase4-research\density\prototypes\control\run.js docs\phase4-research\density\prototypes\control\bench_misc.lua --crypto
  ```
- **Abstract engine regeneration & 36-job gate simulation** (`sim/g3/`, `sim/g3_summary.json`, `sim/logs/cmp3.log`):
  ```powershell
  node docs\phase4-research\density\prototypes\control\sim\mkengine.js
  node docs\phase4-research\density\prototypes\control\sim\rungate2.js
  node docs\phase4-research\density\prototypes\control\sim\cmp3.js
  ```
  `sim/rungate2.js` is the pure-Node equivalent of `sim/rungate2.sh` for Windows environments.

## Scripts Requiring Unarchived External Corpus Data

The following scripts read ~554 MB external frame/field captures that are not archived in git (`corpus/runs/*.frames.jsonl` and `corpus/runs/*.fields.jsonl`; only `corpus/runs/*.{meta,summary}.json` and the generated `corpus_ctl.json` / `ride.json` outputs are committed):

| Script | Required External Input | Override Env Var | Archived Output |
|---|---|---|---|
| `corpus_ctl.js` | `../corpus/runs/{gate,guild,bnet}.{frames,fields}.jsonl` | `AZNET_CORPUS_RUNS` | `corpus_ctl.json` |
| `ride.js` | `../corpus/runs/{gate,guild,bnet}.fields.jsonl` | `AZNET_CORPUS_RUNS` | `ride.json` |

If those `.jsonl` captures are missing, both scripts fail fast in a preflight check with an explicit diagnostic message while leaving `corpus_ctl.json` and `ride.json` intact.
