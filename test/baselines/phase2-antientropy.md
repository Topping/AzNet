
### Headline (legacy fields)

| tier | seeds | posts % | avg TX B/s | peak TX B/s | peak RX B/s | deliv/s | TX pkts | wall s |
|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 100.0 [100.0..100.0] | 11.2 [7.6..15.9] | 1,288 [980..1,443] | 1,808 [1,014..2,981] | 5.1 [3.8..6.2] | 479 [337..655] | 0.5 [0.5..0.6] |
| 80 | 10 | 100.0 [99.9..100.0] | 30.6 [25.5..37.2] | 1,461 [1,436..1,485] | 2,694 [2,163..3,026] | 73.4 [68.7..77.8] | 5,065 [4,257..6,091] | 2.7 [2.2..3.8] |
| 200 | 10 | 99.9 [99.8..100.0] | 39.2 [35.6..46.3] | 1,466 [1,454..1,474] | 5,060 [2,909..8,907] | 332.2 [299.6..350.5] | 16,416 [15,025..19,202] | 6.0 [5.6..6.7] |
| 500 | 10 | 98.4 [94.1..99.9] | 71.6 [65.0..76.2] | 1,480 [1,469..1,502] | 10,425 [6,671..15,947] | 1,546.9 [1,441.4..1,647.5] | 72,709 [65,761..77,625] | 16.0 [13.2..19.8] |

### Convergence at end of run

| tier | seeds | posts % | replies % | votes % | author certs % | all certs % | has all % | digests | largest digest grp % | post->90% s (p50) | cold catch-up s (p50) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 100.0 [100.0..100.0] | 65.3 [52.5..76.3] | 100.0 [100.0..100.0] | 1 [1..1] | 100.0 [100.0..100.0] | 17.0 [5.5..33.5] | 11.2 [2.2..24.9] |
| 80 | 10 | 100.0 [99.9..100.0] | 100.0 [99.8..100.0] | 99.9 [99.3..100.0] | 100.0 [99.7..100.0] | 59.6 [51.9..63.0] | 99.6 [97.5..100.0] | 1 [1..3] | 99.6 [97.5..100.0] | 22.9 [16.0..30.3] | 20.0 [11.1..27.4] |
| 200 | 10 | 99.9 [99.8..100.0] | 99.8 [99.5..100.0] | 99.3 [97.8..99.7] | 99.6 [98.5..99.9] | 46.9 [43.1..50.1] | 93.8 [66.0..98.0] | 9 [5..23] | 93.8 [66.0..98.0] | 29.2 [19.0..40.3] | 35.2 [25.0..44.7] |
| 500 | 10 | 98.4 [94.1..99.9] | 96.6 [89.6..99.6] | 92.5 [80.1..97.6] | 94.9 [86.3..98.6] | 35.7 [33.3..37.8] | 59.3 [0.0..92.4] | 110 [39..222] | 74.2 [47.4..92.4] | 47.2 [26.0..71.8] | 53.9 [16.8..74.7] |

### Per-client load

| tier | seeds | TX B/s p50 | TX B/s p99 | TX msg/s p99 | RX B/s p99 | RX msg/s p99 | steady B/s/client | steady msg/s/client | throttle hits | whisper->offline |
|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 8.8 [4.4..12.9] | 39.2 [25.3..53.4] | 0.33 [0.21..0.45] | 53 [41..95] | 0.44 [0.35..0.76] | 2.3 [0.2..6.3] | 0.026 [0.003..0.067] | 0 [0..0] | 0 [0..0] |
| 80 | 10 | 25.1 [19.3..31.9] | 122.0 [92.4..168.6] | 1.04 [0.81..1.44] | 179 [148..203] | 1.59 [1.32..1.84] | 5.8 [2.5..9.9] | 0.063 [0.034..0.098] | 1 [0..9] | 0 [0..0] |
| 200 | 10 | 27.4 [21.0..34.7] | 180.2 [154.3..223.1] | 1.55 [1.30..1.91] | 335 [286..375] | 2.98 [2.58..3.42] | 25.5 [14.1..49.5] | 0.230 [0.133..0.429] | 14 [0..37] | 0 [0..0] |
| 500 | 10 | 42.9 [37.8..50.4] | 335.0 [299.4..361.1] | 2.78 [2.57..3.05] | 585 [467..656] | 5.25 [4.27..5.84] | 92.4 [63.8..117.5] | 0.775 [0.554..0.951] | 113 [60..260] | 0 [0..0] |

### Amplification

