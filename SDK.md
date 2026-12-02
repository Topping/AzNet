# AzNet SDK Reference

**Contract Version:** `AzNet.API_VERSION = 1` · **Protocol Version:** `AzNet.VERSION = 1` (`AzNet.PREFIX = "AzNet1"`)  
**Target Client:** World of Warcraft Forever `1.60.1` (`## Interface: 16001`) ONLY  
**Authoritative Contract:** [docs/wave0-api-contract.md](https://github.com/Topping/AzNet/blob/main/docs/wave0-api-contract.md) · **Architecture:** [WHITEPAPER.md](https://github.com/Topping/AzNet/blob/main/WHITEPAPER.md)

---

## 1. Overview & WoW Forever 1.60.1 (Interface: 16001) Target

`AzNet` is a standalone, pure-Lua peer-to-peer gossip transport, self-certifying Schnorr identity layer, and CRDT document store for World of Warcraft Forever `1.60.1`. Third-party addons build decentralized boards, threads, votes, and social feeds on top of `AzNet` without managing addon-message framing, rate limits, chunking, anti-entropy sync, combat lockdown deferral, or cryptographic signatures.

* **WoW Forever `1.60.1` (`Interface: 16001`) Only:** [`AzNet.toc`](AzNet.toc) targets `## Interface: 16001` exclusively and carries zero external addon dependencies (completely standalone). There are no multi-client backwards-compatibility shims.
* **Forever Naming & Scope Isolation:** WoW Forever has no `-Realm` suffixes (`GetRealmName()` returns `""`). Canonical author and peer identifiers are `"First Last"` strings (`AzNet.NormalizeAuthor`). All `SavedVariables` stores (`AzNetDB.realms[scope]`), signatures (`AzNet-Env-v2`, `AzNet-Cert-v2`), and `B` beacons (`<ver><scope>`) are isolated by `AzNet.ScopeTag()` (`<RulesetCode><RegionDigit>`, e.g. `"N3"`, where ruleset codes are `N` Normal, `P` PvP, `R` RP, `Q` RP-PvP, and `H` Hardcore).
* **`.toc` Integration:** Declare `## Dependencies: AzNet` (or `## OptionalDeps: AzNet`) in your addon's `.toc`. All public SDK surfaces live directly on the global `AzNet` table (do not reach into internal `AzNet.Store`, `AzNet.Wire`, `AzNet.Crypto`, or `AzNet.Sync` tables in third-party addon code).

---

## 2. Minimal Working Quickstart

Wave 0 requires **explicit `app` registration** (no implicit default) and **waiting for `PLAYER_LOGIN` readiness** before calling mutating or publishing APIs. Always invoke `appHandle` methods using **dot-call syntax** (`.`), never colon syntax (`:`).

```lua
-- File load time: safe to call OnReady, IsReady, On, Off, IsEnabled, GetConfig, and stateless utilities.
AzNet.OnReady(function()
    local app, err = AzNet.RegisterApp({
        id      = "my_app",
        name    = "My Community Board",
        version = 1,
        boards  = { "general", "trade" },
    })
    if not app then
        return -- handle "app_exists", "invalid_app", etc.
    end

    -- Scoped event subscription (only receives "post" events where postView.app == "my_app")
    local unsub = app.On("post", function(postView)
        print(string.format("[%s] %s by %s", postView.board, postView.title, postView.author))
    end)

    -- Publish a post, reply (returns CommentView), vote, and query
    local post, perr = app.PublishPost({
        board = "general",
        title = "Hello Forever",
        body  = "Decentralized mesh post!",
        tags  = { "lfg", "meta" },
    })
    if post then
        local comment, rerr = app.PublishReply({
            root = post.id,
            body = "Loud and clear!",
        })
        if comment then
            app.Vote(post.id, 1)
        end
    end

    local feed = app.QueryPosts({ board = "general", sort = "hot", limit = 20 })
    -- Later, when tearing down a panel:
    unsub()
end)
```

---

## 3. Lifecycle (OnReady / IsReady) & Multi-App (RegisterApp) Concepts

### 3.1 Initialization Lifecycle & Readiness

* `AzNet.IsReady()` returns `false` from addon file load until `PLAYER_LOGIN` initialization finishes, then returns `true` for the rest of the session.
* `AzNet.OnReady(fn)` validates `type(fn) == "function"` (else returns `(nil, "callback required")`):
  * If `AzNet.IsReady() == true`: invokes `fn()` immediately inside `pcall` (recording any error in `AzNet.failures["ready"]`) and returns an idempotent no-op `unsubFn`.
  * If `AzNet.IsReady() == false`: enqueues `fn` in a one-shot FIFO queue and returns a cancellable, idempotent `unsubFn()`.
* **Exact `PLAYER_LOGIN` Sequence (`Sync.lua`):**
  1. Initializes `AzNet.DB()`, `Store.EnsureIdentity()`, `Store.RebuildIndex()`, whisper offline system-message filter, addon prefix registration (`AzNet.PREFIX`), `C_FriendList.ShowFriends()`, and resets session sync timers/state.
  2. Sets `ready = true`.
  3. Snapshots and clears the one-shot `OnReady` queue, then invokes non-cancelled callbacks in FIFO order inside `pcall`.
  4. Emits `"ready"` via `AzNet.Emit("ready")`.
* **`OnUpdate` Gating:** While `ready == false`, the `Sync.lua` driver `OnUpdate` handler does not call `Wire.Flush()` or `Sync.Tick()`.

#### Pre-Ready (`IsReady() == false`) Behavior Matrix

| Category | Functions | Pre-Ready Behavior |
|---|---|---|
| **Mutating / Stateful / Network** | `Identity`, `PublishPost`, `PublishReply`, `Vote`, `Delete`, `SyncNow`, `Mute`, `Follow`, `RegisterApp`, `SetEnabled`, `SetWhisperSync`, `SetFriendBridge`, and any `appHandle` mutator | Returns `(nil, "not_ready")` without reading/creating `AzNetDB`, generating keys, mutating state, or queuing wire frames. |
| **Lifecycle & Event Bus** | `IsReady`, `OnReady`, `On`, `Off` | Safe pre-ready; registered listeners/callbacks fire once `PLAYER_LOGIN` completes. |
| **Config Reads** | `IsEnabled`, `GetConfig` | Safe pre-ready; reads `AzNetDB.cfg` if loaded without creating/mutating `AzNetDB`, else returns defaults (`enabled = true`, `whisperSync = true`, `friendBridge = true`). |
| **Stateless / Client Utilities** | `Now`, `MonoTime`, `InLockdown`, `SanitizeText`, `SanitizeSlug`, `PlayerFullName`, `ShortName`, `NormalizeAuthor`, `IsSecret`, `Plain`, `Num`, `Ruleset`, `Region`, `ScopeTag`, `IsScopeTag`, `B64Encode`, `B64Decode`, `EncodeInt`, `DecodeInt`, `PackText`, `UnpackText` | Safe pre-ready; pure or read-only WoW API wrappers that never mutate `AzNetDB`. |
| **Read-Only Queries** | `QueryPosts(opts)`, `ListBoards(app, defaults)` | Validates `opts`/`app` **first** (`"options table required"`, `"app_required"`, `"invalid_app"`). If valid and not ready, returns `{}` without mutating `AzNetDB`. |
| **Read-Only Lookups** | `GetPost(id)`, `GetReply(id)`, `GetItem(id)` | Returns `nil` without mutating `AzNetDB`. |
| **Thread Lookup** | `GetThread(rootId)` | Returns `{ post = nil, comments = {} }`. |
| **Score Lookup** | `GetScore(targetId)` | Returns `{ up = 0, down = 0, raw = 0, score = 0, myVote = 0 }`. |
| **Moderation / Peer Reads** | `IsMuted`, `IsFollowing`, `MutedList`, `Peers` | Returns `false` (`IsMuted`, `IsFollowing`) or `{}` (`MutedList`, `Peers`). |
| **Telemetry** | `Stats()` | Returns a zeroed `Stats` snapshot (`enabled = AzNet.IsEnabled()`, `author = nil`, `kid = nil`, `digest = "0000000000000000"`, all numeric counters `0`). |

### 3.2 Combat & Encounter Lockdown Semantics (`AzNet.InLockdown()`)

`AzNet.InLockdown()` returns `true` whenever `InCombatLockdown()` or `IsEncounterInProgress()` is truthy:
* **Outbound & Sync Pause:** `Wire.Flush()` and `Sync.Tick()` return early without calling `SendAddonMessage` / `BNSendGameData`.
* **Inbound Frame Deferral (`Wire.ReceiveFrame` / `deliverBounded`):** When `AzNet.InLockdown()` is `true` OR `frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME` (`2.0` ms), inbound payloads queue into `deferredIn` up to `DEFERRED_IN_MAX` (`64` entries). When `#deferredIn >= 64`, excess frames are **dropped** (`Wire.stats.droppedInFlood` incremented) and never fall through to synchronous verification.
* **Event Bus Deferral (`AzNet.Emit`):** During `InLockdown()`, `AzNet.Emit` queues up to `64` events (excess dropped) instead of running UI listeners mid-combat. Queued frames and events drain in FIFO order once out of lockdown (`PLAYER_REGEN_ENABLED`, `ENCOUNTER_END`, `OnUpdate`, or non-lockdown `Emit`).

### 3.3 Multi-App Isolation & Explicit `app` Requirement

* **No Implicit Default:** `PublishPost`, `PublishReply`, `QueryPosts`, and `ListBoards` never default `app`. Callers must provide an explicit `app` slug or use an `appHandle` from `AzNet.RegisterApp`.
* **Strict `app` Slug Validation:** An `app` ID must be a non-empty string (`1..16` bytes) satisfying `AzNet.SanitizeSlug(app, 16) == app` (strictly `[a-z0-9_%-]`). Invalid or non-canonical IDs return `(nil, "app_required")` or `(nil, "invalid_app")` so `"My App!"` or `"App"` never silently collides with `"myapp"` or `"app"`.
* **Session App Registry:** `AzNet.RegisterApp(opts)` checks `IsReady()`, validates `opts.id`, rejects duplicate registrations in the current session with `(nil, "app_exists")`, normalizes optional `opts.boards` via board-slug rules (trim + lowercase **before** stripping leading `s/` or `r/`, then `SanitizeSlug(..., 20)`), and returns a dot-call `appHandle`.
* **Cross-App Enforcement:**
  * `appHandle.PublishPost`, `appHandle.PublishReply`, `appHandle.QueryPosts`, and `appHandle.On` reject mismatched `opts.app ~= handle.id` with `(nil, "invalid_app")`.
  * `appHandle.GetPost`, `appHandle.GetReply`, `appHandle.GetItem`, and `appHandle.GetThread` hide items belonging to other apps (`view.app ~= handle.id`).
  * `appHandle.Delete(targetId)` returns `(nil, "invalid_app")` if `targetId` is stored locally under a different `app`.
  * `appHandle.On(ev, fn, opts)` passes `fn` directly to `AzNet.On` without wrapping, so both `appHandle.Off(ev, fn)` and `AzNet.Off(ev, fn)` match `fn`.

---

## 4. Public Lua API Reference

### 4.1 Constants

| Symbol | Type | Value | Description |
|---|---|---|---|
| `AzNet.API_VERSION` | `number` | `1` | Public Lua SDK contract version integer. |
| `AzNet.VERSION` | `number` | `1` | On-wire protocol and `AzNetDB.version` schema integer. |
| `AzNet.PREFIX` | `string` | `"AzNet1"` | WoW addon message prefix registered with `RegisterAddonMessagePrefix`. |
| `AzNet.VALID_SCOPES` | `table` | `{ realm, guild, group, friends }` | Allowed delivery scopes for persistent items and ephemeral messages (`"realm"` default). |
| `AzNet.ON_EPHEMERAL` | `string` | `"ephemeral"` | Event name emitted for incoming `E0` ephemeral messages (`AzNet.OnEphemeral`). |
| `AzNet.LIMITS` | `table` | *(46 keys)* | Contractual read-only table of all protocol, store, and wire bounds (Section 6.1). |
| `AzNet.failures` | `table` | `{ [label] = err }` | Diagnostic map recording non-fatal errors from `Quiet`, `OnReady`, and event listeners (Section 8.1). |

### 4.2 Lifecycle & Configuration

| Function | Signature & Behavior |
|---|---|
| `AzNet.IsReady()` | `() -> boolean`. `false` before `PLAYER_LOGIN` finishes; `true` afterwards. |
| `AzNet.OnReady(fn)` | `(function) -> unsubFn \| (nil, "callback required")`. Runs immediately via `pcall` if ready, else queues once for `PLAYER_LOGIN`. |
| `AzNet.IsEnabled()` | `() -> boolean`. Returns `true` unless `AzNetDB.cfg.enabled == false`. Safe pre-ready. |
| `AzNet.GetConfig()` | `() -> Config`. Returns a fresh cloned `{ enabled, whisperSync, friendBridge }` table. Safe pre-ready. |
| `AzNet.SetEnabled(enabled)` | `(boolean) -> true \| (nil, err)`. Returns `"not_ready"` pre-login or `"invalid config value"` if non-boolean. |
| `AzNet.SetWhisperSync(enabled)` | `(boolean) -> true \| (nil, err)`. Toggles Character Friend `WHISPER` sync (`AzNetDB.cfg.whisperSync`). |
| `AzNet.SetFriendBridge(enabled)` | `(boolean) -> true \| (nil, err)`. Toggles Battle.net `BNET` bridge sync (`AzNetDB.cfg.friendBridge`). |
| `AzNet.IsAzTextEnabled()` | `() -> boolean`. Returns whether Wire-v2 `AzText` text compression is enabled (`true` by default). |
| `AzNet.SetAzTextEnabled(enabled)` | `(boolean) -> boolean`. Instant runtime kill switch for `AzText` compression (falls back to literal Wire-v2 framing). |
| `AzNet.RunPlatformProbe(opts)` | `(table?) -> Report \| (nil, err)`. Runs the Forever `1.60.1` framing, `AzText`, Lua 5.1, BNet, and self-whisper loopback diagnostic (`/aznet probe`). |

### 4.3 Multi-App Registration & `appHandle` Methods

`AzNet.RegisterApp(opts) -> appHandle | (nil, err)`
* Requires `IsReady()` (`"not_ready"`), `type(opts) == "table"` (`"options table required"`), valid `opts.id` (`"app_required"` / `"invalid_app"`), and unregistered `opts.id` (`"app_exists"`).
* Optional fields: `opts.name` (`string | nil`), `opts.version` (`string | number | nil`), `opts.boards` (`string[] | nil`, normalized as default boards for `appHandle.ListBoards()`).

> **Important:** `appHandle` methods are bound closures on a plain Lua table. Always call them with **dot syntax** (`app.PublishPost(opts)`), **NOT** colon syntax (`app:PublishPost(opts)`).

| Member | Signature & Behavior |
|---|---|
| `appHandle.id` | `string` — contractual read-only registered app ID. |
| `appHandle.PublishPost(opts)` | Checks `type(opts) == "table"` and `opts.app == nil or opts.app == id`; clones `opts` with `app = id` and calls `AzNet.PublishPost`. |
| `appHandle.PublishReply(opts)` | Checks `type(opts) == "table"` and `opts.app == nil or opts.app == id`; clones `opts` with `app = id` and calls `AzNet.PublishReply`. |
| `appHandle.Vote(targetId, val)` | Delegates to `AzNet.Vote(targetId, val)`. |
| `appHandle.Delete(targetId)` | If `targetId` exists locally with a different `app`, returns `(nil, "invalid_app")`; else delegates to `AzNet.Delete(targetId)`. |
| `appHandle.QueryPosts(opts)` | Defaults `opts` to `{ app = id }`; checks `opts.app == nil or opts.app == id`; clones `opts` with `app = id` and calls `AzNet.QueryPosts`. |
| `appHandle.GetPost(postId)` | Calls `AzNet.GetPost(postId)` and returns the view only if `view.app == id`, else `nil`. |
| `appHandle.GetReply(replyId)` | Calls `AzNet.GetReply(replyId)` and returns the view only if `view.app == id`, else `nil`. |
| `appHandle.GetItem(itemId)` | Calls `AzNet.GetItem(itemId)` and returns the view only if `view.app == id`, else `nil`. |
| `appHandle.GetThread(rootId)` | Calls `AzNet.GetThread(rootId)` and returns `{ post = nil, comments = {} }` if `thread.post == nil` or `thread.post.app ~= id`. |
| `appHandle.GetScore(targetId)` | Delegates to `AzNet.GetScore(targetId)`. |
| `appHandle.ListBoards(defaults)` | Delegates to `AzNet.ListBoards(id, defaults)` if `defaults ~= nil`, else `AzNet.ListBoards(id, registeredBoards)`. |
| `appHandle.On(ev, fn, opts)` | Checks `opts` (if non-nil) and `opts.app == nil or opts.app == id`; clones `opts` with `app = id` and passes `fn` directly to `AzNet.On`. |
| `appHandle.Off(ev, fn)` | Delegates to `AzNet.Off(ev, fn)`. |
| `appHandle.OnReady(fn)` | Delegates to `AzNet.OnReady(fn)`. |

### 4.4 Identity, Publishing & Mutating Content

* **`AzNet.Identity() -> Identity | (nil, "not_ready")`**  
  Ensures and returns `{ author, shortAuthor, kid, pub }`. Never exposes `priv`.
* **`AzNet.PublishPost(opts) -> PostView | (nil, err)`**  
  Checks `IsReady()`, `type(opts) == "table"`, and explicit `opts.app`. Validates all fields **before** PoW and Schnorr signing:
  * `board`: normalized via board-slug rules (trim + lowercase **before** stripping `^[sr]/`, then `SanitizeSlug(..., 20)`, defaulting to `"tavern"` if omitted/empty).
  * `title`: single-line sanitized text (`<= 120` B).
  * `body`: multi-line sanitized text (`<= 900` B, `<= 12` newlines, `<= 2` consecutive newlines). Requires `title ~= "" or body ~= ""`.
  * `tags`: up to `5` tags, each `SanitizeSlug(t, 20)` (`<= 20` B).
  * `scope`: optional delivery scope (`"realm"` default, `"guild"`, `"group"`, or `"friends"`). Enforces hard transport and sync boundaries (e.g. `"guild"` never relays outside `GUILD`, `"group"` stays on `PARTY`/`RAID`/`INSTANCE_CHAT`, `"friends"` is 1-hop direct friends only).
  * Packed `bodyWire` must be `<= 1350` B (`MAX_BODY_WIRE_AUTHOR`). Mints 6-bit PoW, signs, ingests locally, queues `PRI_HIGH` broadcast, flushes `Wire`, and returns a cloned `PostView`.
* **`AzNet.PublishReply(opts) -> CommentView | (nil, err)`**  
  Checks `IsReady()`, `type(opts) == "table"`, explicit `opts.app`, `opts.root` (required `^[%w_%-]+$`, `<= 24` B), optional `opts.scope` (inherits root scope when omitted), and optional `opts.parent` (defaults to `opts.root`; if provided, must be non-empty `^[%w_%-]+$` `<= 24` B). Validates non-empty sanitized `body` (`<= 500` B) and `bodyWire <= 1350` B before PoW + signing. Returns a decorated cloned **`CommentView`** (`depth = nil`) via `GetReply`, **not** a raw envelope table.
* **`AzNet.Vote(targetId, val) -> Score | (nil, err)`**  
  Checks `IsReady()` and `targetId` (`^[%w_%-]+$`, `<= 24` B). Strictly requires `type(val) == "number" and (val == -1 or val == 0 or val == 1)`, returning **`(nil, "invalid_vote")`** before PoW/signing on any other value (never coerces invalid values to `0`). Advances monotonic per-`(target, author, kid)` timestamp, debounces rapid flips (`1.5 s` with in-place unsent replacement), broadcasts `PRI_HIGH`, and returns `Score`.
* **`AzNet.Delete(targetId) -> true | (nil, err)`**  
  Checks `IsReady()` and `targetId`. If `targetId` exists locally with a different `(author, kid)`, returns `(nil, "only the author can delete this post")`. Signs and broadcasts a `D` tombstone keyed per `(target, author, kid)`, flushes, and returns `true`.
* **`AzNet.SendEphemeral(app, scope, payload, opts) -> true | (nil, err)`**  
  Sends an unstored, best-effort `E0` ephemeral message (`scope` in `"guild"` / `"group"` / `"friends"` / `"realm"`) with `1.0 s` outbound coalescing and zero `SavedVariables`, digest, anti-entropy, or GC footprint. Also available scoped on `appHandle.SendEphemeral(scope, payload, opts)`.
* **`AzNet.OnEphemeral(fn, opts) -> unsubFn | (nil, err)`**  
  Subscribes to incoming `E0` ephemeral messages (`opts.app` filters by app; also available as `appHandle.OnEphemeral(fn)`).

### 4.5 Querying Posts, Replies, Threads, Scores & Boards

* **`AzNet.QueryPosts(opts) -> PostView[] | (nil, err)`**  
  Requires `type(opts) == "table"` (`"options table required"`) and valid `opts.app` (`"app_required"` / `"invalid_app"`). Returns `{}` pre-ready. Every returned `PostView` is a cloned object (deep-copied `tags`, `trust >= 0`, `verified = (trust >= 1)`, and no `_hot` field).
  * `app` (`string`, required): exact app slug (`1..16` B).
  * `board` (`string | nil`): `nil`, `""`, or `"all"` matches all boards; otherwise normalized via board-slug rules (`trim + lowercase -> strip ^[sr]/ -> SanitizeSlug(..., 20)` — empty slug matches `{}`).
  * `author` (`string | nil`): normalized via `AzNet.NormalizeAuthor(opts.author)` (non-nil/non-empty input normalizing to `nil` returns `{}`).
  * `tag` (`string | nil`): sanitized via `SanitizeSlug(opts.tag, 20)` (invalid non-empty tag returns `{}`).
  * `tags` (`string[] | nil`): **AND** semantics — post must contain every valid tag in `opts.tags` (and `opts.tag` if also given); a non-empty array whose entries all sanitize to `""` returns `{}`.
  * `since` (`number | nil`): includes posts with `post.ts >= since`.
  * `["until"]` (`number | nil`): includes posts with `post.ts <= opts["until"]`.
    > **Lua Keyword Warning:** `until` is a reserved keyword in Lua 5.1+. Always write `opts["until"] = ts` or `{ ["until"] = ts }` — writing `opts.until` is a Lua syntax error.
  * `minTrust` (`number | nil`): includes posts with `view.trust >= minTrust`.
  * `followingOnly` (`boolean | nil`): when `true`, includes only posts where `AzNet.IsFollowing(view.author) == true`.
  * `sort` (`"hot" | "new" | "top"`, default `"hot"`): `"new"` (`ts desc, id asc`), `"top"` (`score desc, ts desc, id asc`), `"hot"` (gravity rank desc, `ts desc, id asc`).
  * `limit` (`number | nil`, default `100`): coerced via `AzNet.Num`, floored to integer `>= 0` (`0` returns `{}`).
  * `offset` (`number | nil`, default `0`): floored integer `>= 0`; skips the first `offset` sorted results when `cursor` is unset (`nil` or `""`).
  * `cursor` (`string | nil`): post ID from the end of a prior page. When non-empty string, overrides `offset` and skips up to and including `view.id == opts.cursor` (returns `{}` if `opts.cursor` is absent from the filtered sorted list).
* **`AzNet.GetPost(postId) -> PostView | nil`** — Cloned `PostView` if ready, `kind == "P"`, and not deleted by author-matched tombstone.
* **`AzNet.GetReply(replyId) -> CommentView | nil`** — Cloned `CommentView` (`depth = nil`) if ready, `kind == "R"`, and not deleted.
* **`AzNet.GetItem(itemId) -> (PostView | CommentView) | nil`** — Cloned `PostView` or `CommentView` (`depth = nil`) for `P`/`R`; returns `nil` for `V`/`D` or deleted/missing items.
* **`AzNet.GetThread(rootId) -> { post = PostView | nil, comments = CommentView[] }`** — Returns `{ post = nil, comments = {} }` if pre-ready, missing/deleted, or root author is muted. Filters replies by `e.data.root == rootId`, `e.data.app == post.app`, not deleted, and not muted. Orphaned replies whose `parent` is deleted, muted, missing, or wrong-app are reparented up the `parent` chain (with cycle guard) to the nearest visible ancestor or `rootId`. Siblings sort by `(score desc, ts asc, id asc)` and DFS assigns `depth = min(depth, 4)`.
* **`AzNet.GetScore(targetId) -> Score`** — Returns `{ up, down, raw, score, myVote }` (zeroed pre-ready or unknown).
* **`AzNet.ListBoards(app, defaults) -> BoardCount[] | (nil, err)`** — Requires explicit `app`. Normalizes `defaults` via board-slug rules, excludes deleted/muted posts, and sorts by `(count desc, board asc)`.

### 4.6 Moderation & Social

* **`AzNet.Mute(authorOrKey, on) -> true | (nil, err)`** — Accepts `"First Last"` or `"First Last:<8charKid>"` (`on ~= false` mutes, `false` unmutes). Validates against `:` injection (requires valid `NormalizeAuthor` and exact 8-char `[A-Za-z0-9_%-]+` `kid`, else `(nil, "invalid mute key")`). Emits `"mute"`.
* **`AzNet.IsMuted(author, kid) -> boolean`** — Normalizes `author` via `NormalizeAuthor`, checks `mutes[normAuthor]`, optional `mutes[normAuthor .. ":" .. kid]`, and WoW ignore list `C_FriendList.IsIgnored(ShortName(normAuthor))`. Local display/score filter only (envelopes still store and relay for digest parity).
* **`AzNet.MutedList() -> MuteEntry[]`** — Returns `{ { key, at }, ... }` sorted by `key asc` (`{}` pre-ready).
* **`AzNet.Follow(author, on) -> true | (nil, err)`** — Normalizes via `NormalizeAuthor` (`(nil, "invalid author")` on failure), updates `rdb.follows`, emits `"follow"`, and boosts `"hot"` ranking (`+0.75`).
* **`AzNet.IsFollowing(author) -> boolean`** — Normalizes `author` and returns follow state (`false` pre-ready).

### 4.7 Mesh & Telemetry

* **`AzNet.Peers() -> Peer[]`** — Returns cloned `Peer` snapshots sorted by `(online desc, lastSeen desc, name asc)` (`{}` pre-ready).
* **`AzNet.SyncNow() -> number | (nil, "not_ready")`** — Queues `B` beacons on `GUILD`, active group channel, and up to 3 friends, sends `S` summaries (`SendSyncSummary`) to up to 2 peers where `peers[i].online and not peers[i].inSync` using `rdb.peers[name].digest`, increments count only on truthy sends, calls `Wire.Flush()`, and returns `synced` (`0..2`).
* **`AzNet.Stats() -> Stats`** — Returns `Stats` telemetry table (safe zeroed snapshot pre-ready).

### 4.8 Event Bus (`On` / `Off`)

* **`AzNet.On(ev, fn, opts) -> unsubFn | (nil, err)`**  
  Validates non-empty string `ev` (`"invalid event"`), function `fn` (`"callback required"`), and optional table `opts` (`"options table required"`, `"invalid_app"` if `opts.app` is invalid). For app-scoped events (`"post"`, `"reply"`, `"vote"`, `"delete"`), listeners with `opts.app` receive only events where `payload.app == opts.app`; global events ignore `opts.app`. Returns an idempotent `unsubFn()`. `Emit` iterates a listener snapshot safely so unsubscribing inside a callback never corrupts sibling listeners; errors are recorded in `AzNet.failures["listener:" .. ev]`.
* **`AzNet.Off(ev, fn) -> boolean`**  
  Removes all active registrations matching `(ev, fn)`. Returns `true` if `>= 1` listener was removed, else `false`.

| Event | Arguments | Exact Payload & Trigger Guarantees |
|---|---|---|
| `"ready"` | `()` | Fired once at end of `PLAYER_LOGIN` after `ready = true` and `OnReady` queue drain. |
| `"post"` | `(postView)` | Cloned `PostView` (`id`, `ts`, `app`, deep-copied `tags`, `trust >= 0`, no `_hot`). App-filtered. |
| `"reply"` | `(commentView)` | Cloned `CommentView` (`id`, `ts`, `app`, `root`, `parent`, `depth = nil`, `trust >= 0`). App-filtered. |
| `"vote"` | `(voteSnap)` | Cloned `VoteSnapshot` (`id`, `kind = "V"`, `ts`, `target`, `val`, `app` resolved from target if stored else `nil`). App-filtered. |
| `"delete"` | `(deleteSnap, victimSnapshot)` | `deleteSnap`: cloned `DeleteSnapshot` (`id`, `kind = "D"`, `ts`, `target`, `app` from victim if known else `nil`; app-filtered). `victimSnapshot`: captured **before** deleting victim from `rdb.envs` (or `nil` if uncached). |
| `"cert"` | `(certSnap)` | Cloned `CertSnapshot` (`author`, `kid`, `pub`, `ts`, `trust >= 0`, `verified`). Fired on `AdmitKey` add/upgrade, `PinDirectKey` upgrade to `TRUST_DIRECT`, and post-verify `IngestEnvelope` `TRUST_DIRECT` promotion. |
| `"peer"` | `(peerSnap)` | Cloned `Peer` snapshot emitted when `TouchPeer` discovers a new peer. |
| `"sync"` | `(sender, itemsSent)` | Emitted **only when `itemsSent > 0`** (0-RTT/1-RTT bucket peel or `S` frame response). |
| `"mute"` | `(normKey, mutedBool)` | Emitted on `AzNet.Mute` with canonical key and boolean state. |
| `"follow"` | `(normAuthor, followingBool)` | Emitted on `AzNet.Follow` with normalized `"First Last"` and boolean state. |

### 4.9 Public Utilities (Stateless & Client Helpers)

| Category | Function & Behavior |
|---|---|
| **Time & Lockdown** | `AzNet.Now() -> number` (integer server Unix timestamp or monotonic fallback); `AzNet.MonoTime() -> number` (`GetTime()` seconds); `AzNet.InLockdown() -> boolean`. |
| **Scope & Names** | `AzNet.Ruleset() -> "N"\|"P"\|"R"\|"Q"\|"H"`; `AzNet.Region() -> 0..9`; `AzNet.ScopeTag() -> string`; `AzNet.IsScopeTag(tag) -> boolean`; `AzNet.PlayerFullName() -> string`; `AzNet.ShortName(full) -> string` (`"?"` if non-string, else `full`); `AzNet.NormalizeAuthor(who) -> string \| nil`. |
| **Secret & Safe Casts** | `AzNet.IsSecret(v) -> boolean` (`issecretvalue` guard); `AzNet.Plain(v) -> any \| nil` (`nil` if secret); `AzNet.Num(v) -> number \| nil` (finite non-secret number, rejects `NaN`/`inf`). |
| **Sanitization** | `AzNet.SanitizeText(s, maxLen, allowNewlines) -> string` (strips `\|T`, `\|A`, `\|K`, `\|H`, `\|c`, `\|r`, replaces stray `\|` with `/`, caps newlines at `12` total / `2` consecutive, and uses **UTF-8 boundary-safe truncation** preserving complete multi-byte codepoints ending at `maxLen`).<br>`AzNet.SanitizeSlug(s, maxLen) -> string` (trims, lowercases, strips `[^a-z0-9_%-]`, truncates to `maxLen` default `20`; **does NOT strip `^[sr]/`** — board-slug callers trim+lowercase before stripping `^[sr]/` separately). |
| **Encoding & Compression** | `AzNet.B64Encode(raw) -> string`; `AzNet.B64Decode(enc) -> string \| nil` (URL-safe `A-Za-z0-9-_`); `AzNet.EncodeInt(n) -> string`; `AzNet.DecodeInt(s) -> number \| nil`; `AzNet.PackText(s) -> string` (49-token `~<code>` compression escaping `~`->`~~`, `\n`->`~^`, `\t`->`~_`, `\|`->`~/` [lossy `\|`->`/`], stripping `%z`, and **NOT** escaping `\`); `AzNet.UnpackText(s) -> string`. |

---

## 5. Data Schemas

### Mandatory Cloned / Safe View Invariants
1. **No Live `SavedVariables` References:** Every view and event payload is a freshly allocated table (never `rdb.envs[id]`, `rdb.certs[ck]`, or `rdb.peers[name]`), and `PostView.tags` is always a fresh deep-copied array.
2. **No Internal Ranking Fields:** `_hot` is never present on returned `PostView` objects or `"post"` event payloads.
3. **Clamped Non-Negative Trust:** Every `PostView`, `CommentView`, `Peer`, and `CertSnapshot` satisfies `trust >= 0` (`0|1|2`) and `verified = (trust >= 1)`.

### Schema Definitions

* **`Identity`**: `{ author: string, shortAuthor: string, kid: string, pub: string }` (`priv` is never returned).
* **`PostView`**: `{ id: string, kind: "P", author: string, shortAuthor: string, kid: string, ts: number, trust: 0|1|2, verified: boolean, app: string, board: string, title: string, body: string, tags: string[], root: nil, parent: nil, up: number, down: number, score: number, rawScore: number, myVote: -1|0|1, replyCount: number }` (`replyCount` counts non-deleted, non-muted `R` children in `app`).
* **`CommentView`**: `{ id: string, kind: "R", author: string, shortAuthor: string, kid: string, ts: number, trust: 0|1|2, verified: boolean, app: string, board: nil, title: nil, body: string, tags: nil, root: string, parent: string, up: number, down: number, score: number, rawScore: number, myVote: -1|0|1, replyCount: number, depth: number | nil }` (`depth` is `0..4` in `GetThread`, `nil` in `GetReply`/`GetItem`/`PublishReply`/`"reply"`).
* **`Score`**: `{ up: number, down: number, raw: number, score: number, myVote: -1|0|1 }`.
* **`BoardCount`**: `{ board: string, count: number }`.
* **`Peer`**: `{ name: string, shortName: string, kid: string | nil, chan: string, lastSeen: number, online: boolean, trust: 0|1|2, verified: boolean, envCount: number, inSync: boolean }`.
* **`Stats`**: `{ enabled: boolean, author: string | nil, kid: string | nil, digest: string, envelopes: number, certs: number, peersKnown: number, peersOnline: number, queueDepth: number, framesSent: number, bytesSent: number, framesRecv: number, bytesRecv: number, rejectedSig: number, rejectedPoW: number, suppressedEcho: number }`.
* **`MuteEntry`**: `{ key: string, at: number }`.
* **`Config`**: `{ enabled: boolean, whisperSync: boolean, friendBridge: boolean }`.
* **`CertSnapshot`**: `{ author: string, shortAuthor: string, kid: string, pub: string, ts: number, trust: 0|1|2, verified: boolean }`.
* **`VoteSnapshot`**: `{ id: string, kind: "V", ts: number, author: string, shortAuthor: string, kid: string, target: string, val: -1|0|1, app: string | nil }`.
* **`DeleteSnapshot`**: `{ id: string, kind: "D", ts: number, author: string, shortAuthor: string, kid: string, target: string, app: string | nil }`.
* **`VictimSnapshot`**: `{ id: string, kind: "P"|"R"|"V"|"D", ts: number, author: string, shortAuthor: string, kid: string, app: string | nil, board: string | nil, title: string | nil, root: string | nil, parent: string | nil } | nil`.

---

## 6. Limits & Error Catalog

### 6.1 `AzNet.LIMITS` (46 Frozen Keys)

`AzNet.LIMITS` is a plain Lua table (so `pairs(AzNet.LIMITS)` works identically in Lua 5.1/5.3+) and is **contractually read-only** — 3P callers must not mutate it.

#### Text, Slug, ID & Query Bounds (15 Keys)
| Key | Value | Semantics |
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

#### Crypto, PoW & Trust Bounds (9 Keys)
| Key | Value | Semantics |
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

#### Store Capacity, Quotas & Negative Cache Bounds (14 Keys)
| Key | Value | Semantics |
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

#### Wire & Sync Bounds (8 Keys)
| Key | Value | Semantics |
|---|---|---|
| `MAX_FRAME` | `250` | Maximum single addon frame payload size in bytes (`GUILD`/`WHISPER`/`BNET`). |
| `CHUNK_SLICE` | `215` | Maximum payload slice size per `C` chunk frame. |
| `MAX_CHUNKS` | `8` | Maximum chunks per reassembled message (~1,720 B max). |
| `DEFERRED_IN_MAX` | `64` | Maximum queued inbound frames in `Wire.deferredIn` (excess frames dropped). |
| `MAX_VERIFY_MS_PER_FRAME` | `2.0` | Inbound verification CPU budget per frame / `DrainDeferred` call (ms). |
| `K_ACTIVE_MIN` | `0` | Minimum active bridge sync responders elected in high-crowd guilds. |
| `K_ACTIVE_MAX` | `3` | Maximum active bridge sync responders elected in small crowds. |
| `MAX_PEERS` | `120` | Maximum tracked peer records per scope (`rdb.peers`). |

### 6.2 Canonical Error Catalog

#### Public SDK & Authoring Errors `(nil, err)`
| Error String | Origin | Trigger Condition |
|---|---|---|
| `"not_ready"` | `Sync.lua` / `appHandle` | Mutating/stateful/network public API called before `PLAYER_LOGIN` completes (`IsReady() == false`). |
| `"options table required"` | `PublishPost`, `PublishReply`, `QueryPosts`, `RegisterApp`, `On`, `appHandle.*` | Required `opts` argument is missing or not a table (or `opts` on `On` is non-nil and not a table). |
| `"app_required"` | `RegisterApp`, `PublishPost`, `PublishReply`, `QueryPosts`, `ListBoards` | `app` (or `opts.id`) is `nil`, non-string, or `""`. |
| `"invalid_app"` | `RegisterApp`, `PublishPost`, `PublishReply`, `QueryPosts`, `ListBoards`, `On`, `appHandle.*` | `app` fails strict slug check (`SanitizeSlug(app, 16) ~= app`, empty, or `> 16` B), or `appHandle` receives mismatched `opts.app ~= handle.id` / wrong-app target. |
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

#### Store Ingestion & Cert Admission Returns `(false, err)` / `(true, status)`
| Return | Origin | Trigger Condition |
|---|---|---|
| `(false, "bad cert")` | `Store.IngestCert` | `cert` is not a table. |
| `(false, "missing cert field")` | `Store.IngestCert` | Missing/invalid `author`, `kid`, `pub`, `ts`, or `sig`. |
| `(false, "future cert")` | `Store.IngestCert` | `cert.ts > now + MAX_SKEW_SECONDS`. |
| `(false, "invalid pubkey")` | `Store.IngestCert` | `KeyId(pub) ~= kid` or `ValidatePubKey(pub)` fails. |
| `(false, "bad cert signature")` | `Store.IngestCert` | `Crypto.Verify` fails on `CertSignString`. |
| `(false, "shadowed by direct key")` | `Store.AdmitKey` | `rdb.pins[author]` or existing `TRUST_DIRECT` cert holds a different `pub` for `author`. |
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
| `(false, "unauthorized delete")` | `Store.IngestEnvelope` | `D` targets a locally stored item (`rdb.envs[target]`) owned by a different `(author, kid)`. |
| `(false, "author quota exceeded")` | `Store.IngestEnvelope` | Per-app `P+R`, global `P+R`, `D`, or unattached-`V` quota exceeded for `author:kid`. |
| `(false, "key mismatch")` | `Store.IngestEnvelope` | Known cert exists for `(author, kid)` with `cert.pub ~= env.pub`. |
| `(false, "rejected key")` | `Store.IngestEnvelope` | `author:kid` present in session `idx.rejKeys`. |
| `(false, "missing key")` | `Store.IngestEnvelope` | Missing `pub`, `KeyId(pub) ~= kid`, or `ValidatePubKey(pub)` failed. |
| `(false, "invalid signature")` | `Store.IngestEnvelope` | `Crypto.Verify` fails on `EnvSignString`. |
| `(false, why or "key refused")` | `Store.IngestEnvelope` | `AdmitKey` refused the self-certifying key (e.g., `"shadowed by direct key"`). |

#### Wire Transport Returns `(false, err)` / `(true, status)`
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

---

## 7. Security, Privacy & Data-Handling Disclosures

### 7.1 Cryptographic Model & 189-bit $\mathbb{F}_p^*$ DLP Threat-Model Disclosure
* **Parameters & Signing:** `Crypto.lua` implements FIPS 180-4 SHA-256 and a 189-bit prime field $\mathbb{F}_p^*$ with a 128-bit prime-order subgroup $q$ derived from `SHA-256("AzNet-Schnorr-192-v1")`. Signatures use **RFC-6979-style** deterministic Schnorr nonces (`SHA-256("AzNet-Nonce-v1:" .. privRaw .. ":" .. pubRaw .. ":" .. tostring(message))`) and validate subgroup membership ($1 < Y < p-1$ and $Y^q \equiv 1 \pmod p$, cached up to `VALID_PUB_CACHE_MAX = 2000`).
* **Intended Security Goal:** Provides **anti-casual-in-game-Lua-spoofing** and **realm-local (`ScopeTag()`) attribution** across multi-hop gossip relays, paired with server-authenticated direct key pinning (`TRUST_DIRECT`).
* **Explicit Limitation:** A 189-bit prime field $\mathbb{F}_p^*$ is **NOT** resistant to offline Number Field Sieve (NFS) discrete-logarithm key recovery by a motivated external attacker.
* **Prohibited Uses:** `AzNet` signatures and identities **MUST NOT** be used for high-stakes authentication, guild-bank or financial/item escrow, account-level authorization, or any out-of-band / out-of-game security boundary.

### 7.2 Public Gossip Visibility & Privacy
* All `P`, `R`, `V`, and `D` payloads travel and persist as **unencrypted public plaintext** across addon channels (`GUILD`, `PARTY`/`RAID`/`INSTANCE_CHAT`, `WHISPER`, `BNET`) within the active `ScopeTag()`. Addons must never transmit secrets, private credentials, or sensitive PII over AzNet.
* Every envelope carries the author's normalized `"First Last"` name and `pub`/`kid`. `IsMuted` hides display and vote impact locally only; muted envelopes still store and relay so store digests converge.

### 7.3 `SavedVariables` Storage, Verification Ordering, Tombstones & Quotas
* **`AzNetDB` Layout:** `AzNetDB.cfg`, `AzNetDB.identity[me]` (stores `priv`, never exposed by `AzNet.Identity()`), and `AzNetDB.realms[scope]` (`certs`, `envs`, `peers`, `mutes`, `follows`, `pins`, `foreign`).
* **Cheap-First 11-Step `IngestEnvelope` & Post-Verify Promotion:** `Store.IngestEnvelope` validates envelope bounds (`#wire <= 1400`), `MakeEnvId`, negative cache (`idx.rej`), timestamp window (`TTL_SECONDS`, `MAX_SKEW_SECONDS`), duplicate/LWW-`V`, `O(1)` cert lookup/`rejKeys`, 6-bit PoW (`P`/`R`), `parsePayload` (explicit `app`, `R.root`/`R.parent` `^[%w_%-]+$` `<= 24` B), `D` target-author auth, and per-app + global `P+R`/`D`/unattached-`V` quotas **before** running `KeyId`, `ValidatePubKey`, `Crypto.Verify`, and `AdmitKey`. `cert.trust = TRUST_DIRECT` promotion happens **only after** `Crypto.Verify` passes (and emits `"cert"`).
* **Delete Tombstones (`D`):** Keyed by `(target, author, kid)`. Forged `D`s from another `(author, kid)` cannot hide genuine posts, overwrite genuine tombstones, or shadow genuine `P`s in `MissingForBloom`.
* **Retention & Fair-Share GC:** `GarbageCollect` purges expired items (`now - ts > TTL_SECONDS`), then evicts by **trust, score, kind, and creation-timestamp (`e.ts`)** ranking (`TRUST_DIRECT` strictly prioritized above `TTL_SECONDS`), applying per-app fair-share eviction so one noisy app cannot starve others out of `MAX_ENVS = 1500`.
* **UI & Secret Guards:** `SanitizeText` strips WoW UI escape codes (`|T`, `|A`, `|K`, `|H`, `|c`, `|r`) and truncates on UTF-8 codepoint boundaries; `Wire` and `Sync` guard chat, BNet (`ga.isOnline`, `ga.clientProgram`), friend (`info.connected`, `info.mobile`), and guild-roster (`online`) reads with `AzNet.IsSecret` / `AzNet.Plain`.

---

## 8. Debugging & Stability Policy

### 8.1 In-Game Diagnostics (`/aznet`, `AzNet.Stats()`, `AzNet.failures`)

| Command / Field | Behavior |
|---|---|
| `/aznet` | Prints `<ShortName>@<kid>`, envelope/cert counts, online/known peer counts, and TX/RX bytes. |
| `/aznet sync` | Calls `AzNet.SyncNow()` + `Wire.Flush()` and prints confirmation. |
| `/aznet gc` | Runs `Store.GarbageCollect()` immediately. |
| `/aznet peers` | Lists up to 10 known peers sorted by online status and `lastSeen`. |
| `/aznet on` / `/aznet off` | Enables or pauses mesh networking (`AzNetDB.cfg.enabled`). |
| `AzNet.Stats()` | Returns live counters (`envelopes`, `certs`, `peersKnown`, `peersOnline`, `queueDepth`, `framesSent`, `bytesSent`, `framesRecv`, `bytesRecv`, `rejectedSig`, `rejectedPoW`, `suppressedEcho`). |
| `AzNet.failures` | Dictionary populated on non-fatal `pcall` failures (`"ready"`, `"listener:" .. ev`, and `AzNet.Quiet` labels recording `"missing"` or `tostring(err)`) without throwing Lua errors. |

### 8.2 Versioning & Stability Policy

* **`API_VERSION` vs `VERSION`:** `AzNet.API_VERSION` (`1`) increments on breaking changes to the public Lua SDK contract; `AzNet.VERSION` (`1`) governs on-wire framing and `AzNetDB` storage schema.
* **Contractual Read-Only Tables:** `AzNet.LIMITS` and `appHandle.id` are plain Lua tables so `pairs(...)` works cleanly in Lua 5.1/5.3+. Third-party callers must treat them as read-only.
* **Forever-Only Scope:** AzNet targets WoW Forever `1.60.1` (`Interface: 16001`) exclusively as a standalone addon and maintains no multi-client or legacy backwards-compatibility shims.
* **Deferred Wire Kinds:** Current envelope kinds (`P`, `R`, `V`, `D`) and wire frame tags (`B`, `S`, `W`, `E`, `C`, `M`, `K`) are frozen for Wave 0/1; any new wire envelope kinds are deferred to a later wave.

### 8.3 Wire Protocol & Transport Reference (`AzNet1`)

All wire frames on prefix `"AzNet1"` stay `<= 250` bytes (`MAX_FRAME = 250`), tab-delimited (`\t`), and NUL-free. High-entropy binary fields (`kid`, `digest`, `pub`, `sig`, `bloom`, `buckets24`, `shardDig3`) use `Wire.Esc` (`b XOR 0x80`, escaping `\0`, `\1`, `\t`); prose uses `AzNet.PackText` (49-token `~<code>` dictionary escaping `~`, `\n`, `\t`, `|` -> `~/`, stripping `%z`, **without** escaping `\`).

| Frame | Wire Layout | Purpose |
|---|---|---|
| `B` | `B \t <ver><scope> \t kid_raw \t digest_raw \t count \t maxTs64 \t pub_raw \t buckets24_raw` | ~80 B presence & state beacon (`GUILD`, group, `BNET`, `WHISPER`). Carries 8-byte additive digest and 24-byte 8-bucket `(sum16, count8)` sketch enabling dual-mode 0-RTT/1-RTT peeling (pure superset `1..2`/bucket up to `<= 8` total w/ 64-bit digest verify, or symmetric delta `<= 1`/bucket missing with unique `bw`, `<= 8` missing, `<= 6` extra). |
| `S` | `S \t Q\|A \t digest_raw \t <idx>.<bits> \t <salt>:bloom128_raw \t addressee \t shardDig3_raw` | **`~154–165 B`** 7-field sharded 1,024-bit Bloom summary (`~154 B` unicast with `""` `addressee`; `~165 B` on `GUILD` with `"First Last"` `addressee`). `Q` requests missing items + return summary; `A` is a one-way answer; `shardDig3` carries `(shardSum16, shardCnt8)`. |
| `W` | `W \t id1,id2,... [\t addressee]` | Pull request for missing root post IDs (up to 10 IDs); appends `addressee` on `GUILD` (omitted on `WHISPER`/`BNET`). |
| `E` | `E \t P\|R\|V\|D \t author \t pub_raw \t ts64 \t pow \t sig_raw \t bodyWire` | Self-certifying signed CRDT envelope. |
| `C` | `C \t msgId \t idx \t total \t slice` | Multi-packet chunking & reassembly (`215 B` slice, up to `8` chunks = ~1,720 B max). |
| `M` | `M \t <len>:<payload> \t <len>:<payload> ...` | Packs multiple queued single-frame payloads for the same destination into one `<= 250 B` message. |
| `K` | `K \t author \t kid_raw \t ts64 \t pub_raw \t sig_raw` | Legacy self-signed key record (decoded on ingress only; never transmitted). |

* **Rate Limiter & Crowd Election:** Shared byte bucket (`140 B/s` sustained, `600 B` burst, `40 B` overhead/msg), `0.19 msg/s` (`3` burst) broadcast and whisper message buckets, `<= 5` distinct whisper targets/min, deterministic bridge election (`kActive = 0..3`, with `floor(1050 / gCrowd)%` 0-or-1 suppression when `gCrowd >= 15`), Trickle backoff, `2.0 ms/frame` verification budget, and `InLockdown()` outbound pause + `64`-frame inbound deferral.
