# Density 3: static text coding for post, reply and title text

Scope: how many wire bytes AzNet's prose fields (P title and body, R body) can lose under a static, shipped model.
This is design and prototype work. No file under `F:\code\AzNet` was changed except this report.

Every number carries one of three tags:
* **(measured: script)**: produced by a script in the scratch folder (§9), run on the corpus below.
* **(cited)**: from a source or from a repository file.
* **(inference)**: my own arithmetic or judgement.

---

## 0. The short version

* **Real text packs worse under PackText, and much better under a context model, than the synthetic corpus showed.**
  * On 756 KB of held-out real WoW text, today's `PackText` is **93.2% of raw** (the synthetic corpus gave 90%).
    Static order-0 Huffman is **61.5%**, about the same as before (measured: bench.js).
  * A frozen **order-2 context model with escapes ("PPM-lite") and a range coder** reaches **39.8%** of raw
    (3.18 bits/char) with a 38 KB table, or **39.3%** when it codes the PackText string itself (measured:
    bench.js).
  * Order 3 reaches **35.6%** with an 86 KB table. Order 4 reaches 32.0% with a 298 KB table (measured: bench.js).
* **Every coder is NUL-free or NUL-escaped in these numbers.** The prototype range coder writes radix-255 digits as
  bytes 1–255, so its output contains no 0x00 at all. It uses doubles only and no `bit` library. Encoding a
  929 B post takes **0.46 ms** and decoding it **0.50–0.59 ms** in wasmoon (Lua 5.4). Every one of the 4,713 test
  items round-trips, byte-identical to the JS reference (measured: lua_test.js).
* **Wire effect (simulator length model, real text).**
  * Posts: **−35.5% charged bytes and −30.2% messages**. Today 1.57 messages per post and 43% chunked; with the
    coder 1.10 and 8.6% (measured: wire.js).
  * Replies: −16.2% charged and −7.2% messages (measured: wire.js).
  * Per client, P falls from 9.59 to **6.19 B/s** and R from 6.22 to **5.21 B/s**. That is −4.4 B/s, 28% of the
    P + R traffic and about 10% of the 44 B/s a client is charged in total (inference, scaled from
    5-traffic-model.md).
* **Robustness.**
  * German, French and Spanish text still compresses under the English table, to 56–61% of raw.
  * Russian and Chinese expand to 1.8× under the English table. The per-item fallback to PackText then caps them at
    100%, plus the 1 B marker (measured: robust.js).
  * **One multi-locale table** (English plus de/fr/es/ru training text, +5.5 KB) brings Russian to 33.9% and
    German, French and Spanish to 48–52%, at no cost to English (39.8% → 39.8%) (measured: robust.js).
* **Recommendation.** Ship PPM-lite order 2 ("M") over the PackText field strings:
  * a multi-locale table with a table-id byte;
  * a per-item fallback to PackText;
  * decode caps.

  Losses: about 4 points of ratio against order 3, a table of 45–60 KB of Lua source plus 0.07–0.7 MB of runtime
  memory, and 3–4× the CPU of Huffman. The coded form also needs per-destination capability negotiation (§6).

---

## 1. Corpus

### 1.1 Sources (all public; raw text kept only in the scratch folder, never in the repository)

| Family | Source | What | Sanitised bytes | Items | Threads / groups |
|---|---|---|---|---|---|
| forum | `us.forums.blizzard.com/en/wow` (Discourse JSON API): 40 categories, ~22 topics each, including Recruitment (44/45/46/279), Classic (172, 199–302), gameplay, classes, off-topic, the realm forums (Area 52, Moon Guard, Wyrmrest Accord, Stormrage, Illidan, Faerlina, Grobbulus, Mankrik, Whitemane, Benediction) and the WoW Forever subforums (347/348/352) | topic titles, first posts, replies (quoted blocks dropped) | 1,282,167 | 6,132 | 848 topics |
| forum | `eu.forums.blizzard.com/en/wow` latest | same | 115,082 | 436 | 30 |
| reddit | Arctic Shift archive API (reddit.com itself answers 403): r/classicwow, r/wow, r/wowguilds, r/woweconomy, r/WoWHardcore, r/wownoob, r/wowservers; 8 days spread over 2024-02 to 2025-09, ≤ 100 posts and ≤ 100 comments per subreddit and day | submission titles, selftext (markdown links and quotes stripped), comments | 1,714,951 | 9,053 | 3,197 threads |
| chat | 235 public `Prat-3.0.lua(.bak)` SavedVariables (chat scrollback) from 17 public GitHub repositories, found by code search. Classic Era, Hardcore, retail, **WoW Forever** (`neonvoidx/wowbackup _forever_`) and SoD realms | trade, LFG, guild, say and whisper lines with item links, deduplicated per character | 271,265 (en) | 6,323 | 117 character groups |
| other locales | `eu.forums.blizzard.com/{de,fr,es,ru}/wow` latest (45 topics each), plus a Chinese-realm Prat file | out-of-distribution test only | de 135,751 · fr 117,669 · es 117,976 · ru 143,186 · zh 18,829 | 2,309 | |