| tier | seeds | post redund. | reply redund. | vote redund. | cert redund. | max redund. | tx per post | dup rx % | wire B / content B | K per E | control bytes % | max fan-out |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 20 | 10 | 1.62 [1.16..1.96] | 1.34 [1.15..1.62] | 1.20 [1.06..1.37] | 1.29 [1.12..1.48] | 2.39 [1.58..3.32] | 11 [7..16] | 23.5 [14.7..33.2] | 59 [42..88] | 0.72 [0.60..0.84] | 40.5 [37.5..43.0] | 12 [8..14] |
| 80 | 10 | 1.91 [1.69..2.19] | 1.69 [1.53..1.89] | 1.25 [1.17..1.31] | 1.28 [1.20..1.32] | 3.38 [2.71..4.37] | 34 [29..41] | 28.3 [24.8..31.6] | 195 [164..236] | 0.69 [0.65..0.74] | 31.4 [29.4..34.1] | 14 [14..14] |
| 200 | 10 | 2.08 [1.82..2.48] | 1.87 [1.70..2.10] | 1.23 [1.19..1.29] | 1.26 [1.22..1.28] | 4.34 [3.30..5.52] | 64 [58..83] | 29.0 [25.3..31.2] | 358 [321..441] | 0.73 [0.69..0.76] | 23.7 [23.1..24.3] | 14 [14..14] |
| 500 | 10 | 2.49 [1.87..3.09] | 2.04 [1.77..2.28] | 1.15 [1.01..1.23] | 1.20 [1.06..1.26] | 7.29 [4.40..13.31] | 175 [148..197] | 31.4 [28.2..33.0] | 945 [859..1,011] | 0.78 [0.75..0.81] | 23.9 [21.7..25.3] | 14 [14..14] |

mean [min..max] across seeds

### Per-event network cost (micro-scenarios: run with the event minus its control run)

| tier | event | seeds | frames induced | bytes induced | deliveries induced | frames / online node | notes |
|---|---|---|---|---|---|---|---|
| 20 | post | 3 | 17 [8..28] | 2,336 [1,072..3,784] | 38 [25..56] | 0.91 [0.42..1.47] |  |
| 20 | reply | 3 | 17 [8..28] | 1,969 [824..3,296] | 38 [25..56] | 0.91 [0.42..1.47] |  |
| 20 | vote | 3 | 19 [8..33] | 1,862 [652..3,484] | 39 [25..61] | 0.98 [0.42..1.74] |  |
| 20 | votechange | 3 | 22 [10..29] | 2,408 [800..3,296] | 45 [27..59] | 1.16 [0.53..1.53] |  |
| 20 | roster | 3 | 0 [0..0] | 0 [0..0] | 0 [0..0] | 0.00 [0.00..0.00] |  |
| 20 | coldlogin | 3 | 41 [35..48] | 4,562 [3,937..5,470] | 50 [40..65] | 2.14 [1.84..2.53] | 2.3 [2.2..2.5] frames/missing item, served by 1.3 [1.0..2.0] peers |
| 20 | offline | 3 | 20 [0..37] | 2,212 [0..4,134] | 20 [0..37] | 1.09 [0.00..2.06] | 1.1 [0.0..2.2] frames/missing item, served by 0.7 [0.0..1.0] peers |
| 20 | syncedlogin | 3 | 1 [1..2] | 96 [72..144] | 2 [2..3] | 0.07 [0.05..0.11] |  |
| 80 | post | 3 | 68 [55..83] | 9,162 [7,738..11,113] | 181 [171..200] | 0.86 [0.70..1.05] |  |
| 80 | reply | 3 | 68 [55..83] | 7,743 [6,264..9,572] | 181 [171..200] | 0.86 [0.70..1.05] |  |
| 80 | vote | 3 | 69 [62..77] | 7,318 [6,228..9,104] | 195 [179..226] | 0.88 [0.78..0.97] |  |
| 80 | votechange | 3 | 95 [79..107] | 10,736 [8,906..11,967] | 238 [206..264] | 1.20 [1.00..1.35] |  |
| 80 | roster | 3 | 2 [1..2] | 120 [72..144] | 8 [5..10] | 0.02 [0.01..0.03] |  |
| 80 | coldlogin | 3 | 146 [142..152] | 16,465 [15,869..17,297] | 258 [142..384] | 1.84 [1.80..1.92] | 2.1 [2.1..2.2] frames/missing item, served by 1.0 [1.0..1.0] peers |
| 80 | offline | 3 | 13 [0..21] | 1,715 [0..2,732] | 13 [0..21] | 0.16 [0.00..0.27] | 0.2 [0.0..0.3] frames/missing item, served by 0.7 [0.0..1.0] peers |
| 80 | syncedlogin | 3 | 6 [2..11] | 640 [144..1,344] | 12 [3..22] | 0.08 [0.03..0.14] |  |
| 200 | post | 3 | 144 [126..154] | 21,455 [19,939..23,246] | 706 [375..1,171] | 0.72 [0.63..0.77] |  |
| 200 | reply | 3 | 146 [132..154] | 18,806 [18,325..19,748] | 708 [381..1,171] | 0.74 [0.66..0.77] |  |
| 200 | vote | 3 | 144 [109..187] | 17,737 [12,958..24,035] | 485 [293..802] | 0.72 [0.55..0.94] |  |
| 200 | votechange | 3 | 49 [-58..120] | 5,488 [-9,436..14,567] | 153 [-208..385] | 0.25 [-0.29..0.60] |  |
| 200 | roster | 3 | 5 [-2..15] | 558 [-239..1,693] | 8 [-10..19] | 0.03 [-0.01..0.08] |  |
| 200 | coldlogin | 3 | 226 [156..262] | 26,336 [19,647..29,934] | 691 [444..898] | 1.14 [0.78..1.32] | 1.7 [1.2..2.0] frames/missing item, served by 1.3 [1.0..2.0] peers |
| 200 | offline | 3 | -11 [-54..23] | -821 [-4,636..2,704] | -2 [-129..70] | -0.06 [-0.27..0.12] | -0.1 [-0.4..0.2] frames/missing item, served by 0.7 [0.0..1.0] peers, 1 [0..2] whispers to the offline player |
| 200 | syncedlogin | 3 | 3 [-7..13] | 372 [-769..1,666] | 69 [43..120] | 0.02 [-0.04..0.07] |  |
| 500 | post | 3 | 958 [397..1,303] | 134,881 [58,006..179,528] | 2,533 [2,025..2,814] | 1.92 [0.80..2.61] |  |
| 500 | reply | 3 | 1,118 [652..1,450] | 145,333 [82,791..187,462] | 2,799 [2,470..3,088] | 2.24 [1.31..2.91] |  |
| 500 | vote | 3 | 671 [549..735] | 88,302 [70,939..101,147] | -683 [-2,758..1,603] | 1.34 [1.10..1.47] |  |
| 500 | votechange | 3 | 319 [-15..494] | 59,541 [25,489..80,690] | 367 [-1,695..2,411] | 0.64 [-0.03..0.99] |  |
| 500 | roster | 3 | 10 [1..21] | 928 [73..1,927] | -13 [-68..25] | 0.02 [0.00..0.04] |  |
| 500 | coldlogin | 3 | 507 [25..1,165] | 61,606 [12,257..138,651] | 550 [158..1,241] | 1.02 [0.05..2.33] | 2.2 [0.1..5.0] frames/missing item, served by 5.0 [3.0..6.0] peers |
| 500 | offline | 3 | 525 [262..977] | 57,196 [31,178..106,857] | 1,002 [-84..1,998] | 1.05 [0.53..1.96] | 2.2 [1.1..4.2] frames/missing item, served by 3.0 [2.0..5.0] peers, 17 [1..33] whispers to the offline player |
| 500 | syncedlogin | 3 | 306 [145..577] | 31,950 [12,703..61,064] | 757 [306..1,230] | 0.61 [0.29..1.16] |  |

