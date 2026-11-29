# AzNet SDK & Protocol Reference

`AzNet` is a serverless, peer-to-peer gossip transport, asymmetric identity layer, and CRDT document store for World of Warcraft Forever (`Interface: 16001`, plus `120100, 120105, 11509` in [`AzNet.toc`](AzNet.toc)). Addons build decentralized social apps on top of `AzNet` without managing addon-message framing, rate limits, chunking, or cryptographic signatures.

Declare `## Dependencies: AzNet` (or `## OptionalDeps: AzNet`) in your `.toc`. All public APIs live on the global `AzNet` table (`Base.lua`, `Crypto.lua`, `Store.lua`, `Wire.lua`, `Sync.lua`).

---

## 1. Naming, Scope Isolation & Threat Model

### Character Names & Ruleset Scope (`Forever` `1.60.1`)
* **`"First Last"` Names:** WoW Forever has no `-Realm` suffixes (`GetRealmName()` returns `""`). Characters have a first name and surname, and the chat server authenticates every sender as `"First Last"`. `AzNet.PlayerFullName()`, `AzNet.ShortName(name)`, and `AzNet.NormalizeAuthor(who)` all use canonical `"First Last"` strings.
* **Ruleset + Region Isolation (`AzNet.ScopeTag()`):** Forever partitions players by ruleset (`C_GameRules.IsGameRuleActive`: `N` Normal, `P` PvP, `R` RP, `Q` RP-PvP, `H` Hardcore) and region (`GetCurrentRegion() % 10`), e.g. `"N3"`.
  * `SavedVariables` are partitioned under `AzNetDB.realms[scope]`.
  * Every signature (`AzNet-Env-v2`, `AzNet-Cert-v2`) covers `AzNet.ScopeTag()`, so envelopes from another ruleset cannot verify even at zero extra wire cost.
  * Every `B` beacon advertises `<ver><scope>` (e.g. `"1N3"`), so Battle.net friends playing on a different ruleset are marked foreign after one beacon and never polled again during the session.

### Cryptographic & Sybil Defenses (Kerckhoffs's Principle)
Every player can read addon `.lua` files, so shared secrets or checksums offer zero protection against forged multi-hop relays:

* **Private Keys Stay Local:** On first login, each character generates a random 128-bit private scalar $x \in [1, q-1]$ stored exclusively in `AzNetDB.identity[me].priv`, paired with a 189-bit prime-field Schnorr public key $Y = g^x \bmod p$ (24 raw bytes = 32 Base64url chars; `kid` = 6 raw bytes = 8 Base64url chars from `SHA-256`).
* **Self-Certifying Envelopes & Deterministic Schnorr Signatures:** Every `POST`, `REPLY`, `VOTE`, and `DELETE` envelope carries its author's 24-byte public key directly (`kid = AzNet.Crypto.KeyId(pub)`) and is signed with an RFC-6979-style deterministic nonce (`SHA-256(priv || pub || msg)`), verified via subgroup-checked windowed exponentiation (`1 < Y < p-1` and $Y^q \equiv 1 \pmod p$). Separate `K` certificate frames never need to be requested or transmitted on the wire.
* **Server-Bound Key Pinning (`TRUST_DIRECT`):** Whenever a `B` beacon or `E` envelope arrives directly from `sender == author` on `CHAT_MSG_ADDON` (or authenticated `BN_CHAT_MSG_ADDON`), WoW's server authenticates `sender` and `AzNet` pins `(author -> pub)` as `TRUST_DIRECT = 2`. Unverified gossip keys claiming that author name are rejected (`shadowed by direct key`).
  * Trust levels (`AzNet.Store`): `TRUST_GOSSIP = 0` (multi-hop TOFU), `TRUST_WITNESSED = 1` (reserved; never assigned by gossip relays because Sybils can fake witness claims), `TRUST_DIRECT = 2` (server-authenticated direct pin; `view.verified == true`).
