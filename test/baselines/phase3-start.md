
### Headline (legacy fields)

| tier | seeds | posts % | avg TX B/s | peak TX B/s | peak RX B/s | deliv/s | TX pkts | wall s |
|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 100.0 [100.0..100.0] | 11.1 [7.8..15.7] | 1,299 [1,086..1,443] | 1,884 [930..2,981] | 5.0 [3.8..6.1] | 478 [341..651] | 0.5 [0.4..0.6] |
| 80 | 10 | 100.0 [99.9..100.0] | 30.3 [26.3..37.4] | 1,464 [1,444..1,485] | 2,724 [2,396..3,300] | 68.7 [64.0..74.5] | 5,035 [4,376..6,140] | 2.9 [2.3..3.7] |
| 200 | 10 | 99.9 [99.8..100.0] | 39.0 [36.6..48.6] | 1,474 [1,458..1,486] | 4,430 [2,520..8,768] | 308.1 [276.0..323.4] | 16,372 [15,248..20,335] | 5.6 [4.7..6.6] |
| 500 | 10 | 98.0 [93.5..100.0] | 70.9 [63.3..77.9] | 1,481 [1,471..1,503] | 11,232 [5,426..16,066] | 1,371.1 [1,277.8..1,503.4] | 71,969 [64,160..79,010] | 15.1 [14.0..17.3] |

### Convergence at end of run

| tier | seeds | posts % | replies % | votes % | author certs % | all certs % | has all % | digests | largest digest grp % | post->90% s (p50) | cold catch-up s (p50) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 65.3 [52.5..76.3] | 100.0 [100.0..100.0] | 1 [1..1] | 100.0 [100.0..100.0] | 17.4 [5.5..33.5] | 11.2 [2.2..24.9] |
| 80 | 10 | 100.0 [99.9..100.0] | 99.9 [99.4..100.0] | 99.9 [99.3..100.0] | 100.0 [99.5..100.0] | 59.6 [51.9..63.0] | 99.9 [98.8..100.0] | 1 [1..2] | 99.9 [98.8..100.0] | 24.6 [16.3..37.0] | 19.7 [11.1..25.8] |
| 200 | 10 | 99.9 [99.8..100.0] | 99.8 [99.5..100.0] | 99.6 [99.2..99.9] | 99.8 [99.6..99.9] | 47.0 [43.1..50.2] | 97.1 [94.5..98.5] | 7 [4..10] | 97.1 [94.5..98.5] | 27.9 [18.8..34.0] | 34.8 [24.6..43.0] |
| 500 | 10 | 98.0 [93.5..100.0] | 94.6 [87.3..99.7] | 88.6 [75.2..97.5] | 92.1 [82.8..98.4] | 34.7 [30.9..37.5] | 32.9 [0.0..92.8] | 143 [37..249] | 64.5 [22.8..92.8] | 50.9 [28.5..72.5] | 59.1 [27.7..108.3] |

### Per-client load

| tier | seeds | TX B/s p50 | TX B/s p99 | TX msg/s p99 | RX B/s p99 | RX msg/s p99 | steady B/s/client | steady msg/s/client | throttle hits | whisper->offline |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 8.6 [3.7..12.9] | 37.8 [25.6..50.7] | 0.33 [0.21..0.43] | 51 [40..95] | 0.44 [0.32..0.76] | 2.0 [0.2..5.1] | 0.022 [0.003..0.048] | 0 [0..0] | 0 [0..0] |
| 80 | 10 | 25.3 [21.4..32.9] | 120.5 [95.5..151.9] | 1.03 [0.84..1.28] | 171 [147..194] | 1.53 [1.30..1.76] | 5.0 [3.6..6.1] | 0.055 [0.043..0.064] | 1 [0..9] | 0 [0..0] |
| 200 | 10 | 26.6 [22.5..40.2] | 181.0 [133.3..215.8] | 1.56 [1.20..1.85] | 309 [270..336] | 2.81 [2.49..3.04] | 20.2 [10.1..31.5] | 0.188 [0.099..0.294] | 15 [0..55] | 0 [0..0] |
| 500 | 10 | 43.9 [37.3..51.5] | 318.9 [263.1..349.8] | 2.65 [2.17..2.92] | 520 [439..594] | 4.84 [4.19..5.49] | 94.6 [46.3..128.5] | 0.783 [0.401..1.035] | 93 [41..178] | 0 [0..0] |

