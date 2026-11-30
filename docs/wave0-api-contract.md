# AzNet Wave 0 Frozen Public API Contract

**Status:** Frozen (Wave 0 Authority)  
**Target Client:** World of Warcraft Forever `1.60.1` (`## Interface: 16001`) ONLY  
**Contract Version:** `AzNet.API_VERSION = 1`  
**Protocol Version:** `AzNet.VERSION = 1` (`AzNet.PREFIX = "AzNet1"`)

This document is the single source of truth for all public Lua SDK surfaces, constants, lifecycle guarantees, event schemas, data structures, validation rules, error strings, and security invariants implemented in Wave 1 (`M1`–`M6`, `E2E`). Any discrepancy between legacy pre-Wave-1 code/docs and this document is governed by this contract.

---

## 1. Scope & Freeze Policy

### 1.1 Target Client & Forever-Only Scope
- **Supported Client:** World of Warcraft Forever `1.60.1` (`## Interface: 16001`) **only**.
- **Character & Scope Model:** Forever has no `-Realm` suffixes (`GetRealmName()` returns `""`). Canonical author/peer identifiers are `"First Last"` strings (`NormalizeAuthor`). All `SavedVariables` stores, signatures (`AzNet-Env-v2`, `AzNet-Cert-v2`), and beacons are isolated by `AzNet.ScopeTag()` (`<RulesetCode><RegionDigit>`, e.g. `"N3"`).

### 1.2 No Backwards Compatibility
Wave 1 removes all legacy compatibility shims and implicit defaults:
1. **Interface List (`AzNet.toc`):** Remove `120100`, `120105`, and `11509`. `AzNet.toc` MUST declare `## Interface: 16001` only.
2. **Layer-1 Decoupling (`AzNet.toc`, `.pkgmeta`, `Sync.lua`):**
   - Remove `## OptionalDeps: iZeroth` from `AzNet.toc`.
   - Remove `optional-dependencies: - izeroth` from `.pkgmeta`.
   - Remove all `iZeroth.SetIsland("aznet", ...)` calls from `Sync.lua`.
3. **No Implicit `"scrolls"` Fallback:** `AzNet.PublishPost`, `AzNet.PublishReply`, `AzNet.QueryPosts`, `AzNet.ListBoards`, and internal `Store.BuildBodyWire` MUST NOT default `app` to `"scrolls"`. Callers MUST supply an explicit, valid `app` slug (or use an `appHandle` returned by `AzNet.RegisterApp`).
4. **No Pre-`PLAYER_LOGIN` Unguarded Mutations:** Mutating, stateful, or network-sending public APIs MUST return `(nil, "not_ready")` before `PLAYER_LOGIN` completes (`AzNet.IsReady() == false`). The `Sync.lua` `driver` `OnUpdate` loop MUST NOT call `Wire.Flush()` or `Sync.Tick()` while `AzNet.IsReady() == false`.

### 1.3 Deferred Wire Kinds
- **No New Wire Kinds in Wave 0/1:** New wire envelope kinds are explicitly deferred to a later wave.
- Current wire envelope kinds (`P`, `R`, `V`, `D`) and wire frame tags (`B`, `S`, `W`, `E`, `C`, `M`, `K`) remain unchanged.

### 1.4 189-bit $\mathbb{F}_p^*$ DLP Threat Model Summary
- **Cryptographic Parameters:** `AzNet.Crypto` uses a 189-bit prime $p$ (`P_HEX`) with a 128-bit prime-order subgroup $q$ (`Q_HEX`, `SHA-256("AzNet-Schnorr-192-v1")` derivation) and RFC-6979-style deterministic Schnorr nonces (`SHA-256("AzNet-Nonce-v1:...")`).
- **Intended Security Goal:** Provides anti-casual-in-game-Lua-spoofing and realm-local attribution across multi-hop gossip relays, paired with server-authenticated direct key pinning (`TRUST_DIRECT`).
- **Explicit Limitation:** A 189-bit prime field $\mathbb{F}_p^*$ is **NOT** resistant to offline Number Field Sieve (NFS) discrete-logarithm key recovery by a motivated external attacker.
- **Prohibited Uses:** `AzNet` signatures and identities **MUST NOT** be used for high-stakes authentication, financial/item escrow, account-level authorization, or any out-of-game security boundary.

---

## 2. Constants & Limits

### 2.1 Top-Level Scalar Constants
| Symbol | Type | Frozen Value | Notes |
|---|---|---|---|
| `AzNet.VERSION` | `number` | `1` | On-wire protocol & `AzNetDB.version` schema integer. |
| `AzNet.API_VERSION` | `number` | `1` | Public Lua SDK contract version integer. |
| `AzNet.PREFIX` | `string` | `"AzNet1"` | WoW addon message prefix (`RegisterAddonMessagePrefix`). |

### 2.2 `AzNet.LIMITS` (Frozen Read-Only Table)
`AzNet.LIMITS` exposes all public, protocol, storage, and safety bounds as a single frozen table on `AzNet`. Read-only status of `AzNet.LIMITS` is **contractual** (it is a plain Lua table so `pairs(AzNet.LIMITS)` works cleanly in Lua 5.1/5.3 without metamethod caveats; 3P callers MUST NOT mutate it).

#### Text, Slug, ID & Query Bounds
| Key | Frozen Value | Semantics |
|---|---|---|
| `MAX_APP_LEN` | `16` | Maximum byte length of an `app` slug (`^[a-z0-9_%-]+$`). |
| `MAX_BOARD_LEN` | `20` | Maximum byte length of a `board` slug (`^[a-z0-9_%-]+$` after trim+lowercase, then optional `^[sr]/` strip). |
| `MAX_TITLE_LEN` | `120` | Maximum sanitized UTF-8 byte length of `P.title`. |
| `MAX_POST_BODY_LEN` | `900` | Maximum sanitized UTF-8 byte length of `P.body`. |
| `MAX_REPLY_BODY_LEN` | `500` | Maximum sanitized UTF-8 byte length of `R.body`. |
| `MAX_TAG_LEN` | `20` | Maximum byte length per tag in `P.tags`. |
| `MAX_TAGS` | `5` | Maximum number of tags on a post (`P`). |
| `MAX_ID_LEN` | `24` | Maximum byte length of envelope/target/root/parent IDs (`^[%w_%-]+$`). |
| `MAX_AUTHOR_LEN` | `48` | Maximum byte length of normalized `"First Last"` author strings. |
| `MAX_TEXT_NEWLINES` | `12` | Maximum `\n` characters preserved by `SanitizeText(..., allowNewlines=true)`. |
| `MAX_CONSECUTIVE_NEWLINES` | `2` | Maximum consecutive `\n` characters preserved by `SanitizeText`. |
| `MAX_BODY_WIRE_AUTHOR` | `1350` | Maximum packed `bodyWire` byte length accepted when authoring (`CreateSigned`). |
| `MAX_BODY_WIRE_INGEST` | `1400` | Maximum `bodyWire` byte length accepted during ingress (`IngestEnvelope`). |
| `MAX_THREAD_DEPTH` | `4` | Maximum `depth` (`0..4`) assigned to nested replies in `GetThread`. |
| `DEFAULT_QUERY_LIMIT` | `100` | Default `limit` applied by `QueryPosts` when `opts.limit` is omitted. |

