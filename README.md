# AzNet

**AzNet** is a standalone, serverless, peer-to-peer gossip transport, asymmetric cryptographic identity layer, and CRDT document store inside World of Warcraft (`Interface: 16001` — World of Warcraft Forever `1.60.1` only). It provides peer-to-peer networking, cryptographic identity, and decentralized persistence so compatible standalone social addons (such as **[iZeroth: Scrolls](https://github.com/Topping/iZeroth_Scrolls)**) and third-party community addons work without external servers, sidecars, or external addon dependencies.

## Highlights

* **Open-Source-Safe Cryptography & Ruleset Isolation:** Every player can read addon Lua source code, so shared secrets offer zero security. AzNet implements pure-Lua **FIPS 180-4 SHA-256**, **189-bit Schnorr digital signatures** (**RFC-6979-style** deterministic nonces via `SHA-256("AzNet-Nonce-v1:...")` and subgroup validation), **self-certifying envelopes** carrying the author's 24-byte public key, **ruleset + region scope binding** (`AzNet.ScopeTag()`, e.g. `"N3"`), server-authenticated `TRUST_DIRECT` key pinning (promoted only after signature verification), and **6-bit Hashcash Proof-of-Work** stamps.
* **189-bit $\mathbb{F}_p^*$ DLP Threat Model:** AzNet's 189-bit prime field (128-bit subgroup) is designed for anti-casual-in-game-Lua-spoofing and realm-local attribution across multi-hop gossip relays, paired with server-authenticated `TRUST_DIRECT` pinning. A 189-bit prime field $\mathbb{F}_p^*$ is **not** resistant to offline Number Field Sieve (NFS) discrete-logarithm key recovery by a motivated external attacker; AzNet identities **must not** be used for high-stakes authentication, guild-bank or item/financial escrow, account authorization, or any out-of-band financial trust boundary.
* **Cross-Faction & Cross-Guild Mesh Discovery:** Automatically discovers and bridges peers via `GUILD`, `PARTY`/`RAID`/`INSTANCE_CHAT`, Character Friends (`C_FriendList`), and **Battle.net (`C_BattleNet.SendGameData` / `BNSendGameData`)** — allowing even a single cross-faction Battle.net friendship to bridge Alliance and Horde meshes while bounding active bridges per client (`kActive = 0..3`, with mega-guild `floor(1050 / gCrowd)%` 0-or-1 suppression when `gCrowd >= 15`) so per-client traffic stays flat at any adoption level.
* **Wire-v2 Mask Framing, `AzText` Compression & `GCS` Gossip:** Online players' `SavedVariables` act as store-and-forward seeds. Wire-v2 pairs non-zero mask framing (`<= 250 B`, zero `NUL`), self-delimiting multi-item bundles, `CHUNK+` tail packing, and the static PPM-lite `AzText` range coder (`AzText.lua` + `AzTextModel_o2m.lua`, `~0.37` ratio on English text, instant kill switch via `AzNet.SetAzTextEnabled(false)`) with compact binary beacons (8-bucket `(sum16, count8)` sketch for 0-RTT/1-RTT peeling), Golomb-Coded Set (`GCS`) summaries (`~33 B` typical), keyed digests + `(scope, app)` partitions, and automatic dual-stack v1↔v2 fallback.
* **Multi-App Scoping, Ephemeral Messages & Fair Scheduling:** Supports explicit per-item delivery scopes (`"realm"`, `"guild"`, `"group"`, `"friends"`), unstored `E0` ephemeral messages (`SendEphemeral` / `OnEphemeral`), per-app DRR fair queuing (`V`/`D` attributed to target apps), author-first max-min GC with `70%` installed-app floor protection and `TRUST_DIRECT` retention priority, and receive-side soft quotas.
* **Polite Client-Safe Rate Limiting & Combat Lockdown Deferral:** Fixed per-client outbound budget (`140 B/s` sustained, `600 B` burst including `40 B/msg` overhead so peak 1s never exceeds `800 B`; `0.19 msg/s` broadcast and whisper buckets; `<= 5` distinct whisper targets/min), echo cancellation, pre-send offline-whisper guards, `2.0 ms/frame` verification budgeting, `issecretvalue` guards, and combat/encounter lockdown deferral during `InCombatLockdown()` / `IsEncounterInProgress()` (pausing outbound sends and background ticks while deferring inbound verification and event delivery in bounded `64`-entry queues, dropping excess frames).

## Commands & Developer SDK

* `/aznet` — Shows your `<First Last>@<KeyID>`, stored envelope/cert counts, online peers, and TX/RX stats.
* `/aznet peers` · `/aznet sync` · `/aznet gc` · `/aznet probe` · `/aznet on|off`
* Building on AzNet: see **[SDK.md](SDK.md)** for the full Lua API (`IsReady`, `OnReady`, `RegisterApp`, `PublishPost`, `PublishReply`, `Vote`, `Delete`, `SendEphemeral`, `OnEphemeral`, `QueryPosts`, `GetPost`, `GetReply`, `GetItem`, `GetThread`, `GetScore`, `ListBoards`, `Mute`, `Follow`, `Peers`, `Stats`, `IsEnabled`, `On`, `Off`, `RunPlatformProbe`) and **[WHITEPAPER.md](https://github.com/Topping/AzNet/blob/main/WHITEPAPER.md)** for protocol architecture.

## Verification & Launch Gate

AzNet includes a dual-engine realm & load simulation harness (`test/`, dev-only and excluded from packaged releases via `.pkgmeta`):

* `npm test` — Unit, SDK contract, cryptography, Wire-v2/`AzText`, and bridge tests.
* `npm run gate:quick` — Fast dev-loop budget & regression check.
* `npm run gate` — Full 10-step Phase 4 launch gate across 1–100% realm adoption (`GATE: PASS`, `26.2 B/s` mean TX at 20,000-player plateau; see **[docs/phase4-step2plus-status.md](https://github.com/Topping/AzNet/blob/main/docs/phase4-step2plus-status.md)** and live Forever `1.60.1` `/aznet probe` sign-off).

## License

Released under the [MIT License](LICENSE).