### Amplification

| tier | seeds | post redund. | reply redund. | vote redund. | cert redund. | max redund. | tx per post | dup rx % | wire B / content B | K per E | control bytes % | max fan-out |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 1.39 [1.11..1.64] | 1.25 [1.06..1.49] | 1.20 [1.08..1.37] | 1.30 [1.13..1.48] | 1.88 [1.42..2.32] | 10 [7..15] | 20.8 [11.0..31.2] | 59 [42..87] | 0.74 [0.61..0.83] | 41.3 [38.7..43.5] | 12 [8..14] |
| 80 | 10 | 1.38 [1.27..1.49] | 1.24 [1.20..1.31] | 1.25 [1.18..1.31] | 1.28 [1.22..1.33] | 2.18 [1.81..2.85] | 32 [27..39] | 21.3 [18.0..24.5] | 193 [168..237] | 0.71 [0.65..0.77] | 32.2 [30.3..35.3] | 14 [14..14] |
| 200 | 10 | 1.35 [1.25..1.44] | 1.23 [1.17..1.30] | 1.25 [1.22..1.30] | 1.28 [1.23..1.32] | 2.62 [1.98..3.54] | 62 [55..83] | 21.3 [19.1..23.1] | 356 [330..441] | 0.75 [0.72..0.78] | 23.9 [22.5..24.7] | 14 [14..14] |
| 500 | 10 | 1.38 [1.24..1.59] | 1.18 [1.10..1.26] | 1.11 [0.92..1.26] | 1.17 [1.04..1.27] | 3.07 [2.13..6.12] | 177 [147..198] | 21.2 [19.9..23.3] | 936 [836..1,029] | 0.80 [0.75..0.82] | 23.6 [22.0..25.5] | 14 [14..14] |

mean [min..max] across seeds

### Per-event network cost (micro-scenarios: run with the event minus its control run)

