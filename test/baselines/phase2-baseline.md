# Phase 2 reference baseline

Measured with `node test/run-sims.js --profile full --check test/budgets/targets.json` on the code of this commit:
tiers 20 / 80 / 200 / 500 x seeds 42, 1, 2, 3, 4, 5, 6, 7, 8, 9 (240 simulated seconds each) plus all micro-scenarios on
the first 3 seeds. Settings: runtime wasmoon (Lua 5.4), one RNG stream per client, host-native crypto stub,
client-limits profile `forever` (YELL/SAY addon messages are refused - no proximity transport).
Machine: AMD Ryzen 9 7900 12-Core Processor             , 24 logical cores, v26.13.0.
Wall time 1130.5 s; system CPU mean 83% / peak 100%; children used 17092.9 CPU-s (15.12 cores average).

All later protocol changes are compared against these numbers. Raw data: `phase2-baseline.json`.
Values are mean [min..max] across seeds. See `../README.md` for what each metric means.

Unverified client-limit values the run depends on:
- `validChatTypes = {"value":["GUILD","OFFICER","PARTY","RAID","INSTANCE_CHAT","WHISPER"]}`
- `say = {"delivers":false,"result":4,"throttle":null}`
- `prefixThrottle = {"perSec":1,"exemptionLiftedInInstances":true}`
- `offlineWhisper = {"result":12,"systemMessage":true}`
- `lockdown = {"applies":true,"result":11}`
- `restrictedAccounts = {"result":9}`
- `maxFrameBytes = {"value":255}`

### Headline (legacy fields)

| tier | seeds | posts % | avg TX B/s | peak TX B/s | peak RX B/s | deliv/s | TX pkts | wall s |
|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 98.5 [96.3..100.0] | 33.1 [27.8..37.0] | 1,376 [1,301..1,458] | 2,630 [1,794..4,160] | 7.6 [6.1..8.6] | 1,179 [966..1,320] | 0.7 [0.6..0.7] |
| 80 | 10 | 100.0 [99.9..100.0] | 124.9 [112.9..144.3] | 1,466 [1,430..1,485] | 5,146 [4,163..6,742] | 122.7 [107.9..144.6] | 18,495 [16,612..21,076] | 6.7 [6.0..7.4] |
| 200 | 10 | 94.7 [89.4..97.5] | 312.8 [291.9..346.2] | 1,479 [1,474..1,492] | 9,374 [7,801..11,835] | 719.3 [675.2..773.9] | 120,611 [112,728..132,787] | 20.2 [19.3..22.0] |
| 500 | 10 | 72.0 [64.9..78.6] | 373.0 [349.4..395.6] | 1,489 [1,485..1,498] | 16,509 [14,627..17,867] | 2,161.4 [1,973.7..2,410.6] | 367,194 [342,979..388,228] | 38.6 [35.2..41.4] |

### Convergence at end of run

| tier | seeds | posts % | replies % | votes % | certs % | has all % | digests | largest digest grp % | post->90% s (p50) | cold catch-up s (p50) |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 98.5 [96.3..100.0] | 96.3 [90.0..100.0] | 93.1 [86.4..100.0] | 76.3 [69.0..81.8] | 67.5 [30.0..95.0] | 11 [8..13] | 30.5 [20.0..40.0] | 29.0 [14.5..50.0] | 10.9 [4.2..31.2] |
| 80 | 10 | 100.0 [99.9..100.0] | 100.0 [99.6..100.0] | 97.3 [93.3..100.0] | 68.0 [62.0..70.8] | 44.9 [0.0..100.0] | 73 [68..77] | 4.5 [2.5..6.3] | 36.5 [26.3..45.8] | 19.4 [15.4..25.0] |
| 200 | 10 | 94.7 [89.4..97.5] | 89.8 [84.2..94.3] | 87.0 [82.6..91.1] | 48.8 [46.6..50.8] | 0.1 [0.0..0.5] | 200 [200..200] | 0.5 [0.5..0.5] | 64.1 [57.5..73.3] | 69.3 [44.0..93.1] |
| 500 | 10 | 72.0 [64.9..78.6] | 67.2 [63.4..71.7] | 55.7 [52.4..58.8] | 26.9 [25.3..28.3] | 0.0 [0.0..0.0] | 500 [500..500] | 0.2 [0.2..0.2] | 92.1 [68.5..118.8] | 118.3 [60.9..173.9] |

### Per-client load