(measured: fetch_forums.js, fetch_reddit.js, fetch_chat2.js, build_corpus.js)

* **Sanitisation.** Every field went through AzNet's own `Base.lua` `A.SanitizeText`, run in wasmoon with the
  limits Store.lua uses: title 120 B single-line, body 900 B, reply 500 B (both multi-line), and chat lines
  255 B single-line. This strips the `|H…|h[Item]|h` link markup down to `[Item]`, turns `|` into `/`, caps
  newlines and cuts on UTF-8 boundaries. No sanitised field is longer than its raw input (measured:
  build_corpus.js check).
* **PackText.** `A.PackText` was run in Lua on every item. `UnpackText(PackText(t)) == t` held for all 24,247
  items. A JS port (`data.js packJS`) matches the Lua output on all of them (measured: packtext.js, data.js check).
* **Split.**
  * English items are split by a hash of the **thread** (topic, Reddit `link_id`, or Prat character group):
    25% test, 75% train. No thread is in both.
  * Model parameters were tuned on a further 20% thread split **inside train** (tune.js). The test split was used
    only for the final numbers.
  * **Train: 2,626,109 B (16,576 items). Test: 755,930 B (5,362 items).** Locales are out-of-distribution sets
    (measured: build_corpus.js).
* **Language tag.** It follows the source locale. Items that are more than 30% Cyrillic or more than 20% CJK are
  re-tagged out of English, which is how the Chinese chat lines were found.

### 1.2 Length distribution against the SDK limits (sanitised bytes, English, train + test)

| Field | n | mean | p10 | p50 | p90 | p99 | raw input over the limit (truncated) | ≤ 40 B |
|---|---|---|---|---|---|---|---|---|
| title (limit 120) | 3,474 | 44 | 17 | 38 | 79 | 120 | 2.8% | 53.5% |
| post body (limit 900) | 2,763 | 448 | 97 | 369 | 900 | 900 | **20.2%** (forum 29.4%) | 3.3% |
| reply (limit 500) | 9,378 | 184 | 27 | 125 | 500 | 500 | **10.8%** | 17.2% |
| chat line (255) | 6,323 | 43 | 7 | 26 | 88 | 250 | 0.6% at the cap | 69.9% |
| post = title + body | 3,474 | 400 | 34 | 310 | 943 | 1,002 | 20.5% are title-only | |

(measured: lengths.js)

**Reading (inference).**
* Forum and Reddit posts are much longer than the simulator's post model (title U[20, 70], body lognormal with
  mean 140; cited, `test/sim/lib/scenario.js`). A fifth of the bodies hit the 900 B cap.
* In-game chat is the opposite: the median line is 26 B.
* AzNet posts will probably sit between the two. §5 therefore reports both the real distribution and the
  simulator's distribution, filled with real text.

---

## 2. Coders compared (test split, 755,930 B; trained on train only)

**Units.**
* A post is coded as one stream: title, then body. A reply is its body alone. A chat line is a single title-like
  field.
* **All** = posts + replies + chat. Titles are also scored alone, because short strings are where static models
  separate.
* Sizes include **everything needed to decode**: EOS symbols, the coder flush, and **+1 B per 0x00** for coders
  whose output is binary (the NUL-only wire rule).
* The `v1` column also charges `W.Esc`'s 3/256 escape set, as needed inside today's tab-delimited frames.
* No codec flag is counted here. §5 adds 1 B.

