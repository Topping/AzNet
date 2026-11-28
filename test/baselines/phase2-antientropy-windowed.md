
### Headline (legacy fields)

| tier | seeds | posts % | avg TX B/s | peak TX B/s | peak RX B/s | deliv/s | TX pkts | wall s |
|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 100.0 [100.0..100.0] | 11.1 [7.6..15.9] | 1,288 [980..1,443] | 1,808 [1,014..2,981] | 5.1 [3.8..6.0] | 474 [337..655] | 0.6 [0.5..0.7] |
| 80 | 10 | 100.0 [100.0..100.0] | 30.6 [26.5..36.7] | 1,467 [1,436..1,487] | 2,868 [2,519..3,306] | 73.7 [70.0..82.5] | 5,073 [4,465..6,015] | 3.1 [2.7..3.9] |
| 200 | 10 | 99.9 [99.7..100.0] | 38.7 [36.3..43.4] | 1,468 [1,461..1,474] | 4,828 [3,424..8,768] | 332.4 [305.0..361.0] | 16,170 [15,248..18,056] | 7.7 [6.3..9.6] |
| 500 | 10 | 98.8 [92.3..100.0] | 68.9 [64.7..74.1] | 1,480 [1,467..1,489] | 9,080 [5,005..15,947] | 1,565.4 [1,451.3..1,680.5] | 70,000 [66,311..74,558] | 20.7 [16.7..24.3] |

### Convergence at end of run

| tier | seeds | posts % | replies % | votes % | author certs % | all certs % | has all % | digests | largest digest grp % | post->90% s (p50) | cold catch-up s (p50) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 65.3 [52.5..76.3] | 100.0 [100.0..100.0] | 1 [1..1] | 100.0 [100.0..100.0] | 17.4 [5.5..33.5] | 11.2 [2.2..24.9] |
| 80 | 10 | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [99.8..100.0] | 100.0 [99.9..100.0] | 59.6 [51.9..63.0] | 99.6 [96.3..100.0] | 1 [1..4] | 99.6 [96.3..100.0] | 22.6 [15.8..26.5] | 20.2 [11.1..26.7] |
| 200 | 10 | 99.9 [99.7..100.0] | 99.7 [99.4..100.0] | 99.4 [98.7..99.9] | 99.6 [99.3..99.9] | 46.9 [43.2..49.9] | 97.2 [95.0..99.5] | 7 [2..11] | 97.2 [95.0..99.5] | 28.4 [22.0..44.8] | 35.3 [25.5..40.9] |
| 500 | 10 | 98.8 [92.3..100.0] | 98.1 [91.3..99.8] | 95.0 [83.5..98.0] | 96.7 [88.2..98.7] | 36.4 [34.0..37.8] | 74.6 [0.0..94.6] | 73 [28..192] | 78.3 [36.6..94.6] | 36.5 [21.5..54.3] | 58.7 [39.5..82.8] |

### Per-client load

| tier | seeds | TX B/s p50 | TX B/s p99 | TX msg/s p99 | RX B/s p99 | RX msg/s p99 | steady B/s/client | steady msg/s/client | throttle hits | whisper->offline |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 8.7 [4.4..12.9] | 38.3 [25.3..53.4] | 0.33 [0.21..0.45] | 53 [41..95] | 0.44 [0.35..0.76] | 1.9 [0.2..5.0] | 0.022 [0.003..0.047] | 0 [0..0] | 0 [0..0] |
| 80 | 10 | 25.5 [22.8..28.9] | 118.0 [80.4..159.8] | 1.02 [0.70..1.39] | 176 [149..202] | 1.54 [1.27..1.81] | 4.9 [3.5..7.6] | 0.054 [0.043..0.076] | 1 [0..9] | 0 [0..0] |
| 200 | 10 | 27.2 [21.9..33.5] | 169.4 [139.8..207.7] | 1.47 [1.20..1.79] | 341 [286..394] | 3.06 [2.59..3.60] | 20.7 [14.8..30.2] | 0.190 [0.140..0.270] | 18 [0..63] | 0 [0..0] |
| 500 | 10 | 41.0 [38.0..44.9] | 313.7 [283.8..349.1] | 2.66 [2.37..2.89] | 621 [515..680] | 5.53 [4.80..6.03] | 73.4 [52.5..97.6] | 0.624 [0.455..0.814] | 120 [39..246] | 0 [0..0] |

### Amplification