| tier | seeds | TX B/s p50 | TX B/s p99 | TX msg/s p99 | RX B/s p99 | RX msg/s p99 | steady B/s/client | steady msg/s/client | throttle hits | whisper->offline |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 29.0 [23.2..33.9] | 78.3 [62.8..89.0] | 0.61 [0.50..0.70] | 77 [64..99] | 0.63 [0.52..0.79] | 12.3 [3.7..30.6] | 0.093 [0.025..0.223] | 0 [0..0] | 0 [0..0] |
| 80 | 10 | 127.2 [114.3..139.5] | 326.7 [245.2..500.6] | 2.47 [1.97..3.19] | 530 [297..872] | 4.56 [2.68..7.23] | 48.2 [23.4..66.3] | 0.329 [0.155..0.458] | 0 [0..0] | 0 [0..0] |
| 200 | 10 | 350.2 [320.8..396.1] | 528.5 [525.8..531.5] | 4.08 [3.96..4.22] | 1,608 [1,011..1,884] | 13.45 [9.08..15.52] | 446.7 [423.9..476.9] | 3.546 [3.245..3.776] | 0 [0..0] | 0 [0..0] |
| 500 | 10 | 414.3 [385.1..440.4] | 529.9 [528.0..531.0] | 4.18 [3.98..4.31] | 1,563 [1,350..1,833] | 12.86 [11.06..15.07] | 498.7 [494.6..504.6] | 4.109 [4.015..4.199] | 0 [0..0] | 0 [0..0] |

### Amplification

| tier | seeds | post redund. | reply redund. | vote redund. | cert redund. | max redund. | tx per post | dup rx % | wire B / content B | K per E | control bytes % | max fan-out |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 1.12 [1.03..1.21] | 1.06 [0.99..1.16] | 1.00 [0.88..1.10] | 1.05 [0.89..1.17] | 1.68 [1.63..1.79] | 15 [13..19] | 19.1 [16.1..21.6] | 175 [157..211] | 1.30 [1.10..1.62] | 57.7 [54.2..60.7] | 18 [11..24] |
| 80 | 10 | 1.39 [1.26..1.66] | 1.37 [1.24..1.62] | 1.31 [1.21..1.50] | 0.98 [0.87..1.08] | 1.84 [1.70..2.09] | 97 [90..118] | 28.7 [25.0..36.4] | 797 [742..910] | 0.88 [0.79..0.98] | 42.5 [40.4..44.0] | 48 [46..50] |
| 200 | 10 | 3.15 [2.68..3.98] | 3.11 [2.89..3.48] | 2.17 [2.04..2.36] | 1.07 [0.98..1.16] | 4.64 [4.13..5.37] | 593 [497..763] | 60.7 [57.9..64.9] | 2,850 [2,655..3,129] | 0.64 [0.60..0.68] | 21.0 [19.6..23.0] | 49 [47..50] |
| 500 | 10 | 2.66 [2.35..2.96] | 2.43 [2.21..2.66] | 1.29 [1.15..1.37] | 0.58 [0.55..0.62] | 4.57 [4.13..5.07] | 1,272 [1,116..1,420] | 59.9 [58.1..61.4] | 4,928 [4,623..5,234] | 0.71 [0.68..0.73] | 13.6 [12.9..14.1] | 50 [49..50] |

mean [min..max] across seeds

### Per-event network cost (micro-scenarios: run with the event minus its control run)