* **Sybil, Flood & UI Defenses:**
  * **6-bit Hashcash PoW** on `POST` and `REPLY` envelopes (~0.3 ms when authoring, 1 `SHA-256` hash to verify; 0-bit on `VOTE`/`DELETE`).
  * **Trust-Capped CRDT Voting:** All unverified gossip keys (`trust == 0`) combined are capped to at most `[-2, +2]` net score impact per target (`UNVERIFIED_VOTE_CAP = 2`).
  * **Quotas, Negative Cache & Eviction:** Per-author caps on stored posts + replies (`20` unverified vs `80` verified; `MAX_ENVS = 1500`, 14-day TTL) and trust-weighted GC ensure spam floods never evict verified community threads. Refused content-bound envelopes are remembered in a bounded negative cache and included in Bloom summaries so peers do not re-offer them.
  * **UI Escape Sanitizer (`AzNet.SanitizeText`):** Strips `|T...|t` texture bombs, `|A...|a` atlases, `|K...|k` BNet tokens, `|H...|h` spoofed links, `|c` color overrides, NUL/control bytes, and excessive newlines (`<= 12`).

---

## 2. Wire Protocol (`AzNet1` Prefix)

All frames are `<= 250` bytes (`MAX_FRAME = 250`, `MAX_BNET_FRAME = 250`), tab-delimited (`\t`), with **zero NUL bytes**:
* **Binary-safe raw fields (`AzNet.Wire.Esc`):** High-entropy fields (`kid`, `digest`, `pub`, `sig`, `bloom`, `buckets24`, `shardDig3`) travel as raw bytes with the top bit flipped (`b XOR 0x80`) and `\0`, `\1`, `\t` escaped as `\1\2`, `\1\3`, `\1\4` (~25% smaller than Base64). Inside Lua tables, keys/ids/signatures remain clean Base64url / hex strings.
* **Dictionary-packed prose (`AzNet.PackText`):** English/WoW words compress via 2-byte `~<code>` tokens while escaping `\`, `\n`, `\t`, `|`, and `~`.

| Frame | Wire Layout | Purpose |
| :--- | :--- | :--- |
| `B` | `B \t <ver><scope> \t kid_raw \t digest_raw \t count \t maxTs64 \t pub_raw \t buckets24_raw` | ~80 B presence & state beacon (`GUILD`, `PARTY`/`RAID`/`INSTANCE_CHAT`, `BNET`, `C_FriendList` `WHISPER`). Pins `pub`, advertises 8-byte additive envelope digest, and carries the 24-byte 8-bucket `(sum16, count8)` sketch for **0-RTT single-item peeling** and targeted shard selection. |
| `S` | `S \t Q\|A \t digest_raw \t <idx>.<bits> \t <salt>:bloom128_raw \t shardDig3_raw` | ~201 B sharded 1,024-bit Bloom anti-entropy summary (`Q` = request, `A` = one-way response that never triggers another `S`). `shardDig3` carries `(shardSum16, shardCnt8)` for exact shard-completion detection. |
| `W` | `W \t id1,id2,...` | Pull request for missing root post envelopes (up to 10 IDs). |
| `E` | `E \t P\|R\|V\|D \t author \t pub_raw \t ts64 \t pow \t sig_raw \t bodyWire` | Self-certifying signed CRDT envelope (`P` post, `R` reply, `V` vote, `D` delete). |
| `C` | `C \t msgId \t idx \t total \t slice` | Multi-packet chunking & reassembly (`215 B` slices, up to 8 chunks = ~1,720 B max). |
| `M` | `M \t <len>:<payload> \t <len>:<payload> ...` | Packs multiple queued single-frame payloads bound for the same `(chatType, target)` into one `<= 250 B` message. |
| `K` | `K \t author \t kid_raw \t ts64 \t pub_raw \t sig_raw` | Legacy self-signed key record (still decoded on ingress; no longer transmitted because `E` carries `pub_raw`). |

**Outbound Rate Limiter (`AzNet.Wire`):**
* Shared byte bucket: **`140 B/s`** sustained, **`600 B`** burst, charging **`40 B` overhead per message** (`ChatThrottleLib` convention) so no client ever exceeds `800 B` in any 1-second window.
* Message buckets: **`0.19 msg/s`** sustained, **`3` msg** burst each for broadcast channels and `WHISPER` (inside instances, `WHISPER` spends both buckets to match Blizzard's lifted instance exemption), plus at most **`5` distinct whisper targets per rolling 60 seconds**.
* Pre-send reachability & lockdown safety: drops queued whispers if the target went offline (`Wire.SetReachable`), suppresses echoed broadcasts (`Wire.CancelEcho`), budgets inbound verification to `2.0 ms/frame`, and pauses **all** queues (`HIGH`, `NORMAL`, `LOW`) during `AzNet.InLockdown()` (`InCombatLockdown()` / `IsEncounterInProgress()`).

---

## 3. Public Lua API (`AzNet.*`)

### 3.1 Identity, Scope & Diagnostics

```lua
-- Local cryptographic identity (creates & persists keypair on first call)
local me = AzNet.Identity()
-- => { author = "First Last", shortAuthor = "First Last", kid = "8charB64", pub = "32charB64" }