| tier | seeds | post redund. | reply redund. | vote redund. | cert redund. | max redund. | tx per post | dup rx % | wire B / content B | K per E | control bytes % | max fan-out |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 1.62 [1.16..1.96] | 1.33 [1.15..1.62] | 1.19 [1.06..1.37] | 1.30 [1.12..1.48] | 2.39 [1.58..3.32] | 11 [7..16] | 23.3 [14.7..33.2] | 58 [42..88] | 0.73 [0.60..0.84] | 40.1 [34.8..43.0] | 13 [8..14] |
| 80 | 10 | 1.92 [1.53..2.37] | 1.66 [1.48..1.97] | 1.23 [1.16..1.30] | 1.27 [1.21..1.31] | 3.28 [2.06..4.75] | 35 [28..39] | 27.5 [23.5..33.3] | 195 [174..232] | 0.69 [0.62..0.75] | 31.5 [29.6..34.4] | 14 [14..14] |
| 200 | 10 | 2.13 [1.90..2.37] | 1.90 [1.76..2.01] | 1.23 [1.17..1.37] | 1.27 [1.23..1.35] | 4.39 [3.10..5.53] | 65 [60..80] | 29.5 [26.7..34.1] | 353 [328..393] | 0.73 [0.71..0.76] | 23.7 [22.8..24.4] | 14 [14..14] |
| 500 | 10 | 2.50 [2.12..3.24] | 2.16 [1.99..2.39] | 1.19 [1.05..1.29] | 1.23 [1.13..1.31] | 7.32 [3.95..13.43] | 161 [151..174] | 32.1 [29.5..35.9] | 910 [856..979] | 0.78 [0.75..0.81] | 24.4 [21.8..25.5] | 14 [14..14] |

mean [min..max] across seeds

### Per-event network cost (micro-scenarios: run with the event minus its control run)