| tier | event | seeds | frames induced | bytes induced | deliveries induced | frames / online node | notes |
|---|---|---|---|---|---|---|---|
| 20 | post | 3 | 47 [-16..97] | 7,548 [-1,270..14,591] | 98 [9..153] | 2.47 [-0.84..5.11] |  |
| 20 | reply | 3 | 47 [-16..97] | 6,977 [-1,642..13,920] | 98 [9..153] | 2.47 [-0.84..5.11] |  |
| 20 | vote | 3 | 35 [-30..88] | 4,707 [-3,819..11,528] | 73 [-29..151] | 1.86 [-1.58..4.63] |  |
| 20 | votechange | 3 | -16 [-73..15] | -2,180 [-9,171..1,505] | -13 [-80..22] | -0.84 [-3.84..0.79] |  |
| 20 | roster | 3 | 0 [0..0] | 0 [0..0] | 0 [0..0] | 0.00 [0.00..0.00] |  |
| 20 | coldlogin | 3 | 89 [71..117] | 10,825 [9,032..14,123] | 105 [86..141] | 4.67 [3.74..6.16] | 5.0 [4.6..5.3] frames/missing item, served by 4.3 [3.0..6.0] peers |
| 20 | offline | 3 | 20 [0..59] | 2,415 [0..7,246] | 12 [0..36] | 1.09 [0.00..3.28] | 1.4 [0.0..4.2] frames/missing item, served by 0.7 [0.0..2.0] peers, 8 [0..23] whispers to the offline player |
| 20 | syncedlogin | 3 | 3 [-15..20] | 552 [-1,725..2,968] | 10 [-13..29] | 0.18 [-0.79..1.05] |  |
| 80 | post | 3 | 437 [364..526] | 70,011 [56,766..86,258] | 1,201 [1,097..1,280] | 5.54 [4.61..6.66] |  |
| 80 | reply | 3 | 434 [375..506] | 64,656 [54,698..76,682] | 1,198 [1,108..1,260] | 5.50 [4.75..6.41] |  |
| 80 | vote | 3 | 271 [26..437] | 38,241 [3,413..61,900] | 746 [88..1,159] | 3.43 [0.33..5.53] |  |
| 80 | votechange | 3 | 18 [-23..42] | 2,224 [-4,318..6,043] | 41 [-68..100] | 0.22 [-0.29..0.53] |  |
| 80 | roster | 3 | 5 [1..9] | 847 [304..1,568] | 9 [9..9] | 0.06 [0.01..0.11] |  |
| 80 | coldlogin | 3 | 299 [252..363] | 35,002 [29,323..42,454] | 332 [252..416] | 3.79 [3.19..4.59] | 4.4 [3.7..5.3] frames/missing item, served by 8.3 [5.0..12.0] peers |
| 80 | offline | 3 | 118 [97..146] | 14,744 [11,700..18,061] | 87 [74..101] | 1.51 [1.24..1.87] | 1.7 [1.4..2.1] frames/missing item, served by 2.3 [2.0..3.0] peers, 38 [23..45] whispers to the offline player |
| 80 | syncedlogin | 3 | 61 [11..147] | 7,885 [1,524..19,187] | 77 [24..165] | 0.77 [0.14..1.86] |  |
| 200 | post | 3 | -389 [-441..-289] | -3,568 [-20,821..6,429] | -779 [-1,049..-633] | -1.96 [-2.22..-1.45] |  |
| 200 | reply | 3 | -43 [-354..345] | -9,616 [-50,250..33,296] | -294 [-722..261] | -0.22 [-1.78..1.73] |  |
| 200 | vote | 3 | -30 [-264..176] | -23,775 [-53,832..1,902] | -1,067 [-1,479..-846] | -0.15 [-1.33..0.88] |  |
| 200 | votechange | 3 | -195 [-324..-61] | -25,399 [-51,518..-12,261] | -519 [-613..-341] | -0.98 [-1.63..-0.31] |  |
| 200 | roster | 3 | 34 [-13..59] | 2,073 [-3,509..11,119] | 53 [-81..201] | 0.17 [-0.07..0.30] |  |
| 200 | coldlogin | 3 | 299 [158..407] | 38,791 [24,610..49,115] | 222 [155..339] | 1.50 [0.79..2.05] | 2.3 [1.2..3.2] frames/missing item, served by 20.0 [15.0..23.0] peers |
| 200 | offline | 3 | 167 [25..352] | 25,459 [9,737..53,330] | -31 [-120..69] | 0.84 [0.13..1.78] | 1.3 [0.2..2.7] frames/missing item, served by 1.3 [0.0..2.0] peers, 190 [133..299] whispers to the offline player |
| 200 | syncedlogin | 3 | 385 [220..497] | 43,651 [28,571..54,813] | 645 [387..850] | 1.93 [1.11..2.50] |  |
| 500 | post | 3 | -385 [-502..-262] | 4,580 [-5,207..13,874] | -575 [-1,106..-96] | -0.77 [-1.01..-0.53] |  |
| 500 | reply | 3 | -34 [-146..27] | 3,192 [1,578..6,281] | -224 [-334..-45] | -0.07 [-0.29..0.05] |  |
| 500 | vote | 3 | -20 [-164..84] | -13,116 [-34,328..5,150] | -388 [-742..-58] | -0.04 [-0.33..0.17] |  |
| 500 | votechange | 3 | -78 [-135..-40] | -8,716 [-16,663..-4,164] | -667 [-1,401..47] | -0.16 [-0.27..-0.08] |  |
| 500 | roster | 3 | 94 [4..263] | 9,788 [-1,120..30,554] | 74 [12..119] | 0.19 [0.01..0.53] |  |
| 500 | coldlogin | 3 | 160 [2..361] | 17,026 [1,412..39,158] | 558 [498..623] | 0.32 [0.00..0.72] | 0.7 [0.0..1.5] frames/missing item, served by 10.0 [9.0..11.0] peers |
| 500 | offline | 3 | 167 [100..214] | 19,250 [13,475..26,520] | 26 [12..47] | 0.33 [0.20..0.43] | 0.7 [0.4..0.9] frames/missing item, served by 0.3 [0.0..1.0] peers, 137 [98..179] whispers to the offline player |
| 500 | syncedlogin | 3 | 259 [205..325] | 32,055 [25,048..43,994] | 640 [557..719] | 0.52 [0.41..0.65] |  |