#### Crypto, PoW & Trust Bounds
| Key | Frozen Value | Semantics |
|---|---|---|
| `POW_POST_BITS` | `6` | Leading zero bits required for `P` and `R` (`0` for `V`, `D`, `K`). |
| `TTL_SECONDS` | `1209600` | Envelope expiration window (`14 * 86400` seconds = 14 days). |
| `MAX_SKEW_SECONDS` | `300` | Maximum allowed future timestamp skew (`5` minutes). |
| `TRUST_GOSSIP` | `0` | Multi-hop TOFU key admitted via gossip (unverified). |
| `TRUST_WITNESSED` | `1` | Reserved trust threshold (`verified = (trust >= 1)`). Never assigned by relays. |
| `TRUST_DIRECT` | `2` | Server-authenticated direct sender or pinned direct key. |
| `UNVERIFIED_VOTE_CAP` | `2` | Clamps aggregate unverified (`trust == 0`) vote impact to `[-2, +2]` per target. |
| `VALID_PUB_CACHE_MAX` | `2000` | Maximum cached entries in `Crypto`'s `validPubCache`. |
| `KID_CACHE_MAX` | `2000` | Maximum cached entries in `Wire`'s `kidOfPub` cache. |

#### Store Capacity, Quotas & Negative Cache Bounds
| Key | Frozen Value | Semantics |
|---|---|---|
| `MAX_ENVS` | `1500` | Maximum stored envelopes per scope before `GarbageCollect` evicts. |
| `MAX_CERTS` | `1500` | Maximum stored key certs per scope (`rdb.certs`). |
| `MAX_PINS` | `600` | Maximum direct key pins per scope (`rdb.pins`). |
| `QUOTA_VERIFIED_PER_APP` | `80` | Max `P + R` envelopes per `(author:kid, app)` when `trust >= TRUST_WITNESSED`. |
| `QUOTA_UNVERIFIED_PER_APP` | `20` | Max `P + R` envelopes per `(author:kid, app)` when `trust < TRUST_WITNESSED`. |
| `QUOTA_VERIFIED_GLOBAL` | `240` | Global `P + R` ceiling across all apps per `author:kid` (`trust >= TRUST_WITNESSED`). |
| `QUOTA_UNVERIFIED_GLOBAL` | `60` | Global `P + R` ceiling across all apps per `author:kid` (`trust < TRUST_WITNESSED`). |
| `QUOTA_DELETE_VERIFIED` | `40` | Max stored `D` tombstones per `author:kid` (`trust >= TRUST_WITNESSED`). |
| `QUOTA_DELETE_UNVERIFIED` | `10` | Max stored `D` tombstones per `author:kid` (`trust < TRUST_WITNESSED`). |
| `QUOTA_UNATTACHED_VOTE_VERIFIED` | `40` | Max stored `V` targeting locally missing/unknown posts per `author:kid` (`trust >= TRUST_WITNESSED`). |
| `QUOTA_UNATTACHED_VOTE_UNVERIFIED` | `20` | Max stored `V` targeting locally missing/unknown posts per `author:kid` (`trust < TRUST_WITNESSED`). |
| `REJECT_CACHE_MAX` | `512` | Maximum entries in session negative envelope cache (`idx.rej`). |
| `REJECT_KEYS_MAX` | `128` | Maximum entries in session refused key cache (`idx.rejKeys`). |
| `REJECT_TTL` | `3600` | Default negative-cache TTL in seconds (future-skew rejects use `120` s). |

#### Wire & Sync Bounds
| Key | Frozen Value | Semantics |
|---|---|---|
| `MAX_FRAME` | `250` | Maximum single addon frame payload size in bytes (`GUILD`/`WHISPER`/`BNET`). |
| `CHUNK_SLICE` | `215` | Maximum payload slice size per `C` chunk frame. |
| `MAX_CHUNKS` | `8` | Maximum chunks per reassembled message (~1,720 B max). |
| `DEFERRED_IN_MAX` | `64` | Maximum queued inbound frames in `Wire.deferredIn` (excess frames dropped). |
| `MAX_VERIFY_MS_PER_FRAME` | `2.0` | Inbound verification CPU budget per frame / `DrainDeferred` call (ms). |
| `K_ACTIVE_MIN` | `0` | Minimum active bridge sync responders elected in high-crowd guilds. |
| `K_ACTIVE_MAX` | `3` | Maximum active bridge sync responders elected in small crowds. |
| `MAX_PEERS` | `120` | Maximum tracked peer records per scope (`rdb.peers`). |

---

## 3. Lifecycle & Readiness

### 3.1 `AzNet.IsReady() -> boolean`
- Returns `false` from addon file load until `PLAYER_LOGIN` initialization finishes.
- Returns `true` after `PLAYER_LOGIN` initialization finishes and remains `true` for the rest of the session.

### 3.2 `AzNet.OnReady(fn) -> unsubFn | (nil, err)`
- Validates `type(fn) == "function"`. If not a function, returns `(nil, "callback required")`.
- **If `AzNet.IsReady() == true`:** Invokes `fn()` immediately inside `pcall` (recording any error in `AzNet.failures["ready"]`) and returns an idempotent no-op unsubscribe function `function() end`.
- **If `AzNet.IsReady() == false`:** Enqueues `fn` in a one-shot FIFO ready queue and returns an idempotent `unsubFn()`. Calling `unsubFn()` before `PLAYER_LOGIN` cancels the queued callback so it will not run.

### 3.3 Exact `PLAYER_LOGIN` Initialization Sequence
When `PLAYER_LOGIN` fires on the `Sync.lua` `driver` frame:
1. Initialize `AzNet.DB()`, `Store.EnsureIdentity()`, `Store.RebuildIndex()`, `initWhisperFilter()`, addon prefix registration (`AzNet.PREFIX`), `C_FriendList.ShowFriends()`, and reset all session sync timers/state.
2. Set `ready = true` (so `AzNet.IsReady()` returns `true` for all callbacks below).
3. Snapshot and clear the one-shot `OnReady` queue, then invoke all non-cancelled `OnReady` callbacks in FIFO order inside `pcall` (logging errors to `AzNet.failures["ready"]`).
4. Emit `"ready"` via `AzNet.Emit("ready")`.

### 3.4 `driver` `OnUpdate` Gating
- While `ready == false`, `driver`'s `OnUpdate` handler MUST NOT invoke `Wire.Flush()` or `Sync.Tick()`.

### 3.5 Pre-Login (`IsReady() == false`) Behavior Matrix

| Category | Functions | Pre-Ready Behavior (`IsReady() == false`) |
|---|---|---|
| **Mutating / Stateful / Network APIs** | `Identity`, `PublishPost`, `PublishReply`, `Vote`, `Delete`, `SyncNow`, `Mute`, `Follow`, `RegisterApp`, `SetEnabled`, `SetWhisperSync`, `SetFriendBridge`, plus any `appHandle` mutating method | **MUST** return `(nil, "not_ready")` without reading/creating `AzNetDB`, generating keys, mutating state, or queuing wire frames. |
| **Lifecycle & Event Bus** | `IsReady`, `OnReady`, `On`, `Off` | **Safe pre-ready.** Listeners and ready callbacks registered pre-login fire once `PLAYER_LOGIN` completes. |
| **Config Reads** | `IsEnabled`, `GetConfig` | **Safe pre-ready.** Reads `AzNetDB.cfg` if `AzNetDB` is already loaded (without creating/mutating `AzNetDB`); otherwise returns defaults (`enabled = true`, `whisperSync = true`, `friendBridge = true`). |
| **Stateless / Client Utilities** | `Now`, `MonoTime`, `InLockdown`, `SanitizeText`, `SanitizeSlug`, `PlayerFullName`, `ShortName`, `NormalizeAuthor`, `IsSecret`, `Plain`, `Num`, `Ruleset`, `Region`, `ScopeTag`, `IsScopeTag`, `B64Encode`, `B64Decode`, `EncodeInt`, `DecodeInt`, `PackText`, `UnpackText` | **Safe pre-ready.** Pure or read-only WoW API wrappers; never mutate `AzNetDB`. |
| **Read-Only Query APIs** | `QueryPosts(opts)`, `ListBoards(app, defaults)` | Validate `opts`/`app` **first** (`options table required`, `app_required`, `invalid_app`). If valid and `IsReady() == false`, return `{}` without mutating `AzNetDB` or calling `EnsureIdentity()`. |
| **Read-Only Lookup APIs** | `GetPost(id)`, `GetReply(id)`, `GetItem(id)` | If `IsReady() == false`, return `nil` without mutating `AzNetDB`. |
| **Thread Lookup** | `GetThread(rootId)` | If `IsReady() == false`, return `{ post = nil, comments = {} }`. |
| **Score Lookup** | `GetScore(targetId)` | If `IsReady() == false`, return `{ up = 0, down = 0, raw = 0, score = 0, myVote = 0 }` without calling `EnsureIdentity()`. |
| **Moderation / Peer Reads** | `IsMuted`, `IsFollowing` / `MutedList`, `Peers` | If `IsReady() == false`, return `false` / `{}` without mutating `AzNetDB`. |
| **Telemetry** | `Stats()` | If `IsReady() == false`, return a zeroed `Stats` snapshot (`enabled = AzNet.IsEnabled()`, `author = nil`, `kid = nil`, `digest = "0000000000000000"`, all numeric counters `0`) without calling `EnsureIdentity()`. |