| tier | event | seeds | window | frames induced | bytes induced | deliveries induced | frames / online node | whole-run frames | notes |
|---|---|---|---|---|---|---|---|---|---|
| 20 | post | 5 | 30 s | 16 ± 4 [4..26] | 2,018 ± 528 [412..3,355] | 45 ± 10 [14..71] | 0.85 [0.21..1.37] | 18 ± 3 [10..28] |  |
| 20 | reply | 5 | 30 s | 16 ± 4 [4..26] | 1,711 ± 461 [350..2,928] | 45 ± 10 [14..71] | 0.85 [0.21..1.37] | 18 ± 3 [10..28] |  |
| 20 | vote | 5 | 30 s | 15 ± 4 [4..27] | 1,444 ± 444 [307..2,872] | 40 ± 9 [14..62] | 0.77 [0.21..1.42] | 19 ± 4 [10..33] |  |
| 20 | votechange | 5 | 30 s | 17 ± 4 [9..31] | 1,918 ± 502 [872..3,620] | 38 ± 4 [25..52] | 0.92 [0.47..1.63] | 21 ± 3 [10..29] |  |
| 20 | roster | 5 | 30 s | 0 ± 0 [0..0] (noise) | 0 ± 0 [0..0] (noise) | 0 ± 0 [0..0] (noise) | 0.00 [0.00..0.00] | 0 ± 0 [0..0] |  |
| 20 | coldlogin | 5 | 75 s | 44 ± 5 [35..62] | 4,934 ± 527 [3,937..6,760] | 63 ± 11 [44..103] | 2.34 [1.84..3.26] | 44 ± 5 [35..62] | 2.5 [2.2..2.8] frames/missing item, served by 1.4 [1.0..2.0] peers |
| 20 | offline | 5 | 75 s | 17 ± 7 [0..37] | 1,843 ± 807 [0..4,134] | 17 ± 7 [0..37] | 0.94 [0.00..2.06] | 17 ± 7 [0..37] | 0.9 [0.0..2.2] frames/missing item, served by 0.6 [0.0..1.0] peers |
| 20 | syncedlogin | 5 | 30 s | 2 ± 0 [2..3] | 173 ± 18 [144..216] | 10 ± 0 [9..11] | 0.13 [0.11..0.16] | 2 ± 0 [1..3] |  |
| 80 | post | 5 | 30 s | 62 ± 13 [30..95] | 8,129 ± 1,696 [3,772..12,286] | 250 ± 58 [152..418] | 0.79 [0.38..1.20] | 89 ± 17 [63..157] |  |
| 80 | reply | 5 | 30 s | 62 ± 13 [30..95] | 6,927 ± 1,525 [3,102..10,678] | 251 ± 58 [152..418] | 0.79 [0.38..1.20] | 88 ± 18 [63..157] |  |
| 80 | vote | 5 | 30 s | 31 ± 8 [11..55] | 3,066 ± 850 [795..5,720] | 124 ± 32 [50..233] | 0.39 [0.14..0.70] | 81 ± 16 [57..146] |  |
| 80 | votechange | 5 | 30 s | 42 ± 8 [30..72] | 4,730 ± 896 [3,304..8,072] | 135 ± 12 [99..163] | 0.53 [0.38..0.91] | 64 ± 6 [50..85] |  |
| 80 | roster | 5 | 30 s | 1 ± 0 [0..2] | 101 ± 29 [0..144] | 6 ± 2 [0..10] | 0.02 [0.00..0.03] | 1 ± 0 [0..2] |  |
| 80 | coldlogin | 5 | 75 s | 139 ± 3 [131..148] | 15,952 ± 272 [15,277..16,848] | 195 ± 39 [131..324] | 1.76 [1.66..1.87] | 139 ± 3 [131..146] | 2.0 [1.9..2.1] frames/missing item, served by 1.0 [1.0..1.0] peers |
| 80 | offline | 5 | 75 s | 5 ± 4 [0..21] (noise) | 603 ± 535 [0..2,732] (noise) | 17 ± 13 [0..65] (noise) | 0.06 [0.00..0.27] | 5 ± 4 [0..21] | 0.1 [0.0..0.3] frames/missing item, served by 0.2 [0.0..1.0] peers |
| 80 | syncedlogin | 5 | 30 s | 17 ± 12 [2..63] (noise) | 1,934 ± 1,410 [144..7,442] (noise) | 23 ± 14 [2..79] (noise) | 0.22 [0.03..0.80] | 4 ± 3 [0..15] |  |
| 200 | post | 5 | 30 s | 108 ± 19 [79..183] | 13,974 ± 2,427 [10,571..23,303] | 502 ± 33 [402..574] | 0.54 [0.40..0.92] | 106 ± 41 [-1..231] |  |
| 200 | reply | 5 | 30 s | 109 ± 20 [77..187] | 12,546 ± 2,491 [8,842..22,189] | 526 ± 26 [452..577] | 0.55 [0.39..0.94] | 133 ± 32 [23..222] |  |
| 200 | vote | 5 | 30 s | 54 ± 13 [27..100] | 5,941 ± 1,444 [2,976..11,365] | 317 ± 67 [163..538] | 0.27 [0.14..0.50] | 133 ± 23 [89..216] |  |
| 200 | votechange | 5 | 30 s | 50 ± 9 [30..78] | 5,829 ± 1,095 [3,175..9,142] | 282 ± 21 [221..344] | 0.25 [0.15..0.39] | 132 ± 14 [86..158] |  |
| 200 | roster | 5 | 30 s | 2 ± 1 [0..8] (noise) | 225 ± 153 [0..831] (noise) | 8 ± 3 [0..20] | 0.01 [0.00..0.04] | 2 ± 1 [0..5] |  |
| 200 | coldlogin | 5 | 75 s | 265 ± 3 [256..271] | 30,573 ± 451 [29,272..31,762] | 592 ± 56 [372..688] | 1.33 [1.29..1.36] | 279 ± 14 [256..332] | 2.1 [2.0..2.1] frames/missing item, served by 1.4 [1.0..2.0] peers |
| 200 | offline | 5 | 75 s | 21 ± 9 [0..51] | 2,359 ± 1,058 [0..5,620] | 47 ± 25 [0..112] (noise) | 0.11 [0.00..0.26] | 39 ± 26 [0..139] | 0.2 [0.0..0.4] frames/missing item, served by 0.6 [0.0..1.0] peers, 4 [0..18] whispers to the offline player |
| 200 | syncedlogin | 5 | 30 s | 17 ± 13 [3..67] (noise) | 1,881 ± 1,529 [219..7,987] (noise) | 69 ± 25 [17..156] | 0.08 [0.02..0.34] | 23 ± 27 [-26..130] |  |
| 500 | post | 5 | 30 s | 207 ± 28 [133..283] | 36,996 ± 4,059 [26,305..48,841] | 1,129 ± 140 [775..1,400] | 0.42 [0.27..0.57] | 105 ± 162 [-462..461] |  |
| 500 | reply | 5 | 30 s | 208 ± 32 [143..312] | 30,137 ± 4,637 [18,152..45,274] | 1,151 ± 123 [784..1,454] | 0.42 [0.29..0.63] | 6 ± 263 [-864..729] |  |
| 500 | vote | 5 | 30 s | 172 ± 22 [120..224] | 23,136 ± 3,252 [13,856..31,548] | 796 ± 63 [602..940] | 0.35 [0.24..0.45] | -447 ± 415 [-1,605..453] |  |
| 500 | votechange | 5 | 30 s | 211 ± 32 [160..333] | 30,921 ± 4,163 [24,253..45,493] | 848 ± 87 [575..1,111] | 0.42 [0.32..0.67] | 219 ± 154 [-289..567] |  |
| 500 | roster | 5 | 30 s | 2 ± 1 [0..4] | 117 ± 50 [0..292] | 8 ± 3 [0..20] | 0.00 [0.00..0.01] | 6 ± 4 [1..23] |  |
| 500 | coldlogin | 5 | 75 s | 596 ± 64 [358..735] | 72,390 ± 7,813 [45,003..89,185] | 1,487 ± 254 [963..2,297] | 1.19 [0.72..1.47] | 425 ± 194 [32..1,089] | 2.5 [1.5..3.1] frames/missing item, served by 2.0 [1.0..3.0] peers |
| 500 | offline | 5 | 75 s | 242 ± 138 [5..716] (noise) | 27,414 ± 16,419 [-1,969..85,360] (noise) | 597 ± 361 [63..1,993] (noise) | 0.49 [0.01..1.44] | -30 ± 161 [-582..417] | 1.0 [0.0..3.1] frames/missing item, served by 2.0 [1.0..3.0] peers, 7 [0..17] whispers to the offline player |
| 500 | syncedlogin | 5 | 30 s | 64 ± 48 [-74..215] (noise) | 7,786 ± 5,544 [-9,128..22,885] (noise) | 236 ± 123 [13..716] (noise) | 0.13 [-0.15..0.43] | -90 ± 311 [-838..763] |  |

mean ± standard error [min..max] across seeds, test minus control over (T, T + window]; (noise) = not distinguishable from 0 (one-sided 95% t-test), (NEGATIVE) = below 0 beyond noise; whole-run frames = the old whole-run difference

