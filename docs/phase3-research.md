# Phase 3 research: dissemination and set reconciliation under AzNet's budgets

> **Status (2026-11-29):** Historical mid-Phase 3 design note (written at `8953b3b`). Phase 3 has since **completed with `GATE: PASS (exit 0)` at `859b35f`** — see [phase3-status.md](phase3-status.md) and [`test/baselines/viability-859b35f.md`](../test/baselines/viability-859b35f.md) for the shipped protocol and final numbers.

This note surveys gossip, set-reconciliation, super-peer and delay-tolerant designs, and checks each against
AzNet's constraints. Those constraints are: 255-byte frames; a per-client budget of about 140 B/s including
40 B per message, with 0.19 msg/s per message class; cheap broadcast inside a guild and scarce unicast links
between guilds; heavy churn; and partial adoption. It ends with a ranked list of protocol changes and with the
targets that no protocol can reach under the budgets.

The code and numbers come from `Sync.lua`, `Wire.lua`, `Store.lua` and `Crypto.lua` at `8953b3b`, from
`test/gate-out/full-8953b3b/digest.txt`, and from the traffic breakdown in
`test/gate-out/analysis2/summary-budget.txt` (realm sim, 20,000 players, 900 s, 100% adoption).

Sources are cited as **[n]**. Anything marked **(inference)** is my own reasoning or estimate, not a result from
a cited source.

---

## 0. The short version

