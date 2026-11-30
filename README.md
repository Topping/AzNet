# AzNet

**AzNet** is a standalone, serverless, peer-to-peer gossip transport, asymmetric cryptographic identity layer, and CRDT document store inside World of Warcraft (`Interface: 16001` — World of Warcraft Forever `1.60.1` only). It provides peer-to-peer networking, cryptographic identity, and decentralized persistence so compatible standalone social addons (such as **[iZeroth: Scrolls](https://github.com/Topping/iZeroth_Scrolls)**) and third-party community addons work without external servers, sidecars, or external addon dependencies.

## Highlights

* **Open-Source-Safe Cryptography & Ruleset Isolation:** Every player can read addon Lua source code, so shared secrets offer zero security. AzNet implements pure-Lua **FIPS 180-4 SHA-256**, **189-bit Schnorr digital signatures** (**RFC-6979-style** deterministic nonces via `SHA-256("AzNet-Nonce-v1:...")` and subgroup validation), **self-certifying envelopes** carrying the author's 24-byte public key, **ruleset + region scope binding** (`AzNet.ScopeTag()`, e.g. `"N3"`), server-authenticated `TRUST_DIRECT` key pinning (promoted only after signature verification), and **6-bit Hashcash Proof-of-Work** stamps.
* **189-bit $\mathbb{F}_p^*$ DLP Threat Model:** AzNet's 189-bit prime field (128-bit subgroup) is designed for anti-casual-in-game-Lua-spoofing and realm-local attribution across multi-hop gossip relays, paired with server-authenticated `TRUST_DIRECT` pinning. A 189-bit prime field $\mathbb{F}_p^*$ is **not** resistant to offline Number Field Sieve (NFS) discrete-logarithm key recovery by a motivated external attacker; AzNet identities **must not** be used for high-stakes authentication, guild-bank or item/financial escrow, account authorization, or any out-of-band financial trust boundary.
* **Cross-Faction & Cross-Guild Mesh Discovery:** Automatically discovers and bridges peers via `GUILD`, `PARTY`/`RAID`/`INSTANCE_CHAT`, Character Friends (`C_FriendList`), and **Battle.net (`C_BattleNet.SendGameData` / `BNSendGameData`)** — allowing even a single cross-faction Battle.net friendship to bridge Alliance and Horde meshes while bounding active bridges per client (`kActive = 0..3`, with mega-guild `floor(1050 / gCrowd)%` 0-or-1 suppression when `gCrowd >= 15`) so per-client traffic stays flat at any adoption level.
* **8-Bucket Sketch Peeling & Sharded Bloom Gossip:** Online players' `SavedVariables` act as store-and-forward seeds. Compact ~80-byte beacons carry a 24-byte 8-bucket `(sum16, count8)` sketch enabling **0-RTT / 1-RTT dual-mode 8-bucket peeling** (pure-superset `<= 2`/bucket up to `<= 8` total with 64-bit digest verification, or symmetric delta `<= 1`/bucket missing with unique `bw`, `<= 8` missing, and `<= 6` extra), backed by `~154–165 B` (`~154 B` unicast, `~165 B` `GUILD`) 7-field `S` frames carrying sharded 1,024-bit salted Bloom-filter summaries (`0` sync frames exchanged when digests match, and `< 1` idle Trickle frame per 5 minutes once settled).
* **Polite Client-Safe Rate Limiting & Combat Lockdown Deferral:** Fixed per-client outbound budget (`140 B/s` sustained, `600 B` burst including `40 B/msg` overhead so peak 1s never exceeds `800 B`; `0.19 msg/s` broadcast and whisper buckets; `<= 5` distinct whisper targets/min), `M` multi-item frame packing, echo cancellation, pre-send offline-whisper guards, `2.0 ms/frame` verification budgeting, `issecretvalue` guards, and combat/encounter lockdown deferral during `InCombatLockdown()` / `IsEncounterInProgress()` (pausing outbound sends and background ticks while deferring inbound verification and event delivery in bounded `64`-entry queues, dropping excess frames).

## Commands & Developer SDK

* `/aznet` — Shows your `<First Last>@<KeyID>`, stored envelope/cert counts, online peers, and TX/RX stats.
* `/aznet peers` · `/aznet sync` · `/aznet gc` · `/aznet on|off`
* Building on AzNet: see **[SDK.md](SDK.md)** for the full Wave 0 Lua API (`IsReady`, `OnReady`, `RegisterApp`, `PublishPost`, `PublishReply`, `Vote`, `Delete`, `QueryPosts`, `GetPost`, `GetReply`, `GetItem`, `GetThread`, `GetScore`, `ListBoards`, `Mute`, `Follow`, `Peers`, `Stats`, `IsEnabled`, `On`, `Off`) and **[WHITEPAPER.md](https://github.com/Topping/AzNet/blob/main/WHITEPAPER.md)** for protocol architecture.

## Verification & Launch Gate

AzNet includes a dual-engine realm & load simulation harness (`test/`, dev-only and excluded from packaged releases via `.pkgmeta`):

* `npm test` — Unit, SDK contract, cryptography, and bridge tests (`test/aznet-sdk.test.js`, `test/aznet.test.js`, `test/aznet-bridges.test.js`).
* `npm run gate:quick` — Fast dev-loop budget & regression check.
* `npm run gate` — Full 9-step Phase 3 launch gate across 1–100% realm adoption (`GATE: PASS`; see **[docs/phase3-status.md](https://github.com/Topping/AzNet/blob/main/docs/phase3-status.md)** and **[test/baselines/viability-859b35f.md](https://github.com/Topping/AzNet/blob/main/test/baselines/viability-859b35f.md)**).

## License

Released under the [MIT License](LICENSE).