| tier | seeds | idle frames/s (network) | frames/client/5 min | ... after 10 min settle | trend after settle | B/s/client | last third / first third | distinct digests at end |
|---|---|---|---|---|---|---|---|---|
| 20 | 3 | 0.20 [0.19..0.21] | 3.0 [2.9..3.1] | 3.2 [3.0..3.4] | 1.04 [0.84..1.27] | 0.7 [0.6..0.7] | 0.86 [0.83..0.88] | 1 [1..1] |
| 80 | 3 | 0.95 [0.95..0.95] | 3.6 [3.6..3.6] | 3.8 [3.8..3.9] | 1.01 [0.99..1.03] | 0.8 [0.8..0.8] | 0.87 [0.86..0.89] | 1 [1..1] |
| 200 | 3 | 2.35 [2.33..2.37] | 3.5 [3.5..3.6] | 3.9 [3.8..4.0] | 1.00 [0.98..1.02] | 0.8 [0.8..0.8] | 0.90 [0.88..0.91] | 1 [1..1] |
| 500 | 3 | 5.89 [5.89..5.90] | 3.5 [3.5..3.5] | 3.9 [3.8..3.9] | 1.00 [0.99..1.03] | 0.8 [0.8..0.8] | 0.89 [0.89..0.89] | 1 [1..1] |

### Scaling with the number of players N

| metric ~ N^k | kind | k | limit | verdict | tier means |
|---|---|---|---|---|---|
| avg TX B/s per client | perClient | 0.55 | 0.15 | SUPERLINEAR | 20: 11.07, 80: 30.57, 200: 38.68, 500: 68.89 |
| avg TX msg/s per client | perClient | 0.53 | 0.15 | SUPERLINEAR | 20: 0.10, 80: 0.26, 200: 0.34, 500: 0.58 |
| p99 RX B/s per client | perClient | 0.77 | 0.15 | SUPERLINEAR | 20: 52.79, 80: 176, 200: 341, 500: 621 |
| steady-state TX B/s per client | perClient | 1.15 | 0.15 | SUPERLINEAR | 20: 1.92, 80: 4.88, 200: 20.70, 500: 73.38 |
| idle frames per client per second | perClient | 0.05 | 0.15 | ok | 20: 0.01, 80: 0.01, 200: 0.01, 500: 0.01 |
| server deliveries/s (network) | network | 1.78 | 2.15 | ok | 20: 5.09, 80: 73.69, 200: 332, 500: 1565 |
| frames per post (redundancy tx/item) | perEvent | 0.83 | 1.15 | ok | 20: 10.71, 80: 34.72, 200: 64.55, 500: 161 |
| frames induced by one post | perEvent | 0.79 | 1.15 | ok | 20: 16.20, 80: 62.20, 200: 108, 500: 207 |
| frames induced by one reply | perEvent | 0.79 | 1.15 | ok | 20: 16.20, 80: 62.40, 200: 109, 500: 208 |
| frames induced by one vote | perEvent | 0.74 | 1.15 | ok | 20: 14.60, 80: 31.20, 200: 53.80, 500: 172 |
| frames induced by one cold login | perEvent | 0.80 | 1.15 | ok | 20: 44.40, 80: 139, 200: 265, 500: 596 |
| frames induced by one synced login | perEvent | 0.94 | 1.15 | ok | 20: 2.40, 80: 17.00, 200: 16.60, 500: 63.80 |

wall 801.8s | system CPU mean 86% peak 100% of 24 logical cores | children used 9305.3s CPU = 11.61 cores avg | peak parallel jobs 5 (22 threads)

Budget check: regression guard [regression-guard] - 131 pass, 0 FAIL, 0 not measured