| tier | seeds | idle frames/s (network) | frames/client/5 min | ... after 10 min settle | trend after settle | B/s/client | last third / first third | distinct digests at end |
|---|---|---|---|---|---|---|---|---|
| 20 | 3 | 0.20 [0.19..0.21] | 3.0 [2.9..3.1] | 3.2 [3.0..3.4] | 1.04 [0.84..1.27] | 0.7 [0.6..0.7] | 0.86 [0.83..0.88] | 1 [1..1] |
| 80 | 3 | 0.95 [0.95..0.95] | 3.6 [3.6..3.6] | 3.8 [3.8..3.9] | 1.01 [0.99..1.03] | 0.8 [0.8..0.8] | 0.87 [0.86..0.89] | 1 [1..1] |
| 200 | 3 | 2.35 [2.33..2.37] | 3.5 [3.5..3.6] | 3.9 [3.8..4.0] | 1.00 [0.98..1.02] | 0.8 [0.8..0.8] | 0.90 [0.88..0.91] | 1 [1..1] |
| 500 | 3 | 5.89 [5.89..5.90] | 3.5 [3.5..3.5] | 3.9 [3.8..3.9] | 1.00 [0.99..1.03] | 0.8 [0.8..0.8] | 0.89 [0.89..0.89] | 1 [1..1] |

### Scaling with the number of players N