| tier | event | seeds | window | frames induced | bytes induced | deliveries induced | frames / online node | whole-run frames | notes |
|---|---|---|---|---|---|---|---|---|---|
| 20 | post | 5 | 30 s | 17 ± 5 [2..29] | 2,119 ± 614 [268..3,856] | 45 ± 10 [12..71] | 0.88 [0.11..1.53] | 18 ± 3 [10..31] |  |
| 20 | reply | 5 | 30 s | 17 ± 5 [2..29] | 1,799 ± 540 [206..3,368] | 45 ± 10 [12..71] | 0.88 [0.11..1.53] | 18 ± 3 [10..31] |  |
| 20 | vote | 5 | 30 s | 15 ± 4 [2..27] | 1,444 ± 458 [163..2,872] | 40 ± 9 [12..62] | 0.77 [0.11..1.42] | 19 ± 4 [10..33] |  |
| 20 | votechange | 5 | 30 s | 18 ± 4 [8..29] | 1,929 ± 466 [892..3,186] | 38 ± 4 [24..50] | 0.93 [0.42..1.53] | 21 ± 3 [12..27] |  |
| 20 | roster | 5 | 30 s | 0 ± 0 [0..0] (noise) | 0 ± 0 [0..0] (noise) | 0 ± 0 [0..0] (noise) | 0.00 [0.00..0.00] | 0 ± 0 [0..0] |  |
| 20 | coldlogin | 5 | 75 s | 44 ± 5 [35..62] | 4,895 ± 518 [3,937..6,760] | 62 ± 11 [44..103] | 2.32 [1.84..3.26] | 43 ± 5 [35..62] | 2.5 [2.1..2.8] frames/missing item, served by 1.4 [1.0..2.0] peers |
| 20 | offline | 5 | 75 s | 17 ± 7 [0..37] | 1,843 ± 807 [0..4,134] | 17 ± 7 [0..37] | 0.94 [0.00..2.06] | 17 ± 7 [0..37] | 0.9 [0.0..2.2] frames/missing item, served by 0.6 [0.0..1.0] peers |
| 20 | syncedlogin | 5 | 30 s | 3 ± 0 [2..4] | 202 ± 27 [144..288] | 10 ± 0 [10..11] | 0.15 [0.11..0.21] | 2 ± 0 [1..3] |  |
| 80 | post | 5 | 30 s | 77 ± 25 [23..156] | 9,601 ± 2,911 [3,008..18,043] | 222 ± 42 [99..355] | 0.98 [0.29..1.97] | 72 ± 17 [30..135] |  |
| 80 | reply | 5 | 30 s | 77 ± 25 [23..156] | 8,527 ± 2,752 [2,574..16,789] | 222 ± 42 [99..355] | 0.98 [0.29..1.97] | 71 ± 17 [29..135] |  |
| 80 | vote | 5 | 30 s | 39 ± 6 [19..50] | 3,944 ± 664 [1,819..5,438] | 142 ± 22 [95..213] | 0.49 [0.24..0.63] | 83 ± 10 [62..115] |  |
| 80 | votechange | 5 | 30 s | 48 ± 15 [20..106] | 5,462 ± 1,850 [1,856..12,544] | 128 ± 20 [101..207] | 0.60 [0.25..1.34] | 85 ± 16 [39..136] |  |
| 80 | roster | 5 | 30 s | 2 ± 1 [0..5] (noise) | 130 ± 62 [0..360] (noise) | 8 ± 4 [0..21] | 0.02 [0.00..0.06] | -1 ± 2 [-7..4] |  |
| 80 | coldlogin | 5 | 75 s | 140 ± 4 [131..151] | 16,047 ± 336 [15,277..17,192] | 209 ± 51 [131..391] | 1.77 [1.66..1.91] | 140 ± 4 [132..152] | 2.1 [1.9..2.2] frames/missing item, served by 1.4 [1.0..2.0] peers |
| 80 | offline | 5 | 75 s | 5 ± 4 [0..21] (noise) | 574 ± 540 [0..2,732] (noise) | 11 ± 7 [0..34] (noise) | 0.06 [0.00..0.27] | 4 ± 4 [0..21] | 0.1 [0.0..0.3] frames/missing item, served by 0.2 [0.0..1.0] peers |
| 80 | syncedlogin | 5 | 30 s | 10 ± 7 [3..38] (noise) | 1,029 ± 813 [216..4,282] (noise) | 16 ± 6 [3..38] | 0.13 [0.04..0.48] | 12 ± 7 [2..38] |  |
| 200 | post | 5 | 30 s | 87 ± 22 [23..150] | 11,680 ± 2,915 [3,316..20,239] | 532 ± 106 [218..815] | 0.44 [0.12..0.75] | 141 ± 16 [104..183] |  |
| 200 | reply | 5 | 30 s | 79 ± 21 [24..149] | 9,383 ± 2,625 [2,714..18,408] | 470 ± 73 [219..625] | 0.40 [0.12..0.75] | 125 ± 14 [96..175] |  |
| 200 | vote | 5 | 30 s | 43 ± 24 [-4..122] (noise) | 4,477 ± 2,799 [-1,550..13,836] (noise) | 350 ± 49 [215..490] | 0.21 [-0.02..0.61] | 115 ± 25 [43..167] |  |
| 200 | votechange | 5 | 30 s | 43 ± 9 [24..71] | 5,220 ± 1,138 [2,842..8,415] | 264 ± 75 [-13..419] | 0.22 [0.12..0.36] | 169 ± 11 [138..200] |  |
| 200 | roster | 5 | 30 s | 0 ± 1 [-5..3] (noise) | 8 ± 122 [-469..219] (noise) | 4 ± 5 [-13..15] (noise) | 0.00 [-0.03..0.02] | 6 ± 5 [0..25] |  |
| 200 | coldlogin | 5 | 75 s | 232 ± 21 [151..264] | 26,328 ± 2,777 [15,517..30,280] | 548 ± 71 [374..708] | 1.17 [0.76..1.33] | 232 ± 17 [166..259] | 1.8 [1.2..2.1] frames/missing item, served by 3.2 [2.0..7.0] peers |
| 200 | offline | 5 | 75 s | 13 ± 16 [-36..54] (noise) | 1,123 ± 2,298 [-6,313..6,818] (noise) | -12 ± 70 [-279..121] (noise) | 0.06 [-0.18..0.27] | 18 ± 13 [-18..54] | 0.1 [-0.3..0.4] frames/missing item, served by 2.0 [0.0..5.0] peers, 3 [0..9] whispers to the offline player |
| 200 | syncedlogin | 5 | 30 s | 35 ± 20 [3..91] (noise) | 4,035 ± 2,364 [219..11,126] (noise) | 76 ± 28 [18..161] | 0.18 [0.02..0.46] | 36 ± 14 [3..74] |  |
| 500 | post | 5 | 30 s | 280 ± 42 [123..374] | 48,113 ± 7,180 [20,362..60,825] | 1,512 ± 236 [758..2,145] | 0.56 [0.25..0.75] | 287 ± 242 [-212..999] |  |
| 500 | reply | 5 | 30 s | 305 ± 40 [221..456] | 45,549 ± 6,138 [31,216..68,154] | 1,737 ± 287 [1,152..2,733] | 0.61 [0.44..0.91] | 75 ± 426 [-1,454..975] |  |
| 500 | vote | 5 | 30 s | 224 ± 26 [127..266] | 31,664 ± 3,882 [16,987..39,479] | 1,221 ± 114 [861..1,577] | 0.45 [0.25..0.53] | 142 ± 417 [-1,489..879] |  |
| 500 | votechange | 5 | 30 s | 258 ± 26 [176..315] | 37,037 ± 4,112 [24,270..46,508] | 965 ± 117 [695..1,395] | 0.52 [0.35..0.63] | 693 ± 118 [480..1,061] |  |
| 500 | roster | 5 | 30 s | 1 ± 1 [-1..2] (noise) | 88 ± 43 [-73..146] (noise) | 8 ± 2 [3..10] | 0.00 [-0.00..0.00] | 1 ± 0 [1..2] |  |
| 500 | coldlogin | 5 | 75 s | -91 ± 428 [-1,788..494] (noise) | -7,746 ± 52,220 [-215,003..63,784] (noise) | -221 ± 1,036 [-4,330..1,275] (noise) | -0.18 [-3.58..0.99] | -243 ± 569 [-2,490..513] | -0.4 [-7.7..2.1] frames/missing item, served by 2.0 [1.0..4.0] peers |
| 500 | offline | 5 | 75 s | -347 ± 395 [-1,914..208] (noise) | -39,734 ± 47,957 [-230,481..24,995] (noise) | -921 ± 1,114 [-5,344..688] (noise) | -0.70 [-3.84..0.42] | -503 ± 552 [-2,701..171] | -1.5 [-8.2..0.9] frames/missing item, served by 1.8 [1.0..3.0] peers, 4 [0..7] whispers to the offline player |
| 500 | syncedlogin | 5 | 30 s | 56 ± 27 [1..146] (noise) | 6,299 ± 3,289 [-276..17,919] (noise) | 151 ± 74 [20..424] (noise) | 0.11 [0.00..0.29] | 363 ± 171 [31..1,022] |  |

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
| avg TX B/s per client | perClient | 0.56 | 0.15 | SUPERLINEAR | 20: 11.14, 80: 30.27, 200: 39.03, 500: 70.88 |
| avg TX msg/s per client | perClient | 0.54 | 0.15 | SUPERLINEAR | 20: 0.10, 80: 0.26, 200: 0.34, 500: 0.60 |
| p99 RX B/s per client | perClient | 0.72 | 0.15 | SUPERLINEAR | 20: 51.03, 80: 171, 200: 309, 500: 520 |
| steady-state TX B/s per client | perClient | 1.20 | 0.15 | SUPERLINEAR | 20: 1.99, 80: 5.00, 200: 20.22, 500: 94.65 |
| idle frames per client per second | perClient | 0.05 | 0.15 | ok | 20: 0.01, 80: 0.01, 200: 0.01, 500: 0.01 |
| server deliveries/s (network) | network | 1.74 | 2.15 | ok | 20: 5.01, 80: 68.74, 200: 308, 500: 1371 |
| frames per post (redundancy tx/item) | perEvent | 0.87 | 1.15 | ok | 20: 10.14, 80: 32.37, 200: 61.64, 500: 177 |
| frames induced by one post | perEvent | 0.82 | 1.15 | ok | 20: 16.80, 80: 77.40, 200: 87.20, 500: 280 |
| frames induced by one reply | perEvent | 0.83 | 1.15 | ok | 20: 16.80, 80: 77.40, 200: 79.20, 500: 305 |
| frames induced by one vote | perEvent | 0.77 | 1.15 | ok | 20: 14.60, 80: 39.00, 200: 42.60, 500: 224 |
| frames induced by one cold login | perEvent | 0.73 | 1.15 | ok | 20: 44.00, 80: 140, 200: 232 |
| frames induced by one synced login | perEvent | 0.97 | 1.15 | ok | 20: 2.80, 80: 10.00, 200: 35.00, 500: 55.80 |

