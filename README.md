# AzNet

**AzNet** is a serverless, peer-to-peer gossip transport, asymmetric cryptographic identity layer, and CRDT document store inside World of Warcraft. It provides "Layer 1" networking and decentralized persistence so social addons (like **[iZeroth: Scrolls](https://github.com/Topping/iZeroth_Scrolls)** and **[iZeroth: Yell](https://github.com/Topping/iZeroth_Yell)**) work without external servers or sidecars.

## Highlights

* **Open-Source-Safe Cryptography:** Every player can read addon Lua source code, so shared secrets offer zero security. AzNet implements pure-Lua **FIPS 180-4 SHA-256**, **189-bit Schnorr digital signatures** (with deterministic RFC-6979 nonces and subgroup validation), server-authenticated `TRUST_DIRECT` key pinning, and **6-bit Hashcash Proof-of-Work** stamps.
* **Cross-Faction & Cross-Guild Mesh Discovery:** Automatically discovers and bridges peers via `GUILD`, `PARTY`/`RAID`, proximity city `YELL` beacons, Character Friends (`C_FriendList`), and **Battle.net (`BNSendGameData`)** — allowing even a single cross-faction Battle.net friendship to bridge Alliance and Horde meshes.
* **Store-and-Forward Bloom Gossip:** Online players' `SavedVariables` act as seeds for offline authors' posts using 1,024-bit salted Bloom-filter summaries (`0` packets exchanged when digests already match).
* **Zero Combat Overhead & Disconnect-Safe Rate Limiting:** 3-priority `600 B/s` token bucket, automatic multi-packet chunking, echo cancellation, `2.0 ms/frame` verification budgeting, `issecretvalue` guards, and full pause during `InCombatLockdown()`.

## Commands & Developer SDK

* `/aznet` — Shows your `@KeyID`, stored envelope/cert counts, online peers, and TX/RX stats.
* `/aznet peers` · `/aznet sync` · `/aznet gc` · `/aznet on|off`
* Building on AzNet: see **[SDK.md](SDK.md)** for the full Lua API (`PublishPost`, `PublishReply`, `Vote`, `Delete`, `QueryPosts`, `GetThread`, `On`).

## License

Released under the [MIT License](LICENSE).