| metric ~ N^k | kind | k | limit | verdict | tier means |
|---|---|---|---|---|---|
| avg TX B/s per client | perClient | 0.56 | 0.15 | SUPERLINEAR | 20: 11.19, 80: 30.59, 200: 39.23, 500: 71.56 |
| avg TX msg/s per client | perClient | 0.54 | 0.15 | SUPERLINEAR | 20: 0.10, 80: 0.26, 200: 0.34, 500: 0.61 |
| p99 RX B/s per client | perClient | 0.75 | 0.15 | SUPERLINEAR | 20: 52.92, 80: 179, 200: 335, 500: 585 |
| steady-state TX B/s per client | perClient | 1.16 | 0.15 | SUPERLINEAR | 20: 2.32, 80: 5.83, 200: 25.52, 500: 92.44 |
| idle frames per client per second | perClient | 0.05 | 0.15 | ok | 20: 0.01, 80: 0.01, 200: 0.01, 500: 0.01 |
| server deliveries/s (network) | network | 1.77 | 2.15 | ok | 20: 5.13, 80: 73.39, 200: 332, 500: 1547 |
| frames per post (redundancy tx/item) | perEvent | 0.85 | 1.15 | ok | 20: 10.74, 80: 34.35, 200: 64.49, 500: 175 |
| frames induced by one post | perEvent | 1.19 | 1.15 | SUPERLINEAR | 20: 17.33, 80: 67.67, 200: 144, 500: 958 |
| frames induced by one reply | perEvent | 1.23 | 1.15 | SUPERLINEAR | 20: 17.33, 80: 67.67, 200: 146, 500: 1118 |
| frames induced by one vote | perEvent | 1.07 | 1.15 | ok | 20: 18.67, 80: 69.33, 200: 144, 500: 671 |
| frames induced by one cold login | perEvent | 0.76 | 1.15 | ok | 20: 40.67, 80: 146, 200: 226, 500: 507 |
| frames induced by one synced login | perEvent | 1.42 | 1.15 | SUPERLINEAR | 20: 1.33, 80: 6.33, 200: 3.00, 500: 306 |

wall 429s | system CPU mean 70% peak 97% of 24 logical cores | children used 5580.9s CPU = 13.01 cores avg | peak parallel jobs 5 (22 threads)

Budget check: regression guard [regression-guard] - 117 pass, 11 FAIL, 0 not measured

