# AzNet SDK & Protocol Reference

`AzNet` is a serverless, peer-to-peer gossip transport, asymmetric identity layer, and CRDT document store for World of Warcraft (`Interface: 16001`). Addons build decentralized social apps on top of `AzNet` without managing addon-message framing, rate limits, chunking, or cryptographic signatures.

Declare `## Dependencies: AzNet` (or `## OptionalDeps: AzNet`) in your `.toc`.

---

## 1. Threat Model (Why Open-Source Lua Is Safe)

Every player can read addon `.lua` files, so shared secrets, salts, or checksums offer zero protection against forged multi-hop relays. `AzNet` enforces **Kerckhoffs's Principle**:

* **Private Keys Live Only in `SavedVariables`:** On first login, each character generates a random 128-bit private scalar $x \in [1, q-1]$ stored exclusively in `AzNetDB.identity[name].priv`, paired with a 189-bit prime-field Schnorr public key $Y = g^x \bmod p$ (`kid` = 8-char `SHA-256` fingerprint).
* **Deterministic Schnorr Signatures:** Every `CERT`, `POST`, `REPLY`, `VOTE`, and `DELETE` envelope is signed using an RFC-6979-style deterministic nonce (`SHA-256(priv || pub || msg)`) and verified via subgroup-checked windowed exponentiation (`1 < Y < p-1` and $Y^q \equiv 1 \pmod p$). Relayed packets cannot be forged or modified in transit.
* **Server-Bound Key Pinning (`TRUST_DIRECT`):** Whenever a `CERT` or `BEACON` arrives directly from `sender == author` on `CHAT_MSG_ADDON`, WoW's server authenticates `sender` and `AzNet` pins `(author -> public key)`: the matching cert is `TRUST_DIRECT = 2` whoever relays it, and unverified multi-hop gossip keys can no longer impersonate that player. A beacon carries the public key, so no cert has to be exchanged for the pin.
* **Sybil & Flood Defenses:**
  * **6-bit Hashcash PoW** on `POST` and `REPLY` envelopes (~0.3 ms when authoring, 1 hash to verify).
  * **Trust-Capped CRDT Voting:** Unverified gossip keys (`trust == 0`) are capped to at most `±2` net score impact per target until witnessed or directly bound.
  * **Trust-Weighted Storage Quotas & Eviction:** Per-author caps (`20` unverified vs `80` verified) and priority GC ensure spam floods never evict verified community threads.
  * **UI Escape Sanitizer:** Strips `|T...|t` texture bombs, `|A` atlases, `|K` tokens, `|c` color spoofing, and NUL/pipe wire hazards.

---

## 2. Wire Protocol (`AzNet1` Prefix)

All frames are `<= 250` bytes, tab-delimited, printable ASCII (URL-safe Base64 `A-Za-z0-9-_` + dictionary-packed text `~<code>`), containing **zero `|` pipes and zero `\0` bytes**:

| Frame | Format | Purpose |
| :--- | :--- | :--- |
| `B` | `B \t ver \t kid \t topDigest \t count \t maxTs64 \t pub` | Live presence beacon (`GUILD`, `PARTY`/`RAID`, `BNET`, `C_FriendList` `WHISPER`) + store digest over envelopes (16 hex chars; certs are not part of it) + the sender's public key (pins the key) |
| `S` | `S \t Q\|A \t digest \t shard \t salt:bloom_b64` | Bloom-filter anti-entropy summary over `BNET` / `WHISPER`. `Q` = request, `A` = response to a request (never answered with another `S`). `shard` = `<index>.<bits>`, the slice of the id space the summary covers (`0.0` = everything) |
| `W` | `W \t id1,id2,...` | Pull request for missing root envelopes or `K_<kid>` certs |
| `K` | `K \t author \t kid \t ts64 \t pub \t sig` | Self-signed public-key certificate |
| `E` | `E \t kind \t author \t kid \t ts64 \t pow \t sig \t wire` | Signed CRDT envelope (`P` post, `R` reply, `V` vote, `D` delete) |
| `C` | `C \t msgId \t idx \t total \t slice` | Automatic multi-packet fragmentation & reassembly (up to 8 frames; `BNET` carries up to 1,000B unfragmented) |

Outbound traffic is governed by a `600 B/s` (`1,200 B` burst) 3-priority token bucket with echo cancellation, offline-whisper system-message suppression, `IsSecret` guards, and automatic `InCombatLockdown()` pausing.

---

## 3. Lua API (`AzNet`)

```lua
-- Identity & diagnostics
local me = AzNet.Identity()       -- { author, shortAuthor, kid, pub }
local st = AzNet.Stats()          -- { envelopes, certs, peersOnline, bytesSent, ... }
local peers = AzNet.Peers()       -- { { name, shortName, kid, chan, online, verified, inSync }, ... }
AzNet.SyncNow()                   -- triggers immediate beacon + Bloom gossip sync

-- Publishing (signs, mints PoW, indexes locally, and queues mesh broadcast)
local post, err = AzNet.PublishPost({
    app   = "scrolls",            -- namespace slug ("scrolls", "yell", "web", ...)
    board = "tavern",             -- topic / sub-channel slug
    title = "Hello Azeroth",      -- up to 120 chars (optional if body is set)
    body  = "Decentralized mesh!",-- up to 900 chars
    tags  = { "meta" },           -- up to 5 slugs
})

local reply, err = AzNet.PublishReply({
    app    = "scrolls",
    root   = post.id,             -- top-level post ID
    parent = post.id,             -- post.id or parent comment ID for nested trees
    body   = "Loud and clear!",   -- up to 500 chars
})

-- LWW-Per-Voter CRDT voting (+1 upvote, -1 downvote, 0 retract) & author delete
local score = AzNet.Vote(post.id, 1)  -- { up, down, raw, score, myVote }
AzNet.Delete(post.id)                 -- valid only for the original (author, kid)

-- Querying
local feed = AzNet.QueryPosts({ app = "scrolls", board = "all", sort = "hot", limit = 50 })
local thread = AzNet.GetThread(post.id) -- { post = view, comments = { viewWithDepth, ... } }
local boards = AzNet.ListBoards("scrolls", { "tavern", "drama", "market" })

-- Local moderation & events
AzNet.Mute("Spammer-Forever", true)   -- local display filter: hidden from queries and scores, still stored and relayed
AzNet.On("post", function(env) ... end)   -- events: "post", "reply", "vote", "delete", "peer", "sync", "cert"
```