---

## 4. Config Helpers

All config keys live under `AzNetDB.cfg`: `enabled` (default `true`), `whisperSync` (default `true`), `friendBridge` (default `true`).

| Function | Signature & Behavior |
|---|---|
| `AzNet.IsEnabled()` | `() -> boolean`. Returns `true` unless `AzNetDB.cfg.enabled == false`. Safe pre-ready (does not mutate `AzNetDB`). |
| `AzNet.GetConfig()` | `() -> Config`. Returns a fresh cloned table `{ enabled = boolean, whisperSync = boolean, friendBridge = boolean }`. Safe pre-ready. |
| `AzNet.SetEnabled(enabled)` | `(boolean) -> true \| (nil, err)`. Returns `(nil, "not_ready")` pre-login; `(nil, "invalid config value")` if `type(enabled) ~= "boolean"`; sets `DB().cfg.enabled = enabled` and returns `true`. |
| `AzNet.SetWhisperSync(enabled)` | `(boolean) -> true \| (nil, err)`. Same validation; updates `DB().cfg.whisperSync` and returns `true`. |
| `AzNet.SetFriendBridge(enabled)` | `(boolean) -> true \| (nil, err)`. Same validation; updates `DB().cfg.friendBridge` and returns `true`. |

---

## 5. Multi-App Registration & Explicit `app` Requirement

### 5.1 Explicit `app` Validation Rule
Across `RegisterApp`, `PublishPost`, `PublishReply`, `QueryPosts`, and `ListBoards`:
1. If `type(app) ~= "string" or app == ""` -> return `(nil, "app_required")`.
2. Compute `local clean = AzNet.SanitizeSlug(app, 16)`.
3. If `clean == "" or clean ~= app or #app > 16` -> return `(nil, "invalid_app")`.
   - Note: Strict equality `clean == app` ensures `"My App!"` or `"Scrolls"` never silently collides with `"myapp"` or `"scrolls"`. Allowed characters are strictly `[a-z0-9_%-]`, length `1..16`. Generic `SanitizeSlug` does **not** strip `^[sr]/`; board-slug paths trim and lowercase **before** stripping `^[sr]/`.

### 5.2 `AzNet.RegisterApp(opts) -> appHandle | (nil, err)`
1. If `not AzNet.IsReady()` -> return `(nil, "not_ready")`.
2. If `type(opts) ~= "table"` -> return `(nil, "options table required")`.
3. Validate `opts.id` via Section 5.1 (`(nil, "app_required")` or `(nil, "invalid_app")`).
4. **Collision Check:** If `opts.id` is already registered in the current session registry -> return `(nil, "app_exists")`.
5. **Optional Metadata:**
   - `opts.name` (`string | nil`): optional display name stored on internal registry metadata.
   - `opts.version` (`string | number | nil`): optional app version metadata.
   - `opts.boards` (`string[] | nil`): optional default board slugs; each entry is normalized via board slug sanitization (trim + lowercase **before** `^[sr]/` strip, then `SanitizeSlug(..., 20)`), keeping non-empty unique slugs as default boards for `appHandle.ListBoards()`.
6. Registers `opts.id` in the session app registry and returns `appHandle`.

### 5.3 `appHandle` Interface
All methods on `appHandle` are bound closures using **dot-call syntax** (`handle.PublishPost(opts)`), matching `AzNet.*`. Callers MUST invoke handle methods with `.` (not `:`).

| Member | Signature & Exact Behavior |
|---|---|
| `appHandle.id` | `string` (contractually read-only frozen registered app ID on a plain Lua table; 3P callers MUST NOT mutate it). |
| `appHandle.PublishPost(opts)` | If `type(opts) ~= "table"` -> `(nil, "options table required")`. If `opts.app ~= nil and opts.app ~= id` -> `(nil, "invalid_app")`. Shallow-clones `opts` (without mutating caller table), sets `clone.app = id`, delegates to `AzNet.PublishPost(clone)`. |
| `appHandle.PublishReply(opts)` | If `type(opts) ~= "table"` -> `(nil, "options table required")`. If `opts.app ~= nil and opts.app ~= id` -> `(nil, "invalid_app")`. Shallow-clones `opts`, sets `clone.app = id`, delegates to `AzNet.PublishReply(clone)`. |
| `appHandle.Vote(targetId, val)` | Delegates to `AzNet.Vote(targetId, val)`. |
| `appHandle.Delete(targetId)` | If `targetId` is locally stored and `target.data and target.data.app and target.data.app ~= id`, returns `(nil, "invalid_app")`; otherwise delegates to `AzNet.Delete(targetId)`. |
| `appHandle.QueryPosts(opts)` | If `opts == nil`, uses `{ app = id }`. If `type(opts) ~= "table"` -> `(nil, "options table required")`. If `opts.app ~= nil and opts.app ~= id` -> `(nil, "invalid_app")`. Shallow-clones `opts`, sets `clone.app = id`, delegates to `AzNet.QueryPosts(clone)`. |
| `appHandle.GetPost(postId)` | Calls `AzNet.GetPost(postId)`; returns `view` if non-nil and `view.app == id`, else `nil`. |
| `appHandle.GetReply(replyId)` | Calls `AzNet.GetReply(replyId)`; returns `view` if non-nil and `view.app == id`, else `nil`. |
| `appHandle.GetItem(itemId)` | Calls `AzNet.GetItem(itemId)`; returns `view` if non-nil and `view.app == id`, else `nil`. |
| `appHandle.GetThread(rootId)` | Calls `AzNet.GetThread(rootId)`; if `thread.post == nil or thread.post.app ~= id`, returns `{ post = nil, comments = {} }`; else returns `thread`. |
| `appHandle.GetScore(targetId)` | Delegates to `AzNet.GetScore(targetId)`. |
| `appHandle.ListBoards(defaults)` | If `defaults ~= nil`, delegates to `AzNet.ListBoards(id, defaults)`; else passes the handle's registered `opts.boards` (if any) to `AzNet.ListBoards(id, registeredBoards)`. |
| `appHandle.On(ev, fn, opts)` | If `opts ~= nil and type(opts) ~= "table"` -> `(nil, "options table required")`. If `opts and opts.app ~= nil and opts.app ~= id` -> `(nil, "invalid_app")`. Shallow-clones `opts` (or `{}`), sets `clone.app = id`, and passes `fn` directly to `AzNet.On(ev, fn, clone)` (no wrapper around `fn`, so `appHandle.Off(ev, fn)` and `AzNet.Off(ev, fn)` match `fn`). |
| `appHandle.Off(ev, fn)` | Delegates to `AzNet.Off(ev, fn)`. |
| `appHandle.OnReady(fn)` | Delegates to `AzNet.OnReady(fn)`. |