| verdict | budget | tier | limit | measured | gate |
|---|---|---|---|---|---|
| pass | convergence.postsPct @20 | 20 | >= 67.95 | 100 |  |
| pass | convergence.postsPct @80 | 80 | >= 68.99 | 100.0 |  |
| pass | convergence.postsPct @200 | 200 | >= 65.28 | 99.9 |  |
| pass | convergence.postsPct @500 | 500 | >= 49.38 | 98.4 |  |
| pass | convergence.repliesPct @20 | 20 | >= 66.42 | 100 |  |
| pass | convergence.repliesPct @80 | 80 | >= 68.97 | 100.0 |  |
| pass | convergence.repliesPct @200 | 200 | >= 61.87 | 99.8 |  |
| pass | convergence.repliesPct @500 | 500 | >= 46.05 | 96.6 |  |
| pass | convergence.votesPct @20 | 20 | >= 64.15 | 100 |  |
| pass | convergence.votesPct @80 | 80 | >= 67.09 | 99.9 |  |
| pass | convergence.votesPct @200 | 200 | >= 59.87 | 99.3 |  |
| pass | convergence.votesPct @500 | 500 | >= 38.02 | 92.5 |  |
| pass | convergence.authorCertsPct @20 | 20 | >= 66.88 | 100 |  |
| pass | convergence.authorCertsPct @80 | 80 | >= 68.98 | 100.0 |  |
| pass | convergence.authorCertsPct @200 | 200 | >= 62.66 | 99.6 |  |
| pass | convergence.authorCertsPct @500 | 500 | >= 43.68 | 94.9 |  |
| pass | convergence.digest.largestGroupPct @20 | 20 | >= 20.35 | 100 |  |
| pass | convergence.digest.largestGroupPct @80 | 80 | >= 2.15 | 99.6 |  |
| pass | convergence.digest.largestGroupPct @200 | 200 | >= 0 | 93.8 |  |
| pass | convergence.digest.largestGroupPct @500 | 500 | >= 0 | 74.2 |  |
| pass | avgClientTxBps @20 | 20 | <= 45.05 | 11.2 |  |
| pass | avgClientTxBps @80 | 80 | <= 164.4 | 30.6 |  |
| pass | avgClientTxBps @200 | 200 | <= 408.6 | 39.2 |  |
| pass | avgClientTxBps @500 | 500 | <= 486.9 | 71.6 |  |
| pass | maxClientTxBps @20 | 20 | <= 1839 | 1288 |  |
| pass | maxClientTxBps @80 | 80 | <= 1956 | 1461 |  |
| pass | maxClientTxBps @200 | 200 | <= 1973 | 1466 |  |
| pass | maxClientTxBps @500 | 500 | <= 1986 | 1480 |  |
| pass | maxClientRxBps @20 | 20 | <= 3619 | 1808 |  |
| pass | maxClientRxBps @80 | 80 | <= 6890 | 2694 |  |
| pass | maxClientRxBps @200 | 200 | <= 12390 | 5060 |  |
| pass | maxClientRxBps @500 | 500 | <= 21660 | 10425 |  |
| pass | perClient.txBytesPerSec.avg.p99 @20 | 20 | <= 106.7 | 39.2 |  |
| pass | perClient.txBytesPerSec.avg.p99 @80 | 80 | <= 429.7 | 122 |  |
| pass | perClient.txBytesPerSec.avg.p99 @200 | 200 | <= 692.1 | 180 |  |
| pass | perClient.txBytesPerSec.avg.p99 @500 | 500 | <= 693.8 | 335 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @20 | 20 | <= 0.8433 | 0.335 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @80 | 80 | <= 3.26 | 1.039 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @200 | 200 | <= 5.353 | 1.548 |  |
| pass | perClient.txMsgsPerSec.avg.p99 @500 | 500 | <= 5.486 | 2.785 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @20 | 20 | <= 120.7 | 52.9 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @80 | 80 | <= 709.1 | 179 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @200 | 200 | <= 2110 | 335 |  |
| pass | perClient.rxBytesPerSec.avg.p99 @500 | 500 | <= 2052 | 585 |  |
| pass | avgServerDeliveriesPerSec @20 | 20 | <= 11.89 | 5.131 |  |
| pass | avgServerDeliveriesPerSec @80 | 80 | <= 161.6 | 73.4 |  |
| pass | avgServerDeliveriesPerSec @200 | 200 | <= 937.1 | 332 |  |
| pass | avgServerDeliveriesPerSec @500 | 500 | <= 2812 | 1547 |  |
| pass | txPackets @20 | 20 | <= 1582 | 479 |  |
| pass | txPackets @80 | 80 | <= 24090 | 5065 |  |
| pass | txPackets @200 | 200 | <= 156800 | 16416 |  |
| pass | txPackets @500 | 500 | <= 477400 | 72709 |  |
| pass | steadyState.avgClientTxBps @20 | 20 | <= 32.85 | 2.325 |  |
| pass | steadyState.avgClientTxBps @80 | 80 | <= 122.6 | 5.834 |  |
| pass | steadyState.avgClientTxBps @200 | 200 | <= 1119 | 25.5 |  |
| pass | steadyState.avgClientTxBps @500 | 500 | <= 1249 | 92.4 |  |
| pass | throttlesHit @20 | 20 | <= 20 | 0.000 |  |
| pass | throttlesHit @80 | 80 | <= 20 | 1.000 |  |
| pass | throttlesHit @200 | 200 | <= 20 | 13.5 |  |
| FAIL | throttlesHit @500 | 500 | <= 20 | 113 |  |
| pass | whisper.toOfflinePackets @20 | 20 | <= 5 | 0.000 |  |
| pass | whisper.toOfflinePackets @80 | 80 | <= 5 | 0.000 |  |
| pass | whisper.toOfflinePackets @200 | 200 | <= 5 | 0.000 |  |
| pass | whisper.toOfflinePackets @500 | 500 | <= 5 | 0.000 |  |
| FAIL | amplification.redundancy.posts.redundancyFactor.mean @20 | 20 | <= 1.557 | 1.617 |  |
| FAIL | amplification.redundancy.posts.redundancyFactor.mean @80 | 80 | <= 1.901 | 1.910 |  |
| pass | amplification.redundancy.posts.redundancyFactor.mean @200 | 200 | <= 4.196 | 2.078 |  |
| pass | amplification.redundancy.posts.redundancyFactor.mean @500 | 500 | <= 3.561 | 2.485 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @20 | 20 | <= 1.479 | 1.341 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @80 | 80 | <= 1.881 | 1.691 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @200 | 200 | <= 4.143 | 1.875 |  |
| pass | amplification.redundancy.replies.redundancyFactor.mean @500 | 500 | <= 3.258 | 2.036 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @20 | 20 | <= 1.397 | 1.196 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @80 | 80 | <= 1.807 | 1.246 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @200 | 200 | <= 2.92 | 1.229 |  |
| pass | amplification.redundancy.votes.redundancyFactor.mean @500 | 500 | <= 1.773 | 1.155 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @20 | 20 | <= 1.466 | 1.294 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @80 | 80 | <= 1.379 | 1.277 |  |
| pass | amplification.redundancy.certs.redundancyFactor.mean @200 | 200 | <= 1.487 | 1.260 |  |
| FAIL | amplification.redundancy.certs.redundancyFactor.mean @500 | 500 | <= 0.8514 | 1.199 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @20 | 20 | <= 24.9 | 10.7 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @80 | 80 | <= 131.5 | 34.3 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @200 | 200 | <= 775.4 | 64.5 |  |
| pass | amplification.redundancy.posts.transmissionsPerItem.mean @500 | 500 | <= 1659 | 175 |  |
| pass | amplification.duplicates.duplicateRatio @20 | 20 | <= 0.2778 | 0.235 |  |
| pass | amplification.duplicates.duplicateRatio @80 | 80 | <= 0.4027 | 0.283 |  |
| pass | amplification.duplicates.duplicateRatio @200 | 200 | <= 0.8197 | 0.290 |  |
| pass | amplification.duplicates.duplicateRatio @500 | 500 | <= 0.809 | 0.314 |  |
| pass | amplification.overhead.wireBytesPerContentByte @20 | 20 | <= 247.7 | 59.0 |  |
| pass | amplification.overhead.wireBytesPerContentByte @80 | 80 | <= 1056 | 195 |  |
| pass | amplification.overhead.wireBytesPerContentByte @200 | 200 | <= 3725 | 358 |  |
| pass | amplification.overhead.wireBytesPerContentByte @500 | 500 | <= 6426 | 945 |  |
| pass | amplification.fanOut.maxDirectFanOut @20 | 20 | <= 28.01 | 12.4 |  |
| pass | amplification.fanOut.maxDirectFanOut @80 | 80 | <= 67.53 | 14.0 |  |
| pass | amplification.fanOut.maxDirectFanOut @200 | 200 | <= 68.18 | 14.0 |  |
| pass | amplification.fanOut.maxDirectFanOut @500 | 500 | <= 69.87 | 14.0 |  |
| pass | propagation.posts.to90pct.p50 @20 | 20 | <= 42.63 | 17.0 |  |
| pass | propagation.posts.to90pct.p50 @80 | 80 | <= 52.42 | 22.9 |  |
| pass | propagation.posts.to90pct.p50 @200 | 200 | <= 88.3 | 29.1 |  |
| pass | propagation.posts.to90pct.p50 @500 | 500 | <= 124.7 | 47.2 |  |
| pass | coldJoiners.catchUpAllSec.p50 @20 | 20 | <= 19.13 | 11.2 |  |
| pass | coldJoiners.catchUpAllSec.p50 @80 | 80 | <= 30.16 | 20.0 |  |
| pass | coldJoiners.catchUpAllSec.p50 @200 | 200 | <= 95.06 | 35.2 |  |
| pass | coldJoiners.catchUpAllSec.p50 @500 | 500 | <= 158.8 | 53.9 |  |
| pass | micro:post.frames @20 | 20 | <= 144 | 17.3 |  |
| pass | micro:post.frames @80 | 80 | <= 924.7 | 67.7 |  |
| FAIL | micro:post.frames @200 | 200 | <= 50 | 144 |  |
| FAIL | micro:post.frames @500 | 500 | <= 50 | 958 |  |
| pass | micro:reply.frames @20 | 20 | <= 144 | 17.3 |  |
| pass | micro:reply.frames @80 | 80 | <= 918.7 | 67.7 |  |
| FAIL | micro:reply.frames @200 | 200 | <= 50 | 146 |  |
| FAIL | micro:reply.frames @500 | 500 | <= 50 | 1118 |  |
| pass | micro:vote.frames @20 | 20 | <= 120.7 | 18.7 |  |
| pass | micro:vote.frames @80 | 80 | <= 591.3 | 69.3 |  |
| FAIL | micro:vote.frames @200 | 200 | <= 50 | 144 |  |
| FAIL | micro:vote.frames @500 | 500 | <= 50 | 671 |  |
| pass | micro:coldlogin.frames @20 | 20 | <= 227.3 | 40.7 |  |
| pass | micro:coldlogin.frames @80 | 80 | <= 648.7 | 146 |  |
| pass | micro:coldlogin.frames @200 | 200 | <= 647.3 | 226 |  |
| FAIL | micro:coldlogin.frames @500 | 500 | <= 370 | 507 |  |
| pass | micro:syncedlogin.frames @20 | 20 | <= 56.67 | 1.333 |  |
| pass | micro:syncedlogin.frames @80 | 80 | <= 171.3 | 6.333 |  |
| pass | micro:syncedlogin.frames @200 | 200 | <= 819.3 | 3.000 |  |
| pass | micro:syncedlogin.frames @500 | 500 | <= 568 | 306 |  |
| pass | micro:idle.framesPerClientPer5Min @20 | 20 | <= 22.38 | 2.994 |  |
| pass | micro:idle.framesPerClientPer5Min @80 | 80 | <= 27.99 | 3.558 |  |
| pass | micro:idle.framesPerClientPer5Min @200 | 200 | <= 32.43 | 3.520 |  |
| pass | micro:idle.framesPerClientPer5Min @500 | 500 | <= 35.5 | 3.535 |  |