| tier | seeds | idle frames/s (network) | frames/client/5 min | ... after 10 min settle | trend after settle | B/s/client | last third / first third | distinct digests at end |
|---|---|---|---|---|---|---|---|---|
| 20 | 3 | 1.05 [1.01..1.09] | 15.7 [15.1..16.3] | 13.4 [13.0..13.9] | 0.90 [0.81..1.00] | 7.8 [7.5..8.2] | 0.58 [0.53..0.62] | 14 [12..16] |
| 80 | 3 | 5.33 [5.29..5.40] | 20.0 [19.8..20.3] | 17.1 [16.9..17.4] | 0.96 [0.93..1.02] | 9.9 [9.8..10.1] | 0.59 [0.58..0.59] | 80 [80..80] |
| 200 | 3 | 15.60 [15.48..15.68] | 23.4 [23.2..23.5] | 18.5 [18.4..18.7] | 0.96 [0.89..1.00] | 11.7 [11.6..11.8] | 0.51 [0.49..0.51] | 200 [200..200] |
| 500 | 3 | 42.94 [42.38..43.32] | 25.8 [25.4..26.0] | 20.9 [20.5..21.4] | 0.97 [0.93..1.02] | 13.0 [12.9..13.2] | 0.54 [0.53..0.55] | 500 [500..500] |

### Scaling with the number of players N

| metric ~ N^k | kind | k | limit | verdict | tier means |
|---|---|---|---|---|---|
| avg TX B/s per client | perClient | 0.79 | 0.15 | SUPERLINEAR | 20: 33.11, 80: 125, 200: 313, 500: 373 |
| avg TX msg/s per client | perClient | 0.82 | 0.15 | SUPERLINEAR | 20: 0.25, 80: 0.96, 200: 2.51, 500: 3.06 |
| p99 RX B/s per client | perClient | 0.99 | 0.15 | SUPERLINEAR | 20: 77.43, 80: 530, 200: 1608, 500: 1563 |
| steady-state TX B/s per client | perClient | 1.26 | 0.15 | SUPERLINEAR | 20: 12.34, 80: 48.24, 200: 447, 500: 499 |
| idle frames per client per second | perClient | 0.16 | 0.15 | SUPERLINEAR | 20: 0.05, 80: 0.07, 200: 0.08, 500: 0.09 |
| server deliveries/s (network) | network | 1.79 | 2.15 | ok | 20: 7.60, 80: 123, 200: 719, 500: 2161 |
| frames per post (redundancy tx/item) | perEvent | 1.43 | 1.15 | SUPERLINEAR | 20: 15.31, 80: 97.34, 200: 593, 500: 1272 |
| frames induced by one post | perEvent | - | 1.15 | n/a | 20: 47.00, 80: 437 |
| frames induced by one reply | perEvent | - | 1.15 | n/a | 20: 47.00, 80: 434 |
| frames induced by one vote | perEvent | - | 1.15 | n/a | 20: 35.33, 80: 271 |
| frames induced by one cold login | perEvent | 0.21 | 1.15 | ok | 20: 88.67, 80: 299, 200: 299, 500: 160 |
| frames induced by one synced login | perEvent | 1.46 | 1.15 | SUPERLINEAR | 20: 3.33, 80: 60.67, 200: 385, 500: 259 |

wall 1130.5s | system CPU mean 83% peak 100% of 24 logical cores | children used 17092.9s CPU = 15.12 cores avg | peak parallel jobs 5 (22 threads)

Budget check: target budgets [target] - 64 pass, 70 FAIL, 0 not measured

