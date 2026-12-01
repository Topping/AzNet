# Density 1: frame corpus, entropy audit and frame fill

Density team, member 1. Goal of the team: pack as much information as possible into AzNet's wire bytes. This report
builds the shared frame corpus, then measures, for every field of every frame kind, how many bytes the wire spends and
how many bits of information the field actually carries. No addon, test, budget or scenario file was changed; all
scripts and data live in the session scratchpad (§8).

Every number is tagged:
* **(measured)**: produced by a script in §8 over the corpus in §1 (real-Lua engine, HEAD snapshot).
* **(from code)**: read off `Wire.lua`, `Store.lua`, `Sync.lua`, `Crypto.lua`, `Base.lua` at HEAD.
* **(inference)**: arithmetic or judgement on top of the two.

---

## 0. The short version

* **Corpus.** 469,095 frames (75.3 MB of wire bytes) captured byte-exact from three real-Lua simulator runs of HEAD:
  guild-heavy (1,000 adopters), BNet-heavy (1,000) and the gate mix (2,400), 900 simulated seconds each. Every frame
  has sender, receiver, channel, sim time and the `Sync.lua` call site that queued it, and is decoded with the
  addon's own decoders (measured). Paths and loading: §1.
* **Spent vs needed, weighted by the gate traffic mix of report 5** (35.0 B/s per client):

  | | B/s per client | share of payload |
  |---|---|---|
  | spent today (payload) | **35.0** | 100% |
  | needed, frame decodable on its own ("std") | **16.8** | **48%** |
  | needed, receiver may use what it provably already holds ("state") | **13.4** | **38%** |
  | needed "std" if post/reply text were real English at a static coder's 0.55 × 8 bits/char | 19.7 | 56% |

  So **about half of every payload byte carries no information** (measured fractions × report 5 mix; inference for
  the weighting). Including the 40 B/msg charge (44.2 B/s), information is **30–38% of what is charged**. The same
  fractions computed on the corpus's own mix are 47% / 38% (measured), and the three runs agree within ±2 points.