| Coder | **all: % of raw** | bits/char | post | reply | title | chat | v1 % | table (KB, binary) | Lua encode / decode, 880–929 B |
|---|---|---|---|---|---|---|---|---|---|
| raw (sanitised UTF-8) | 100 | 8.00 | 100 | 100 | 100 | 100 | 100 | 0 | |
| **PackText (today)** | **93.2** | 7.45 | 93.1 | 92.9 | 94.8 | 94.9 | 93.2 | 0.4 (49 words, in code) | 0.085 / < 0.01 ms (cited, 2-wire) |
| Huffman o0, canonical, ≤ 12-bit codes | 61.5 | 4.92 | 60.6 | 59.7 | 64.8 | 72.9 | 62.3 | 0.5 | 0.150 / 0.147 ms, table-driven (cited, 2-wire) |
| Huffman o0 over the PackText output (previous B1) | 59.8 | 4.78 | 59.0 | 58.1 | 63.5 | 70.4 | 60.6 | 0.5 | ≈ same (inference) |
| Huffman o1 (previous byte, escape to o0) | 48.2 | 3.86 | 47.8 | 46.6 | 51.9 | 57.3 | 48.7 | 10.4 | no port |
| Huffman o2 with PPM escapes | 40.7 | 3.26 | 40.0 | 38.8 | 44.8 | 51.3 | 40.9 | 38.5 | no port; needs per-context decode tables |
| rANS o0 (12-bit, 4 B state flush) | 63.7 | 5.10 | 61.2 | 61.4 | 74.4 | 83.7 | 64.1 | 0.4 | no port |
| rANS o1 | 50.3 | 4.02 | 48.3 | 48.4 | 61.0 | 66.3 | 50.6 | 10.4 | no port |
| tANS o1 (estimate: model bits + 11-bit state) | 49.1 | 3.92 | 47.8 | 47.2 | 56.3 | 61.9 | 49.4 | 10.4 | (inference) |
| range coder, static o1 | 47.9 | 3.83 | 47.2 | 46.2 | 52.6 | 58.3 | 48.0 | 10.4 | 0.43–0.54 / 0.67–0.71 ms (wasmoon) |
| range coder, fixed o2 (escape straight to o0) | 40.7 | 3.25 | 39.5 | 38.1 | 46.3 | 56.5 | 40.7 | 30.2 | ≈ o2 M |
| **PPM-lite o2 S** (o2 → o1 → o0 escapes, frozen) | 41.0 | 3.28 | 39.9 | 38.5 | 46.8 | 55.7 | 41.0 | 23.1 | 0.46–0.48 / 0.52–0.55 ms |
| **PPM-lite o2 M** | **39.8** | **3.18** | 38.9 | 37.6 | 45.0 | 52.5 | 39.8 | **38.3** | **0.46–0.52 / 0.50–0.59 ms** |
| PPM-lite o2 M over the PackText output | **39.3** | 3.14 | 38.3 | 37.1 | 44.6 | 52.5 | 39.3 | 44.3 | 0.45 / 0.62 ms |
| PPM-lite o2 L | 38.9 | 3.11 | 38.3 | 37.2 | 43.8 | 48.7 | 38.9 | 70.9 | |
| **PPM-lite o3 M** | **35.6** | 2.85 | 34.6 | 33.2 | 41.6 | 49.9 | 35.6 | **85.9** | 0.46–0.48 / 0.49–0.50 ms |
| PPM-lite o3 L | 33.6 | 2.69 | 32.7 | 31.4 | 39.4 | 46.5 | 33.7 | 153 | |
| PPM-lite o4 XL | 32.0 | 2.56 | 31.2 | 29.7 | 38.3 | 45.6 | 32.1 | 298 | |
| smaz-style trained codebook (253 entries; shoco/Unishox2 class) | 61.1 | 4.89 | 60.5 | 58.4 | 66.9 | 75.2 | 61.1 | 0.9 | no port |
| top-1024 word tokens + range coder o0 | 46.2 | 3.70 | 44.5 | 43.2 | 54.0 | 65.6 | 46.2 | 9.9 | no port |
| top-1024 word tokens + o1 (previous token) | 35.2 | 2.82 | 34.3 | 32.7 | 42.3 | 49.6 | 35.2 | 108 | |
| top-4096 word tokens + o0 | 40.5 | 3.24 | 38.8 | 37.9 | 47.2 | 58.9 | 40.5 | 40.2 | |
| top-4096 word tokens + o1 | **31.3** | 2.50 | 30.4 | 29.1 | 37.7 | 44.2 | 31.3 | 168 | |
| LZ77: raw deflate + 4.5 KB phrase dictionary (≈ LibDeflate `*WithDict`) | 58.2 | 4.66 | 54.3 | 57.0 | 71.3 | 78.5 | 58.8 | 4.5 | 0.5–1.4 / 0.2–0.4 ms per KB (cited, LibDeflate README) |
| raw deflate + 32 KB dictionary (phrases / training sample) | 53.7 / 53.1 | 4.30 / 4.25 | 50.5 / 49.8 | 52.8 / 51.5 | 62.9 / 65.1 | 70.0 / 72.6 | 54.2 / 53.6 | 32 | dictionary state ≈ 1.6 MB (cited, LibDeflate docs) |
| zstd −19 + 32 KB dictionary (magic stripped; reference only) | 64.6 | 5.17 | 57.8 | 62.4 | 102 | 101 | 64.6 | 32 | no Lua |
| Brotli q11 (built-in 120 KB dictionary; reference only) | 63.6 | 5.09 | 57.4 | 62.1 | 98.5 | 93.5 | 63.6 | 120 | no Lua |

(measured: bench.js; Lua columns measured: lua_test.js unless cited.)