| verdict | budget | tier | limit | measured | gate |
|---|---|---|---|---|---|
| pass | convergence.postsPct @20 | 20 | >= 69 | 100 |  |
| pass | convergence.postsPct @80 | 80 | >= 69 | 100 |  |
| pass | convergence.postsPct @200 | 200 | >= 68.93 | 99.9 |  |
| pass | convergence.postsPct @500 | 500 | >= 68.17 | 98.8 |  |
| pass | convergence.repliesPct @20 | 20 | >= 69 | 100 |  |
| pass | convergence.repliesPct @80 | 80 | >= 69 | 100 |  |
| pass | convergence.repliesPct @200 | 200 | >= 68.82 | 99.7 |  |
| pass | convergence.repliesPct @500 | 500 | >= 67.67 | 98.1 |  |
| pass | convergence.votesPct @20 | 20 | >= 69 | 100 |  |
| pass | convergence.votesPct @80 | 80 | >= 68.98 | 100.0 |  |
| pass | convergence.votesPct @200 | 200 | >= 68.56 | 99.4 |  |
| pass | convergence.votesPct @500 | 500 | >= 65.5 | 95.0 |  |
| pass | convergence.authorCertsPct @20 | 20 | >= 69 | 100 |  |
| pass | convergence.authorCertsPct @80 | 80 | >= 68.99 | 100.0 |  |
| pass | convergence.authorCertsPct @200 | 200 | >= 68.75 | 99.6 |  |
| pass | convergence.authorCertsPct @500 | 500 | >= 66.68 | 96.7 |  |
| pass | convergence.digest.largestGroupPct @20 | 20 | >= 69 | 100 |  |
| pass | convergence.digest.largestGroupPct @80 | 80 | >= 68.74 | 99.6 |  |
| pass | convergence.digest.largestGroupPct @200 | 200 | >= 67 | 97.2 |  |
| pass | convergence.digest.largestGroupPct @500 | 500 | >= 53.78 | 78.3 |  |
| pass | avgClientTxBps @20 | 20 | <= 16.39 | 11.1 |  |
| pass | avgClientTxBps @80 | 80 | <= 41.74 | 30.6 |  |
| pass | avgClientTxBps @200 | 200 | <= 52.29 | 38.7 |  |
| pass | avgClientTxBps @500 | 500 | <= 91.55 | 68.9 |  |
| pass | maxClientTxBps @20 | 20 | <= 1724 | 1288 |  |
| pass | maxClientTxBps @80 | 80 | <= 1957 | 1467 |  |
| pass | maxClientTxBps @200 | 200 | <= 1959 | 1468 |  |
| pass | maxClientTxBps @500 | 500 | <= 1974 | 1480 |  |
| pass | maxClientRxBps @20 | 20 | <= 2551 | 1808 |  |
| pass | maxClientRxBps @80 | 80 | <= 3929 | 2868 |  |
| pass | maxClientRxBps @200 | 200 | <= 6476 | 4828 |  |
| pass | maxClientRxBps @500 | 500 | <= 12000 | 9080 |  |
| pass | perClient.txBytesPerSec.avg.p99 @20 | 20 | <= 54.76 | 38.3 |  |
| pass | perClient.txBytesPerSec.avg.p99 @80 | 80 | <= 158.4 | 118 |  |
| pass | perClient.txBytesPerSec.avg.p99 @200 | 200 | <= 225.2 | 169 |  |
| pass | perClient.txBytesPerSec.avg.p99 @500 | 500 | <= 412.9 | 314 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @20 | 20 | <= 0.4734 | 0.326 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @80 | 80 | <= 1.378 | 1.022 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @200 | 200 | <= 1.955 | 1.466 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @500 | 500 | <= 3.508 | 2.660 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @20 | 20 | <= 88.63 | 52.8 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @80 | 80 | <= 248.6 | 176 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @200 | 200 | <= 463.1 | 341 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @500 | 500 | <= 827.9 | 621 |  |
| pass | avgServerDeliveriesPerSec @20 | 20 | <= 8.611 | 5.085 |  |
| pass | avgServerDeliveriesPerSec @80 | 80 | <= 97.8 | 73.7 |  |
| pass | avgServerDeliveriesPerSec @200 | 200 | <= 434.2 | 332 |  |
| pass | avgServerDeliveriesPerSec @500 | 500 | <= 2037 | 1565 |  |
| pass | txPackets @20 | 20 | <= 666.6 | 474 |  |
| pass | txPackets @80 | 80 | <= 6645 | 5073 |  |
| pass | txPackets @200 | 200 | <= 21070 | 16170 |  |
| pass | txPackets @500 | 500 | <= 91050 | 70000 |  |
| pass | steadyState.avgClientTxBps @20 | 20 | <= 6.79 | 1.916 |  |
| pass | steadyState.avgClientTxBps @80 | 80 | <= 14.2 | 4.881 |  |
| pass | steadyState.avgClientTxBps @200 | 200 | <= 53.74 | 20.7 |  |
| pass | steadyState.avgClientTxBps @500 | 500 | <= 185.5 | 73.4 |  |
| pass | throttlesHit @20 | 20 | <= 20 | 0.000 |  |
| pass | throttlesHit @80 | 80 | <= 21.17 | 0.900 |  |
| pass | throttlesHit @200 | 200 | <= 43.01 | 17.7 |  |
| pass | throttlesHit @500 | 500 | <= 175.9 | 120 |  |
| pass | whisper.toOfflinePackets @20 | 20 | <= 5 | 0.000 |  |
| pass | whisper.toOfflinePackets @80 | 80 | <= 5 | 0.000 |  |
| pass | whisper.toOfflinePackets @200 | 200 | <= 5 | 0.000 |  |
| pass | whisper.toOfflinePackets @500 | 500 | <= 5 | 0.000 |  |
| pass | amplification.redundancy.posts.redundancyFactor.mean @20 | 20 | <= 2.201 | 1.616 |  |
| pass | amplification.redundancy.posts.redundancyFactor.mean @80 | 80 | <= 2.599 | 1.922 |  |
| pass | amplification.redundancy.posts.redundancyFactor.mean @200 | 200 | <= 2.874 | 2.134 |  |
| pass | amplification.redundancy.posts.redundancyFactor.mean @500 | 500 | <= 3.349 | 2.499 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @20 | 20 | <= 1.832 | 1.332 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @80 | 80 | <= 2.254 | 1.657 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @200 | 200 | <= 2.567 | 1.898 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @500 | 500 | <= 2.909 | 2.161 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @20 | 20 | <= 1.648 | 1.191 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @80 | 80 | <= 1.698 | 1.229 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @200 | 200 | <= 1.703 | 1.233 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @500 | 500 | <= 1.646 | 1.189 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @20 | 20 | <= 1.784 | 1.295 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @80 | 80 | <= 1.75 | 1.269 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @200 | 200 | <= 1.745 | 1.265 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @500 | 500 | <= 1.693 | 1.225 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @20 | 20 | <= 18.92 | 10.7 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @80 | 80 | <= 50.14 | 34.7 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @200 | 200 | <= 88.92 | 64.5 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @500 | 500 | <= 214.7 | 161 |  |
| pass | amplification.duplicates.duplicateRatio @20 | 20 | <= 0.3331 | 0.233 |  |
| pass | amplification.duplicates.duplicateRatio @80 | 80 | <= 0.3878 | 0.275 |  |
| pass | amplification.duplicates.duplicateRatio @200 | 200 | <= 0.414 | 0.295 |  |
| pass | amplification.duplicates.duplicateRatio @500 | 500 | <= 0.4469 | 0.321 |  |
| pass | amplification.overhead.wireBytesPerContentByte @20 | 20 | <= 95.95 | 58.4 |  |
| pass | amplification.overhead.wireBytesPerContentByte @80 | 80 | <= 273.5 | 195 |  |
| pass | amplification.overhead.wireBytesPerContentByte @200 | 200 | <= 478.5 | 353 |  |
| pass | amplification.overhead.wireBytesPerContentByte @500 | 500 | <= 1203 | 910 |  |
| pass | amplification.fanOut.maxDirectFanOut @20 | 20 | <= 21.38 | 12.6 |  |
| pass | amplification.fanOut.maxDirectFanOut @80 | 80 | <= 23.2 | 14.0 |  |
| pass | amplification.fanOut.maxDirectFanOut @200 | 200 | <= 23.2 | 14.0 |  |
| pass | amplification.fanOut.maxDirectFanOut @500 | 500 | <= 23.2 | 14.0 |  |
| pass | propagation.posts.to90pct.p50 @20 | 20 | <= 27.56 | 17.4 |  |
| pass | propagation.posts.to90pct.p50 @80 | 80 | <= 34.41 | 22.6 |  |
| pass | propagation.posts.to90pct.p50 @200 | 200 | <= 41.92 | 28.4 |  |
| pass | propagation.posts.to90pct.p50 @500 | 500 | <= 52.48 | 36.5 |  |
| pass | coldJoiners.catchUpAllSec.p50 @20 | 20 | <= 19.55 | 11.2 |  |
| pass | coldJoiners.catchUpAllSec.p50 @80 | 80 | <= 31.31 | 20.2 |  |
| pass | coldJoiners.catchUpAllSec.p50 @200 | 200 | <= 50.85 | 35.3 |  |
| pass | coldJoiners.catchUpAllSec.p50 @500 | 500 | <= 81.36 | 58.7 |  |
| pass | micro:post.frames @20 | 20 | <= 42.17 | 16.2 |  |
| pass | micro:post.frames @80 | 80 | <= 123.9 | 62.2 |  |
| pass | micro:post.frames @200 | 200 | <= 195.6 | 108 |  |
| pass | micro:post.frames @500 | 500 | <= 328 | 207 |  |
| pass | micro:reply.frames @20 | 20 | <= 42.17 | 16.2 |  |
| pass | micro:reply.frames @80 | 80 | <= 123.9 | 62.4 |  |
| pass | micro:reply.frames @200 | 200 | <= 199.2 | 109 |  |
| pass | micro:reply.frames @500 | 500 | <= 344.8 | 208 |  |
| pass | micro:vote.frames @20 | 20 | <= 40.23 | 14.6 |  |
| pass | micro:vote.frames @80 | 80 | <= 71.28 | 31.2 |  |
| pass | micro:vote.frames @200 | 200 | <= 113.8 | 53.8 |  |
| pass | micro:vote.frames @500 | 500 | <= 271.2 | 172 |  |
| pass | micro:votechange.frames @20 | 20 | <= 42.87 | 17.4 |  |
| pass | micro:votechange.frames @80 | 80 | <= 83.37 | 42.0 |  |
| pass | micro:votechange.frames @200 | 200 | <= 95.12 | 50.4 |  |
| pass | micro:votechange.frames @500 | 500 | <= 351.1 | 211 |  |
| pass | micro:coldlogin.frames @20 | 20 | <= 76.6 | 44.4 |  |
| pass | micro:coldlogin.frames @80 | 80 | <= 218.5 | 139 |  |
| pass | micro:coldlogin.frames @200 | 200 | <= 407.2 | 265 |  |
| pass | micro:coldlogin.frames @500 | 500 | <= 904 | 596 |  |
| pass | micro:offline.frames @20 | 20 | <= 56.45 | 17.0 |  |
| pass | micro:offline.frames @200 | 200 | <= 69.19 | 21.4 |  |
| pass | micro:syncedlogin.frames @20 | 20 | <= 13.6 | 2.400 |  |
| pass | micro:idle.framesPerClientPer5Min @20 | 20 | <= 5.893 | 2.994 |  |
| pass | micro:idle.framesPerClientPer5Min @80 | 80 | <= 6.626 | 3.558 |  |
| pass | micro:idle.framesPerClientPer5Min @200 | 200 | <= 6.576 | 3.520 |  |
| pass | micro:idle.framesPerClientPer5Min @500 | 500 | <= 6.596 | 3.535 |  |