wall 632.9s | system CPU mean 69% peak 95% of 24 logical cores | children used 8071.8s CPU = 12.75 cores avg | peak parallel jobs 5 (22 threads)

Budget check: target budgets [target] - 92 pass, 42 FAIL, 23 not measured

| verdict | budget | tier | limit | measured | gate |
|---|---|---|---|---|---|
| pass | H1 no AddonMessageThrottle results | 20 | <= 0 | 0.000 | hard |
| FAIL | H1 no AddonMessageThrottle results | 80 | <= 0 | 9.000 | hard |
| FAIL | H1 no AddonMessageThrottle results | 200 | <= 0 | 55.0 | hard |
| FAIL | H1 no AddonMessageThrottle results | 500 | <= 0 | 178 | hard |
| pass | H2 no whispers to offline targets | 20 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 80 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 200 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 500 | <= 0 | 0.000 | hard |
| pass | H2b no whispers to a peer that just went offline | 20 | <= 0 | 0.000 | hard |
| pass | H2b no whispers to a peer that just went offline | 80 | <= 0 | 0.000 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 200 | <= 0 | 9.000 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 500 | <= 0 | 7.000 | hard |
| pass | H3 no sends during lockdown | 20 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 80 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 200 | <= 0 | 0.000 | hard |
| pass | H3 no sends during lockdown | 500 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 20 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 80 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 200 | <= 0 | 0.000 | hard |
| pass | H4 no frame over 255 bytes | 500 | <= 0 | 0.000 | hard |
| pass | H5 posts converged | 20 | >= 99 | 100 | hard |
| pass | H5 posts converged | 80 | >= 99 | 99.9 | hard |
| pass | H5 posts converged | 200 | >= 99 | 99.8 | hard |
| FAIL | H5 posts converged | 500 | >= 99 | 93.5 | hard |
| pass | H5 replies converged | 20 | >= 99 | 100 | hard |
| pass | H5 replies converged | 80 | >= 99 | 99.4 | hard |
| pass | H5 replies converged | 200 | >= 99 | 99.5 | hard |
| FAIL | H5 replies converged | 500 | >= 99 | 87.3 | hard |
| pass | H5 votes converged | 20 | >= 99 | 100 | hard |
| pass | H5 votes converged | 80 | >= 99 | 99.3 | hard |
| pass | H5 votes converged | 200 | >= 99 | 99.2 | hard |
| FAIL | H5 votes converged | 500 | >= 99 | 75.2 | hard |
| pass | H5 author certs converged | 20 | >= 99 | 100 | hard |
| pass | H5 author certs converged | 80 | >= 99 | 99.5 | hard |
| pass | H5 author certs converged | 200 | >= 99 | 99.6 | hard |
| FAIL | H5 author certs converged | 500 | >= 99 | 82.8 | hard |
| pass | H6 one digest in steady state | 20 | >= 100 | 100 | hard |
| FAIL | H6 one digest in steady state | 80 | >= 100 | 98.8 | hard |
| FAIL | H6 one digest in steady state | 200 | >= 100 | 94.5 | hard |
| FAIL | H6 one digest in steady state | 500 | >= 100 | 22.8 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 20 | <= 800 | 1923 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 80 | <= 800 | 1981 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 200 | <= 800 | 2006 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 500 | <= 800 | 2009 | hard |
| pass | R1 non-whisper messages, 60 s window, p99 client | 20 | <= 0.25 | 0.243 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 80 | <= 0.25 | 0.490 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 200 | <= 0.25 | 0.442 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 500 | <= 0.25 | 0.557 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 20 | <= 5 | 10.3 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 80 | <= 5 | 14.0 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 200 | <= 5 | 16.5 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 500 | <= 5 | 17.3 |  |
| pass | R3 bytes per client, p99 sustained | 20 | <= 200 | 37.8 |  |
| pass | R3 bytes per client, p99 sustained | 80 | <= 200 | 121 |  |
| pass | R3 bytes per client, p99 sustained | 200 | <= 200 | 181 |  |
| FAIL | R3 bytes per client, p99 sustained | 500 | <= 200 | 319 |  |
| pass | R4 bytes per client, mean | 20 | <= 50 | 11.1 |  |
| pass | R4 bytes per client, mean | 80 | <= 50 | 30.3 |  |
| pass | R4 bytes per client, mean | 200 | <= 50 | 39.0 |  |
| FAIL | R4 bytes per client, mean | 500 | <= 50 | 70.9 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 20 | <= 0.25 | 0.465 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 80 | <= 0.25 | 2.068 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 200 | <= 0.25 | 3.521 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 500 | <= 0.25 | 4.540 |  |
| pass | R6 distinct whisper targets per minute, p99 client | 20 | <= 6 | 5.300 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 80 | <= 6 | 11.7 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 200 | <= 6 | 16.3 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 500 | <= 6 | 27.5 |  |
| FAIL | S1 per-client bytes do not grow with N | all | <= 0.15 | 0.556 |  |
| FAIL | S1b per-client messages do not grow with N | all | <= 0.15 | 0.541 |  |
| pass | S2 post redundancy, mean | 20 | <= 2 | 1.389 |  |
| pass | S2 post redundancy, mean | 80 | <= 2 | 1.375 |  |
| pass | S2 post redundancy, mean | 200 | <= 2 | 1.347 |  |
| pass | S2 post redundancy, mean | 500 | <= 2 | 1.381 |  |
| pass | S2 post redundancy, p95 | 20 | <= 4 | 1.716 |  |
| pass | S2 post redundancy, p95 | 80 | <= 4 | 2.081 |  |
| pass | S2 post redundancy, p95 | 200 | <= 4 | 2.164 |  |
| pass | S2 post redundancy, p95 | 500 | <= 4 | 2.211 |  |
| pass | S2 reply redundancy, mean | 20 | <= 2 | 1.247 |  |
| pass | S2 reply redundancy, mean | 80 | <= 2 | 1.242 |  |
| pass | S2 reply redundancy, mean | 200 | <= 2 | 1.228 |  |
| pass | S2 reply redundancy, mean | 500 | <= 2 | 1.175 |  |
| pass | S2 reply redundancy, p95 | 20 | <= 4 | 1.591 |  |
| pass | S2 reply redundancy, p95 | 80 | <= 4 | 1.582 |  |
| pass | S2 reply redundancy, p95 | 200 | <= 4 | 1.768 |  |
| pass | S2 reply redundancy, p95 | 500 | <= 4 | 1.594 |  |
| pass | S2 vote redundancy, mean | 20 | <= 2 | 1.199 |  |
| pass | S2 vote redundancy, mean | 80 | <= 2 | 1.245 |  |
| pass | S2 vote redundancy, mean | 200 | <= 2 | 1.250 |  |
| pass | S2 vote redundancy, mean | 500 | <= 2 | 1.112 |  |
| pass | S2 vote redundancy, p95 | 20 | <= 4 | 1.743 |  |
| pass | S2 vote redundancy, p95 | 80 | <= 4 | 1.606 |  |
| pass | S2 vote redundancy, p95 | 200 | <= 4 | 1.795 |  |
| pass | S2 vote redundancy, p95 | 500 | <= 4 | 1.586 |  |
| pass | S2 cert redundancy, mean | 20 | <= 2 | 1.298 |  |
| pass | S2 cert redundancy, mean | 80 | <= 2 | 1.277 |  |
| pass | S2 cert redundancy, mean | 200 | <= 2 | 1.279 |  |
| pass | S2 cert redundancy, mean | 500 | <= 2 | 1.172 |  |
| pass | S2 cert redundancy, p95 | 20 | <= 4 | 1.874 |  |
| pass | S2 cert redundancy, p95 | 80 | <= 4 | 1.733 |  |
| pass | S2 cert redundancy, p95 | 200 | <= 4 | 1.837 |  |
| pass | S2 cert redundancy, p95 | 500 | <= 4 | 1.711 |  |
| pass | S3 duplicate-receive ratio | 20 | <= 0.5 | 0.208 |  |
| pass | S3 duplicate-receive ratio | 80 | <= 0.5 | 0.213 |  |
| pass | S3 duplicate-receive ratio | 200 | <= 0.5 | 0.213 |  |
| pass | S3 duplicate-receive ratio | 500 | <= 0.5 | 0.212 |  |
| pass | S4 cold joiner served by few peers | 20 | <= 2 | 1.400 |  |
| pass | S4 cold joiner served by few peers | 80 | <= 2 | 1.400 |  |
| FAIL | S4 cold joiner served by few peers | 200 | <= 2 | 3.200 |  |
| pass | S4 cold joiner served by few peers | 500 | <= 2 | 2.000 |  |
| pass | S5 cold joiner cost per missing item | 20 | <= 3 | 2.483 |  |
| pass | S5 cold joiner cost per missing item | 80 | <= 3 | 2.053 |  |
| pass | S5 cold joiner cost per missing item | 200 | <= 3 | 1.816 |  |
| pass | S5 cold joiner cost per missing item | 500 | <= 3 | -0.399 (noise) |  |
| pass | S6 one post costs <= 2 frames per online node | 20 | <= 2 | 0.884 |  |
| pass | S6 one post costs <= 2 frames per online node | 80 | <= 2 | 0.980 |  |
| pass | S6 one post costs <= 2 frames per online node | 200 | <= 2 | 0.438 |  |
| pass | S6 one post costs <= 2 frames per online node | 500 | <= 2 | 0.562 |  |
| pass | S6 one reply costs <= 2 frames per online node | 20 | <= 2 | 0.884 |  |
| pass | S6 one reply costs <= 2 frames per online node | 80 | <= 2 | 0.980 |  |
| pass | S6 one reply costs <= 2 frames per online node | 200 | <= 2 | 0.398 |  |
| pass | S6 one reply costs <= 2 frames per online node | 500 | <= 2 | 0.612 |  |
| pass | S6 one vote costs <= 2 frames per online node | 20 | <= 2 | 0.768 |  |
| pass | S6 one vote costs <= 2 frames per online node | 80 | <= 2 | 0.494 |  |
| pass | S6 one vote costs <= 2 frames per online node | 200 | <= 2 | 0.214 (noise) |  |
| pass | S6 one vote costs <= 2 frames per online node | 500 | <= 2 | 0.448 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 20 | <= 1 | 3.217 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 80 | <= 1 | 3.804 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 200 | <= 1 | 3.880 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 500 | <= 1 | 3.865 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 20 | <= 1 | 1.036 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 80 | <= 1 | 1.011 |  |
| pass | S7b idle traffic is non-increasing after the settle | 200 | <= 1 | 1.000 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 500 | <= 1 | 1.002 |  |
| SKIP | H7b no bridge client above 800 B in any second (incl. 40 B/msg) | 20 | <= 800 | not measured | hard |
| SKIP | H7b no bridge client above 800 B in any second (incl. 40 B/msg) | 80 | <= 800 | not measured | hard |
| SKIP | H7b no bridge client above 800 B in any second (incl. 40 B/msg) | 200 | <= 800 | not measured | hard |
| SKIP | H7b no bridge client above 800 B in any second (incl. 40 B/msg) | 500 | <= 800 | not measured | hard |
| SKIP | R1b bridge clients: non-whisper messages, 60 s window, p99 | 20 | <= 0.25 | not measured |  |
| SKIP | R1b bridge clients: non-whisper messages, 60 s window, p99 | 80 | <= 0.25 | not measured |  |
| SKIP | R1b bridge clients: non-whisper messages, 60 s window, p99 | 200 | <= 0.25 | not measured |  |
| SKIP | R1b bridge clients: non-whisper messages, 60 s window, p99 | 500 | <= 0.25 | not measured |  |
| SKIP | R5b bridge clients: whispers, 60 s window, p99 | 20 | <= 0.25 | not measured |  |
| SKIP | R5b bridge clients: whispers, 60 s window, p99 | 80 | <= 0.25 | not measured |  |
| SKIP | R5b bridge clients: whispers, 60 s window, p99 | 200 | <= 0.25 | not measured |  |
| SKIP | R5b bridge clients: whispers, 60 s window, p99 | 500 | <= 0.25 | not measured |  |
| SKIP | R6b bridge clients: distinct whisper targets per minute, p99 | 20 | <= 6 | not measured |  |
| SKIP | R6b bridge clients: distinct whisper targets per minute, p99 | 80 | <= 6 | not measured |  |
| SKIP | R6b bridge clients: distinct whisper targets per minute, p99 | 200 | <= 6 | not measured |  |
| SKIP | R6b bridge clients: distinct whisper targets per minute, p99 | 500 | <= 6 | not measured |  |
| SKIP | S8 per-client bytes do not grow with adoption | all | <= 0.15 | not measured |  |
| SKIP | S8b per-client messages do not grow with adoption | all | <= 0.15 | not measured |  |
| SKIP | S8c bridge clients do not pay more as adoption grows | all | <= 0.15 | not measured |  |
| SKIP | C1 cross-guild reach floor | 20 | >= 90 | not measured |  |
| SKIP | C1 cross-guild reach floor | 80 | >= 90 | not measured |  |
| SKIP | C1 cross-guild reach floor | 200 | >= 90 | not measured |  |
| SKIP | C1 cross-guild reach floor | 500 | >= 90 | not measured |  |