| verdict | budget | tier | limit | measured | gate |
|---|---|---|---|---|---|
| pass | H1 no AddonMessageThrottle results | 20 | <= 0 | 0.000 | hard |
| pass | H1 no AddonMessageThrottle results | 80 | <= 0 | 0.000 | hard |
| pass | H1 no AddonMessageThrottle results | 200 | <= 0 | 0.000 | hard |
| pass | H1 no AddonMessageThrottle results | 500 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 20 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 80 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 200 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 500 | <= 0 | 0.000 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 20 | <= 0 | 23.0 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 80 | <= 0 | 45.0 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 200 | <= 0 | 299 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 500 | <= 0 | 179 | hard |
| pass | H3 no sends during lockdown | 20 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 80 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 200 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 500 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 20 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 80 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 200 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 500 | <= 0 | 0.000 | hard |
| FAIL | H5 posts converged | 20 | >= 99 | 96.3 | hard |
| pass | H5 posts converged | 80 | >= 99 | 99.9 | hard |
| FAIL | H5 posts converged | 200 | >= 99 | 89.4 | hard |
| FAIL | H5 posts converged | 500 | >= 99 | 64.9 | hard |
| FAIL | H5 replies converged | 20 | >= 99 | 90.0 | hard |
| pass | H5 replies converged | 80 | >= 99 | 99.6 | hard |
| FAIL | H5 replies converged | 200 | >= 99 | 84.2 | hard |
| FAIL | H5 replies converged | 500 | >= 99 | 63.4 | hard |
| FAIL | H5 votes converged | 20 | >= 99 | 86.4 | hard |
| FAIL | H5 votes converged | 80 | >= 99 | 93.3 | hard |
| FAIL | H5 votes converged | 200 | >= 99 | 82.6 | hard |
| FAIL | H5 votes converged | 500 | >= 99 | 52.4 | hard |
| FAIL | H5 certs converged | 20 | >= 99 | 69.0 | hard |
| FAIL | H5 certs converged | 80 | >= 99 | 62.0 | hard |
| FAIL | H5 certs converged | 200 | >= 99 | 46.6 | hard |
| FAIL | H5 certs converged | 500 | >= 99 | 25.3 | hard |
| FAIL | H6 one digest in steady state | 20 | >= 100 | 20.0 | hard |
| FAIL | H6 one digest in steady state | 80 | >= 100 | 2.500 | hard |
| FAIL | H6 one digest in steady state | 200 | >= 100 | 0.500 | hard |
| FAIL | H6 one digest in steady state | 500 | >= 100 | 0.200 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 20 | <= 800 | 1915 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 80 | <= 800 | 1981 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 200 | <= 800 | 2000 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 500 | <= 800 | 2005 | hard |
| pass | R1 non-whisper messages, 60 s window, p99 client | 20 | <= 0.25 | 0.097 |  |
| pass | R1 non-whisper messages, 60 s window, p99 client | 80 | <= 0.25 | 0.162 |  |
| pass | R1 non-whisper messages, 60 s window, p99 client | 200 | <= 0.25 | 0.138 |  |
| pass | R1 non-whisper messages, 60 s window, p99 client | 500 | <= 0.25 | 0.122 |  |
| pass | R2 non-whisper messages in any 10 s, p99 client | 20 | <= 5 | 3.100 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 80 | <= 5 | 5.600 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 200 | <= 5 | 5.200 |  |
| pass | R2 non-whisper messages in any 10 s, p99 client | 500 | <= 5 | 5.000 |  |
| pass | R3 bytes per client, p99 sustained | 20 | <= 200 | 78.3 |  |
| FAIL | R3 bytes per client, p99 sustained | 80 | <= 200 | 327 |  |
| FAIL | R3 bytes per client, p99 sustained | 200 | <= 200 | 529 |  |
| FAIL | R3 bytes per client, p99 sustained | 500 | <= 200 | 530 |  |
| pass | R4 bytes per client, mean | 20 | <= 50 | 33.1 |  |
| FAIL | R4 bytes per client, mean | 80 | <= 50 | 125 |  |
| FAIL | R4 bytes per client, mean | 200 | <= 50 | 313 |  |
| FAIL | R4 bytes per client, mean | 500 | <= 50 | 373 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 20 | <= 0.25 | 0.962 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 80 | <= 0.25 | 3.992 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 200 | <= 0.25 | 4.657 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 500 | <= 0.25 | 4.863 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 20 | <= 6 | 9.300 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 80 | <= 6 | 22.5 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 200 | <= 6 | 44.1 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 500 | <= 6 | 56.5 |  |
| FAIL | S1 per-client bytes do not grow with N | all | <= 0.15 | 0.787 |  |
| FAIL | S1b per-client messages do not grow with N | all | <= 0.15 | 0.820 |  |
| pass | S2 post redundancy, mean | 20 | <= 2 | 1.121 |  |
| pass | S2 post redundancy, mean | 80 | <= 2 | 1.385 |  |
| FAIL | S2 post redundancy, mean | 200 | <= 2 | 3.151 |  |
| FAIL | S2 post redundancy, mean | 500 | <= 2 | 2.662 |  |
| pass | S2 post redundancy, p95 | 20 | <= 4 | 1.243 |  |
| pass | S2 post redundancy, p95 | 80 | <= 4 | 1.566 |  |
| FAIL | S2 post redundancy, p95 | 200 | <= 4 | 4.431 |  |
| FAIL | S2 post redundancy, p95 | 500 | <= 4 | 4.358 |  |
| pass | S2 reply redundancy, mean | 20 | <= 2 | 1.061 |  |
| pass | S2 reply redundancy, mean | 80 | <= 2 | 1.370 |  |
| FAIL | S2 reply redundancy, mean | 200 | <= 2 | 3.110 |  |
| FAIL | S2 reply redundancy, mean | 500 | <= 2 | 2.429 |  |
| pass | S2 reply redundancy, p95 | 20 | <= 4 | 1.201 |  |
| pass | S2 reply redundancy, p95 | 80 | <= 4 | 1.571 |  |
| FAIL | S2 reply redundancy, p95 | 200 | <= 4 | 4.440 |  |
| FAIL | S2 reply redundancy, p95 | 500 | <= 4 | 4.243 |  |
| pass | S2 vote redundancy, mean | 20 | <= 2 | 0.998 |  |
| pass | S2 vote redundancy, mean | 80 | <= 2 | 1.313 |  |
| FAIL | S2 vote redundancy, mean | 200 | <= 2 | 2.169 |  |
| pass | S2 vote redundancy, mean | 500 | <= 2 | 1.287 |  |
| pass | S2 vote redundancy, p95 | 20 | <= 4 | 1.180 |  |
| pass | S2 vote redundancy, p95 | 80 | <= 4 | 1.580 |  |
| pass | S2 vote redundancy, p95 | 200 | <= 4 | 2.909 |  |
| pass | S2 vote redundancy, p95 | 500 | <= 4 | 2.412 |  |
| pass | S2 cert redundancy, mean | 20 | <= 2 | 1.051 |  |
| pass | S2 cert redundancy, mean | 80 | <= 2 | 0.984 |  |
| pass | S2 cert redundancy, mean | 200 | <= 2 | 1.067 |  |
| pass | S2 cert redundancy, mean | 500 | <= 2 | 0.578 |  |
| pass | S2 cert redundancy, p95 | 20 | <= 4 | 1.620 |  |
| pass | S2 cert redundancy, p95 | 80 | <= 4 | 1.718 |  |
| pass | S2 cert redundancy, p95 | 200 | <= 4 | 2.714 |  |
| pass | S2 cert redundancy, p95 | 500 | <= 4 | 2.371 |  |
| pass | S3 duplicate-receive ratio | 20 | <= 0.5 | 0.191 |  |
| pass | S3 duplicate-receive ratio | 80 | <= 0.5 | 0.287 |  |
| FAIL | S3 duplicate-receive ratio | 200 | <= 0.5 | 0.607 |  |
| FAIL | S3 duplicate-receive ratio | 500 | <= 0.5 | 0.599 |  |
| FAIL | S4 cold joiner served by few peers | 20 | <= 2 | 4.333 |  |
| FAIL | S4 cold joiner served by few peers | 80 | <= 2 | 8.333 |  |
| FAIL | S4 cold joiner served by few peers | 200 | <= 2 | 20.0 |  |
| FAIL | S4 cold joiner served by few peers | 500 | <= 2 | 10.0 |  |
| FAIL | S5 cold joiner cost per missing item | 20 | <= 3 | 4.993 |  |
| FAIL | S5 cold joiner cost per missing item | 80 | <= 3 | 4.379 |  |
| pass | S5 cold joiner cost per missing item | 200 | <= 3 | 2.299 |  |
| pass | S5 cold joiner cost per missing item | 500 | <= 3 | 0.683 |  |
| FAIL | S6 one post costs <= 2 frames per online node | 20 | <= 2 | 2.474 |  |
| FAIL | S6 one post costs <= 2 frames per online node | 80 | <= 2 | 5.536 |  |
| pass | S6 one post costs <= 2 frames per online node | 200 | <= 2 | -1.956 |  |
| pass | S6 one post costs <= 2 frames per online node | 500 | <= 2 | -0.771 |  |
| FAIL | S6 one reply costs <= 2 frames per online node | 20 | <= 2 | 2.474 |  |
| FAIL | S6 one reply costs <= 2 frames per online node | 80 | <= 2 | 5.498 |  |
| pass | S6 one reply costs <= 2 frames per online node | 200 | <= 2 | -0.216 |  |
| pass | S6 one reply costs <= 2 frames per online node | 500 | <= 2 | -0.068 |  |
| pass | S6 one vote costs <= 2 frames per online node | 20 | <= 2 | 1.860 |  |
| FAIL | S6 one vote costs <= 2 frames per online node | 80 | <= 2 | 3.426 |  |
| pass | S6 one vote costs <= 2 frames per online node | 200 | <= 2 | -0.151 |  |
| pass | S6 one vote costs <= 2 frames per online node | 500 | <= 2 | -0.040 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 20 | <= 1 | 13.4 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 80 | <= 1 | 17.1 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 200 | <= 1 | 18.5 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 500 | <= 1 | 20.9 |  |
| pass | S7b idle traffic is non-increasing after the settle | 20 | <= 1 | 0.901 |  |
| pass | S7b idle traffic is non-increasing after the settle | 80 | <= 1 | 0.963 |  |
| pass | S7b idle traffic is non-increasing after the settle | 200 | <= 1 | 0.958 |  |
| pass | S7b idle traffic is non-increasing after the settle | 500 | <= 1 | 0.969 |  |