-- Active scope & name helpers
local scope   = AzNet.ScopeTag()          -- e.g. "N3" (Ruleset .. Region)
local ruleset = AzNet.Ruleset()           -- "N" | "P" | "R" | "Q" | "H"
local region  = AzNet.Region()            -- 0..9
local myName  = AzNet.PlayerFullName()    -- "First Last"
local clean   = AzNet.NormalizeAuthor(s)  -- trimmed "First Last" (<= 48 chars) or nil

-- Mesh & store telemetry
local st = AzNet.Stats()
-- => {
--   enabled, author, kid, digest, envelopes, certs,
--   peersKnown, peersOnline, queueDepth,
--   framesSent, bytesSent, framesRecv, bytesRecv,
--   rejectedSig, rejectedPoW, suppressedEcho,
-- }

-- Known peers sorted by online first, then most recently seen
local peers = AzNet.Peers()
-- => { { name, shortName, kid, chan, lastSeen, online, trust, verified, envCount, inSync }, ... }

-- Force immediate beacon broadcast + sync initiation with up to 2 out-of-sync peers
AzNet.SyncNow()
```

### 3.2 Publishing & Mutating Content

Content limits enforced by `AzNet.Store`:
* `app`: slug (`[a-z0-9_-]`), up to `16` chars (defaults to `"scrolls"`).
* `board`: slug (`[a-z0-9_-]`, leading `s/` or `r/` stripped), up to `20` chars (defaults to `"tavern"`).
* `title` (`POST`): single-line sanitized text, up to `120` bytes (optional if `body` is non-empty).
* `body`: multi-line sanitized text (`<= 12` newlines), up to `900` bytes for `POST` (optional if `title` is non-empty) or `500` bytes for `REPLY` (required).
* `tags` (`POST`): array of up to `5` slugs, each up to `20` chars.
* Total packed `bodyWire` must be `<= 1,350` bytes.

```lua
-- Publish a root post: signs, mints 6-bit PoW, indexes locally, and queues HIGH-priority broadcast.
-- Returns (PostView, nil) on success or (nil, errString) on failure.
local post, err = AzNet.PublishPost({
    app   = "scrolls",
    board = "tavern",
    title = "Hello Azeroth",
    body  = "Decentralized mesh!",
    tags  = { "meta", "lfg" },
})

-- Publish a threaded reply: signs, mints 6-bit PoW, indexes locally, and queues HIGH-priority broadcast.
-- Note: currently returns the stored raw envelope table (env, nil) or (nil, errString);
-- call AzNet.GetThread(post.id) for decorated comment views with scores and depth.
local replyEnv, err = AzNet.PublishReply({
    app    = "scrolls",
    root   = post.id,             -- top-level post ID (required)
    parent = post.id,             -- post.id or parent reply ID for nested comment trees
    body   = "Loud and clear!",
})