---

## 6. Event Bus & Lockdown Semantics

### 6.1 `AzNet.On(ev, fn, opts) -> unsubFn | (nil, err)`
- **Validation:**
  1. `type(ev) ~= "string" or ev == ""` -> `(nil, "invalid event")`.
  2. `type(fn) ~= "function"` -> `(nil, "callback required")`.
  3. If `opts ~= nil`:
     - `type(opts) ~= "table"` -> `(nil, "options table required")`.
     - If `opts.app ~= nil`: validate `opts.app` per Section 5.1 (`(nil, "invalid_app")` on failure).
- **App Filtering:** For app-scoped events (`"post"`, `"reply"`, `"vote"`, `"delete"`), when `opts.app` is set, the listener is invoked **only if** `payload.app == opts.app` (unfiltered listeners with `opts.app == nil` receive all events, including `"vote"`/`"delete"` where `payload.app == nil`). Global events (`"ready"`, `"cert"`, `"peer"`, `"sync"`, `"mute"`, `"follow"`) ignore `opts.app`.
- **Unsubscribe Return:** Returns an idempotent `unsubFn()` closure that marks/removes that specific registration entry.
- **Safe Iteration:** `AzNet.Emit` snapshots the active listener entries for `ev` before iterating and checks each entry's active flag before calling `pcall(entry.fn, ...)`, so calling `unsubFn()` or `AzNet.Off()` inside a callback never skips or corrupts sibling handlers. Handler errors are recorded in `AzNet.failures["listener:" .. ev]`.

### 6.2 `AzNet.Off(ev, fn) -> boolean`
- Requires `type(ev) == "string" and ev ~= ""` and `type(fn) == "function"`, else returns `false`.
- Removes all active registrations matching `(ev, fn)`.
- Returns `true` if `>= 1` registration was removed, `false` otherwise.

### 6.3 Event Catalog & Cloned/Safe Payload Schemas
All table payloads passed to listeners **MUST be cloned/safe snapshots** (never live `AzNetDB` / `SavedVariables` tables). Simulator hooks rely on `.id` and `.ts` on `"post"`, `"reply"`, `"vote"`, `"delete"` (first arg) and `.author` on `"cert"`; these fields MUST always be present.

| Event | Arguments | Exact Payload Guarantees |
|---|---|---|
| `"ready"` | `()` | Fired once at the end of `PLAYER_LOGIN` initialization after `ready = true` and `OnReady` queue drain. |
| `"post"` | `(postView)` | Cloned `PostView` (Section 7.8): has `.id`, `.ts`, `.app`, `.author`, deep-copied `.tags`, `trust >= 0`, no `_hot`. App-filtered via `postView.app`. |
| `"reply"` | `(commentView)` | Cloned `CommentView` (Section 7.8): has `.id`, `.ts`, `.app`, `.root`, `.parent`, `.author`, `trust >= 0`. App-filtered via `commentView.app`. |
| `"vote"` | `(voteSnap)` | Cloned `VoteSnapshot`: `{ id, kind = "V", ts, author, shortAuthor, kid, target, val, app }`. `.app` is resolved from `rdb.envs[target].data.app` if locally known, else `nil`. Preserves `.id`, `.ts`. App-filtered when `opts.app` is set (`voteSnap.app == opts.app`). |
| `"delete"` | `(deleteSnap, victimSnapshot)` | `deleteSnap`: cloned `DeleteSnapshot` `{ id, kind = "D", ts, author, shortAuthor, kid, target, app }` (`app` resolved from `victimSnapshot.app` if known else `nil`; preserves `.id`, `.ts`; app-filtered). `victimSnapshot`: captured **before** deleting victim from `rdb.envs` (`{ id, kind, ts, author, shortAuthor, kid, app, board, title, root, parent }`, or `nil` if victim was not locally stored). |
| `"cert"` | `(certSnap)` | Cloned `CertSnapshot` `{ author, shortAuthor, kid, pub, ts, trust, verified }` (`trust >= 0`, `verified = (trust >= 1)`). Emitted on `AdmitKey` add/upgrade, `PinDirectKey` upgrading an existing cert to `TRUST_DIRECT`, AND post-verify `IngestEnvelope` `TRUST_DIRECT` promotion. Preserves `.author`. |
| `"peer"` | `(peerSnap)` | Cloned `Peer` snapshot (Section 7.8) emitted on `TouchPeer` when a peer is newly discovered. Never a live `rdb.peers[name]` reference. |
| `"sync"` | `(sender, itemsSent)` | Emitted **ONLY when `itemsSent > 0`** (0-RTT exact peel or `S` frame response). Never emitted when `itemsSent == 0`. |
| `"mute"` | `(normKey, mutedBool)` | Emitted on `AzNet.Mute`: canonical `normKey` (`"First Last"` or `"First Last:<kid>"`) and `boolean` state. |
| `"follow"` | `(normAuthor, followingBool)` | Emitted on `AzNet.Follow`: normalized `normAuthor` and `boolean` state. |

### 6.4 Combat & Encounter Lockdown Semantics (`AzNet.InLockdown()`)
- `InLockdown()` returns `true` when `InCombatLockdown()` or `IsEncounterInProgress()` is truthy.
- **Outbound & Sync Pause:** During `InLockdown()`, `Wire.Flush()` and `Sync.Tick()` return early without sending addon messages.
- **Inbound Frame Deferral (`Wire.deliverBounded` / `Wire.ReceiveFrame`):**
  - If `AzNet.InLockdown()` is `true` **OR** `frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME` (`2.0` ms):
    - If `#deferredIn < DEFERRED_IN_MAX` (`64`), queue `{ payload, chan, sender }` into `deferredIn` and return.
    - If `#deferredIn >= DEFERRED_IN_MAX` (`64`), **drop** the inbound frame and increment `Wire.stats.droppedInFlood`. **MUST NEVER** fall through to synchronous `onPayloadFn` execution.
  - `Wire.DrainDeferred()` checks `InLockdown()` and drains `deferredIn` up to `2.0` ms per call once out of lockdown.
- **Event Bus Deferral (`AzNet.Emit`):**
  - If `AzNet.InLockdown()` is `true`, `AzNet.Emit(ev, ...)` enqueues the emission into a bounded lockdown event queue (max `64` entries; excess dropped) instead of invoking addon UI/event callbacks during combat.
  - Queued events drain in FIFO order whenever `not AzNet.InLockdown()`: on `PLAYER_REGEN_ENABLED` AND on `ENCOUNTER_END` / `driver` `OnUpdate` (as well as before emitting new events in non-lockdown `AzNet.Emit`).

---

## 7. Complete Public Lua API Signatures & Schemas

### 7.1 Lifecycle & Config
- `AzNet.IsReady() -> boolean`
- `AzNet.OnReady(fn) -> unsubFn | (nil, err)`
- `AzNet.IsEnabled() -> boolean`
- `AzNet.GetConfig() -> Config`
- `AzNet.SetEnabled(enabled) -> true | (nil, err)`
- `AzNet.SetWhisperSync(enabled) -> true | (nil, err)`
- `AzNet.SetFriendBridge(enabled) -> true | (nil, err)`

### 7.2 App Registration
- `AzNet.RegisterApp(opts) -> appHandle | (nil, err)`

### 7.3 Identity & Publishing
- `AzNet.Identity() -> Identity | (nil, "not_ready")`:
  - Ensures and returns local identity `{ author, shortAuthor, kid, pub }` (`priv` is never exposed).