* Table sizes are the binary model: one context-key and count header per context, then 1 B per symbol and a
  varint frequency.
* Lua source sizes, base64, from gen_lua.js:
  * o1: 14.4 KB
  * o2 S: 31.7 KB
  * o2 M: 52.5 KB (60.8 KB over PackText)
  * o3 M: 117.7 KB

  (measured: gen_lua.js)

**By input length** (all units except titles; % of raw):

| Coder | 0–40 B (36 KB) | 41–120 B (86 KB) | 121–300 B (191 KB) | 301–600 B (264 KB) | > 600 B (179 KB) |
|---|---|---|---|---|---|
| PackText | 94.1 | 93.1 | 93.4 | 92.9 | 93.1 |
| Huffman o0 | 69.5 | 62.1 | 63.4 | 59.5 | 60.4 |
| rANS o1 | 76.4 | 54.2 | 50.8 | 46.9 | 47.6 |
| PPM-lite o2 M | 52.7 | 41.6 | 41.0 | 37.4 | 38.4 |
| PPM-lite o3 M | 50.4 | 38.0 | 36.9 | 32.9 | 34.0 |
| deflate + 32 KB dictionary | 81.2 | 60.7 | 56.0 | 49.0 | 46.8 |
| Brotli q11 | 118.5 | 89.9 | 67.4 | 53.8 | 50.4 |

(measured: bench.js)

**Reading (inference).**
* **Context beats alphabet.** The order-0 coders (Huffman, rANS, smaz) all land at 60–64%. Each extra order of
  context is worth 14, 8, 4 and 4 points in turn, down to 32% at order 4. The returns flatten after order 3 because a
  frozen model without exclusions pays for its escapes.
* **The entropy-coder back end matters only for short strings.**
  * Huffman o2 is within 1 point of the range coder o2 on long text.
  * rANS's 4 B state flush costs 18 points on items of 40 B or less against the range coder with the same o1
    model (76.4% against 58.8%). tANS's smaller state more than halves that (66.5%).
  * The range coder's flush here is at most 1 digit, and trailing zero digits are dropped. That is why it wins on
    titles and chat.
* **LZ77 with a preset dictionary is the wrong tool at these sizes.**
  * Even with 32 KB of dictionary it reaches only 53%, and 81% on items of 40 B or less.
  * Brotli and zstd expand short strings.
  * LibDeflate's dictionary also costs about 1.6 MB of memory (cited).
* **Word tokens plus a context model win on ratio** (31% at 168 KB). PPM-lite o3 L gets 34% at 153 KB with a
  byte-level design that is simpler to ship and to version. I do not recommend the token coders yet.
* **Coding the PackText output** instead of the sanitised text is 0.5 points better at o2 M (39.3% against 39.8%),
  and it reproduces `bodyWire` exactly (§6.1).
* The `v1` column shows that NUL and TAB escaping costs **0.8%** of the output for Huffman and rANS. For the
  radix-255 range coder it costs **0**. Excluding TAB as well (radix 254) would cost 0.07% (inference: log 255 /
  log 254).

---

## 3. Prototype codec (Lua 5.1-safe) and its round-trip test

