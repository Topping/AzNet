# AzNet

**AzNet** is a serverless, peer-to-peer gossip transport, asymmetric cryptographic identity layer, and CRDT document store inside World of Warcraft (`Interface: 16001` — World of Warcraft Forever `1.60.1`). It provides "Layer 1" networking and decentralized persistence so social addons (like **[iZeroth: Scrolls](https://github.com/Topping/iZeroth_Scrolls)** and **[iZeroth: Yell](https://github.com/Topping/iZeroth_Yell)**) work without external servers or sidecars.

## Highlights

* **Open-Source-Safe Cryptography & Ruleset Isolation:** Every player can read addon Lua source code, so shared secrets offer zero security. AzNet implements pure-Lua **FIPS 180-4 SHA-256**, **189-bit Schnorr digital signatures** (deterministic RFC-6979 nonces and subgroup validation), **self-certifying envelopes** carrying the author's 24-byte public key, **ruleset + region scope binding** (`AzNet.ScopeTag()`, e.g. `"N3"`), server-authenticated `TRUST_DIRECT` key pinning, and **6-bit Hashcash Proof-of-Work** stamps.
* **Cross-Faction & Cross-Guild Mesh Discovery:** Automatically discovers and bridges peers via `GUILD`, `PARTY`/`RAID`/`INSTANCE_CHAT`, Character Friends (`C_FriendList`), and **Battle.net (`C_BattleNet.SendGameData` / `BNSendGameData`)** — allowing even a single cross-faction Battle.net friendship to bridge Alliance and Horde meshes while bounding active bridges per client (`kActive = 1..3`) and per mega-guild so per-client traffic stays flat at any adoption level.
* **8-Bucket Sketch Peeling & Sharded Bloom Gossip:** Online players' `SavedVariables` act as store-and-forward seeds. Compact 80-byte beacons carry a 24-byte 8-bucket `(sum16, count8)` sketch enabling **0-RTT symmetric single-item peeling**, backed by sharded 1,024-bit salted Bloom-filter summaries (`0` sync frames exchanged when digests match, and `< 1` idle Trickle frame per 5 minutes once settled).
* **Polite Client-Safe Rate Limiting & Zero Combat Overhead:** Fixed per-client outbound budget (`140 B/s` sustained, `600 B` burst including `40 B/msg` overhead so peak 1s never exceeds `800 B`; `0.19 msg/s` broadcast and whisper buckets; `<= 5` distinct whisper targets/min), `M` multi-item frame packing, echo cancellation, pre-send offline-whisper guards, `2.0 ms/frame` verification budgeting, `issecretvalue` guards, and full transmission pause during `InCombatLockdown()` / `IsEncounterInProgress()`.

## Commands & Developer SDK

* `/aznet` — Shows your `<First Last>@<KeyID>`, stored envelope/cert counts, online peers, and TX/RX stats.
* `/aznet peers` · `/aznet sync` · `/aznet gc` · `/aznet on|off`
* Building on AzNet: see **[SDK.md](SDK.md)** for the full Lua API (`PublishPost`, `PublishReply`, `Vote`, `Delete`, `QueryPosts`, `GetPost`, `GetThread`, `GetScore`, `ListBoards`, `Mute`, `Follow`, `Peers`, `Stats`, `On`) and **[WHITEPAPER.md](WHITEPAPER.md)** for protocol architecture.

## Verification & Launch Gate

AzNet includes a dual-engine realm & load simulation harness (`test/`, dev-only and excluded from packaged releases via `.pkgmeta`):

* `npm test` — Unit & cryptography/bridge tests (`test/aznet.test.js`, `test/aznet-bridges.test.js`).
* `npm run gate:quick` — Fast dev-loop budget & regression check.
* `npm run gate` — Full 9-step Phase 3 launch gate across 1–100% realm adoption (`GATE: PASS`; see **[docs/phase3-status.md](docs/phase3-status.md)** and **[test/baselines/viability-859b35f.md](test/baselines/viability-859b35f.md)**).

## License

Released under the [MIT License](LICENSE).