### How to read the tables above

- Tiers 200 and 500 are **saturated**: the p99 client sends ~529 B/s for the whole run, which is the addon's own
  token bucket (600 B/s minus its 16 B per-frame charge), and the last 30 s still carry 447 / 499 B/s per client.
  Convergence there is limited by that backlog (tier 500: 72% of posts, 27% of certs after 240 s).
- Because of the saturation the per-event costs of post / reply / vote at tiers 200 / 500 are noise around zero
  (an extra event displaces other traffic); the corresponding S6 "pass" rows and the S5 row at tier 500 are not
  real passes. Use tiers 20 / 80 for per-event cost today.
- A redundancy factor below 1 (certs at tier 500: 0.58) means the item did not even reach everyone once.
- No tier ends with a common digest; the idle network (no user content at all) keeps sending 13-21 frames per
  client per 5 minutes after a 10-minute settle because clients only ever hold their own cert and digests
  therefore never match.

### Noise floor: seed-to-seed variation (10 seeds)

± = coefficient of variation (standard deviation / mean); range = (max - min) / mean.

| metric | tier 20 | tier 80 | tier 200 | tier 500 |
|---|---|---|---|---|
| avg TX B/s per client | ±11.0% (range 28%) | ±7.1% (range 25%) | ±5.6% (range 17%) | ±3.4% (range 12%) |
| TX packets | ±11.6% (range 30%) | ±6.8% (range 24%) | ±5.2% (range 17%) | ±3.2% (range 12%) |
| deliveries/s | ±10.5% (range 34%) | ±7.9% (range 30%) | ±4.2% (range 14%) | ±5.6% (range 20%) |
| posts % | ±1.6% (range 4%) | ±0.0% (range 0%) | ±2.8% (range 8%) | ±6.5% (range 19%) |
| replies % | ±3.4% (range 10%) | ±0.1% (range 0%) | ±3.2% (range 11%) | ±3.8% (range 12%) |
| votes % | ±5.1% (range 15%) | ±2.7% (range 7%) | ±3.0% (range 10%) | ±4.5% (range 11%) |
| certs % | ±4.7% (range 17%) | ±3.5% (range 13%) | ±2.8% (range 8%) | ±3.4% (range 11%) |
| post redundancy | ±5.8% (range 16%) | ±8.4% (range 29%) | ±11.8% (range 41%) | ±6.9% (range 23%) |
| duplicate rx ratio | ±9.9% (range 29%) | ±13.3% (range 40%) | ±3.8% (range 12%) | ±1.7% (range 5%) |
| steady B/s per client | ±69.1% (range 218%) | ±24.7% (range 89%) | ±4.4% (range 12%) | ±0.6% (range 2%) |