Files are in `…\scratchpad\density\text\lua\`:
* `AzText.lua`: codec, about 230 lines;
* `AzTextModel_{o1,o2s,o2m,o3m,o2m_pack}.lua`: generated tables;
* `..\lua_test.js`: test harness.

**Design.**
* **Model.**
  * Frozen order-K tables (K = 2 or 3), trained by `codecs.js trainPPM`.
  * A context exists only if it has at least `minCtx` training occurrences. Inside a context, a symbol is kept only
    if it has at least `minSym` occurrences; the rest go to an ESC mass of 0.6 × the number of distinct symbols
    plus the pruned counts.
  * Order 0 is complete over 255 symbols, so any byte string from 0x02 to 0xFF can be coded (lossless).
  * Symbols: 0 = EOS, 1 = ESC, 2–255 = byte. Sanitised text, and PackText output, can never contain 0x00 or 0x01.
* **Coder.**
  * A carry-propagating range coder in **radix 255**: low < 255⁴ ≈ 2^32. Every product stays below 2^53, so it
    is exact in doubles on Lua 5.1 and in JS.
  * Digits leave as bytes d + 1, so the **output is NUL-free by construction**.
  * The flush emits at most 1 digit, and trailing zero digits are dropped because the decoder pads with zero.
  * No `bit` library, no integer division and no 5.3+ syntax: `unpack or table.unpack` is the only shim.
* **Lazy tables.**
  * The model ships as base64 and is parsed at load into one substring per context.
  * A context is expanded on first use into `{syms = string, cum = array}`.
  * Encoding finds a symbol with `string.find(syms, char, 1, true)`. Decoding scans `cum` linearly, or binary
    searches it for contexts with more than 24 symbols and for order 0.

**Results**

All 4,713 test units (posts, replies and chat) round-trip, and the Lua output is **byte-identical** to the JS
reference for every unit of every model.

| Model | ratio | load | memory after load | memory with all contexts expanded | 929 B post encode / decode | whole test set decode (756 KB) |
|---|---|---|---|---|---|---|
| o1 | 47.9% | 4–5 ms | 21 KB | 152 KB | 0.43–0.54 / 0.67–0.71 ms | 0.55–0.71 s |
| o2 S | 41.0% | 6–10 ms | 39 KB | 345 KB | 0.46–0.48 / 0.52–0.55 ms | 0.47–0.53 s |
| **o2 M** | **39.8%** | 10–11 ms | **62 KB** | **588 KB** | **0.46–0.52 / 0.50–0.59 ms** | 0.50–0.52 s |
| o2 M (PackText domain) | 42.1% of packed = 39.3% of raw | 11 ms | 67 KB | 668 KB | 0.45 / 0.62 ms | |
| o3 M | 35.6% | 20–21 ms | 133 KB | 1,365 KB | 0.46–0.48 / 0.49–0.50 ms | 0.43–0.50 s |

(measured: lua_test.js, two runs each, wasmoon = PUC Lua 5.4 in WebAssembly)

* **Engine caveats.**
  * wasmoon is Lua 5.4, not WoW's 5.1. The codec avoids every 5.1/5.4 difference that would change results:
    floats against integers give identical values below 2^53, and there are no bit ops.
  * WoW's native 5.1 is probably faster than WebAssembly (inference), so treat these as upper bounds.
  * The individual per-item maximum (2–65 ms) is a garbage-collector pause or a first-touch context expansion,
    not the coder.
* **Budget.** Decode costs about 0.55 µs per output byte (measured). The worst legal post (120 + 900 B) is
  about 0.6 ms (inference), under the 2 ms frame budget (cited, `MAX_VERIFY_MS_PER_FRAME`).
* **Memory.**
  * o2 M settles near 0.6 MB once its contexts are used. In this test run, all 848 contexts were touched.
  * Option: decode straight from the packed context strings instead of expanding them. That keeps memory near
    100 KB at some CPU cost (inference, not measured).

---

## 4. Robustness and evolution

### 4.1 Domain shift (train on two source families, test on the third, all of its items)

| Held-out family | AC o0 | AC o1 | PPM o2 M | PPM o3 M | o2 M in-domain (test split) |
|---|---|---|---|---|---|
| forum | 59.3 | 46.7 | 39.2 | 36.3 | 38.2 |
| reddit | 59.3 | 47.9 | 40.5 | 37.7 | 38.2 |
| **chat** | 73.8 | 62.1 | **61.4** | 61.7 | **52.5** |

(measured: robust.js)

* Forum and Reddit text cross over almost free, at 1.0–2.3 points.
* **In-game chat does not.** Without chat in training, o2 M codes chat at 61% instead of 52.5%, and order 3 gains
  nothing.
* The shipped table must therefore be trained on text that looks like AzNet's: LFG, trade and guild shorthand,
  item names and realm slang. The first public builds should collect opt-in samples (inference).
* **Pessimistic planning ratio for real AzNet text: 0.45–0.50 (inference).** This is roughly the AC o1 row in §5,
  which is still −30% charged on posts.

### 4.2 Other languages (deDE / frFR / esES / ruRU realms)

| Locale | PackText | English o0 table | English o2 M table | o2 M with fallback | Per-locale o2 table (≈ 55–75 KB train, 5–9 KB table) | One multi-locale o2 M table (44.7 KB) |
|---|---|---|---|---|---|---|
| de | 100.9 | 62.7 | 60.5 | 60.5 | 43.1 | 52.3 |
| fr | 100.8 | 64.8 | 56.1 | 56.1 | 39.8 | 48.2 |
| es | 100.6 | 61.0 | 56.2 | 56.2 | 39.4 | 49.3 |
| **ru (UTF-8 Cyrillic)** | 100.4 | **177.7** | **180.8** (98% of items expand) | **100.0** | 31.0 | **33.9** |
| zh | 100.2 | 181 | 191 | 100.2 | | |
| en (test) | 93.2 | 61.5 | 39.8 | 39.7 | | **39.8** |

(measured: robust.js; the per-locale columns use a 50/50 thread split inside each locale.)

**Reading (inference).**
* **PackText does nothing for other locales.** Its dictionary is English, and it costs 0.4–0.9% in escapes.
* Under the English table, Latin-script languages still gain about 40%. Cyrillic, and anything else outside
  ASCII, pays about 16 bits per byte for order-0 escapes on the 0xD0/0xD1 lead bytes.
* **One multi-locale table is the right first step.** It is +5.5 KB over the English table, English loses nothing,
  and Russian goes from no gain to 66% saved.
* **Per-locale tables are worth about 8–10 more points** for de, fr and es. They only pay off if a realm's traffic
  is mostly one language. They cost one table id per locale, and on Battle.net and cross-realm links you never know
  which locale the peer speaks. Defer them until real per-locale samples exist; my locale training sets are only
  55–75 KB each.

### 4.3 Worst case, fallback and decode bombs

* **Expansion.**
  * Measured on adversarial inputs under the o2 M table:
    * random bytes 2–255: ×1.95;
    * the rarest byte repeated: ×2.0;
    * a Cyrillic sentence: ×1.84;
    * "aaaa…": ×1.31.
  * The theoretical bound is 39 bits per byte: the largest o2 and o1 escapes plus the smallest order-0 probability.

  (measured: robust.js)
* **Rule.** The sender codes, and keeps the result only if `coded + 1 < len(PackText)`. Otherwise it sends the
  PackText field with the "literal" codec marker.
  * The worst case is then **PackText + 1 B** (inference).
  * This happens for 1.5% of English test items, mostly chat lines of 1–5 B, and for 98–100% of Cyrillic and CJK
    items under the English table (measured: robust.js).
* **Decode bombs.**
  * A static model cannot reference earlier output, so there is no LZ-style amplification.
  * Output per symbol is at most 1 B, and each symbol costs at least −log2(p_max) bits, so one input byte can
    legitimately expand to a few dozen output bytes.
  * The decoder therefore caps each field at the SDK limit (title 120, body 900, reply 500; or 1,400 B of
    `bodyWire` in the PackText domain). It also aborts if it reads more than 32 digits past the end of the input.
  * Work is bounded at about 1,020 symbols × (K + 1) table probes, about 0.6 ms. Table memory is bounded by the
    shipped model: 0.6 MB fully expanded for o2 M (measured: lua_test.js; inference for the bound).

### 4.4 Versioning

**Recommended design (inference).**
* **Codec marker = 1 byte.** 0x01 means "PackText literal". 0x02 to 0x0F mean "range-coded with table id n". The
  model file also carries its id and format byte, as `AzText.Load` checks.
* **Capability.** The beacon advertises the table ids a client holds, as a small bitmask. A sender codes for a
  destination only with an id that destination advertised; otherwise it sends literal.
  * Under B1 transcoding (§6.1), what is signed is today's `bodyWire`. A relay decodes, verifies, and re-encodes
    for the next hop with whatever table that hop supports. A new table never invalidates signatures, IDs, digests
    or stored items.
* **Changing the table.**
  * A table is frozen forever once it has an id. A retrained table gets a new id.
  * Clients ship the current id and the previous one during a transition (×2 table memory) and drop the old one a
    release later.
  * A peer still advertising only the old id just gets old-id or literal frames.
  * Mis-matched tables cannot silently corrupt text: the decoded `bodyWire` would fail signature verification.
    Each model should still ship a 4-byte hash that `Load` checks, to catch build mistakes.
* **Per-app tables.** Under B1 every relay must hold every table, which couples all apps' releases. Social text from
  different apps is close enough that one table serves (the forum/Reddit cross-over above is 1–2 points).
  * Per-app tables only make sense with B2 (sign the coded form, so relays forward opaque bodies), as
    2-wire-encoding.md §4.3 already notes. **Not worth it now.**

---

## 5. Wire effect

Frame model (cited, 2-wire-encoding.md `model2.js`, code-derived):
* P = 90.7 + NL + text and R = 107.7 + NL + text, with NL = 14.
* One frame if ≤ 250 B. Otherwise ⌈L / 215⌉ chunks of slice + 10 B.
* 40 B charge per message.

Coders add a 1 B codec marker and keep the per-item fallback to PackText.

### 5.1 Simulator length model (title U[20, 70], body lognormal(140, 0.9), reply lognormal(60, 0.8)), filled with real test text cut to length (6,000 posts and 6,000 replies)

| Coder | P msgs/post | P chunked | P charged B | Δ charged | Δ msgs | posts changing msg count | R msgs/reply | R charged B | Δ charged | Δ msgs |
|---|---|---|---|---|---|---|---|---|---|---|
| **PackText (today)** | **1.569** | 43.1% | 349.4 | — | — | — | 1.083 | 224.2 | — | — |
| Huffman o0 | 1.254 | 22.1% | 273.7 | −21.7% | −20.0% | 30.8% | 1.024 | 201.7 | −10.1% | −5.4% |
| AC o1 (11 KB) | 1.154 | 13.9% | 243.8 | −30.2% | −26.4% | 39.2% | 1.014 | 193.3 | −13.8% | −6.4% |
| PPM o2 S (24 KB) | 1.103 | 9.3% | 228.4 | −34.6% | −29.7% | 42.5% | 1.006 | 188.5 | −15.9% | −7.1% |
| **PPM o2 M (38 KB)** | **1.095** | **8.6%** | **225.6** | **−35.5%** | **−30.2%** | 42.6% | 1.006 | 187.8 | **−16.2%** | **−7.2%** |
| PPM o3 M (86 KB) | 1.066 | 6.4% | 217.2 | −37.9% | −32.0% | 42.8% | 1.003 | 185.5 | −17.3% | −7.4% |

(measured: wire.js)

* Today's row reproduces the previous model (1.54 messages per post, 41% chunked; cited, 2-wire §2.3).
* **Size cliffs (inference).**
  * The single-frame threshold for a post moves from about 156 raw chars (145 B packed) to **about 360 chars**
    (144 B coded at 0.40).
  * For replies it moves from about 138 to **about 338 chars**.

### 5.2 Real corpus lengths (forum/Reddit posts are long: 20% hit the 900 B cap)

| Coder | P msgs/post | P chunked | Δ charged | Δ msgs | posts changing msg count | R msgs/reply | Δ charged | Δ msgs | replies changing |
|---|---|---|---|---|---|---|---|---|---|
| PackText (today) | 2.542 | 68.8% | — | — | — | 1.605 | — | — | — |
| Huffman o0 | 1.982 | 57.1% | −26.1% | −22.0% | 52.1% | 1.311 | −20.2% | −18.3% | 29.4% |
| PPM o2 M | 1.542 | 39.1% | **−44.3%** | **−39.3%** | 68.3% | 1.167 | **−33.2%** | **−27.3%** | 42.7% |
| PPM o3 M | 1.430 | 35.8% | −48.1% | −43.7% | 68.4% | 1.137 | −35.8% | −29.1% | 42.9% |

* Chat lines sent as title-only posts: today 1.08 messages per item; o2 M gives 1.02, −11.4% charged and −5.8%
  messages (measured: wire.js).

### 5.3 Per client (gate scenario, 5-traffic-model.md: P 9.59 and R 6.22 charged B/s; P 0.0443 and R 0.0257 msg/s; scaled by §5.1)

| Coder | P B/s | R B/s | P + R B/s | P + R msg/s |
|---|---|---|---|---|
| PackText (today) | 9.59 | 6.22 | 15.81 | 0.0700 |
| Huffman o0 | 7.51 | 5.59 | 13.10 (−17%) | 0.0597 |
| AC o1 | 6.69 | 5.36 | 12.05 (−24%) | 0.0567 |
| **PPM o2 M** | **6.19** | **5.21** | **11.40 (−28%)** | **0.0547 (−22%)** |
| PPM o3 M | 5.96 | 5.14 | 11.10 (−30%) | 0.0539 |

(inference, ratio scaling of the measured §5.1 deltas onto the cited per-client figures)

* That is about −4.4 B/s out of the 44 B/s charged per client, about 10% of the total.
* Votes, beacons and summaries do not change.
* **The simulator understates today's text sizes.** `calibration.json` fits `P_ratio 0.743` and `R_ratio 0.692`
  from 14 and 21 synthetic samples (cited, repo), and `engine-abstract.js` defaults to 0.93 (cited, repo). On real
  text PackText is 0.93 (measured), so the 0.74 fit understates real posts. A text-model re-calibration should use
  the real-text curve from this report (inference).

---

## 6. Recommendation

### 6.1 Ship: PPM-lite order 2 "M", range-coded, multi-locale table, B1 transcoding of the PackText fields

1. **What is coded.** The PackText strings of title and body, or of the reply body, in one stream with a marker
   per field.
   * The receiver recovers **exactly** the `bodyWire` fields and runs today's `parsePayload`, `SanitizeText` and
     signature checks unchanged.
   * There is no canonical-form condition: any v1 `bodyWire` is representable. This is 0.5 points better than
     coding the sanitised text (measured: bench.js).
2. **Table.** A multi-locale table (en + de/fr/es/ru, plus a real in-game chat sample): 43.7 KB binary
   (measured: robust.js), about 60 KB as Lua source, 0.07 MB of memory at load and at most 0.7 MB in use
   (inference from the o2 M PackText-domain run in §3). The table is frozen, with an id and a hash.
3. **Wire.** A 1 B codec marker. The radix-255 output needs no escaping where only NUL is forbidden. Inside v1
   tab-delimited frames, use a radix-254 variant that excludes 0x09 (+0.07%, inference).
   * Fall back to PackText whenever the coded form is not smaller.
   * Code only for destinations whose beacon advertises the table id.
4. **Limits.** Cap decoded output per field and in total (`MAX_BODY_WIRE_INGEST` 1,400 B), and reject on input
   over-read.
5. **Expected gain.** Text falls from 93% to **39–40%** of raw on this corpus, and plan on 45–50% for real AzNet
   text.
   * Posts: **−30 to −35% charged and −26 to −30% messages**.
   * Replies: −14 to −16% charged.
   * Per client: about **−4 B/s**.

### 6.2 What this gives up (the losses)

| Alternative | Better by | Why not now |
|---|---|---|
| PPM-lite o3 M | text 35.6% instead of 39.8%; posts −37.9% against −35.5% charged, −32.0% against −30.2% messages | 2.2× table (118 KB source), 2.3× memory (1.4 MB expanded); the gain is about 2 points of post charge |
| tokens-4096 + o1 | text 31.3% | 168 KB table, two-level model, harder versioning; no Lua port |
| Huffman o0 (0.5 KB) | 3× faster (0.15 ms per 880 B, cited); trivial table | 61.5%: about 14 points less of post charge saved (−21.7% against −35.5%) |
| per-locale tables | de/fr/es about 8–10 points better than multi-locale | needs locale-aware table choice per destination; small training sets today |
| B2, signing the coded form | relays need no table; per-app tables possible | signature-domain change; lazy validation (2-wire §4.3) |

**Costs of the recommendation itself (inference).**
* About 3–4× the CPU of a Huffman decode (0.5 ms against 0.15 ms per 880 B in wasmoon). Relays pay one decode per
  new item, plus one re-encode per hop when a destination holds a different table.
* Up to 0.7 MB of Lua memory.
* Frames are no longer greppable, so a debug decoder is needed.
* On a mixed-version **GUILD broadcast**, the sender must use literal PackText unless all listeners hold the table.
  The benefit therefore grows with the upgraded share of each channel.
* The ratio depends on a training corpus that represents AzNet: chat-like text out of domain loses about 9 points
  (§4.1).

### 6.3 Open items

1. Measure the codec on WoW Forever's real Lua 5.1, and decide between context expansion and decoding from strings
   for memory.
2. Train the shipped table on a real AzNet-like corpus (opt-in SavedVariables), and re-check the §4.1 shift.
3. Decide the GUILD mixed-version policy (literal until the upgraded share passes a threshold?) together with the
   beacon capability bits. This sits with the wire-format owner.

---

## 9. Scripts and data (scratch only; no raw text in the repository)

Folder: `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\density\text\`

* **Fetching.**
  * `fetch_forums.js` and `fetch_all.sh`: Blizzard Discourse.
  * `fetch_reddit.js`: Arctic Shift.
  * `fetch_chat2.js` with `prat_list.tsv`: Prat SavedVariables. `raw/chat2/sources.tsv` records the repository and
    path of every file.
* **Corpus.**
  * `build_corpus.js`: extraction, `Base.lua SanitizeText` in wasmoon, and the train/test split by thread.
  * `packtext.js`: Lua `PackText` and its round-trip check.
  * `data.js`: coding units and the JS PackText port.
  * `corpus.json`: sanitised items.
* **Coders.**
  * `codecs.js`: range coder (radix 255), static PPM-lite, length-limited canonical Huffman, rANS, smaz-style
    codebook, word tokens.
  * `bench.js` → `results.json`, `bench.out`.
  * `tune.js`: validation sweep inside train.
* **Lua prototype.**
  * `gen_lua.js`: model export.
  * `lua/AzText.lua`: codec.
  * `lua/AzTextModel_*.lua`: generated tables.
  * `lua_test.js`: round-trip, byte-exactness against JS, timing and memory.
* **Analysis.**
  * `robust.js` → `robust.json`: domain shift, locales, adversarial inputs.
  * `wire.js` → `wire.json`: messages, bytes, per-client B/s.
  * `lengths.js` → `lengths.json`.

**References (cited).**
* AzNet HEAD snapshot: `Base.lua` (`SanitizeText`, `PackText`, limits), `Store.lua` (`EnvSignString` over
  `bodyWire`, `parsePayload`), `Wire.lua` (`splitFrames`, `CHUNK_SLICE` 215), `SDK.md` §4.4/§6.1/§8.3,
  `test/sim/lib/{scenario.js, calibration.json, engine-abstract.js}`.
* `docs/phase4-research/2-wire-encoding.md` (previous measurements, frame model, LibDeflate figures) and
  `5-traffic-model.md` (per-client P/R B/s and msg/s).
* LibDeflate README and API documentation (Lua 5.1 timings; `CreateDictionary` memory), as cited in 2-wire.
* Data sources: us/eu.forums.blizzard.com Discourse JSON; arctic-shift.photon-reddit.com; public GitHub repositories
  listed in `sources.tsv`.