* **Where the waste is, per payload** (bytes wasted at "std"; measured):
  * **Vote:** 98.2 B spent, 59 B of information, of which **sig 32 B + pub 16 B are crypto**; target + val + author +
    ts need only ~11 B. Biggest wastes: author 11.4 B (the name is sent although `H(author | pub) = 0` and pub is
    present), pub encoding 9.4 B (24 B for a 127-bit subgroup element), tabs 8 B, ts 5.9 B, tag 3.8 B.
  * **Reply:** 157 B spent, 67 B needed: parent 13 B (always = root), app 8 B, author 11.6 B; the 39 B of text carry
    8 B (synthetic) or ≈ 28 B (realistic estimate).
  * **Post:** 234 B spent, 77 B needed with the sim's synthetic text, 145 B with a realistic-text estimate; app and
    board 15 B; title + body take 135 B for 172 chars (PackText 0.77×), carrying 27 B synthetic or ≈ 95 B realistic.
  * **Beacon:** 81 B spent, 47 B needed: kid 7.1 B is 100% derivable (KeyId(pub)), count 3.1 B is 100% derivable
    (sum of the bucket counts), ver+scope 5.7 B constant; with receiver state the pub (21.5 B) goes too (77% of
    beacons reach a receiver that already holds the sender's key).
  * **Summary:** 160 B spent, 74 B needed. The 128 B Bloom (217 of 1,024 bits set, ≈ 85 keys, FP ≈ 1.75%) carries
    **691 bits as an array (86 B)**; the information-theoretic minimum at the same FP is **497 bits (62 B)**, a GCS
    ≈ 78 B. **5.4 B per S are escape bytes**: XOR-0x80 escapes every Bloom byte that is exactly bit 7 set, and
    sparse Bloom bytes often are. Escaping with XOR 0xFF instead would cost 0.07 B (measured on the gate run).
  * **Framing:** C headers 10 B per chunk carry ≈ 0.8 B; M part headers 4.2 B per part carry ≈ 0.4 B; tabs are
    8–11 B per envelope and 6–7 B per control frame (2.2 B/s per client in total), all zero information.
* **Frame fill.** The mean message is **161 B, 64% of the 250 B cap** (70% counting the 40 B charge against 290 B);
  broadcast messages average 49% (measured).
  * **M frames are nearly always exactly 2 parts (99.97%) and 212 B; their free space (mean 38 B) never fits a third
    item** at today's item sizes (the smallest, a beacon, is 81 B). Another item arrives for the same destination
    within 15 s in only 0.1% of cases (measured).
  * **Single-item messages** (61% of all messages) leave 114 B free on average; a further single item for the same
    destination that would have fitted follows within 0.5 / 2 / 5 / 15 s in **1.5% / 4.3% / 8.5% / 21%** of cases.
  * **C-chunk tails** average 91 B of slice (42% of a 215 B slice) with 149 B free; a packable follow-up comes within
    2 / 5 / 15 s in **10% / 19% / 42%** of tails. 31% of post transmissions are chunked; full chunk frames are 225 B,
    so each wastes 25 B of cap.
* **Beyond field entropy: whole frames that carry nothing new.** At least **20–25% of unicast content bytes** are
  envelopes the receiver had already received or sent earlier in the run (strict lower bound; 44–47% if a guild
  broadcast heard by the receiver's guild also counts) (measured). Serves after a summary
  (`sendEnvelopeTo@Sync:1023`) are **69% of all bytes and 60% of all messages** (measured).

---

## 1. The corpus

### 1.1 Runs (measured)

| run | scenario (entangled-realm + overrides) | adopters | frames | wire MB | BNET / WHISPER / broadcast frames |
|---|---|---|---|---|---|
| `guild` | players 2000, adoption 0.5, guildedShare 0.95, bnet degree 6, friend degree 8, posts 60, seed 1 | 1,000 | 84,038 | 13.7 | 38% / 49% / 13% |
| `bnet` | players 2000, adoption 0.5, guildedShare 0.3, bnet degree 30, friend degree 15, posts 60, seed 2 | 1,000 | 140,666 | 23.0 | 65% / 31% / 4% |
| `gate` | entangled-realm defaults (gate mix), players 2400, adoption 1.0, seed 3 | 2,400 | 244,391 | 38.6 | 60% / 31% / 9% |

* Engine: `test/sim/lib/engine-lua.js`, one wasmoon Lua 5.4 VM per adopter, in-process (`luaWorkers = 1`), 900 s at
  0.25 s steps. Base/Store/Wire/Sync are the unmodified snapshot; Crypto.lua is the sim's host-backed stand-in, which
  keeps every wire size (24 B pub, 32 B sig, 6 B kid, real 6-bit PoW, real 1,024-bit Bloom) (from code).
* The capture count equals the engine's own `framesSent` in each run, so nothing was missed (measured).
* Even the guild-heavy world sends only 13% of its frames on GUILD/PARTY/RAID: catch-up and serves are unicast by
  design (measured; consistent with report 5's 6–8%).
* Wall time 2.6 / 2.6 / 6.5 min (measured).

### 1.2 Files

All in `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\density\corpus\`:

| file | size | content |
|---|---|---|
| `frames.jsonl` | 253 MB | one line per frame, all runs, `run` field first |
| `fields.jsonl` | 301 MB | the same frames in the same order, decoded (join on `run` + `n`) |
| `runs\{guild,bnet,gate}.{frames,fields}.jsonl` | 44–151 MB each | per-run files (start here when iterating) |
| `runs\<run>.meta.json`, `.summary.json` | | overrides, engine stats, the simulator's own summary |
| `README.md` | | field-by-field schema, cause-site table, regeneration |
| `capture.js`, `decode.js`, `combine.js`, `runall.sh`, `audit.js`, `weigh.js`, `causes.js`, `escx.js`, `mdtables.js`, `cats.js` | | scripts (§8) |
| `audit.json`, `audit_{guild,bnet,gate}.json` | | the audit output behind every table here |

**frames.jsonl** fields: `run`, `n` (send order), `t` (sim seconds; the sender's `GetServerTime()` is
`floor(t) + 1700000000`), `from`/`fromName`, `chan`, `to`/`toName` (unicast receiver; -1 for broadcasts), `aud`
(broadcasts: online adopters in the audience), `status` (`ok` / `nonAdopter` / `offline`), `len` (bytes, without the
40 B charge), `tag` (`B S W C M` or `EP ER EV ED`), `b64` (exact bytes), `why` (per payload: the `Wire.Enqueue` call
site, priority, serve flag, dedup key), `guild` (sender's guild).

**fields.jsonl**: `dec` for single-payload frames, `parts[{len,hdr,tag,dec}]` for M, and for C `msgId,i,tot,hdr,slice`
plus `assembled{len,tag,dec}` on the chunk that completes a reassembly. `dec` holds, for E: kind, author, kid
(derived), pub, ts, pow, powN, sig, id (`Store.MakeEnvId`), itemKey, wire and the parsed body; for B: ver, scope, kid,
digest, count, maxTs, pub, kidMatchesPub, bSums[8], bCnts[8]; for S: kind, digest, shardIdx, shardBits, salt,
saltN, bloomOnes, bloomHex, addressee, shardSum, shardCnt; for W: ids, addressee. Decoders used: `Wire.DecodeEnvelope`,
`Wire.Unesc/B64FromWire/HexFromWire/BloomFromWire`, `Store.DecodeBuckets`, `Store.MakeEnvId`, `A.DecodeInt`,
`A.UnpackText`, and the exact `string.match` patterns of `Sync.lua` handlePayload (B, S, W) and `Store.lua`
parsePayload (a local function there).

**Loading** (stream: the combined files are large):

```js
const rl = require('readline').createInterface({ input: require('fs').createReadStream(DIR + '/runs/gate.frames.jsonl') });
rl.on('line', l => { const f = JSON.parse(l); const raw = Buffer.from(f.b64, 'base64'); /* raw.toString('latin1') = frame text */ });
```
```python
import json, base64
for line in open(DIR + '/frames.jsonl'):
    f = json.loads(line); raw = base64.b64decode(f['b64'])
```

### 1.3 What is and is not realistic (inference)

* **Realistic:** frame structure, every non-text field, the mix of frame kinds and channels the real Sync logic
  produces, packing and chunking, escape bytes, sync behaviour, causes.
* **Not realistic:**
  * Text is the sim's filler: words drawn uniformly from a 60-word list (`engine-lua.js` `filler`). Its true
    information content is known exactly (§2), but it is not English. The text teammate's corpus replaces it.
  * Names are `P<n> Realm<r>` (10–11 chars); Forever names are 13–18, so the author field is 3–7 B larger in game.
  * One app (`scrolls`), one board (`tavern`), no tags, parent = root always.
  * Content population is small (80 post authors, 124 vote targets per corpus): plug-in entropies of author, target
    and root given the corpus are lower than in a store with 1,500 entries.
  * pub and sig are hash outputs of the stand-in crypto (uniform bytes). Real pubs are elements of a 128-bit-order
    subgroup of a 189-bit field, so their top byte is ≤ 0x18; byte sizes are identical (from code).
  * 900 s runs from empty stores: relayed timestamps are at most minutes old, not up to 14 days.

---

## 2. Method

**Samples.** Every payload occurrence is one sample: a single-payload frame, each part of an M frame, and each
reassembled C payload. Bytes are what the sender puts on the wire, once per send (a GUILD broadcast counts once).
Field bytes include the field's trailing TAB; escape bytes are counted separately.

**Two information columns.**
* **std**: what the receiver needs with only static knowledge: the protocol (tables, constants), its own clock, the
  server-authenticated channel sender, and the rest of the same frame.
* **state**: may also use what the receiver *provably* holds: keys and items it received or sent earlier in the
  corpus (strict: unicast receptions and its own sends; "loose" also counts GUILD broadcasts in its guild), its own
  digest, and the previous beacon on the same link. This is a Slepian–Wolf-style bound (the sender does not know the
  receiver's state), so it is an information floor, not a codec design (inference).

**Estimators** (measured unless marked):
* Empirical plug-in entropy H over the sample, conditioned as stated per field. Binary flags use the binary entropy
  h(p) plus the conditional cost of the "miss" case.
* Crypto fields at their mathematical size (from code): sig = (e, s) mod q = 2 · log2 q = **254.3 bits**; pub = a
  subgroup element, **log2 q = 127.1 bits** of information but 189 bits for any practical encoding.
* PoW: the mint is deterministic (`Crypto.MintPoW` returns the first valid n counting from 0), so the token is
  **derivable** by the verifier at ≈ 64 SHA-256 expected; if sent, a geometric(1/64) value has 7.43 bits (from code).
* Text (synthetic): words × log2 60 + H(length); "realistic" column: 0.55 × 8 bits per raw char, the static-Huffman
  ratio report 2 measured on its corpus (cited, report 2 §4.1). The text teammate will replace this estimate.
* Bloom: n̂ = −(m/k)·ln(1 − X/m) from the set-bit count X (m = 1,024, k = 3), fp = (X/m)^k; reported: the entropy of
  the bit array log2 C(1024, X), the approximate-membership lower bound n̂ · log2(1/fp), and a Golomb-coded set
  n̂ · (log2(1/fp) + 1.5).

---

## 3. Per-kind tables (pooled over the three runs; measured)

"Waste" = bytes now − bits/8. Notes give the measured condition each estimate uses.

### 3.1 E-V vote (245,708 samples; 86% travel inside M frames)

| field | bytes now (incl. tab) | escapes | bits std | bits state | waste std (B) | waste state (B) | derivable from / note |
|---|---|---|---|---|---|---|---|
| tag + kind | 4.00 | 0 | 1.2 | 1.2 | 3.8 | 3.8 | payload-type code (H over all payload types 2.13 bits; V is 51% of payloads) |
| author | 12.43 | 0 | 8.6 | 8.6 | 11.4 | 11.4 | = channel sender in only 0.9% of vote transmissions; H(author \| ≠ sender) over 504 authors. **H(author \| pub) = 0** (one key per author, measured): redundant with pub |
| pub | 25.30 | 0.30 | 127.1 | 81.6 | 9.4 | 15.1 | receiver already holds this pub: 36.5% strict, 56.3% loose. Practical floor 189 bits |
| ts | 7.00 | 0 | 8.6 | 8.6 | 5.9 | 5.9 | H(now − ts): first hop 2.2 bits (mean delay 2.0 s), relays/serves 8.6 bits (mean 149 s). 14-day TTL bound: 20.2 bits |
| pow | 2.00 | 0 | 0 | 0 | 2.0 | 2.0 | constant `"A"` |
| sig | 33.36 | 0.36 | 254.3 | 254.3 | 1.6 | 1.6 | incompressible |
| target | 13.00 | 0 | 72.0 | 6.1 | 4.0 | 12.2 | std: uniform 72-bit id; state: H(target) over the corpus (124 posts). A store of ~300 posts: ≈ 8 bits (inference) |
| val | 1.13 | 0 | 0.6 | 0.6 | 1.1 | 1.1 | P(+1) = 0.873 |
| **total** | **98.2** | 0.66 | **472 (59.0 B)** | **361 (45.1 B)** | **39.2 (40%)** | **53.1 (54%)** | 8 tabs |

Without the crypto (sig + pub), a vote's information is 91 bits std / 25 bits state: **11 B / 3 B of 98 B**
(measured).

### 3.2 E-R reply (68,587 samples)

| field | bytes now | escapes | bits std | bits state | waste std | waste state | derivable from / note |
|---|---|---|---|---|---|---|---|
| tag + kind | 4.00 | 0 | 3.0 | 3.0 | 3.6 | 3.6 | |
| author | 12.44 | 0 | 7.0 | 7.0 | 11.6 | 11.6 | = sender 1.0%; redundant with pub |
| pub | 25.28 | 0.28 | 127.1 | 81.0 | 9.4 | 15.2 | already held: 37.1% strict / 57.0% loose |
| ts | 7.00 | 0 | 8.5 | 8.5 | 5.9 | 5.9 | as V |
| pow | 2.43 | 0 | 0 | 0 | 2.4 | 2.4 | derivable (deterministic mint); if sent 7.43 bits |
| sig | 33.34 | 0.34 | 254.3 | 254.3 | 1.6 | 1.6 | |
| app | 8.00 | 0 | 0 | 0 | 8.0 | 8.0 | one app; a static table needs log2(#apps) |
| root | 13.00 | 0 | 72.0 | 5.6 | 4.0 | 12.3 | state: 82 distinct roots |
| parent | 13.00 | 0 | 0 | 0 | 13.0 | 13.0 | = root in 100% of replies (sim always threads flat) |
| body | 38.73 | 0 | 67.0 | 67.0 | 30.4 | 30.4 | synthetic, 50.3 chars raw → 38.7 packed; realistic estimate 221 bits (27.7 B) |
| **total** | **157.2** | 0.62 | **539 (67.4 B)** | **426 (53.3 B)** | **89.8 (57%)** | **103.9 (66%)** | 10 tabs; realistic text: 693 bits (86.7 B) |

### 3.3 E-P post (80,646 samples; 31% chunked)

| field | bytes now | escapes | bits std | bits state | waste std | waste state | derivable from / note |
|---|---|---|---|---|---|---|---|
| tag + kind | 4.00 | 0 | 2.8 | 2.8 | 3.6 | 3.6 | |
| author | 12.42 | 0 | 5.6 | 5.6 | 11.7 | 11.7 | = sender 0.6% (80 post authors) |
| pub | 25.36 | 0.36 | 127.1 | 55.4 | 9.5 | 18.4 | already held: 57.2% strict / 70.7% loose |
| ts | 7.00 | 0 | 8.8 | 8.8 | 5.9 | 5.9 | |
| pow | 2.39 | 0 | 0 | 0 | 2.4 | 2.4 | derivable |
| sig | 33.32 | 0.32 | 254.3 | 254.3 | 1.5 | 1.5 | |
| app | 8.00 | 0 | 0 | 0 | 8.0 | 8.0 | static table |
| board | 7.00 | 0 | 0 | 0 | 7.0 | 7.0 | static per-app table |
| title | 38.11 | 0 | 61.4 | 61.4 | 30.4 | 30.4 | 46.6 chars raw, 37.1 packed; realistic 205 bits |
| body | 96.60 | 0 | 152.7 | 152.7 | 77.5 | 77.5 | 125.8 chars raw, 95.6 packed; realistic 553 bits |
| tags | 0 | 0 | 0 | 0 | 0 | 0 | always empty (costs only its preceding tab) |
| **total** | **234.2** | 0.67 | **613 (76.6 B)** | **541 (67.6 B)** | **157.6 (67%)** | **166.6 (71%)** | 11 tabs; realistic text: 1,157 bits (144.7 B) |

### 3.4 B beacon (99,164 samples)

| field | bytes now | escapes | bits std | bits state | waste std | waste state | derivable from / note |
|---|---|---|---|---|---|---|---|
| `B` + ver + scope | 6.00 | 0 | 2.5 | 2.5 | 5.7 | 5.7 | ver and scope constant per realm (1 distinct value per run) |
| kid | 7.08 | 0.08 | 0 | 0 | 7.1 | 7.1 | **= KeyId(pub) in 100%** |
| digest | 9.08 | 0.09 | 64.0 | 62.2 | 1.1 | 1.3 | unchanged since the previous B on the same link only 4.1%; equals the receiver's own last advertised digest 11.5% (unicast) |
| count | 3.15 | 0 | 0 | 0 | 3.1 | 3.1 | **= Σ bucket cnt8 in 100%** (every bucket < 256 at ≤ 1,500 items) |
| maxTs | 6.29 | 0 | 6.5 | 6.0 | 5.5 | 5.5 | H(now − maxTs); unchanged 19.9%; 14.2% of beacons are from empty stores |
| pub | 25.30 | 0.30 | 127.1 | 30.1 | 9.4 | 21.5 | receiver already holds this sender's pub: **76.9%** strict / 77.6% loose |
| buckets | 24.13 | 0.13 | 176.0 | 136.3 | 2.1 | 7.1 | one 16-bit bucket sum is derivable from the digest (Σ bSum ≡ dg1 + 3dg2 + 7dg3 + 11dg4 mod 65521, from code); vs the previous B on the link, 0–8 buckets changed (all 8 in 26% of beacons that have a predecessor) |
| **total** | **81.0** | 0.59 | **376 (47.0 B)** | **237 (29.6 B)** | **34.0 (42%)** | **51.4 (63%)** | 7 tabs |

### 3.5 S summary (72,721 samples; 70% Q, 30% A; shard bits 0 / 1 / 2 = 40% / 59% / 1%)

| field | bytes now | escapes | bits std | bits state | waste std | waste state | derivable from / note |
|---|---|---|---|---|---|---|---|
| `S` + Q/A | 4.00 | 0 | 3.9 | 3.9 | 3.5 | 3.5 | |
| digest | 9.09 | 0.09 | 64.0 | 48.7 | 1.1 | 3.0 | = the sender's previously advertised digest 25.2% (S follows a B mismatch, so = receiver's own only 0.6%) |
| idx.bits | 4.00 | 0 | 1.7 | 1.7 | 3.8 | 3.8 | |
| salt | 4.00 | 0 | 5.7 | 5.7 | 3.3 | 3.3 | time part = send second in 41% (the rest queued ≥ 1 s): derivable from send time ± queue delay; the 6-bit seq carries 5.7 bits |
| bloom | 134.37 | **5.37** | 496.9 | 496.9 | 72.3 | 72.3 | 217/1,024 set, n̂ = 85, fp = 1.75%. Array entropy 691 bits (86 B); GCS ≈ 624 bits (78 B); AMQ floor 497 bits (62 B) |
| addressee | 1.03 | 0 | 0.0 | 0.0 | 1.0 | 1.0 | empty except on GUILD, where it is a full name worth log2(online guild adopters) ≈ 4–7 bits |
| shardDig | 3.04 | 0.04 | 17.6 | 0 | 0.8 | 3.0 | bits = 0 (40%): the sum is the digest's bucket word, the count is count mod 256: derivable; for ≤ 8 shards derivable from the sender's beacon buckets |
| **total** | **159.5** | 5.50 | **590 (73.7 B)** | **557 (69.6 B)** | **85.8 (54%)** | **89.9 (56%)** | 6 tabs |

**Escape finding (measured, `escx.js`, gate run; then inference).** `W.Esc` XORs every byte with 0x80 and escapes
results 0x00, 0x01 and 0x09, i.e. raw 0x80, 0x81 and 0x89. In a Bloom at 21% density a byte equal to 0x80 (only
the top bit set) is common, so the Bloom pays **5.28 B of escapes per S** (4.1%), not the 1.17% of random data. Per
binary field and XOR constant:

| field | XOR 0x80 (today) | XOR 0xFF | XOR 0xA5 |
|---|---|---|---|
| S bloom | 5.28 | **0.07** | 0.74 |
| B buckets | 0.07 | 0.24 | 0.09 |
| E/B pub | 0.29–0.30 | 0.23–0.27 | 0.26–0.28 |
| E sig | 0.35 | 0.37 | 0.37 |
| digests, kid | 0.07–0.09 | 0.07–0.10 | 0.07–0.12 |

A per-field (or global) XOR 0xFF saves ≈ 5.2 B per S at a cost of +0.17 B per B (inference from the measured table); it is a wire change, so it rides a protocol
version.

### 3.6 W, C and M (measured)

| frame / part | bytes now | bits needed | waste | note |
|---|---|---|---|---|
| W (1,340 samples) | 23.3 (tag 2, ids 12.8, addressee 8.6) | 84 (10.5 B) | 12.8 B (55%) | 1.00 id per W on average; the GUILD addressee is a full name for ≈ 3.6 bits |
| C header, per chunk (54,427) | 10.0 | ≈ 6.5 bits (0.8 B): tag, msgId (≤ 3 open per sender: 2 bits), i (~1 bit), tot once per item (H(tot) ≈ 0.6 bits per item) | 9.2 B (92%) | plus 25 B of unusable cap in every full 225 B chunk |
| M header, per M frame (128,245) | 9.4 (tag 1 + 2 × 4.2 per part) | ≈ 8.3 bits (1.0 B) | 8.4 B (89%) | H(part length) = 3.2 bits per part; a self-delimiting fixed layout needs even less |

---

## 4. Totals: bytes spent vs bits needed

Per payload, pooled (measured), and weighted by report 5's per-client payload mix at the gate point (cited,
report 5 §2.1: B 4.11, S 5.52, W 0.01, P 7.84, R 5.06, V 11.87, M framing 0.62 B/s; P split into payload and C
headers by the corpus's measured 2.8% header share):

| kind | weight (B/s) | bytes now | needed std (B) | needed state (B) | std / now | state / now | realistic text std / now |
|---|---|---|---|---|---|---|---|
| B | 4.11 | 81.0 | 47.0 | 29.6 | 0.58 | 0.37 | 0.58 |
| S | 5.52 | 159.5 | 73.7 | 69.6 | 0.46 | 0.44 | 0.46 |
| W | 0.01 | 23.3 | 10.5 | 10.5 | 0.45 | 0.45 | 0.45 |
| E-P | 7.62 | 234.2 | 76.6 | 67.6 | 0.33 | 0.29 | 0.62 |
| C headers | 0.22 | 10.0 | 0.8 | 0.8 | 0.08 | 0.08 | 0.08 |
| E-R | 5.06 | 157.2 | 67.4 | 53.3 | 0.43 | 0.34 | 0.55 |
| E-V | 11.87 | 98.2 | 59.0 | 45.1 | 0.60 | 0.46 | 0.60 |
| M framing | 0.62 | 9.4 | 1.0 | 1.0 | 0.11 | 0.11 | 0.11 |
| **weighted** | **35.0 B/s** | | **16.8 B/s** | **13.4 B/s** | **0.48** | **0.38** | **0.56** |

* **"Bytes we spend" 35.0 B/s vs "bits we actually need" 16.8 B/s (std) / 13.4 B/s (state)** per client
  (inference: measured ratios × cited mix). With the 40 B/msg charge, 44.2 B/s are charged, of which 38% / 30% is
  information.
* Using the practical 189-bit pub instead of 127 bits adds ≈ 1.8 B/s to "needed std" (53%) (inference).
* Per run (measured, same weighting): guild 0.479 / 0.380, bnet 0.472 / 0.364, gate 0.483 / 0.389. On each run's own
  mix: 0.46 / 0.37, 0.45 / 0.35, 0.49 / 0.39.
* **The floor is set by the crypto.** At "std", sig + pub are 381 of a vote's 472 bits and 127 of a beacon's 376
  bits; sig alone is 6.2 B/s of the 35.0 and only 0.3 B/s of it is waste (escapes and tab). Of the **18.2 B/s of
  waste**, headers, names, key encoding, IDs, time, digests and framing are 11.2 B/s, text coding 4.5 B/s (synthetic
  text; 1.7 B/s at the realistic estimate) and the Bloom representation 2.5 B/s (inference from the tables).

**Waste by category, weighted** (inference from the measured tables; B/s per client; every field's trailing tab is
inside its row, 2.2 B/s of tabs in all):

| category | spent | waste std | waste state | fields |
|---|---|---|---|---|
| identity | 8.65 | 4.71 | 6.49 | author name, pub, beacon kid |
| text | 5.63 | 4.49 (1.65 realistic) | 4.49 | post title/body, reply body |
| constants, derivables, type tags | 3.36 | 3.24 | 3.24 | E/B/S/W tags, kind, ver/scope, app, board, parent, pow, count, val, idx.bits, salt, addressee |
| Bloom | 4.65 | 2.50 | 2.50 | S bloom incl. 5.4 B of escapes per S |
| time | 1.62 | 1.38 | 1.38 | ts, maxTs |
| framing | 0.84 | 0.75 | 0.75 | M part headers, C headers |
| ids | 1.99 | 0.61 | 1.88 | vote target, reply root, W ids |
| sig | 6.19 | 0.29 | 0.29 | escapes and tab only |
| digests | 2.10 | 0.23 | 0.64 | digest, buckets, shardDig |
| **total** | **35.0** | **18.2** | **21.7** | |

---

## 5. Frame fill (measured)

### 5.1 Message sizes against the 250 B cap

| length (B) | 0–24 | 25–49 | 50–74 | 75–99 | 100–124 | 125–149 | 150–174 | 175–199 | 200–224 | 225–249 | 250 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| frames | 198 | 4,719 | 6,861 | 116,273 | 8,052 | 13,824 | 109,326 | 35,294 | 108,156 | 65,058 | 1,334 |
| share | 0.0% | 1.0% | 1.5% | 24.8% | 1.7% | 2.9% | 23.3% | 7.5% | 23.1% | 13.9% | 0.3% |

* Peaks: 75–99 (lone beacons 81 B and lone votes 98 B), 150–174 (S 160 B, replies), 200–224 (M frames 212 B, posts).
* Mean frame 161 B = **64% of the cap**; WHISPER 165 B (66%), BNET 163 B (65%), broadcast 123 B (49%). Counting the
  40 B charge against a 290 B maximum, 70% / 70% / 56%.
* Only 14% of messages are ≥ 225 B.
* Mean length per frame kind: B 81, W 24, V 98, R 166, P 192, S 160, C 167, M 212.

### 5.2 M frames: could they have taken another item?

* 128,245 M frames = 27% of messages. Parts: 2 in 99.97%, 3 in 36 frames, 4 in one.
* Combinations: V+V 72%, R+V 13%, V+B or B+V 5.8%, R+B or B+R 4.3%, P+V 1.7%, S+B 1.0%.
* Free space: mean 37.6 B; 70% have 40–49 B free (V+V = 205 B). Only 0.06% have ≥ 80 B free, the size of the
  smallest item (a beacon).
* **So at today's item sizes, M frames essentially never could have carried another item, and none arrived.** A
  fitting single item for the same destination followed within 15 s in 0.1% of M frames. The limit is item size
  versus the 250 B cap, not packing opportunity: a third vote needs ≈ 102 B more and only ≈ 45 B are left.
* Inside M frames, a part repeats an earlier part's author/pub in only 0.4%, and a part's author equals the channel
  sender in 0.4%. **Intra-M back-references and author = sender elision would almost never fire on M frames in this
  traffic** (it is serves of other people's items to one peer). Report 2's "5–6 votes per message with
  back-reference" assumed bursts by one author, which this traffic does not show.

### 5.3 Single-item messages: would waiting have helped?

286,423 non-M, non-chunk messages (61%), with a mean of 114 B free. A later single item for the same (sender,
channel, target) that would have fitted (len + len' + 5 ≤ 250):

| within | 0.5 s | 2 s | 5 s | 15 s |
|---|---|---|---|---|
| share of single-item messages | 1.5% | 4.3% | 8.5% | 21.0% |
| share of C tails (25,215) | 2.3% | 10.0% | 18.7% | 41.8% |

* Holding a lone item a few seconds buys little: 4–9% of messages. Holding C tails is better: 19% within 5 s. Report
  2's D3 (letting a C tail ride in an M frame) is supported, but it needs a companion and that is there for a minority
  (inference).

### 5.4 C chunks

* 31% of post transmissions and 0.3% of reply transmissions are chunked; chunk counts: 2 (87% of chunked items), 3
  (12%), 4 (1%).
* **Tail slices average 91 B of the 215 B slice (42%)**, with 149 B of message cap free; 48% of tails are under 75 B.
* 28,732 full chunks of 225 B leave 25 B each: 0.72 MB of unusable cap across the corpus. A 246 B slice (report 2
  D2) fills it.

---

## 6. Other findings for the team

* **Redundant deliveries are worth more than any single field.** Unicast envelope transmissions to a receiver that
  had already received or sent that item earlier in the run: P 25%, R 21%, V 20% of transmissions and of bytes
  (strict); 47% / 45% / 44% if a GUILD broadcast heard by the receiver's guild also counts (measured). These frames
  carry 0 bits for their receiver however well they are coded. Its owner is the reconciliation design (report 3), but
  it bounds what field coding can win.
* **Who sends the bytes** (measured, `causes.js`, share of bytes / messages): serves after a summary
  (`sendEnvelopeTo@Sync:1023`) 68.6% / 59.9%; S requests (Tick 1743–1801 and handlePayload 1411) ≈ 12% / 13%;
  beacons of all kinds ≈ 11% / 18%; guild relays of unicast-received items (`Y.Tick@Sync:1822`) 4.4% / 4.8%; S
  answers 3.5% / 3.5%; own first-hop broadcasts (`Y.BroadcastEnvelope@Sync:730`) 0.4% / 0.5%.
* **author = channel sender** holds for only 0.6–1.0% of envelope transmissions (GUILD 3.3%, WHISPER 0.7%, BNET
  0.6%, PARTY/RAID 100%). Eliding it saves ~0.1 B/s. The real win is that `H(author | pub) = 0`: one of the two is
  enough if the other is reachable through a key cache (inference).
* **Key cache hit rates are high for beacons, moderate for envelopes.** A beacon reaches a receiver that already
  holds the sender's pub in 77% of cases; an envelope's pub is already held by its receiver in 37–57% (strict) and
  56–71% (loose) (measured). These are lower bounds for a long-lived client, whose cache spans many sessions
  (inference).
* **PoW nonce and kid are free to drop at the information level.** PoW costs the verifier ≈ 64 hashes to recompute
  instead of 1 to check (from code; a CPU trade, not free in practice).
* **Timestamps.** First-hop items go out 2.0 s after their ts on average (2.2 bits); relays/serves 149 s (8.6
  bits); a 14-day TTL bounds any ts at 20.2 bits, against the 48 bits of 7 B sent (measured / from code).

---

## 7. Caveats

* Synthetic text, short names, one app/board, no tags, a small content population and 900 s runs from empty stores
  (§1.3). The non-crypto, non-text "needed" numbers are therefore a floor for real play: in game, author, target
  and ts entropy grow by a few bits each (inference).
* "state" is an information-theoretic floor with decoder-side information; a practical codec captures only part of
  it (inference).
* The weighting uses report 5's mix from the abstract engine at 20,000 players; the corpus itself is a real-Lua
  run at 2,000–2,400 players. Ratios agree across the three runs within ±2 points, so the totals are robust to the
  mix (measured).
* The cause site is the first non-tail-call stack frame: `return Wire.Enqueue(...)` in `Y.SendSyncSummary`,
  `Y.EnqueueToPeer` and the beacon reply are Lua tail calls, so their caller is recorded (README).

## 8. Reproduction

Folder: `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\density\corpus\`
(the snapshot it runs against is `..\..\aznet-head\`).

```
./runall.sh                                            # capture.js x 3 in parallel (≈ 6.5 min wall)
node decode.js runs/<run>.frames.jsonl runs/<run>.fields.jsonl   # per run, 10-60 s
node combine.js                                        # frames.jsonl, fields.jsonl
node audit.js > audit.json; node audit.js gate > audit_gate.json  # pooled / per run (≈ 1 min)
node weigh.js audit.json                               # §4 weighted totals
node mdtables.js                                       # §3 tables
node causes.js                                         # §6 bytes by call site
node escx.js gate                                      # §3.5 escape comparison
```

* `capture.js` wraps `LuaEngine.prototype._send/_sendBNet` (the host side of `SendAddonMessage` / `BNSendGameData`)
  and, inside each VM, `AzNet.Wire.Enqueue` (to record `debug.getinfo` call sites through a host function). It
  changes nothing the addon sees.
* `decode.js` boots a 4-player real-Lua sim client and runs the addon's decoders on every frame.
* Runs are deterministic per seed.