- `AzNet.PublishPost(opts) -> PostView | (nil, err)`:
  - Checks `IsReady()` -> `type(opts) == "table"` -> explicit `opts.app` (Section 5.1).
  - Pre-sign semantic validation (`CreateSigned`): `board` normalized (trim + lowercase **before** `^[sr]/` strip, then `SanitizeSlug(..., 20)`, default `"tavern"` if omitted/empty), `title` (`<= 120` B, single-line), `body` (`<= 900` B, `<= 12` newlines), `title ~= "" or body ~= ""`, `<= 5` tags (`<= 20` B each), packed `bodyWire <= 1350` B.
  - Mints 6-bit PoW, signs with Schnorr, ingests locally, broadcasts `PRI_HIGH`, flushes `Wire`, returns cloned `PostView`.
- `AzNet.PublishReply(opts) -> CommentView | (nil, err)`:
  - Checks `IsReady()` -> `type(opts) == "table"` -> explicit `opts.app` (Section 5.1) -> `opts.root` (`root id required` if nil/empty/non-string; `invalid root id` if `> 24` B or not `^[%w_%-]+$`) -> optional `opts.parent` (defaults to `opts.root`; `invalid parent id` if non-string, empty, `> 24` B, or not `^[%w_%-]+$`).
  - Validates non-empty sanitized `body` (`<= 500` B) and `bodyWire <= 1350` B BEFORE PoW + Schnorr signing.
  - Returns decorated cloned **`CommentView`** (`Store.GetReply(env.id)`), **NOT** a raw envelope table.
- `AzNet.Vote(targetId, val) -> Score | (nil, err)`:
  - Checks `IsReady()`.
  - Validates `targetId` (`type(targetId) == "string" and targetId ~= ""` else `"target id required"`; `#targetId <= 24` and `^[%w_%-]+$` else `"invalid target id"`).
  - Validates `val` strictly: `type(val) == "number" and (val == -1 or val == 0 or val == 1)` else returns **`(nil, "invalid_vote")`** BEFORE PoW/signing (never coerces invalid values to `0`).
  - Uses monotonic per-`(target, author, kid)` timestamp (`ts = max(Now(), prev.ts + 1)`), broadcasts `PRI_HIGH`, flushes, returns `Score`.
- `AzNet.Delete(targetId) -> true | (nil, err)`:
  - Checks `IsReady()`.
  - Validates `targetId` (`"target id required"` / `"invalid target id"`).
  - If `Store.RawEnvelope(targetId)` exists locally with different `(author, kid)`, returns `(nil, "only the author can delete this post")`.
  - Signs & broadcasts `"D"` tombstone, flushes, returns `true`.

### 7.4 Querying
- `AzNet.QueryPosts(opts) -> PostView[] | (nil, err)`:
  - Requires `type(opts) == "table"` (`(nil, "options table required")`) and valid `opts.app` (Section 5.1: `(nil, "app_required")` / `(nil, "invalid_app")`).
  - Returns `{}` if pre-ready (`IsReady() == false`).
  - **Supported `opts` Filters:**
    - `app` (`string`, required): exact app slug (`1..16` B).
    - `board` (`string | nil`): `nil`, `""`, or `"all"` matches all boards; otherwise normalized via board slug rules (trim + lowercase **before** `^[sr]/` strip, then `SanitizeSlug(board, 20)` — empty normalized slug matches nothing `{}`).
    - `author` (`string | nil`): normalized via `AzNet.NormalizeAuthor(opts.author)`; if non-nil/non-empty and `NormalizeAuthor` returns `nil`, returns `{}`.
    - `tag` (`string | nil`): sanitized via `SanitizeSlug(opts.tag, 20)`; if non-nil/non-empty and sanitizes to `""`, returns `{}`. Post must contain this tag.
    - `tags` (`string[] | nil`): array of tag strings; each entry sanitized via `SanitizeSlug(t, 20)`. Uses **AND** semantics: post must contain **every** valid tag in `opts.tags` (and `opts.tag` if also given). If a non-empty array contains only invalid tags that all sanitize to `""`, returns `{}`.
    - `since` (`number | nil`): include posts with `post.ts >= since`.
    - `until` (`number | nil`): include posts with `post.ts <= opts["until"]`. Note: `until` is a Lua reserved keyword, so callers MUST pass `opts["until"]` / `{ ["until"] = ts }` (never `opts.until`).
    - `minTrust` (`number | nil`): include posts with `view.trust >= minTrust`.
    - `followingOnly` (`boolean | nil`): when `true`, include only posts where `AzNet.IsFollowing(view.author) == true`.
    - `sort` (`"hot" | "new" | "top"`, default `"hot"`):
      - `"new"`: `ts` desc, `id` asc.
      - `"top"`: `score` desc, `ts` desc, `id` asc.
      - `"hot"`: internal `hotRank(view, now)` desc, `ts` desc, `id` asc.
    - `limit` (`number | nil`, default `100`): validated via `AzNet.Num(opts.limit)` (defaults to `100` when `nil`, non-numeric, or `NaN`), floored to integer `>= 0` (`max(0, floor(n))`); `limit == 0` returns `{}`.
    - `offset` (`number | nil`, default `0`): validated via `floor(max(0, AzNet.Num(opts.offset) or 0))`; skips the first `offset` sorted items when `cursor` is unset (`nil` or `""`).
    - `cursor` (`string | nil`): post `id` string from the end of a previous page. `opts.cursor == nil or opts.cursor == ""` is treated as unset and falls back to `offset`. When `type(opts.cursor) == "string" and opts.cursor ~= ""`, non-empty `cursor` takes precedence over `offset`: skips up to and including the item with `view.id == opts.cursor` in the filtered sorted list and returns the next `limit` items; if non-empty `opts.cursor` is invalid or absent from the filtered sorted list, returns `{}`.
  - **View Guarantees:** Every returned `PostView` is a cloned object with deep-copied `tags`, `trust >= 0`, `verified = (trust >= 1)`, and **NO `_hot` field**.
- `AzNet.GetPost(postId) -> PostView | nil`:
  - Returns cloned `PostView` if `IsReady()` and found with `kind == "P"` and not deleted by author-matched tombstone, else `nil`.
- `AzNet.GetReply(replyId) -> CommentView | nil`:
  - Returns cloned `CommentView` (`depth = nil`) if `IsReady()` and found with `kind == "R"` and not deleted by author-matched tombstone, else `nil`.
- `AzNet.GetItem(itemId) -> (PostView | CommentView) | nil`:
  - Returns cloned `PostView` (`kind == "P"`) or `CommentView` (`kind == "R"`, `depth = nil`) if `IsReady()`, found, and not deleted, else `nil`. Returns `nil` for `"V"`/`"D"` envelopes.
- `AzNet.GetThread(rootId) -> { post = PostView | nil, comments = CommentView[] }`:
  - If pre-ready, `rootId` missing/deleted, OR root author is muted (`IsMuted(root.author, root.kid)`): returns `{ post = nil, comments = {} }`.
  - Includes only replies `e` with `e.kind == "R"`, `e.data.root == rootId`, `e.data.app == post.app`, `not IsDeleted(e.id)`, and `not IsMuted(e.author, e.kid)`.
  - **Reparenting:** If a visible reply's `parent` is not `rootId` and is absent from the visible reply set (deleted, muted, missing, or wrong-app), walk up `parent` pointers (with cycle guard) to the nearest visible ancestor or fall back to `rootId`.
  - Siblings at each parent sort by `(score desc, ts asc, id asc)`. DFS assigns `c.depth = min(depth, 4)` (`0..4`).
- `AzNet.GetScore(targetId) -> Score`:
  - Returns `{ up, down, raw, score, myVote }` (zeroed if pre-ready or unknown target).
- `AzNet.ListBoards(app, defaults) -> BoardCount[] | (nil, err)`:
  - Requires valid `app` (Section 5.1). Returns `{}` if pre-ready.
  - Optional `defaults` (`string[]`): each entry sanitized via board slug rules (trim + lowercase **before** `^[sr]/` strip, then `SanitizeSlug(b, 20)`), seeding non-empty slugs at `0`.
  - Counts non-deleted, non-muted posts in `app`, sorted by `count` desc then `board` asc.