* AzNet's anti-entropy reconciles **sets**, so its cost scales with the **size of the set**. Each 1024-bit Bloom
  shard costs about 241 B and covers at most 180 items. A full pass over 440 items takes 4 shards, about 1 KB in
  each direction, even when one item is missing. Difference-proportional schemes cost about 4 B per missing item
  (PinSketch/minisketch [12][13], as used in Bitcoin's Erlay [10][11]). Range fingerprints over time buckets
  [16][17] cost a few hundred bytes for a large but recent difference. AzNet's additive 64-bit digest is already
  a capacity-1 power-sum sketch. It can identify one missing item, and with an O(n) lookup two, at no extra cost.
* AzNet pushes **payloads to a picture of the receiver that is 30–40 s stale**. 43% of item frames (74% on
  WHISPER) reached nobody who still needed them. The literature's answer is **lazy push**: announce IDs and let
  the receiver pull (Plumtree [4], Bitcoin inv/getdata and compact blocks [9]), or re-check need at send time
  (Scuttlebutt flow control [7]).
* **Certs are a second item for every envelope.** About 0.75 K frames ride along with each E frame, and a cert
  (about 113 B) is larger than a vote (about 101 B). Yet `kid = H(pub)` and the envelope is self-signed with the
  same key, so the cert adds almost nothing (inference, §2 D3). Carrying the 32-character public key in the
  envelope and retiring K frames is the cheapest large win available.
* Several mechanisms **throttle the network themselves**:
  * The catch-up latch is set in 66–74% of clients at the end of a run.
  * The serving-slot limit refused 880,790 summary attempts, against 251,469 sent.
  * Votes are sorted last in every serve batch.
  * Guild broadcast capacity is only 30% used while unicast is saturated.

  This explains why 4× the budget did not reach 99%.
* Per-client cost grows with adoption because the work is done **per link** (per AzNet friend), not **per
  broadcast domain** (per guild). A bounded active view (HyParView [5]) plus a few bridges elected per guild
  (super-peer designs [20][21], Trickle suppression [8]) makes the cost flat. With fixed content and better
  sharing per guild, the ideal exponent is ≤ 0 (inference).
* **Physically out of reach:**
  * H6 = 100% identical digest, while logins continue until the last second.
  * Reaching readers in a 15-minute window at 1–5% adoption: the contact graph is below the percolation
    threshold.
  * H5 ≥ 99% "final", counting items a few seconds old, is marginal.

  §5 gives the numbers and proposes definitions that can be met.

---

## 1. Constraint arithmetic used throughout

The sizes are estimated from the encoders in `Wire.lua`, assuming an author name of about 18 characters, an
8-character kid, a 6-character timestamp and a 43-character signature (inference):

| frame | approx. bytes | + 40 B charged |
|---|---|---|
| E vote (`E V author kid ts pow sig target val`) | ~101 | ~141 |
| E reply / post | ~150–400 (posts often chunk: 215 B slices) | |
| K cert (`K author kid ts pub sig`) | ~113 | ~153 |
| B beacon (incl. 32-char `pub`) | ~75 | ~115 |
| S summary (1024-bit Bloom, base64) | ~201 (+19 addressee on GUILD) | ~241–260 |

Per-client send capacity (`Wire.lua`): 140 B/s and 600 B burst, counting the 40 B per message. The broadcast and
whisper classes get 0.19 msg/s each, plus a burst of 3. BNET has no message bucket, only the byte bucket. The
targets are tighter: a mean of ≤ 50 B/s, a p99 of ≤ 200 B/s, and ≤ 0.25 msg/s at p99 per class.

**One server's item rate (inference).** One message class at 0.19 msg/s, with about two votes packed into a
250 B `M` frame, gives about 0.4 items/s. That is about 25 items/min per class per server.

The current Bloom (`Crypto.lua`) is 1024 bits with k = 3. Its false-positive rate is
(1 − e^(−3n/1024))^3. That is 2.1% at 110 items per shard and 6.9% at the 180-item shard cap. Missing items stay
hidden in each pass with that probability.

---

## 2. Annotated bibliography

### Epidemic and gossip dissemination

**[1] A. Demers, D. Greene, C. Hauser, W. Irish, J. Larson, S. Shenker, H. Sturgis, D. Swinehart, D. Terry.
"Epidemic Algorithms for Replicated Database Maintenance." PODC 1987.**
https://doi.org/10.1145/41840.41841
This paper defines the vocabulary used here:
* **anti-entropy**: periodic full comparison, which is reliable and expensive;
* **rumor mongering**: push "hot" updates until the pusher loses interest, which is cheap but leaves a
  **residue** of nodes that never receive the update;
* the three measures of **residue**, **traffic** and **delay** (t_avg, t_last).

Its key engineering result is the combination: rumor mongering for speed, with infrequent anti-entropy as a
backstop. It also shows that push-pull beats either push or pull alone, and that anti-entropy should compare
checksums (and recent-update lists) before comparing whole databases. AzNet already has both halves (GUILD push,
Trickle and Bloom pull). What it lacks is the paper's cost discipline: the expensive comparison should be rare,
and the cheap comparison (checksum plus recent list) should settle the common case. Its convergence measures
(residue, t_last) are better for AzNet than "100% identical at an instant" (§5).

**[2] R. Karp, C. Schindelhauer, S. Shenker, B. Vöcking. "Randomized Rumor Spreading." FOCS 2000.**
https://doi.org/10.1109/SFCS.2000.892324
Push-pull spreads one rumor in log₃ n + O(log log n) rounds with O(n log log n) transmissions, against the
Θ(n log n) that push alone needs. Pull is what finishes the last nodes cheaply. For AzNet, this supports a
small eager push followed by receiver-driven pull for the tail. The model has one rumor at a time and no
bandwidth cap, so it says nothing about throughput (see [26][27]).

**[3] K. Birman, M. Hayden, O. Ozkasap, Z. Xiao, M. Budiu, Y. Minsky. "Bimodal Multicast." ACM TOCS 17(2), 1999.**
https://doi.org/10.1145/312203.312207
The design is an unreliable best-effort multicast followed by gossip rounds that exchange **digests of recent
messages**, with retransmission on request. Delivery is "almost all or almost none". The paper's practical
lessons fit AzNet:
* gossip carries digests, not payloads;
* retransmissions are bounded and favour recent messages;
* old messages are garbage-collected from the repair buffer, so repair traffic stays bounded under overload.

AzNet's GUILD push corresponds to the unreliable multicast, and the digest/Bloom exchange to the gossip repair.

**[4] J. Leitão, J. Pereira, L. Rodrigues. "Epidemic Broadcast Trees" (Plumtree). SRDS 2007.**
https://doi.org/10.1109/SRDS.2007.27
Payloads are pushed eagerly along a spanning tree that emerges from the gossip overlay. All other overlay
links carry only **lazy IHAVE(id)** messages. A node that sees an IHAVE for something it has not received in
time sends GRAFT, which pulls the payload and repairs the tree. Duplicate receipts PRUNE eager links back to lazy.
The result is close to one payload per node per message, with gossip-level reliability. For AzNet this is the
model for the links between guilds: elected bridge links are eager, and every other friend link is lazy
(IDs or sketch only). Secure Scuttlebutt's "EBT" replication is a production descendant of this design [19].

**[5] J. Leitão, J. Pereira, L. Rodrigues. "HyParView: a Membership Protocol for Reliable Gossip-Based
Broadcast." DSN 2007.** https://doi.org/10.1109/DSN.2007.56
Each node keeps a small symmetric **active view** (about log n + 1, around 5) over which it gossips, and a
larger **passive view** of backups that it only shuffles occasionally. When an active peer fails, a passive one
is promoted. Reliability stays high even with half of all nodes failing. This is the pattern that bounds
AzNet's per-client unicast work no matter how many friends run the addon. Today every AzNet friend is
effectively in the active view, beaconed and summarised.

**[6] P. Eugster, R. Guerraoui, S. Handurukande, P. Kouznetsov, A.-M. Kermarrec. "Lightweight Probabilistic
Broadcast." ACM TOCS 21(4), 2003.** https://doi.org/10.1145/945506.945507
**[6b] A.-M. Kermarrec, L. Massoulié, A. Ganesh. "Probabilistic Reliable Dissemination in Large-Scale
Systems." IEEE TPDS 14(3), 2003.** https://doi.org/10.1109/TPDS.2003.1189583
lpbcast keeps buffers bounded by purging events by **age**, which keeps memory and traffic flat under load.
Kermarrec et al. show that a fanout of ln n + c gives a reliability of about e^(−e^(−c)). That justifies
choosing the size of the active view and the number of bridges per guild: 2–3 independent links between each
pair of guilds are enough. AzNet does not need one link per friend.

**[7] R. van Renesse, D. Dumitriu, V. Gough, C. Thomas. "Efficient Reconciliation and Flow Control for
Anti-Entropy Protocols" (Scuttlebutt). LADIS 2008.** https://doi.org/10.1145/1529974.1529983
This is the only classic paper that studies anti-entropy **under a per-node bandwidth (MTU) cap**, which is
AzNet's situation. Its findings:
* When the deltas exceed what fits in a gossip message, *which* deltas are sent decides whether the system
  converges or starves. "Scuttle-depth" (most-behind first) and breadth orderings are compared.
* Without flow control (adapting the update rate to the bandwidth available), staleness grows without bound.

AzNet's sort in `MissingForBloom` (posts, then replies, then votes, by retention priority) is the kind of fixed
ordering that this paper shows starves the low-priority class (§3 D4).

**[8] P. Levis, T. Clausen, J. Hui, O. Gnawali, J. Ko. RFC 6206 "The Trickle Algorithm." 2011.**
https://www.rfc-editor.org/rfc/rfc6206
Trickle has a suppression constant k and intervals that **double** from Imin up to Imax, and reset when the
network becomes inconsistent. A consistent network goes silent at a rate of about k per Imax. AzNet uses the
suppression part but keeps the GUILD interval fixed at about 120 s, which explains S7 (idle traffic of about 3.9
frames per client per 5 min). The same suppression idea can be applied to electing bridges (§4 change 4).

### Bandwidth-efficient set reconciliation

**[9] M. Corallo. BIP 152 "Compact Block Relay." 2016.**
https://github.com/bitcoin/bips/blob/master/bip-0152.mediawiki
A block is relayed as a header plus **6-byte salted short IDs** (SipHash). The receiver rebuilds the block from
its own mempool and requests only what it lacks. Payloads the receiver most likely lacks are pre-filled. The
lesson for AzNet: send short IDs plus a few likely-missing payloads, and let the receiver pull the rest. Short
IDs are salted per connection, so they cannot be ground into collisions.

**[10] G. Naumenko, G. Maxwell, P. Wuille, A. Fedorova, I. Beschastnikh. "Erlay: Efficient Transaction Relay
for Bitcoin." ACM CCS 2019.** https://arxiv.org/abs/1905.10518
**[11] G. Naumenko, P. Wuille. BIP 330 "Transaction announcements reconciliation."**
https://github.com/bitcoin/bips/blob/master/bip-0330.mediawiki
Erlay replaces flooding announcements on every link with **flooding on a few links plus periodic set
reconciliation** on the rest. It reports an 84% cut in announcement bandwidth and about 40% of total relay
bandwidth at today's connectivity. Bandwidth stays almost constant as connectivity grows, which is exactly
AzNet's adoption-exponent problem.

BIP 330 details that matter for AzNet:
* **32-bit** short IDs, salted per connection.
* PinSketch over GF(2^32), costing **4 bytes per unit of capacity**.
* Capacity is set to |Δsize| + q·min(sizes) + 1, with q learned from the previous round.
* When decoding fails, the sender sends a **sketch extension** (more syndromes) rather than starting over, and
  falls back to a full announcement only as a last resort.
* Bisection was considered and rejected as too complex.

I did not confirm a primary-source figure for Erlay's latency cost. Its abstract says propagation is not
significantly affected.

**[12] P. Wuille, G. Maxwell, et al. minisketch (library), and [13] Y. Dodis, R. Ostrovsky, L. Reyzin,
A. Smith, "Fuzzy Extractors" (PinSketch), SIAM J. Comput. 38(1), 2008.**
https://github.com/sipa/minisketch, https://arxiv.org/abs/cs/0602007
A PinSketch of capacity c over b-bit elements is **b·c bits**, which is essentially the information-theoretic
minimum. Decoding always succeeds when d ≤ c and is detectable when d > c. Decoding is O(c²), plus finding the
roots. Sketches are linear: XOR two sketches to get the sketch of the symmetric difference, and add elements
incrementally. The README says IBLTs typically need 2–10× overhead, and tens of times more bandwidth at small d
with low failure targets. Small d is AzNet's common case.

For AzNet (inference): a party that wants only *its own* elements in the difference does not need to find roots.
It runs Berlekamp–Massey to get the error-locator polynomial σ, then evaluates σ at each of its own n elements
(O(n·c) multiplications). This fits Lua 5.1 with the `bit` library.

**[14] Y. Minsky, A. Trachtenberg, R. Zippel. "Set Reconciliation with Nearly Optimal Communication
Complexity." IEEE TIT 49(9), 2003.** https://doi.org/10.1109/TIT.2003.815784
This is the characteristic-polynomial (prime-field) form of the same idea: evaluate χ_S(z) at d + 1 points, then
rationally interpolate χ_{A\B}/χ_{B\A}. Communication is about d·b bits. AzNet's digest
(`Store.lua`: four 16-bit words, each summed mod 65521) is exactly the **capacity-1 instance**: it is the sum of
the element hashes. When the difference is one-sided, Δdigest is the hash of the single missing element
(inference). This is the basis of the zero-cost interim step in change 2.

**[15] D. Eppstein, M. Goodrich, F. Uyeda, G. Varghese. "What's the Difference? Efficient Set Reconciliation
without Prior Context." SIGCOMM 2011.** https://doi.org/10.1145/2018436.2018462
**[15b] M. Goodrich, M. Mitzenmacher. "Invertible Bloom Lookup Tables." 2011.** https://arxiv.org/abs/1101.2245
**[15c] L. Yang, Y. Gilad, M. Alizadeh. "Practical Rateless Set Reconciliation." SIGCOMM 2024.**
https://arxiv.org/abs/2402.02668
An IBLT is a "difference digest": cells of (count, keySum, hashSum), decoded by peeling. It needs about 1.5–2·d
cells at large d and more at small d, plus a separate **strata estimator** for d, which costs hundreds of
bytes. Decoding is linear time and very cheap. Rateless IBLT (2024) removes the need to estimate d by streaming
coded symbols until the receiver can decode. It reports 3–4× less communication than fixed-size schemes at
similar computation. For AzNet: an IBLT cell is about 9–12 bytes, against 4 bytes per difference for PinSketch.
At d ≤ 32, which fits one frame, PinSketch wins on bytes. The IBLT only wins on CPU. Rateless IBLT suits large
catch-ups, but a time-range scheme (below) also exploits AzNet's time locality.

**[16] A. Meyer. "Range-Based Set Reconciliation." SRDS 2023.** https://arxiv.org/abs/2212.13567
**[17] D. Hoyte. Negentropy, and Nostr NIP-77.** https://logperiodic.com/rbsr.html,
https://github.com/nostr-protocol/nips/blob/master/77.md
Both sides sort records by (timestamp, id). Fingerprints of ranges are exchanged, and mismatched ranges are
split recursively (branching factor of about 16) until small ranges are exchanged as ID lists. Rounds grow with
log n (3 round trips for 10^6 records). The NIP-77 fingerprint is SHA-256(Σ ids mod 2^256 ‖ count), truncated
to 16 bytes: an **additive** fingerprint like AzNet's digest, hardened with the count and a hash. Negentropy
takes a **frame-size limit** and defers ranges that do not fit to later rounds. The protocol only reconciles
IDs; payloads move separately.

For AzNet (inference): AzNet's differences are concentrated in time. A returning player misses what was posted
while it was offline, and gossip loss affects only recent items. So fingerprints of old time buckets match at
once, and the protocol only descends into the recent buckets. This is the right tool for large d (newcomers),
where a sketch would need a capacity that is too expensive to decode in Lua.

**[18] G. DeCandia et al. "Dynamo: Amazon's Highly Available Key-value Store." SOSP 2007.**
https://doi.org/10.1145/1294261.1294281
Anti-entropy uses **Merkle trees** per key range. The cost is O(d·log n) hashes over O(log n) rounds, and the
tree is cheap to keep up to date incrementally. Merkle sync is the ancestor of the range-based designs. With
255 B frames and 5 s or more per message round trip, its depth in rounds is the problem. A shallow,
time-bucketed fingerprint tree (2 levels) is the variant that fits.

**[18b] J. Byers, J. Considine, M. Mitzenmacher, S. Rost. "Informed Content Delivery Across Adaptive Overlay
Networks." SIGCOMM 2002.**
This is the reference design for **Bloom-filter reconciliation**, which AzNet uses today. It sends a Bloom
filter of the working set (about 8 bits per element for about 2% false positives) and adds approximate
reconciliation trees. It shows that Bloom summaries cost Θ(n), not Θ(d). They pay off when d is a large
fraction of n, which is AzNet's newcomer case, not its steady state.

**[19] D. Tarr, E. Lavoie, A. Meyer, C. Tschudin. "Secure Scuttlebutt: An Identity-Centric Protocol for
Subjective and Decentralized Applications." ICN 2019.** https://doi.org/10.1145/3357150.3357396
SSB is the closest production analogue to AzNet: signed messages from many authors, offline-first, gossip
between friends, and replication over Plumtree-style "EBT" with per-author sequence-number vectors. Two
lessons:
* Its feed is self-certifying: an author's identity *is* its public key, and there are no separate certs.
* It replicates only within a bounded social horizon ("hops"), so that per-node cost does not grow with the
  network.

Per-author sequence vectors help little here, because most AzNet authors publish only one or two items.

### Hierarchical and super-peer designs

**[20] A. Singla, C. Rohrs. "Ultrapeers: Another Step Towards Gnutella Scalability." Gnutella Developer
Forum, 2002.** (Also Gnutella 0.6 and the Query Routing Protocol.)
Leaf nodes attach to a few ultrapeers. Ultrapeers aggregate the leaves' keyword tables (QRP) and do the overlay
work, so leaves pay almost nothing and per-leaf cost does not depend on network size. Ultrapeer status is
**self-selected by capability** (uptime, bandwidth, not firewalled) and capped per region of the network. For
AzNet, the "capability" is having external links (BNet or character friends in other guilds or factions) and a
long session.

**[21] B. Yang, H. Garcia-Molina. "Designing a Super-Peer Network." ICDE 2003.**
https://doi.org/10.1109/ICDE.2003.1260780
This paper models load as a function of cluster size and redundancy. Its rules: larger clusters lower total
load, and **k-redundant super-peers** (2 per cluster) cut the load on each super-peer and remove the single
point of failure at little extra cost. Map "cluster" to a guild's online AzNet members and "super-peer" to the
elected bridges of that guild.

**[22] W. Heinzelman, A. Chandrakasan, H. Balakrishnan. "Energy-Efficient Communication Protocol for Wireless
Microsensor Networks" (LEACH). HICSS 2000.** https://doi.org/10.1109/HICSS.2000.926982
**[22b] O. Younis, S. Fahmy. "HEED: A Hybrid, Energy-Efficient, Distributed Clustering Approach." IEEE TMC
3(4), 2004.** https://doi.org/10.1109/TMC.2004.41
LEACH elects cluster heads with **randomised rotation and no coordination**. Each node becomes a head with
probability p in each epoch, and a node that was head recently is excluded, which spreads the load evenly.
HEED weights the probability by remaining capacity and resolves ties by a cost function. Election completes in
O(1) iterations and under churn. Both fit AzNet's GUILD channel: a member can decide locally to be a bridge for
an epoch, and hearing another bridge on GUILD suppresses its own claim (Trickle).

### Delay-tolerant and opportunistic networks

**[23] A. Vahdat, D. Becker. "Epidemic Routing for Partially-Connected Ad Hoc Networks." Duke CS-2000-06.**
**[24] T. Spyropoulos, K. Psounis, C. Raghavendra. "Spray and Wait." WDTN 2005.**
https://doi.org/10.1145/1080139.1080143
**[25] P. Hui, J. Crowcroft, E. Yoneki. "BUBBLE Rap: Social-based Forwarding in Delay Tolerant Networks."
MobiHoc 2008.** https://doi.org/10.1145/1374618.1374652
**[25b] D. Kempe, J. Kleinberg, A. Kumar. "Connectivity and Inference Problems for Temporal Networks." STOC
2000 / JCSS 64(4), 2002.**
Epidemic routing is store-carry-forward: when two nodes meet, they exchange summary vectors (IDs) and then the
missing messages. This is exactly AzNet's model for a login or a party invite. Spray and Wait bounds the number
of copies. BUBBLE Rap forwards by **community**: inside a community, by local centrality; between communities,
by global centrality. Guilds are AzNet's communities, and players with many external friends are its high
global-centrality nodes.

Kempe et al. formalise **time-respecting paths**: a static friend graph that "connects" two guilds does not mean
a message can travel between them in a 15-minute window when the links are online at different times. This
underlies the low-adoption limit in §5, and it shows the C1 denominator ("statically connected") overstates what
any protocol can reach.

### Cert overhead

**[28] S. Santesson, H. Tschofenig. RFC 7924 "TLS Cached Information Extension." 2016**
(https://www.rfc-editor.org/rfc/rfc7924), **and A. Ghedini, V. Vasiliev, RFC 8879 "TLS Certificate
Compression." 2020** (https://www.rfc-editor.org/rfc/rfc8879).
These are the production patterns for repeated certs: refer to a cert the peer already holds by hash, and send
it only on demand; or compress it. Neither is needed if the cert can be removed entirely. AzNet's kid = H(pub)
already makes envelopes **self-certifying** in the SSB [19] sense, given the 32-character pub (inference, §3 D3).

### Convergence under a bandwidth cap, and what "converged" means

**[26] S. Sanghavi, B. Hajek, L. Massoulié. "Gossiping with Multiple Messages." IEEE TIT 53(12), 2007.**
https://arxiv.org/abs/cs/0612118
This is the core result for AzNet's throughput-bound regime. If each node uploads **at most one piece per time
unit**, disseminating k pieces from one source to n nodes takes at least k + log₂ n units. Their INTERLEAVE
push/pull protocol achieves c·(k + log n) with high probability. Under the softer constraint they analyse, the
bound is 3.2(k + log n). Naive random-piece selection is worse. Translated to AzNet:
* convergence time ≥ (items per receiver ÷ receive rate) + (hops × per-hop latency);
* the k term dominates, so reaching 99% is a **throughput** problem;
* useful-piece selection (never sending a piece the receiver has) is what gets close to the bound.

**[27] S. Deb, M. Médard, C. Choute. "Algebraic Gossip: A Network Coding Approach to Optimal Multiple Rumor
Mongering." IEEE TIT 52(6), 2006.** https://doi.org/10.1109/TIT.2006.874532
Random linear network coding reaches the O(k + log n) bound without coordinating which piece to send. I
mention it to rule it out: coded symbols cannot carry per-item signatures, so pollution attacks become possible
unless homomorphic signatures are added. Coding also breaks the 255 B per-item framing and is too much CPU for
Lua 5.1.

**[29] M. Shapiro, N. Preguiça, C. Baquero, M. Zawirski. "Conflict-free Replicated Data Types." SSS 2011.**
https://doi.org/10.1007/978-3-642-24550-3_29
**[30] P. Bailis, S. Venkataraman, M. Franklin, J. Hellerstein, I. Stoica. "Probabilistically Bounded
Staleness for Practical Partial Quorums." VLDB 2012.** https://arxiv.org/abs/1204.6082
These give the standard definitions:
* **Strong eventual consistency**: replicas that have *delivered the same set of updates* are equal. This is
  a conditional statement, not an instantaneous one.
* **PBS (t-visibility)**: the probability that a read made t seconds after a write sees it.

Neither defines convergence as "all replicas identical at an arbitrary instant during churn". The production
form is a distribution: delivery latency percentiles and residue at age t (Demers' t_last and residue [1];
Bimodal's "almost all" [3]).

---

## 3. Diagnosis: where AzNet is known to be inefficient

**D1. Reconciliation is Θ(n), not Θ(d).**
A Bloom shard is 1024 bits for at most 180 items (`Store.BLOOM_MAX_PER_SHARD`). That is 5.7–11.4 bits per item
*held*, paid on every exchange whatever the difference [18b]. At the run's roughly 440 items, a full pass is
4 shards × about 241 B ≈ **964 B per direction**, even for d = 1. When a serve hits the 10-item batch cap, the
requester sends another Q on the same shard, so d = 100 costs about 3 KB of summaries.

Sketches cost 4 B per difference [11][12] and range fingerprints cost a few hundred bytes [16][17]
(table in §6). In the 100%-adoption breakdown, Q and A summaries are 14% of bytes. More importantly, every Bloom
round trip costs about 4 messages, which is 20 s of a 0.19 msg/s bucket.

**D2. Eager payload pushes against a stale picture of the receiver.**
Serves are 64% of frames and 67% of bytes. They wait 32–36 s in the queue on average, and **43% of item frames
had no useful receiver (74% on WHISPER)**. The Bloom describes the requester's state at the time of the Q. By
the time the answer leaves, the requester has often received the item from GUILD or from its second serving
peer. `MAX_SERVING_PEERS = 2` overlap by design.

This is the classic eager-push redundancy that Plumtree's lazy IHAVE/GRAFT [4], Bitcoin's inv/getdata and
compact blocks [9], and Scuttlebutt's flow control [7] avoid. The receiver decides at the last moment, or the
sender re-checks need at send time. `W.LOW_TTL_*` expiry is a weak form of the re-check.

**D3. Certs travel as separate items, and they are (nearly) redundant (inference from code).**
* `Crypto.KeyId(pub)` is the first 8 base64 characters of SHA-256("AzNet-KID-v1:" ‖ pub).
* A cert is a **self-signature** over (author, kid, pub, ts) (`Store.CertSignString`).
* Every envelope is also signed by the same key over a string that includes author and kid
  (`Store.EnvSignString`).

A valid envelope plus its pub therefore proves exactly what the cert proves: the holder of the private key for
pub, whose hash is kid, claims author. The only extra field is the cert's `ts`, which
`BestCertForAuthor` uses to break ties. Trust does not come from the cert: DIRECT trust comes from the pin in the
beacon (`PinDirectKey`), and gossip trust is "unverified" either way.

What the cert costs today:
* About 0.75 K frames per E frame (load-sim amplification table). A cert is about 113 B, larger than a vote.
* A "missing cert" detour: the envelope is parked in `pendingCertQueue` (90,177 parks in the 20,000-player run),
  then a `W K_<kid>` request, then a K answer. That is one extra round trip of about 30–40 s of queue time.
* A hard `MAX_CERTS = 500` cap. That cap will eventually break author-cert convergence on a real realm, where
  thousands of authors appear over the 14-day TTL.

Votes have the most distinct authors, so they suffer the most. That fits votes being the class that converges
worst (76%).

**D4. Vote starvation by fixed priority.**
`MissingForBloom` sorts candidates by `retentionPriority`, which adds 7200 for posts, 3600 for replies and 0 for
votes. It then truncates to `SYNC_BATCH_ITEMS = 10`. The dirty-bridge nudge also waits 12 ± 8 s after a vote,
against 2.5 ± 2.5 s for other items. Under saturation, votes are always at the tail and always cut. Scuttlebutt
[7] shows exactly this failure mode for fixed orderings under an MTU cap. Votes are 73% of items (320 of 440), so
this alone keeps the **digest** (H6) split. One missing vote is enough to make a digest differ.

**D5. Newcomer protection has become global admission control.**
`state.catchUpUntil` latches whenever a peer is ≥ 10 items ahead (`SYNC_BATCH_ITEMS`). While it is latched,
`acquireServingSlot` admits only 2 serving peers, with a 6 s head start for the first. In a saturated network
almost everyone is ≥ 10 behind someone, so 66–74% of clients end the run latched. Their anti-entropy is gated:
**880,790 summary attempts were refused for lack of a slot, against 251,469 sent**. That is why 4× the budget
did not help: the limiter was the protocol, not Wire's buckets. Anti-implosion is a property of the *answer*
side (only a few may answer one request [8]), not a reason to stop a node from syncing at all.

**D6. Costs are per link, not per broadcast domain.**
Beacons, summaries and serves are per AzNet friend or BNet friend: BNet, friend beacons and BREP are about 19% of
frames, and serves are mostly BNET (62%) and WHISPER (31%). As adoption rises, the number of AzNet contacts
grows, so the share of clients that saturate their budgets grows. That is the S8 exponent of about 0.26.
Meanwhile the guild broadcast budget is only about **30% used**. Super-peer designs [20][21] and Erlay [10] keep
cost flat by doing the expensive work once per cluster, or on a few links, and lazily everywhere else.

**D7. Uncoordinated bridging.**
`BroadcastEnvelope` pushes each own item to up to 2 BNet friends and 2 character friends, chosen by rotation,
not by which guilds they reach. Every receiver then relays into its own guild. No mechanism lets guildmates know
that guild X is already covered. As a result, the whisper budget (6 targets per minute) is spent on duplicate
external links, while guilds reachable only through one specific member are left waiting. This is the C1 loss at
10–15% adoption.

**D8. Trickle without the doubling.**
The GUILD beacon interval is about 120 s plus jitter, with no doubling to an Imax. Periodic beacons also always
carry the 32-character pub, which is about 40% of a beacon, although every listener has pinned it already. That
is the S7 idle failure (3.9 frames per client per 5 min against a target of ≤ 1) [8].

**D9. Smaller items.**
* Base64 costs 33% on Bloom payloads. A base-90 alphabet that avoids tab, `|` and NUL would be about 8% denser,
  a minor gain.
* The additive digest uses no secret, so an attacker who controls items can in principle use a generalised
  birthday (k-sum) attack to build two different sets with equal digests. That attack is far beyond casual
  griefing.
* Bloom false positives are 2–7% per pass (§1). That stretches the convergence tail, because an item that is
  hidden needs another salted pass.

---

## 4. Ranked design changes

These are ranked by (impact on the failing metrics) ÷ (risk × effort). Each one is a separate commit and is
ported to `test/sim/lib/engine-abstract.js` as `docs/phase3-goal.md` requires. All byte and message effects are
**estimates (inference)** from the 100%-adoption breakdown in `summary-budget.txt`. Measure each one with
`gate:quick`.

### Change 1: Self-certifying envelopes (carry `pub` instead of `kid`, retire K for content)

* **Mechanism.**
  * The E frame carries the 32-character `pub` in place of the 8-character `kid`; receivers derive
    `kid = KeyId(pub)`. The net is +24 B per envelope.
  * On ingest:
    1. Check `ValidatePubKey` once per kid (cached).
    2. Verify the envelope signature (sign string unchanged).
    3. Record (author, kid, pub) as the author's key with the same trust rules as `IngestCert` today:
       pins → DIRECT, "shadowed by direct key" refusal, gossip trust otherwise.
  * Tie-breaking uses first-seen time or envelope ts instead of the cert's ts.
  * K frames, `W K_…` requests, `pendingCertQueue`, `peerCerts` and `certSentAt` all go away.
  * Bump `A.VERSION`. During rollout, accept both forms and keep sending K only to peers that announce an old
    version.
* **Why it helps.**
  * Votes (H5, 76%): no separate cert to be missing, and no 30–40 s detour.
  * Author certs (H5) converge exactly when envelopes do.
  * H6: no more envelopes parked indefinitely for a missing cert.
  * Throughput everywhere: less bytes per delivered item.
  * Removes the `MAX_CERTS` failure on a real realm.
* **Estimated effect.**
  * Per item delivery: before ≈ E + 0.75·K ≈ 141 + 0.75 × 118–153 ≈ 230–255 B charged; after ≈ 165 B.
    That is **−25 to −35% of item bytes**, and item frames are about 68% of all frames.
  * Messages: −1 per new-author delivery where E and K did not pack (posts and replies), plus all
    W(K) → K pairs. Order of magnitude: −10–15% of messages.
* **Fit.** Votes go from about 101 to about 125 B, which fits easily. Posts near the 250 B single-frame limit may
  spill into a second 215 B chunk; check the post-size distribution, and if needed spend part of the saving on
  tighter body packing. Lua work is trivial.
* **Risks.**
  * Needs a short security review that no path treats the cert's signature or ts as independent evidence. I
    believe none does: a gossip cert is "unverified" today.
  * ValidatePubKey costs one exponentiation per new key, so it must be cached.
  * Mixed-version period.
* **Code touched.**
  * `Wire.EncodeEnvelope` / `DecodeEnvelope`; `Wire.EncodeCert` stays for legacy only.
  * Store: the ingest path gains key recording, and `GetCert` becomes a key lookup.
  * Sync: delete the cert branches in `BroadcastEnvelope.pushTo`, `sendEnvelopeTo`, the guild-relay drain in
    `Tick`, the `K\t` handler, and `K_` handling in the `W\t` handler, along with
    `peerCerts` / `notePeerCert` / `shouldSendCert`. About 150 lines removed.

### Change 2: Difference-proportional reconciliation (sketch in the beacon, IDs first, Bloom as fallback)

* **Stepping stone 2a (zero bytes).** The beacon already carries the additive 64-bit digest and the item count.
  When `myCount = peerCount + 1` (or + 2), the side that holds more items computes Δdigest and looks it up in a
  reverse index from hash words to item. For d = 2, it does an O(n) pair search: for each x, check whether Δ − x
  is in the index. A hit identifies exactly the items the peer lacks [14]. The probability of a false hit is
  about n²/2^64. Push those items, or announce their IDs. This replaces a whole Bloom pass for the very common
  "missed one or two items" case.
* **Mechanism (full version).**
  * Every item gets a 32-bit short ID: 1 + H(epochSalt ‖ itemKey) mod (2^32 − 1). The epoch salt is daily, so
    that every listener on GUILD can decode the same broadcast sketch.
  * Store keeps an incremental PinSketch of capacity C = 32 over GF(2^32): c odd power sums. Adding or removing
    an item XORs in its contributions.
  * The beacon carries the first 4 syndromes: 16 B, which is 22 base64 characters.
  * A receiver XORs that sketch with its own, runs Berlekamp–Massey to get σ (degree ≤ 4), and **evaluates σ at
    its own short IDs** [12][13]. Its own roots are the items the beaconer lacks. Then:

    deg σ − (number of own roots) = the number of items the beaconer holds that the receiver lacks.
  * If decoding fails (inconsistent root count, or deg σ = c with the digests still unequal), the receiver asks
    for an **extension** (a new `X` frame with the next 4–28 syndromes, ≤ 150 characters, one frame), as BIP 330
    does [11].
  * If the count difference is above 32, use change 5. The Bloom path remains only as a last-resort fallback
    with a fresh per-pair salt.
* **Delivery.**
  * On GUILD, a guildmate that finds it holds items the beaconer lacks schedules them with jitter. Echo
    cancellation suppresses every other holder once one copy is heard. This collapses in-guild anti-entropy to
    "beacon → missing items, broadcast once".
  * On unicast, the decoder sends an inventory of short IDs (`I` frame, up to about 25 IDs of 6 characters per
    frame). The receiver pulls with `W` by short ID only what it still lacks when it reads the inventory (lazy
    push [4][9]). The exception: if there are ≤ 2 items, they are fresh, and the target has no other source,
    push directly.
* **Why it helps.**
  * Q/A summaries (14% of bytes) almost disappear.
  * Serve redundancy (D2) drops, because payloads go only to receivers that still lack them.
  * The sketch is exact (no false positives), so the H6 and vote tails close instead of waiting for a lucky salt.
  * Reconciliation cost becomes proportional to the content rate, not to n × the number of links. This feeds S8.
  * Beacons that carry the sketch let Trickle double safely (fixes D8 and S7): a consistent network costs one
    roughly 100 B beacon per Imax per channel.
* **Estimated effect.**
  * Beacons grow by 22 characters, about +3–5% of total bytes.
  * Summaries go from 14% to about 1% of bytes.
  * The useful-frame share rises from 57% toward about 90%.
  * Together, total bytes −25 to −40% and messages −20 to −30%. One sync round becomes B → items instead of
    B → Q → A → items, about 2 messages saved per sync, i.e. about 10 s at 0.19 msg/s.
  * With change 1, the 100%-adoption plateau should drop from about 44 B/s to about 20–25 B/s mean, which leaves
    room to raise the share of useful traffic.
* **Fit.**
  * A capacity-4 sketch is 22 characters in the beacon, and an extension fits one frame.
  * Lua 5.1: GF(2^32) multiplication needs the `bit` library, which WoW provides and which `Crypto.lua` already
    uses with a pure-Lua fallback. Use 32 shift-xor steps, or a GF(2^16)² tower with log tables for speed.
  * Decode cost: Berlekamp–Massey is O(c²), and evaluation is n × c multiplications (1,500 × 8 = 12k). I
    estimate 10–50 ms in WoW Lua, so it must be **time-sliced** like the existing 2 ms per-frame verify budget.
    Keep c ≤ 32 on the Lua side.
* **Risks.**
  * Implementation complexity: about 150 lines for GF arithmetic plus Berlekamp–Massey; port minisketch's
    reference algorithm.
  * A broadcast sketch needs a shared salt, so an attacker can grind a 32-bit short-ID collision and hide one
    item from sketch reconciliation. The 64-bit digest still disagrees, and the Bloom fallback with a per-pair
    salt repairs it.
  * Calibrating the abstract engine: model it as exact when d ≤ c, and as an extension round otherwise.
* **Code touched.**
  * Store: short-ID index, incremental sketch next to `idx.dg`, and `OwnItemsInDifference(sketch)`.
  * Sync: `MakeBeacon` (sketch field), the beacon mismatch branch in `handlePayload` (decode instead of the
    probabilistic slotted Bloom election), new `X` / `I` handlers, and `W` by short ID. The `S\t` path and the
    shard follow-up machinery in `Tick` remain only as a rare fallback.
  * Trickle state: doubling intervals for `nextGuildBeacon` / `nextGroupBeacon`.

### Change 3: Fresh-at-send scheduling in Wire (re-check need, fair ordering, batches sized to the bucket)

* **Mechanism.**
  * Mirror `W.SetReachable` with `W.SetNeeded(fn(chatType, target, itemKey))`, which Wire asks at dequeue time.
    Sync answers no in four cases:
    * the target has since announced our digest (some of this already exists via `DropServeTo`);
    * the target's latest sketch or inventory shows it holds the item;
    * the target itself was heard sending the item on any channel;
    * the item was heard on GUILD and the target is a guildmate who has been heard on GUILD.
  * Replace the kind-weighted sort in `MissingForBloom`, and any successor, with **oldest-missing-first
    round-robin across kinds**, so votes are no longer starved [7].
  * Size each serve to what can leave within about 10 s at the current bucket state, instead of a fixed 10 items
    or 14 frames that then wait for 30 s.
  * Give BNET a message bucket like WHISPER, so that BNET serves (62% of serve frames) cannot crowd out
    everything else.
* **Why it helps.** It directly attacks the 43% of item frames that are useless and the 32–36 s queue age. It
  ends vote starvation (H5 votes, H6). It works with or without change 2, and is a cheap first commit.
* **Estimated effect.** −15 to −30% of item bytes, depending on how many useless frames are detectable at send
  time. Votes should move toward posts' convergence.
* **Fit.** Trivial: one callback per dequeued frame.
* **Risks.** Dropping on a stale "has it" signal; the next sketch or beacon exchange repairs that. The CPU cost of
  the callback per dequeue is negligible.
* **Code touched.** `Wire.Enqueue` stores the itemKey; the `Wire.Flush` dequeue loop gets the check;
  `W.SetNeeded`. Sync: a per-peer "known held" set fed by sketches, inventories and receipts; the sort in
  `Store.MissingForBloom`; the vote-specific jitter in the `E\t` handler.

### Change 4: Bounded active view plus elected guild bridges (HyParView + Plumtree + Trickle suppression)

* **Mechanism.**
  1. **Active view.** Each client keeps at most k_A = 3 unicast partners, each a BNet or character friend that
     answered as an AzNet client within the last 30 min. Partners are chosen to **maximise distinct external
     guild hashes**: beacons carry a 4–6 character H(guild name, realm). Every other friend is **passive**:
     probed only on a long backoff (the existing friend backoff, with Imax ≥ 48 min) and promoted when an active
     partner leaves [5].
  2. **Guild-elected bridges.** A member that holds an active partner in external guild X lists X's hash in its
     GUILD beacon (≤ 4 hashes, about 25 characters). Guildmates that hear it suppress their own links to X for a
     lease of about 10 min, renewed by the next beacon and dropped when the roster shows the bridge has logged
     off. The result is k = 1–2 bridges per (guild, external guild) pair [8][21][22].
  3. **Eager on tree edges, lazy elsewhere.** Own and newly received items are pushed only along active
     cross-guild edges. Passive edges see only the sketch-carrying beacon [4][10].
* **Why it helps.**
  * Per-client unicast work is bounded by k_A regardless of adoption, so the S8, S8b and S8c exponents drop.
    Guild broadcast is shared better as adoption rises, so the ideal exponent is ≤ 0.
  * The whisper budget (R5, R6) goes to links that add *new* guilds, which raises C1 and cross-guild reach at
    10–15% adoption.
  * Bridges are explicit, so H7b, R5b and R6b can be budgeted for them.
* **Estimated effect.** Friend and BNet beacons plus BREP (about 19% of frames) fall by 50–70% at 100% adoption.
  The total unicast share falls by an amount that grows with adoption; at 20% adoption the change is small.
* **Fit.** A few characters in the beacon; trivial in Lua.
* **Risks.**
  * **Privacy**: a guild hash reveals a friend's guild to guildmates who can guess guild names. That is mild
    (they can already see friends play), but it should be stated.
  * A bridge may drop silently when lockdown hides its departure. Lease expiry bounds the gap.
  * With k_A too small, the cluster graph can partition. [6b] suggests 2–3 independent links per guild pair are
    enough.
  * At very low adoption every link is precious: k_A should only bind when more than k_A AzNet partners exist,
    so 1–5% adoption is unaffected.
* **Code touched.** Sync: `BroadcastEnvelope` (push to the active view only), `BeaconFriends` (passive backoff),
  `MakeBeacon` (guild hash and bridge set), the beacon handler (suppression table), and a peer active/passive
  state in `rdb.peers`. Wire: none.

### Change 5: Time-bucketed range reconciliation for large differences, answered on GUILD (replaces the catch-up latch)

* **Mechanism.**
  * Store keeps the additive digest per **absolute UTC time bucket** of item ts: for example daily buckets
    beyond 24 h, hourly to 1 h, and 10-minute buckets for the last hour. That is about 12–20 buckets over the
    14-day TTL, updated incrementally with the same arithmetic as `idx.dg`.
  * When d > 32 (count difference or failed extension), the lagging side sends one `R` frame with each bucket's
    (6-character fingerprint, count), about 9 characters per bucket and ≤ 200 B.
  * The addressee answers with the items of mismatched buckets, newest bucket first and mixing all kinds. If a
    bucket differs by more than about 20 items, it answers with sub-bucket fingerprints instead (Meyer and
    Negentropy recursion [16][17], depth ≤ 2).
  * On GUILD, both the R and the answers are broadcast. Other returning guildmates suppress their own R (Trickle)
    and absorb the answers: **shared catch-up**.
  * Remove `catchUpUntil`, `servingPeers` / `catchUpChosen` / `acquireServingSlot` and the Bloom shard walk.
    Anti-implosion stays where it belongs: one addressee per R, picked by the requester among the peers whose
    beacons show the highest count. A guildmate that does not hear an answer within T re-addresses.
* **Why it helps.**
  * Removes D5, the latch that gates most of the network, and the 880k slot refusals.
  * A cold joiner's control cost goes from up to 16 Bloom passes to 1–2 R frames.
  * Missing items arrive newest-first, and readers want new content first.
  * Shared GUILD catch-up turns k returning guildmates into one stream instead of k.
* **Estimated effect.** Newcomer control bytes fall from about 2–8 KB to about 0.3–0.5 KB. S5 (frames per missing
  item) moves toward about 1.0–1.2. S4 still holds: one addressee, and a second only if the first stalls.
* **Fit.** One frame per round; trivial Lua.
* **Risks.**
  * Item ts is chosen by the author (±`MAX_SKEW` 300 s), but buckets use item ts and absolute edges, so peer
    clock differences do not matter.
  * Changed votes move between buckets as their ts changes. That is correct, since the version is part of the
    itemKey.
  * The shared-catch-up broadcast is heard by guildmates who don't need it. That costs nothing to send, but adds
    receive-side CPU.
* **Code touched.** Store: per-bucket digest. Sync: replace the catch-up and serving-slot code (about 300 lines
  across `SendSyncSummary`, the `S\t` handler and the `Tick` follow-ups) with R/answer handling. Wire: none.

### Change 6 (small, any time): finish Trickle

Double the GUILD and group beacon intervals from Imin = 60 s up to Imax = 32 min while digests agree. Reset to
Imin on any mismatch or new item [8]. Leave `pub` out of periodic beacons on a channel where it was sent in the
last Imax. Targets: S7 and S7b. This is about 10 lines in `Y.Tick` and `suppressChannelTimer`, and is safest
after change 2, when beacons carry a sketch.

**Suggested order:** 3 → 1 → 2a → 6 → 2 → 5 → 4. Change 3 and 2a are cheap and isolate the starvation and
staleness effects. Change 1 is the largest byte win for the least risk. Changes 2 and 5 replace the Bloom
machinery. Change 4 targets the exponent and cross-guild reach once the per-link costs have fallen.

---

## 5. Targets I believe are physically out of reach under the budgets

All numbers below are **inference**, from the scenario file (`entangled-realm.json`: 10,000 online, a mean
session of 60 min, 4% cold joiners in 5–95% of the run, 40 posts / 80 replies / 320 votes in 900 s) and from
Wire's buckets.

**(a) H6 = 100% identical digest at the end, with logins until the end: not reachable.**
* Logins in steady state are about N_online ÷ mean session = 10,000 ÷ 60 ≈ **170 per minute**. About τ/60 of the
  online clients have a session age under τ minutes: 1.7% for τ = 1 min, 8% for τ = 5 min.
* A client's catch-up rate is bounded on the send side. With ≤ 2 serving peers (S4), each giving ≲ 0.4 items/s
  per message class (§1), and two classes, the ceiling is ≲ 1.5 items/s. A realistic figure is 0.5–0.8 items/s,
  because servers have their own work and must stay under R1/R5 = 0.25 msg/s at p99.
* A cold joiner at the end of the run needs about 440 items, which takes **5–15 min**. A returning player with a
  backlog of b items needs b ÷ (0.5–1.5) s.
* Clients in combat lockdown at the end cannot send at all. Items published in the last tens of seconds have not
  finished spreading. One missing vote is enough to change a digest.

So even a perfect protocol ends with roughly 2–8% of online clients in non-modal digest groups. The
largest-group figure is bounded at about 92–98%, not 100%. Trickle's consistency [8], strong eventual
consistency [29] and PBS [30] are all defined *conditional on quiescence* or *as a function of age*.

**Proposed definitions that can be met:**
* **H6′.** Among clients online for ≥ T_s (for example 10 min), the modal digest computed over *settled* items
  (older than 120 s, as `convergence.settled` already does for content) covers ≥ 99%.
* Or: add a quiescent tail to the run (no new items or logins in the last 5 min) and require 100% then. This
  tests the literal "anti-entropy goes quiet" property.

**(b) H5 ≥ 99% "final" (all items, including seconds-old ones): marginal.**
At 100% adoption, a post must cross about 3–5 guild hops, and each hop costs the queue latency (5–30 s today).
If items are published uniformly, those younger than 60 s are about 6.7% of all items. If they average about 50%
reach, "final" loses about 3%, regardless of how good the steady state is. The **settled** variant (≥ 120 s) is
reachable. Recommendation: gate H5 on settled items, and report "final" alongside.

**(c) Reach at 1–5% adoption within a 15-minute run: topology-bound.**
* AzNet friend links per AzNet client ≈ adoption × (about 14 character friends online, plus same-realm BNet
  friends online). That is about 0.2–0.3 at 1% and about 1–1.5 at 5%. Guild correlation of 0.6 clusters adopters
  but does not create external links.
* A random contact graph has a giant component only above a mean degree of about 1. At 1% it does not exist in
  any snapshot; at 5% it is at the threshold.
* Time-respecting paths [25b] within 15 min and 60-min sessions add little. "Statically connected" in C1
  overstates what is reachable within the window.
* At 1–5%, reach is a store-carry-forward (DTN) problem [23][25]. Stores persist, so items move at the next
  login or party contact. It should be measured over hours (for example a 4-hour run, or
  `allAdoptersInclOffline`), not within 15 min.
* At 10–15% (2–4 links per client) the giant component exists, so today's 54–74% is a protocol shortfall that
  changes 2–4 should close.

**(d) Feasibility of the rest (sanity check, inference).**
An ideal protocol at 100% adoption needs per item about:
* one GUILD broadcast per online guild channel (a few hundred);
* one unicast per unguilded online client (about 1,500);
* about one unicast per cross-guild entry;
* plus catch-up for about 2,500 logins.

That is ≈ 1.5 M item sends of about 150 B over 900 s, which is **about 25 B/s per client on average** and about
45% of the realm's message capacity. So H5 on settled items, S8 ≤ 0.15, and R1–R6 are physically feasible
together, but only with no more than about 1.5× waste over that ideal. Today the protocol is at about 3×
(useful-frame share 57%, certs about 0.75 per envelope, summaries 14%). That is the case for changes 1–3 before
anything else.

---

## 6. Bytes per difference: the current Bloom against the alternatives

The comparison is for one pair, one direction, with about 440 items held and charges including 40 B per message.
Everything here is an estimate (inference) from the frame formats and the cited constants.

| scheme | d = 1 | d = 10 | d = 100 | round trips | false positives / failure | Lua 5.1 cost |
|---|---|---|---|---|---|---|
| Sharded Bloom (today) | ~964 B (full 4-shard pass) | ~964 B | ~3 KB (batch-cap repeats) | 1 per shard (+ follow-ups) | 2–7% of missing items hidden per pass | O(n) hashing per summary |
| Additive digest (today, unused for decoding) | **0 B** (one-sided) | — | — | 0 | ~n²/2^64 | O(n) lookup |
| PinSketch 32-bit [11][12] | +22 chars in the beacon (c = 4) | ~110 B (c = 12, 1 frame) | ~700 B (c = 110, 3 frames; heavy decode) | 0–1 | detectable failure → extension | BM O(c²) + O(n·c) GF mults; time-sliced |
| IBLT [15] | ~100 B (+ estimator) | ~440 B | ~2.4 KB | 1 (+1 estimator) | probabilistic; overhead 2–10× at small d | very cheap |
| Time-bucket range sync [16][17] | ~160 B + IDs | ~200 B + IDs | ~300 B + items (differences are recent) | 1–2 | none (exact; hash collisions negligible) | trivial |

Use the sketch for the steady state (d ≤ 32), range buckets for catch-up (d > 32), and the Bloom with a
per-pair salt only as a last resort.

---

## References (compact)

[1] Demers et al., PODC 1987. [2] Karp et al., FOCS 2000. [3] Birman et al., TOCS 1999. [4] Leitão et al.,
SRDS 2007. [5] Leitão et al., DSN 2007. [6] Eugster et al., TOCS 2003. [6b] Kermarrec, Massoulié, Ganesh, TPDS
2003. [7] van Renesse et al., LADIS 2008. [8] RFC 6206. [9] BIP 152. [10] Naumenko et al., CCS 2019. [11] BIP 330.
[12] minisketch. [13] Dodis et al., SIAM J. Comput. 2008. [14] Minsky, Trachtenberg, Zippel, IEEE TIT 2003.
[15] Eppstein et al., SIGCOMM 2011. [15b] Goodrich & Mitzenmacher 2011. [15c] Yang, Gilad, Alizadeh, SIGCOMM
2024. [16] Meyer, SRDS 2023. [17] Negentropy / NIP-77. [18] DeCandia et al., SOSP 2007. [18b] Byers et al.,
SIGCOMM 2002. [19] Tarr et al., ICN 2019. [20] Singla & Rohrs 2002. [21] Yang & Garcia-Molina, ICDE 2003.
[22] Heinzelman et al., HICSS 2000. [22b] Younis & Fahmy, TMC 2004. [23] Vahdat & Becker 2000. [24] Spyropoulos
et al., WDTN 2005. [25] Hui et al., MobiHoc 2008. [25b] Kempe, Kleinberg, Kumar, STOC 2000. [26] Sanghavi, Hajek,
Massoulié, IEEE TIT 2007. [27] Deb, Médard, Choute, IEEE TIT 2006. [28] RFC 7924, RFC 8879. [29] Shapiro et al.,
SSS 2011. [30] Bailis et al., VLDB 2012.

Some DOIs were given from memory and not re-fetched for this note: [1], [2], [3], [4], [5], [6], [6b], [18],
[21], [22], [22b], [24], [25], [27], [29]. If a link fails, search by title. The Erlay, BIP 330, minisketch,
NIP-77, range-based reconciliation, rateless IBLT and Sanghavi–Hajek–Massoulié facts above were checked against
their pages while writing this note.