Budget check: target budgets [target] - 87 pass, 47 FAIL, 0 not measured

| verdict | budget | tier | limit | measured | gate |
|---|---|---|---|---|---|
| pass | H1 no AddonMessageThrottle results | 20 | <= 0 | 0.000 | hard |
| FAIL | H1 no AddonMessageThrottle results | 80 | <= 0 | 9.000 | hard |
| FAIL | H1 no AddonMessageThrottle results | 200 | <= 0 | 63.0 | hard |
| FAIL | H1 no AddonMessageThrottle results | 500 | <= 0 | 246 | hard |
| pass | H2 no whispers to offline targets | 20 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 80 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 200 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 500 | <= 0 | 0.000 | hard |
| pass | H2b no whispers to a peer that just went offline | 20 | <= 0 | 0.000 | hard |
| pass | H2b no whispers to a peer that just went offline | 80 | <= 0 | 0.000 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 200 | <= 0 | 18.0 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 500 | <= 0 | 17.0 | hard |
| pass | H3 no sends during lockdown | 20 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 80 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 200 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 500 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 20 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 80 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 200 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 500 | <= 0 | 0.000 | hard |
| pass | H5 posts converged | 20 | >= 99 | 100 | hard |
| pass | H5 posts converged | 80 | >= 99 | 100 | hard |
| pass | H5 posts converged | 200 | >= 99 | 99.7 | hard |
| FAIL | H5 posts converged | 500 | >= 99 | 92.3 | hard |
| pass | H5 replies converged | 20 | >= 99 | 100 | hard |
| pass | H5 replies converged | 80 | >= 99 | 100 | hard |
| pass | H5 replies converged | 200 | >= 99 | 99.4 | hard |
| FAIL | H5 replies converged | 500 | >= 99 | 91.3 | hard |
| pass | H5 votes converged | 20 | >= 99 | 100 | hard |
| pass | H5 votes converged | 80 | >= 99 | 99.8 | hard |
| FAIL | H5 votes converged | 200 | >= 99 | 98.7 | hard |
| FAIL | H5 votes converged | 500 | >= 99 | 83.5 | hard |
| pass | H5 author certs converged | 20 | >= 99 | 100 | hard |
| pass | H5 author certs converged | 80 | >= 99 | 99.9 | hard |
| pass | H5 author certs converged | 200 | >= 99 | 99.3 | hard |
| FAIL | H5 author certs converged | 500 | >= 99 | 88.2 | hard |
| pass | H6 one digest in steady state | 20 | >= 100 | 100 | hard |
| FAIL | H6 one digest in steady state | 80 | >= 100 | 96.3 | hard |
| FAIL | H6 one digest in steady state | 200 | >= 100 | 95.0 | hard |
| FAIL | H6 one digest in steady state | 500 | >= 100 | 36.6 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 20 | <= 800 | 1923 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 80 | <= 800 | 1981 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 200 | <= 800 | 1994 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 500 | <= 800 | 2009 | hard |
| pass | R1 non-whisper messages, 60 s window, p99 client | 20 | <= 0.25 | 0.247 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 80 | <= 0.25 | 0.537 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 200 | <= 0.25 | 0.495 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 500 | <= 0.25 | 0.643 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 20 | <= 5 | 10.6 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 80 | <= 5 | 15.1 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 200 | <= 5 | 16.8 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 500 | <= 5 | 17.9 |  |
| pass | R3 bytes per client, p99 sustained | 20 | <= 200 | 38.3 |  |
| pass | R3 bytes per client, p99 sustained | 80 | <= 200 | 118 |  |
| pass | R3 bytes per client, p99 sustained | 200 | <= 200 | 169 |  |
| FAIL | R3 bytes per client, p99 sustained | 500 | <= 200 | 314 |  |
| pass | R4 bytes per client, mean | 20 | <= 50 | 11.1 |  |
| pass | R4 bytes per client, mean | 80 | <= 50 | 30.6 |  |
| pass | R4 bytes per client, mean | 200 | <= 50 | 38.7 |  |
| FAIL | R4 bytes per client, mean | 500 | <= 50 | 68.9 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 20 | <= 0.25 | 0.450 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 80 | <= 0.25 | 2.258 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 200 | <= 0.25 | 3.443 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 500 | <= 0.25 | 4.555 |  |
| pass | R6 distinct whisper targets per minute, p99 client | 20 | <= 6 | 5.400 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 80 | <= 6 | 12.4 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 200 | <= 6 | 19.3 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 500 | <= 6 | 24.6 |  |
| FAIL | S1 per-client bytes do not grow with N | all | <= 0.15 | 0.548 |  |
| FAIL | S1b per-client messages do not grow with N | all | <= 0.15 | 0.534 |  |
| pass | S2 post redundancy, mean | 20 | <= 2 | 1.616 |  |
| pass | S2 post redundancy, mean | 80 | <= 2 | 1.922 |  |
| FAIL | S2 post redundancy, mean | 200 | <= 2 | 2.134 |  |
| FAIL | S2 post redundancy, mean | 500 | <= 2 | 2.499 |  |
| pass | S2 post redundancy, p95 | 20 | <= 4 | 2.327 |  |
| pass | S2 post redundancy, p95 | 80 | <= 4 | 3.247 |  |
| FAIL | S2 post redundancy, p95 | 200 | <= 4 | 4.097 |  |
| FAIL | S2 post redundancy, p95 | 500 | <= 4 | 5.197 |  |
| pass | S2 reply redundancy, mean | 20 | <= 2 | 1.332 |  |
| pass | S2 reply redundancy, mean | 80 | <= 2 | 1.657 |  |
| pass | S2 reply redundancy, mean | 200 | <= 2 | 1.898 |  |
| FAIL | S2 reply redundancy, mean | 500 | <= 2 | 2.161 |  |
| pass | S2 reply redundancy, p95 | 20 | <= 4 | 1.769 |  |
| pass | S2 reply redundancy, p95 | 80 | <= 4 | 2.294 |  |
| pass | S2 reply redundancy, p95 | 200 | <= 4 | 3.097 |  |
| pass | S2 reply redundancy, p95 | 500 | <= 4 | 3.236 |  |
| pass | S2 vote redundancy, mean | 20 | <= 2 | 1.191 |  |
| pass | S2 vote redundancy, mean | 80 | <= 2 | 1.229 |  |
| pass | S2 vote redundancy, mean | 200 | <= 2 | 1.233 |  |
| pass | S2 vote redundancy, mean | 500 | <= 2 | 1.189 |  |
| pass | S2 vote redundancy, p95 | 20 | <= 4 | 1.738 |  |
| pass | S2 vote redundancy, p95 | 80 | <= 4 | 1.632 |  |
| pass | S2 vote redundancy, p95 | 200 | <= 4 | 1.681 |  |
| pass | S2 vote redundancy, p95 | 500 | <= 4 | 1.647 |  |
| pass | S2 cert redundancy, mean | 20 | <= 2 | 1.295 |  |
| pass | S2 cert redundancy, mean | 80 | <= 2 | 1.269 |  |
| pass | S2 cert redundancy, mean | 200 | <= 2 | 1.265 |  |
| pass | S2 cert redundancy, mean | 500 | <= 2 | 1.225 |  |
| pass | S2 cert redundancy, p95 | 20 | <= 4 | 1.879 |  |
| pass | S2 cert redundancy, p95 | 80 | <= 4 | 1.770 |  |
| pass | S2 cert redundancy, p95 | 200 | <= 4 | 1.764 |  |
| pass | S2 cert redundancy, p95 | 500 | <= 4 | 1.699 |  |
| pass | S3 duplicate-receive ratio | 20 | <= 0.5 | 0.233 |  |
| pass | S3 duplicate-receive ratio | 80 | <= 0.5 | 0.275 |  |
| pass | S3 duplicate-receive ratio | 200 | <= 0.5 | 0.295 |  |
| pass | S3 duplicate-receive ratio | 500 | <= 0.5 | 0.321 |  |
| pass | S4 cold joiner served by few peers | 20 | <= 2 | 1.400 |  |
| pass | S4 cold joiner served by few peers | 80 | <= 2 | 1.000 |  |
| pass | S4 cold joiner served by few peers | 200 | <= 2 | 1.400 |  |
| pass | S4 cold joiner served by few peers | 500 | <= 2 | 2.000 |  |
| pass | S5 cold joiner cost per missing item | 20 | <= 3 | 2.502 |  |
| pass | S5 cold joiner cost per missing item | 80 | <= 3 | 2.044 |  |
| pass | S5 cold joiner cost per missing item | 200 | <= 3 | 2.069 |  |
| pass | S5 cold joiner cost per missing item | 500 | <= 3 | 2.546 |  |
| pass | S6 one post costs <= 2 frames per online node | 20 | <= 2 | 0.853 |  |
| pass | S6 one post costs <= 2 frames per online node | 80 | <= 2 | 0.787 |  |
| pass | S6 one post costs <= 2 frames per online node | 200 | <= 2 | 0.544 |  |
| pass | S6 one post costs <= 2 frames per online node | 500 | <= 2 | 0.415 |  |
| pass | S6 one reply costs <= 2 frames per online node | 20 | <= 2 | 0.853 |  |
| pass | S6 one reply costs <= 2 frames per online node | 80 | <= 2 | 0.790 |  |
| pass | S6 one reply costs <= 2 frames per online node | 200 | <= 2 | 0.547 |  |
| pass | S6 one reply costs <= 2 frames per online node | 500 | <= 2 | 0.417 |  |
| pass | S6 one vote costs <= 2 frames per online node | 20 | <= 2 | 0.768 |  |
| pass | S6 one vote costs <= 2 frames per online node | 80 | <= 2 | 0.395 |  |
| pass | S6 one vote costs <= 2 frames per online node | 200 | <= 2 | 0.270 |  |
| pass | S6 one vote costs <= 2 frames per online node | 500 | <= 2 | 0.345 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 20 | <= 1 | 3.217 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 80 | <= 1 | 3.804 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 200 | <= 1 | 3.880 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 500 | <= 1 | 3.865 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 20 | <= 1 | 1.036 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 80 | <= 1 | 1.011 |  |
| pass | S7b idle traffic is non-increasing after the settle | 200 | <= 1 | 1.000 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 500 | <= 1 | 1.002 |  |