Budget check: target budgets [target] - 84 pass, 50 FAIL, 0 not measured

| verdict | budget | tier | limit | measured | gate |
|---|---|---|---|---|---|
| pass | H1 no AddonMessageThrottle results | 20 | <= 0 | 0.000 | hard |
| FAIL | H1 no AddonMessageThrottle results | 80 | <= 0 | 9.000 | hard |
| FAIL | H1 no AddonMessageThrottle results | 200 | <= 0 | 37.0 | hard |
| FAIL | H1 no AddonMessageThrottle results | 500 | <= 0 | 260 | hard |
| pass | H2 no whispers to offline targets | 20 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 80 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 200 | <= 0 | 0.000 | hard |
| pass | H2 no whispers to offline targets | 500 | <= 0 | 0.000 | hard |
| pass | H2b no whispers to a peer that just went offline | 20 | <= 0 | 0.000 | hard |
| pass | H2b no whispers to a peer that just went offline | 80 | <= 0 | 0.000 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 200 | <= 0 | 2.000 | hard |
| FAIL | H2b no whispers to a peer that just went offline | 500 | <= 0 | 33.0 | hard |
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
| FAIL | H5 posts converged | 500 | >= 99 | 94.1 | hard |
| pass | H5 replies converged | 20 | >= 99 | 100 | hard |
| pass | H5 replies converged | 80 | >= 99 | 99.8 | hard |
| pass | H5 replies converged | 200 | >= 99 | 99.5 | hard |
| FAIL | H5 replies converged | 500 | >= 99 | 89.6 | hard |
| pass | H5 votes converged | 20 | >= 99 | 100 | hard |
| pass | H5 votes converged | 80 | >= 99 | 99.3 | hard |
| FAIL | H5 votes converged | 200 | >= 99 | 97.8 | hard |
| FAIL | H5 votes converged | 500 | >= 99 | 80.1 | hard |
| pass | H5 author certs converged | 20 | >= 99 | 100 | hard |
| pass | H5 author certs converged | 80 | >= 99 | 99.7 | hard |
| FAIL | H5 author certs converged | 200 | >= 99 | 98.5 | hard |
| FAIL | H5 author certs converged | 500 | >= 99 | 86.3 | hard |
| pass | H6 one digest in steady state | 20 | >= 100 | 100 | hard |
| FAIL | H6 one digest in steady state | 80 | >= 100 | 97.5 | hard |
| FAIL | H6 one digest in steady state | 200 | >= 100 | 66.0 | hard |
| FAIL | H6 one digest in steady state | 500 | >= 100 | 47.4 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 20 | <= 800 | 1923 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 80 | <= 800 | 1982 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 200 | <= 800 | 1978 | hard |
| FAIL | H7 no client above 800 B in any second (incl. 40 B/msg) | 500 | <= 800 | 1984 | hard |
| pass | R1 non-whisper messages, 60 s window, p99 client | 20 | <= 0.25 | 0.247 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 80 | <= 0.25 | 0.500 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 200 | <= 0.25 | 0.472 |  |
| FAIL | R1 non-whisper messages, 60 s window, p99 client | 500 | <= 0.25 | 0.637 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 20 | <= 5 | 10.5 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 80 | <= 5 | 14.8 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 200 | <= 5 | 16.1 |  |
| FAIL | R2 non-whisper messages in any 10 s, p99 client | 500 | <= 5 | 17.6 |  |
| pass | R3 bytes per client, p99 sustained | 20 | <= 200 | 39.2 |  |
| pass | R3 bytes per client, p99 sustained | 80 | <= 200 | 122 |  |
| pass | R3 bytes per client, p99 sustained | 200 | <= 200 | 180 |  |
| FAIL | R3 bytes per client, p99 sustained | 500 | <= 200 | 335 |  |
| pass | R4 bytes per client, mean | 20 | <= 50 | 11.2 |  |
| pass | R4 bytes per client, mean | 80 | <= 50 | 30.6 |  |
| pass | R4 bytes per client, mean | 200 | <= 50 | 39.2 |  |
| FAIL | R4 bytes per client, mean | 500 | <= 50 | 71.6 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 20 | <= 0.25 | 0.450 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 80 | <= 0.25 | 2.207 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 200 | <= 0.25 | 3.470 |  |
| FAIL | R5 whispers per client, 60 s window, p99 client | 500 | <= 0.25 | 4.554 |  |
| pass | R6 distinct whisper targets per minute, p99 client | 20 | <= 6 | 5.400 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 80 | <= 6 | 11.1 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 200 | <= 6 | 14.8 |  |
| FAIL | R6 distinct whisper targets per minute, p99 client | 500 | <= 6 | 36.1 |  |
| FAIL | S1 per-client bytes do not grow with N | all | <= 0.15 | 0.557 |  |
| FAIL | S1b per-client messages do not grow with N | all | <= 0.15 | 0.542 |  |
| pass | S2 post redundancy, mean | 20 | <= 2 | 1.617 |  |
| pass | S2 post redundancy, mean | 80 | <= 2 | 1.910 |  |
| FAIL | S2 post redundancy, mean | 200 | <= 2 | 2.078 |  |
| FAIL | S2 post redundancy, mean | 500 | <= 2 | 2.485 |  |
| pass | S2 post redundancy, p95 | 20 | <= 4 | 2.327 |  |
| pass | S2 post redundancy, p95 | 80 | <= 4 | 3.299 |  |
| FAIL | S2 post redundancy, p95 | 200 | <= 4 | 4.041 |  |
| FAIL | S2 post redundancy, p95 | 500 | <= 4 | 5.024 |  |
| pass | S2 reply redundancy, mean | 20 | <= 2 | 1.341 |  |
| pass | S2 reply redundancy, mean | 80 | <= 2 | 1.691 |  |
| pass | S2 reply redundancy, mean | 200 | <= 2 | 1.875 |  |
| FAIL | S2 reply redundancy, mean | 500 | <= 2 | 2.036 |  |
| pass | S2 reply redundancy, p95 | 20 | <= 4 | 1.769 |  |
| pass | S2 reply redundancy, p95 | 80 | <= 4 | 2.353 |  |
| pass | S2 reply redundancy, p95 | 200 | <= 4 | 3.118 |  |
| pass | S2 reply redundancy, p95 | 500 | <= 4 | 3.185 |  |
| pass | S2 vote redundancy, mean | 20 | <= 2 | 1.196 |  |
| pass | S2 vote redundancy, mean | 80 | <= 2 | 1.246 |  |
| pass | S2 vote redundancy, mean | 200 | <= 2 | 1.229 |  |
| pass | S2 vote redundancy, mean | 500 | <= 2 | 1.155 |  |
| pass | S2 vote redundancy, p95 | 20 | <= 4 | 1.738 |  |
| pass | S2 vote redundancy, p95 | 80 | <= 4 | 1.648 |  |
| pass | S2 vote redundancy, p95 | 200 | <= 4 | 1.685 |  |
| pass | S2 vote redundancy, p95 | 500 | <= 4 | 1.600 |  |
| pass | S2 cert redundancy, mean | 20 | <= 2 | 1.294 |  |
| pass | S2 cert redundancy, mean | 80 | <= 2 | 1.277 |  |
| pass | S2 cert redundancy, mean | 200 | <= 2 | 1.260 |  |
| pass | S2 cert redundancy, mean | 500 | <= 2 | 1.199 |  |
| pass | S2 cert redundancy, p95 | 20 | <= 4 | 1.879 |  |
| pass | S2 cert redundancy, p95 | 80 | <= 4 | 1.769 |  |
| pass | S2 cert redundancy, p95 | 200 | <= 4 | 1.776 |  |
| pass | S2 cert redundancy, p95 | 500 | <= 4 | 1.689 |  |
| pass | S3 duplicate-receive ratio | 20 | <= 0.5 | 0.235 |  |
| pass | S3 duplicate-receive ratio | 80 | <= 0.5 | 0.283 |  |
| pass | S3 duplicate-receive ratio | 200 | <= 0.5 | 0.290 |  |
| pass | S3 duplicate-receive ratio | 500 | <= 0.5 | 0.314 |  |
| pass | S4 cold joiner served by few peers | 20 | <= 2 | 1.333 |  |
| pass | S4 cold joiner served by few peers | 80 | <= 2 | 1.000 |  |
| pass | S4 cold joiner served by few peers | 200 | <= 2 | 1.333 |  |
| FAIL | S4 cold joiner served by few peers | 500 | <= 2 | 5.000 |  |
| pass | S5 cold joiner cost per missing item | 20 | <= 3 | 2.325 |  |
| pass | S5 cold joiner cost per missing item | 80 | <= 3 | 2.132 |  |
| pass | S5 cold joiner cost per missing item | 200 | <= 3 | 1.743 |  |
| pass | S5 cold joiner cost per missing item | 500 | <= 3 | 2.161 |  |
| pass | S6 one post costs <= 2 frames per online node | 20 | <= 2 | 0.912 |  |
| pass | S6 one post costs <= 2 frames per online node | 80 | <= 2 | 0.857 |  |
| pass | S6 one post costs <= 2 frames per online node | 200 | <= 2 | 0.724 |  |
| pass | S6 one post costs <= 2 frames per online node | 500 | <= 2 | 1.920 |  |
| pass | S6 one reply costs <= 2 frames per online node | 20 | <= 2 | 0.912 |  |
| pass | S6 one reply costs <= 2 frames per online node | 80 | <= 2 | 0.857 |  |
| pass | S6 one reply costs <= 2 frames per online node | 200 | <= 2 | 0.735 |  |
| FAIL | S6 one reply costs <= 2 frames per online node | 500 | <= 2 | 2.240 |  |
| pass | S6 one vote costs <= 2 frames per online node | 20 | <= 2 | 0.982 |  |
| pass | S6 one vote costs <= 2 frames per online node | 80 | <= 2 | 0.878 |  |
| pass | S6 one vote costs <= 2 frames per online node | 200 | <= 2 | 0.724 |  |
| pass | S6 one vote costs <= 2 frames per online node | 500 | <= 2 | 1.344 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 20 | <= 1 | 3.217 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 80 | <= 1 | 3.804 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 200 | <= 1 | 3.880 |  |
| FAIL | S7 idle network after 10 min: frames per client per 5 min | 500 | <= 1 | 3.865 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 20 | <= 1 | 1.036 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 80 | <= 1 | 1.011 |  |
| pass | S7b idle traffic is non-increasing after the settle | 200 | <= 1 | 1.000 |  |
| FAIL | S7b idle traffic is non-increasing after the settle | 500 | <= 1 | 1.002 |  |