### What YELL would contribute (profile `classic-yell` vs the baseline, same seeds)

`classic-yell` delivers SAY/YELL addon messages to the sender's zone (Classic behaviour, with a 3-burst / +1 per 10 s
per-client throttle). On the target client YELL returns 4 and reaches nobody.

**Tier 20** (seeds 1, 2, 3, 4, 42)

| metric | forever (no YELL) | classic-yell (YELL delivers) |
|---|---|---|
| posts % | 98.3 [96.3..100.0] | 99.8 [98.8..100.0] |
| replies % | 95.7 [92.5..98.8] | 98.7 [97.5..100.0] |
| votes % | 92.7 [86.4..100.0] | 97.7 [95.9..100.0] |
| certs % | 75.2 [69.0..81.8] | 78.5 [71.3..85.8] |
| players with everything % | 73.0 [30.0..95.0] | 84.0 [70.0..100.0] |
| post -> 90% of players, s (p50) | 29.0 [14.5..50.0] | 23.9 [15.8..35.3] |
| cold catch-up s (p50) | 9.2 [6.6..11.2] | 9.3 [6.6..12.2] |
| avg TX B/s per client | 32.6 [27.8..37.0] | 38.2 [32.7..44.2] |
| TX B/s p99 client | 76.0 [62.8..89.0] | 86.1 [76.7..93.2] |
| RX B/s p99 client | 72 [65..84] | 87 [77..94] |
| TX packets | 1153 [966..1319] | 1337 [1122..1531] |
| deliveries/s | 7.4 [6.1..8.6] | 9.2 [7.9..10.8] |
| whisper msg/s over 60 s (p99 client) | 0.86 [0.70..1.17] | 1.00 [0.80..1.08] |
| whisper targets/min (p99) | 9 [9..10] | 10 [9..10] |
| refused YELL sends | 87 [80..94] | 0 [0..0] |
| throttle results | 0 [0..0] | 0 [0..0] |

**Tier 80** (seeds 1, 2, 3, 4, 42)