### 7.5 Moderation & Social
- `AzNet.Mute(authorOrKey, on) -> true | (nil, err)`:
  - Pre-ready -> `(nil, "not_ready")`.
  - `type(authorOrKey) ~= "string" or authorOrKey == ""` -> `(nil, "invalid mute key")`.
  - **Colon-Injection Safe Key Parsing:**
    - If `authorOrKey` contains `":"`, split at first `":"` into `(rawAuthor, rawKid)`. Requires non-nil `normAuthor = NormalizeAuthor(rawAuthor)` AND `#rawKid == 8` matching `^[A-Za-z0-9_%-]+$` (no extra `:`), else returns `(nil, "invalid mute key")`. Canonical key = `normAuthor .. ":" .. rawKid`.
    - Otherwise requires non-nil `normAuthor = NormalizeAuthor(authorOrKey)`, else returns `(nil, "invalid mute key")`. Canonical key = `normAuthor`.
  - Updates `rdb.mutes[normKey]`, emits `"mute"` `(normKey, on ~= false)`, returns `true`.
- `AzNet.IsMuted(author, kid) -> boolean`:
  - Returns `false` if pre-ready. Normalizes `author` via `AzNet.NormalizeAuthor(author)`; returns `false` if `nil`. Checks `mutes[normAuthor]`, optional `mutes[normAuthor .. ":" .. kid]` (when `type(kid) == "string"` and valid), and `C_FriendList.IsIgnored(ShortName(normAuthor))`.
- `AzNet.MutedList() -> MuteEntry[]`:
  - Returns `{ { key = string, at = number }, ... }` sorted by `key` asc (`{}` if pre-ready).
- `AzNet.Follow(author, on) -> true | (nil, err)`:
  - Pre-ready -> `(nil, "not_ready")`. Normalizes via `NormalizeAuthor(author)` (`(nil, "invalid author")` if `nil`). Updates `rdb.follows[norm]`, emits `"follow"` `(norm, on ~= false)`, returns `true`.
- `AzNet.IsFollowing(author) -> boolean`:
  - Returns `false` if pre-ready. Normalizes via `NormalizeAuthor(author)` and returns `rdb.follows[norm] ~= nil`.

### 7.6 Mesh & Telemetry
- `AzNet.Peers() -> Peer[]`:
  - Returns cloned `Peer` snapshots sorted by `online` desc, `lastSeen` desc, `name` asc (`{}` if pre-ready).
- `AzNet.SyncNow() -> number | (nil, "not_ready")`:
  - Pre-ready -> `(nil, "not_ready")`.
  - Enqueues `B` beacon on `GUILD`, active group channel, and up to 3 friends (`BeaconFriends(3)`).
  - Iterates `peers = AzNet.Peers()` (`online` first): for up to 2 peers where `peers[i].online and not peers[i].inSync`, passes `rdb.peers[peers[i].name].digest` to `Sync.SendSyncSummary(peers[i].name, rdb.peers[peers[i].name].digest, { force = true })`, incrementing `synced` **only** when `SendSyncSummary` returns truthy.
  - Calls `Wire.Flush()` and returns `synced` (`0..2`).
- `AzNet.Stats() -> Stats`:
  - Returns `Stats` telemetry table (safe zeroed snapshot if pre-ready).

### 7.7 Event Bus & Public Utilities
- **Event Bus:** `AzNet.On(ev, fn, opts)`, `AzNet.Off(ev, fn)` (Section 6).
- **Exposed Utilities on `AzNet`:**
  - `AzNet.Now() -> number` (integer server Unix timestamp or monotonic fallback)
  - `AzNet.MonoTime() -> number` (monotonic `GetTime()` seconds)
  - `AzNet.InLockdown() -> boolean`
  - `AzNet.SanitizeText(s, maxLen, allowNewlines) -> string`:
    - Strips WoW UI escape sequences (`|T...|t`, `|A...|a`, `|K...|k`, `|H...|h...|h`, `|c...`, `|cn...:`, `|r`), replaces stray `|` with `/`, enforces newline/control caps (`12` total, `2` consecutive).
    - **UTF-8 Safe Truncation:** When `#s > maxLen`, inspects byte `maxLen + 1` before/during slicing so a **complete** multi-byte UTF-8 character ending at byte `maxLen` is **preserved intact**; only an incomplete trailing multi-byte sequence cut mid-codepoint is trimmed.
  - `AzNet.SanitizeSlug(s, maxLen) -> string`:
    - Trims whitespace, lowercases, strips `[^a-z0-9_%-]`, truncates to `maxLen` (default `20`). **Does NOT strip `^[sr]/`** (board-slug paths in `Store.lua` trim and lowercase **before** stripping `^[sr]/`, then pass to `SanitizeSlug(..., 20)` — e.g., `" S/Tavern "` -> `"s/tavern"` -> `"tavern"`).
  - `AzNet.PlayerFullName() -> string`: returns `UnitFullName("player")` (fallback `UnitName("player")`) formatted as `"First Last"`, `"First"`, or `"Unknown"` (stripping control/wire characters).
  - `AzNet.ShortName(full) -> string` (`"?"` if non-string, else `full`)
  - `AzNet.NormalizeAuthor(who) -> string | nil`
  - `AzNet.IsSecret(v) -> boolean`
  - `AzNet.Plain(v) -> any | nil`
  - `AzNet.Num(v) -> number | nil`
  - `AzNet.Ruleset() -> string` (`"N"|"P"|"R"|"Q"|"H"`)
  - `AzNet.Region() -> number` (`0..9`)
  - `AzNet.ScopeTag() -> string`
  - `AzNet.IsScopeTag(tag) -> boolean`
  - `AzNet.B64Encode(raw) -> string`
  - `AzNet.B64Decode(enc) -> string | nil`
  - `AzNet.EncodeInt(n) -> string`
  - `AzNet.DecodeInt(s) -> number | nil`
  - `AzNet.PackText(s) -> string`
  - `AzNet.UnpackText(s) -> string`

### 7.8 Frozen Data Schemas & Safety Invariants
**Cloned / Safe View Invariants (Mandatory for all Views & Event Snapshots):**
1. **No Live `SavedVariables` References:** `tags` on `PostView` and every event payload MUST be a fresh deep-copied array (never `e.data.tags`), and event objects MUST be freshly constructed tables (never `rdb.envs[id]`, `rdb.certs[ck]`, or `rdb.peers[name]`).
2. **No Internal Ranking Fields:** `_hot` MUST NOT be present on any returned `PostView` or event payload.
3. **Clamped Non-Negative Trust:** `trust` on every `PostView`, `CommentView`, `Peer`, and `CertSnapshot` MUST satisfy `trust >= 0` (`math.max(0, rawTrust)`), and `verified = (trust >= 1)`.

#### Schema Definitions
- **`Identity`**: `{ author: string, shortAuthor: string, kid: string, pub: string }`
- **`PostView`**:
  `{ id: string, kind: "P", author: string, shortAuthor: string, kid: string, ts: number, trust: number (0|1|2), verified: boolean, app: string, board: string, title: string, body: string, tags: string[] (deep copy), root: nil, parent: nil, up: number, down: number, score: number, rawScore: number, myVote: -1|0|1, replyCount: number }`
  - `PostView.replyCount`: count of non-deleted, non-muted `R` envelopes in `idx.repliesByRoot[e.id]` with `r.data.app == e.data.app` (matching `GetThread`).
- **`CommentView`**:
  `{ id: string, kind: "R", author: string, shortAuthor: string, kid: string, ts: number, trust: number (0|1|2), verified: boolean, app: string, board: nil, title: nil, body: string, tags: nil, root: string, parent: string, up: number, down: number, score: number, rawScore: number, myVote: -1|0|1, replyCount: number, depth: number | nil (0..4 in GetThread; nil on GetReply/GetItem/PublishReply/event) }`
  - `CommentView.replyCount`: count of non-deleted, non-muted direct child `R` envelopes in `idx.repliesByRoot[e.data.root]` with `r.data.parent == e.id and r.data.app == e.data.app`.