-- Cast or update an LWW-Per-Voter CRDT vote: val in { 1, -1, 0 } (+1 upvote, -1 downvote, 0 retract).
-- Monotonic per-(target, author, kid) timestamps guarantee rapid clicks in the same second still advance.
-- Returns ({ up, down, raw, score, myVote }, nil) or (nil, errString).
local score, err = AzNet.Vote(post.id, 1)

-- Author-signed tombstone deletion (valid ONLY when called by the target's original (author, kid)).
-- Returns (true, nil) or (nil, errString).
local ok, err = AzNet.Delete(post.id)
```

### 3.3 Querying Posts, Threads, Scores & Boards

Decorated **`View` objects** returned by `GetPost`, `QueryPosts`, and `GetThread` have the shape:

```lua
-- View fields:
-- {
--   id, kind ("P"|"R"), author ("First Last"), shortAuthor, kid, ts,
--   trust (0|1|2), verified (boolean: trust >= 1),
--   app, board, title, body, tags, root, parent,
--   up, down, score (Sybil-capped), rawScore (uncapped), myVote (-1|0|1),
--   replyCount,
--   depth (0..4, present on GetThread comment views),
-- }

local post = AzNet.GetPost(postId)   -- PostView or nil (if missing or deleted)

local feed = AzNet.QueryPosts({
    app    = "scrolls",              -- default "scrolls"
    board  = "all",                  -- nil / "" / "all" for all boards, or a board slug
    author = nil,                    -- optional exact "First Last" filter
    sort   = "hot",                  -- "hot" (gravity decay) | "new" | "top"
    limit  = 50,                     -- default 100
})

local thread = AzNet.GetThread(postId)
-- => { post = PostView | nil, comments = { CommentView (with .depth = 0..4), ... } }

local sc = AzNet.GetScore(targetId)
-- => { up = number, down = number, raw = number, score = number, myVote = -1|0|1 }

local boards = AzNet.ListBoards("scrolls", { "tavern", "drama", "market" })
-- => { { board = "tavern", count = 12 }, ... }  (sorted by count desc, then name asc)
```

### 3.4 Local Moderation, Follows & Event Bus

* **Muting** is a **local display & scoring filter** (`QueryPosts`, `GetThread`, `ListBoards`, and `GetScore` hide muted authors and their votes, and characters on WoW's built-in ignore list `C_FriendList.IsIgnored` are treated as muted automatically). Muted authors' envelopes are still stored and relayed so store digests remain identical across all honest peers.
* **Following** boosts an author's posts in `"hot"` ranking (`+0.75` gravity numerator boost).

```lua
-- Mute by "First Last" or specific key "First Last:<kid>" (pass false to unmute)
AzNet.Mute("Spammer Name", true)
local muted = AzNet.IsMuted("Spammer Name", optionalKid) -- boolean
local list  = AzNet.MutedList()                          -- { { key = "...", at = unixTs }, ... }

-- Follow / unfollow an author
AzNet.Follow("Trusted Friend", true)
local following = AzNet.IsFollowing("Trusted Friend")    -- boolean

-- Subscribe to live store & mesh events (callbacks run inside pcall)
AzNet.On("post",   function(storedEnv) end)              -- new P accepted (local or remote)
AzNet.On("reply",  function(storedEnv) end)              -- new R accepted
AzNet.On("vote",   function(storedEnv) end)              -- new/updated V accepted
AzNet.On("delete", function(storedEnv) end)              -- D tombstone accepted
AzNet.On("cert",   function(certRec) end)                -- key record created or promoted to TRUST_DIRECT
AzNet.On("peer",   function(peerRec) end)                -- newly discovered mesh peer
AzNet.On("sync",   function(peerName, itemsSent) end)    -- served missing envelopes to peerName (0-RTT peel or S)
AzNet.On("mute",   function(normKey, isMuted) end)       -- local mute state changed
AzNet.On("follow", function(normAuthor, isFollowing) end)-- local follow state changed
```