| metric | forever (no YELL) | classic-yell (YELL delivers) |
|---|---|---|
| posts % | 100.0 [99.9..100.0] | 100.0 [100.0..100.0] |
| replies % | 99.9 [99.6..100.0] | 100.0 [99.9..100.0] |
| votes % | 97.6 [93.3..100.0] | 97.9 [94.4..100.0] |
| certs % | 68.3 [66.9..69.4] | 69.5 [67.9..70.8] |
| players with everything % | 58.8 [0.0..100.0] | 61.3 [0.0..100.0] |
| post -> 90% of players, s (p50) | 34.5 [26.3..40.8] | 30.1 [25.3..37.0] |
| cold catch-up s (p50) | 20.6 [15.4..25.0] | 14.7 [13.0..18.7] |
| avg TX B/s per client | 123.7 [117.3..132.2] | 120.5 [116.1..125.9] |
| TX B/s p99 client | 301.5 [245.2..416.9] | 315.9 [254.2..393.6] |
| RX B/s p99 client | 445 [297..567] | 521 [374..681] |
| TX packets | 18403 [17428..19774] | 17737 [17062..18630] |
| deliveries/s | 119.4 [107.9..127.4] | 120.8 [117.5..124.2] |
| whisper msg/s over 60 s (p99 client) | 4.06 [3.85..4.25] | 3.88 [3.52..4.03] |
| whisper targets/min (p99) | 22 [20..24] | 27 [23..30] |
| refused YELL sends | 347 [345..348] | 0 [0..0] |
| throttle results | 0 [0..0] | 8 [0..39] |

**Tier 200** (seeds 1, 2, 3, 4, 42)

| metric | forever (no YELL) | classic-yell (YELL delivers) |
|---|---|---|
| posts % | 95.5 [92.4..97.5] | 94.4 [89.0..99.0] |
| replies % | 89.1 [84.2..94.3] | 88.4 [83.5..93.6] |
| votes % | 87.4 [84.0..89.9] | 87.2 [82.7..91.6] |
| certs % | 48.2 [46.6..49.6] | 48.5 [47.1..50.8] |
| players with everything % | 0.0 [0.0..0.0] | 0.4 [0.0..1.5] |
| post -> 90% of players, s (p50) | 63.8 [58.0..73.3] | 70.8 [61.3..82.8] |
| cold catch-up s (p50) | 72.8 [52.1..93.1] | 63.6 [40.3..72.1] |
| avg TX B/s per client | 312.4 [291.9..346.2] | 331.9 [297.4..354.5] |
| TX B/s p99 client | 528.3 [526.3..529.5] | 528.9 [528.4..529.6] |
| RX B/s p99 client | 1592 [1011..1863] | 1768 [1654..1933] |
| TX packets | 120253 [112728..132787] | 127309 [114533..135214] |
| deliveries/s | 720.6 [675.2..773.9] | 750.9 [691.2..785.5] |
| whisper msg/s over 60 s (p99 client) | 4.65 [4.63..4.68] | 4.65 [4.58..4.72] |
| whisper targets/min (p99) | 43 [35..49] | 50 [46..57] |
| refused YELL sends | 774 [768..779] | 0 [0..0] |
| throttle results | 0 [0..0] | 3 [0..13] |

**Tier 500** (seeds 1, 2, 3, 4, 42)

| metric | forever (no YELL) | classic-yell (YELL delivers) |
|---|---|---|
| posts % | 69.9 [64.9..73.7] | 71.5 [65.6..75.9] |
| replies % | 68.8 [64.9..71.7] | 68.5 [66.7..70.0] |
| votes % | 56.0 [53.4..57.9] | 57.8 [55.0..60.2] |
| certs % | 27.1 [26.5..28.3] | 27.5 [26.6..28.3] |
| players with everything % | 0.0 [0.0..0.0] | 0.0 [0.0..0.0] |
| post -> 90% of players, s (p50) | 87.5 [69.3..99.8] | 102.8 [89.5..119.0] |
| cold catch-up s (p50) | 123.9 [60.9..173.8] | 121.4 [100.3..135.9] |
| avg TX B/s per client | 371.5 [363.7..379.5] | 405.1 [390.1..420.3] |
| TX B/s p99 client | 530.3 [529.3..531.0] | 530.2 [529.4..531.8] |
| RX B/s p99 client | 1555 [1454..1833] | 1655 [1488..1870] |
| TX packets | 366752 [359924..372846] | 395004 [381728..406774] |
| deliveries/s | 2144.2 [2071.5..2298.4] | 2293.3 [2203.2..2451.5] |
| whisper msg/s over 60 s (p99 client) | 4.88 [4.85..4.90] | 4.90 [4.85..5.02] |
| whisper targets/min (p99) | 58 [52..69] | 68 [60..80] |
| refused YELL sends | 1623 [1600..1640] | 0 [0..0] |
| throttle results | 0 [0..0] | 0 [0..0] |