- **`Score`**: `{ up: number, down: number, raw: number, score: number, myVote: -1|0|1 }`
- **`BoardCount`**: `{ board: string, count: number }`
- **`Peer`**: `{ name: string, shortName: string, kid: string | nil, chan: string, lastSeen: number, online: boolean, trust: number (0|1|2), verified: boolean, envCount: number, inSync: boolean }`
- **`Stats`**: `{ enabled: boolean, author: string | nil, kid: string | nil, digest: string, envelopes: number, certs: number, peersKnown: number, peersOnline: number, queueDepth: number, framesSent: number, bytesSent: number, framesRecv: number, bytesRecv: number, rejectedSig: number, rejectedPoW: number, suppressedEcho: number }`
- **`MuteEntry`**: `{ key: string, at: number }`
- **`Config`**: `{ enabled: boolean, whisperSync: boolean, friendBridge: boolean }`
- **`CertSnapshot`**: `{ author: string, shortAuthor: string, kid: string, pub: string, ts: number, trust: number (0|1|2), verified: boolean }`
- **`VoteSnapshot`**: `{ id: string, kind: "V", ts: number, author: string, shortAuthor: string, kid: string, target: string, val: -1|0|1, app: string | nil }`
- **`DeleteSnapshot`**: `{ id: string, kind: "D", ts: number, author: string, shortAuthor: string, kid: string, target: string, app: string | nil }`
- **`VictimSnapshot`**: `{ id: string, kind: "P"|"R"|"V"|"D", ts: number, author: string, shortAuthor: string, kid: string, app: string | nil, board: string | nil, title: string | nil, root: string | nil, parent: string | nil } | nil`

### 7.9 Core Store & Security Behavioral Invariants (Wave 1 Contracts)
1. **Delete Tombstones (`D`):**
   - Tombstones are keyed/indexed per `(target, author, kid)` (`idx.tombstones[target][ak]`).
   - `Store.IsDeleted(id)`: when `idx.byId[id] == nil` (target never received or already deleted/evicted from `rdb.envs`), returns `false` (note `GetPost`/`GetReply`/`GetItem` already return `nil` because `idx.byId[id] == nil`); when `env = idx.byId[id]` exists, returns `true` iff `idx.tombstones[id]` has an entry for `(env.author, env.kid)`. A forged `D` by another author/key MUST NOT hide a genuine post/reply or overwrite a genuine tombstone.
   - **`Store.MissingForBloom` Anti-Shadowing Priority:** To prevent forged `D` frames from shadowing or starving genuine `P` frames in `Store.MissingForBloom`: (a) skip any `D` whose locally stored target (`rdb.envs[d.target]`) exists with a different `(author, kid)`, AND (b) prioritize `P` candidates strictly ahead of `D` candidates within `MissingForBloom`'s `P/D` bucket (so forged `D`s for unknown targets cannot fill `P/D` capacity ahead of genuine `P`s).
2. **`R.root` / `R.parent` Validation:**
   - Both `BuildBodyWire("R", ...)` and `parsePayload("R", ...)` enforce `^[%w_%-]+$` and `#id <= 24` on `root` and `parent`.
3. **Cheap-First `IngestEnvelope` Ordering & Post-Verify Promotion:**
   - Execution order: (1) envelope table/kind/field bounds -> (2) `MakeEnvId` match -> (3) negative cache (`rejectHas`) -> (4) timestamp window (`TTL_SECONDS`, `MAX_SKEW_SECONDS`) -> (5) duplicate / LWW `V` check -> (6) cheap `O(1)` cert lookup / `rejKeys` / `cert.pub` mismatch -> (7) PoW (`6` bits on `P`/`R`) -> (8) `parsePayload` (including `R.root`/`R.parent` & explicit `app`) -> (9) `D` target author authorization (reject only if `rdb.envs[target]` exists with a different `(author, kid)`) -> (10) per-app + global `P`/`R`, `D`, and unattached-`V` quotas -> (11) `KeyId(pub)`, `ValidatePubKey(pub)` (cache capped at `2000`), `Crypto.Verify`, `AdmitKey`.
   - **Step 10 Effective Quota Tier & LWW-`V` Exemption:**
     - **Prospective Trust Tier:** When `cert == nil` or `cert.trust < TRUST_DIRECT`, Step 10 computes effective quota trust as `TRUST_DIRECT` if `(directSender and NormalizeAuthor(directSender) == author)` OR `(pin and pin.pub == env.pub and (cert == nil or cert.pub == env.pub))`; otherwise `cert and cert.trust or TRUST_GOSSIP`. `rdb.certs` is still **NOT** created or promoted to `TRUST_DIRECT` until Step 11 (`Crypto.Verify`) passes.
     - **LWW-`V` Exemption:** Step 10 skips quota checks (`P`/`R`/unattached-`V`) when `existing ~= nil` (LWW replacement of an already-stored vote by the same `(author, kid, target)` with newer `ts`).
   - **Compatibility Note (`test/aznet.test.js:517-529`, `586-653`, `801-905`):** A forged `V` envelope (`0` PoW bits, valid payload `P_none\t1`, `existing == nil`, count `0 < 20` `QUOTA_UNATTACHED_VOTE_UNVERIFIED`) claiming a pinned author uses `TRUST_GOSSIP` (since `env.pub ~= pin.pub`), passes steps 1–10, and reaches `AdmitKey` in step 11, which increments `Store.stats.rejectedQuota` and returns `(false, "shadowed by direct key")`. `QUOTA_UNATTACHED_VOTE_UNVERIFIED = 20` also preserves Test 7 (`586-653`, which delivers 12 unattached `V`s before `P`s) and Test 11 (`801-905`).
   - **`TRUST_DIRECT` Promotion:** `cert.trust = TRUST_DIRECT` promotion happens **only after** signature verification (`Crypto.Verify` / `verified == true`) succeeds, and emits `"cert"` with a cloned `CertSnapshot`.
4. **`GarbageCollect` Retention Priority & Per-App Fair-Share:**
   - `TRUST_DIRECT` envelopes receive retention priority strictly above `TTL_SECONDS` (`1209600` s) over unverified (`TRUST_GOSSIP`) envelopes within the non-expired pool (expired envelopes `now - ts > TTL_SECONDS` are always purged first).
   - Eviction enforces per-app fair-share so a single high-volume app cannot starve other registered/active apps out of `MAX_ENVS = 1500`.
5. **Remaining `IsSecret` Client Guards (`Sync.lua`):**
   - `ga.isOnline`, `ga.clientProgram`, `info.connected`, `info.mobile`, and `online` from `GetGuildRosterInfo` MUST be unwrapped via `AzNet.Plain(...)` / `AzNet.IsSecret(...)` before boolean/string inspection.

---

## 8. Canonical Error Codes / Strings Catalog

### 8.1 Public SDK & Authoring Errors `(nil, err)`
| Error String | Origin | Trigger Condition |
|---|---|---|
| `"not_ready"` | `Sync.lua` / `appHandle` | Any mutating/stateful/network public API called before `PLAYER_LOGIN` completes (`IsReady() == false`). |
| `"options table required"` | `PublishPost`, `PublishReply`, `QueryPosts`, `RegisterApp`, `On`, `appHandle.*` | Required `opts` argument is missing or not a table (or `opts` passed to `On` is non-nil and not a table). |
| `"app_required"` | `RegisterApp`, `PublishPost`, `PublishReply`, `QueryPosts`, `ListBoards` | `app` (or `opts.id` in `RegisterApp`) is `nil`, non-string, or `""`. |
| `"invalid_app"` | `RegisterApp`, `PublishPost`, `PublishReply`, `QueryPosts`, `ListBoards`, `On`, `appHandle.*` | `app` fails strict slug check (`SanitizeSlug(app, 16) ~= app` or empty or `> 16` B), or `appHandle` receives mismatched `opts.app ~= handle.id` / wrong-app target. |
| `"app_exists"` | `RegisterApp` | `opts.id` is already registered in the current session. |
| `"callback required"` | `OnReady`, `On` | Callback `fn` is missing or `type(fn) ~= "function"`. |
| `"invalid event"` | `On` | Event name `ev` is non-string or `""`. |
| `"invalid config value"` | `SetEnabled`, `SetWhisperSync`, `SetFriendBridge` | Config argument is not a `boolean`. |
| `"root id required"` | `PublishReply` | `opts.root` is `nil`, non-string, or `""`. |
| `"invalid root id"` | `PublishReply` | `opts.root` exceeds `24` bytes or fails `^[%w_%-]+$`. |
| `"invalid parent id"` | `PublishReply` | `opts.parent` is provided (`~= nil`) and is non-string, `""`, `> 24` bytes, or fails `^[%w_%-]+$`. |
| `"target id required"` | `Vote`, `Delete` | `targetId` is `nil`, non-string, or `""`. |
| `"invalid target id"` | `Vote`, `Delete` | `targetId` exceeds `24` bytes or fails `^[%w_%-]+$`. |
| `"invalid_vote"` | `Vote` | `val` is not an integer in `{-1, 0, 1}`. |
| `"only the author can delete this post"` | `Delete` | Target exists locally with a different `(author, kid)`. |
| `"invalid mute key"` | `Mute` | `authorOrKey` is non-string, `""`, fails `NormalizeAuthor`, or has malformed `:` / non-8-char `kid`. |
| `"invalid author"` | `Follow` | `NormalizeAuthor(author)` returns `nil`. |
| `"content too long or empty"` | `Store.CreateSigned` | Semantic validation fails (empty title+body on `P`, empty body on `R`, invalid fields) or `bodyWire > 1350` B. |
| `"signing failed"` | `Store.CreateSigned` | `Crypto.Sign` fails to produce a 43-char signature. |

*(Plus any `(false, err)` string forwarded from `Store.IngestEnvelope` via `Store.CreateSigned`.)*

### 8.2 Store Ingestion & Cert Admission Errors `(false, err)` / `(true, status)`
| Return | Origin | Trigger Condition |
|---|---|---|
| `(false, "bad cert")` | `Store.IngestCert` | `cert` is not a table. |
| `(false, "missing cert field")` | `Store.IngestCert` | Missing/invalid `author`, `kid`, `pub`, `ts`, or `sig`. |
| `(false, "future cert")` | `Store.IngestCert` | `cert.ts > now + MAX_SKEW_SECONDS`. |
| `(false, "invalid pubkey")` | `Store.IngestCert` | `KeyId(pub) ~= kid` or `ValidatePubKey(pub)` fails. |
| `(false, "bad cert signature")` | `Store.IngestCert` | `Crypto.Verify` fails on `CertSignString`. |
| `(false, "shadowed by direct key")` | `Store.AdmitKey` | `rdb.pins[author]` or existing `TRUST_DIRECT` cert holds a different `pub` for `author`. Increments `Store.stats.rejectedQuota`. |
| `(false, "known")` | `Store.AdmitKey` | Cert already exists with `>= incomingTrust`. |
| `(true, "upgraded")` | `Store.AdmitKey` | Existing cert upgraded to higher trust (e.g., `TRUST_DIRECT`). |
| `(true, "added")` | `Store.AdmitKey` | New cert admitted into `rdb.certs`. |
| `(false, "bad env")` | `Store.IngestEnvelope` | `env` is not a table. |
| `(false, "unknown kind")` | `Store.IngestEnvelope` | `env.kind` not in `{"P", "R", "V", "D"}`. |
| `(false, "invalid fields")` | `Store.IngestEnvelope` | Missing/invalid `author`, `kid`, `ts`, `sig`, `wire`, or `#wire > 1400`. |
| `(false, "id mismatch")` | `Store.IngestEnvelope` | `env.id` provided and `~= MakeEnvId(...)`. |
| `(false, "rejected before")` | `Store.IngestEnvelope` | `(id, ts)` present in session negative cache `idx.rej`. |
| `(false, "timestamp out of window")` | `Store.IngestEnvelope` | `ts > now + MAX_SKEW_SECONDS` or `now - ts > TTL_SECONDS`. |
| `(false, "duplicate")` | `Store.IngestEnvelope` | Envelope already stored (and not a newer `V` replacement). |
| `(false, "insufficient PoW")` | `Store.IngestEnvelope` | `P`/`R` fails 6-bit `Crypto.VerifyPoW`. |
| `(false, "malformed payload")` | `Store.IngestEnvelope` | `parsePayload(kind, wire)` returns `nil`. |
| `(false, "unauthorized delete")` | `Store.IngestEnvelope` | `D` targets a locally stored item (`rdb.envs[target]`) owned by a different `(author, kid)`. NEVER reject a `D` merely because another `(author, kid)` placed a tombstone in `idx.tombstones[target]`. |
| `(false, "author quota exceeded")` | `Store.IngestEnvelope` | Per-app `P+R`, global `P+R`, `D`, or unattached-`V` quota exceeded for `author:kid`. |
| `(false, "key mismatch")` | `Store.IngestEnvelope` | Known cert exists for `(author, kid)` with `cert.pub ~= env.pub`. |
| `(false, "rejected key")` | `Store.IngestEnvelope` | `author:kid` present in session `idx.rejKeys`. |
| `(false, "missing key")` | `Store.IngestEnvelope` | Missing `pub`, `KeyId(pub) ~= kid`, or `ValidatePubKey(pub)` failed. |
| `(false, "invalid signature")` | `Store.IngestEnvelope` | `Crypto.Verify` fails on `EnvSignString`. |
| `(false, why or "key refused")` | `Store.IngestEnvelope` | `AdmitKey` refused the self-certifying key (e.g., `"shadowed by direct key"`). |

### 8.3 Wire Transport Errors `(false, err)` / `(true, status)`
| Return | Origin | Trigger Condition |
|---|---|---|
| `(false, "disabled")` | `Wire.Enqueue` | `AzNet.IsEnabled()` is `false`. |
| `(false, "empty")` | `Wire.Enqueue` | Payload is not a non-empty string. |
| `(true, "already queued")` | `Wire.Enqueue` | `dedupKey` already exists in outbound queue. |
| `(false, "payload exceeds max chunks")` | `Wire.Enqueue` / `splitFrames` | Chunked payload requires `> MAX_CHUNKS` (`8`) frames. |
| `(false, "no bnet api")` | `Wire.rawSend` | `BNSendGameData` unavailable. |
| `(false, "bnet error")` | `Wire.rawSend` | `BNSendGameData` raised or returned falsy. |
| `(false, "no api")` | `Wire.rawSend` | `C_ChatInfo.SendAddonMessage` unavailable. |
| `(false, "missing target")` | `Wire.rawSend` | `WHISPER` send with nil/empty target. |
| `(false, "error")` | `Wire.rawSend` | `SendAddonMessage` raised a Lua error. |
| `(false, "throttle")` | `Wire.rawSend` | Client returned `SendAddonMessageResult.Throttle`. |
| `(false, "rejected")` | `Wire.rawSend` | Client returned non-success `SendAddonMessageResult`. |

*(Internal `Base.lua` error logging via `AzNet.Quiet(label, fn, ...)` records `"missing"` or `tostring(err)` in `AzNet.failures[label]` and returns `false`; `Crypto.lua` primitives return `nil` or `false` without error strings.)*
