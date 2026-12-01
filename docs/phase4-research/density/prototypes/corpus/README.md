# AzNet frame corpus (density team, member 1)

Every frame that left any client in three real-Lua simulator runs of the HEAD snapshot
(`..\..\aznet-head`, unmodified Base/Store/Wire/Sync; Crypto.lua replaced by the sim's host-backed stand-in, which
keeps every wire size: 24 B pub, 32 B sig, 6 B kid, real 6-bit PoW, real 1024-bit Bloom).

## Files

| file | what |
|---|---|
| `frames.jsonl` | one JSON object per frame sent (all three runs concatenated, `run` field) |
| `fields.jsonl` | same frames, same order, decoded with the addon's own decoders (join on `run` + `n`) |
| `runs/<run>.frames.jsonl`, `runs/<run>.fields.jsonl` | the per-run files the combined ones are made of |
| `runs/<run>.meta.json`, `runs/<run>.summary.json` | scenario overrides, engine stats, the simulator's own summary |
| `capture.js`, `decode.js`, `combine.js`, `runall.sh` | regeneration (below) |
| `audit.js` (+ `weigh.js`, `cats.js`, `mdtables.js`, `causes.js`, `escx.js`, `show.js`) | entropy audit and frame-fill analysis behind `docs/phase4-research/density/1-corpus-entropy.md`; outputs `audit.json` (pooled) and `audit_<run>.json` |

## Runs

| run | scenario | adopters | notes |
|---|---|---|---|
| `guild` | entangled-realm, players 2000, adoption 0.5, guildedShare 0.95, bnet degree 6, friend degree 8, posts 60, seed 1 | 1000 | guild-heavy world |
| `bnet` | entangled-realm, players 2000, adoption 0.5, guildedShare 0.3, bnet degree 30, friend degree 15, posts 60, seed 2 | 1000 | BNet-heavy world |
| `gate` | entangled-realm defaults (gate mix), players 2400, adoption 1.0, seed 3 | 2400 | closest to the launch-gate mix |

Sizes: guild 84,038 frames (13.7 MB on the wire), bnet 140,666 (23.0 MB), gate 244,391 (38.6 MB); total 469,095
frames, 75.3 MB. `frames.jsonl` 253 MB, `fields.jsonl` 301 MB. Each run's frame count equals the engine's own
`framesSent`, so the capture is complete. Channel mix by frames: BNET 57%, WHISPER 35%, GUILD/PARTY/RAID 8%.

All runs: 900 simulated seconds, step 0.25 s, `--engine lua`, one in-process wasmoon VM per adopter.
Synthetic content: app `scrolls`, board `tavern`, no tags, filler text drawn from the sim's 60-word list (59 distinct)
(`test/sim/lib/engine-lua.js` `filler`), names `P<n> Realm<r>` (10-11 chars; real Forever names are
13-18). Text and names are therefore NOT realistic; frame structure and all non-text fields are.

## frames.jsonl fields

| field | meaning |
|---|---|
| `run` | `guild` / `bnet` / `gate` |
| `n` | frame sequence number within the run (send order) |
| `t` | sim time of the send, seconds (the sender's `GetServerTime()` is `floor(t) + 1700000000`) |
| `from`, `fromName` | sender player index and the "First Last" name the chat server would show |
| `chan` | `GUILD`, `PARTY`, `RAID`, `WHISPER`, `BNET` |
| `to`, `toName` | receiver player index for WHISPER/BNET; -1 / null for broadcasts |
| `aud` | broadcasts only: number of online adopters in the audience (excl. sender) |
| `status` | `ok`; `nonAdopter` (unicast to a friend who does not run AzNet: left the client, nobody decodes it); `offline` |
| `len` | frame length in bytes (what `SendAddonMessage` / `BNSendGameData` got; the 40 B per-message charge is NOT included) |
| `tag` | `B`, `S`, `W`, `C`, `M`, or `EP`/`ER`/`EV`/`ED` for a single-frame envelope |
| `b64` | the exact frame bytes, base64 |
| `why` | per payload (one entry; M: one per part, in order; C: the chunked payload) the `Wire.Enqueue` call that queued it: `cause` = up to 3 stack frames in Sync/Store as `function@File:line<caller@File:line`, `pri` (1 HIGH own action, 2 NORMAL, 3 LOW sync), `serve` (1 = answer to a peer's summary), `dk` (dedup key: envelope id, `BEACON`, `BREP_<peer>`, `SA_`/`SQ_`...) |
| `guild` | sender's guild index (-1 = none) |

Useful causes: `Y.BroadcastEnvelope@Sync:730` own/relayed item push, `sendEnvelopeTo@Sync:1023` serve after a
summary, `@Sync:1546/1548` S answer, `Y.Tick@Sync:1839/1851` channel beacons, `Y.BeaconFriends@Sync:1145/1169/1183`
friend beacons, `forwardDirtyBridges@Sync:1243/1260` bridge beacons, `Y.RequestMissing@Sync:1036` W pulls,
`Y.Tick@Sync:1822` guild relay of a unicast-received item.
**Tail calls hide a frame:** `return Wire.Enqueue(...)` in `Y.SendSyncSummary` (1006/1009), `Y.EnqueueToPeer` (446)
and the beacon reply at 988 are Lua tail calls, so the recorded site is *their* caller: S requests show up as
`Y.Tick@Sync:1743/1776/1790/1801` or `handlePayload@Sync:1411`, beacon replies as `handlePayload@Sync:1349/1387/1408`.
Function names are the nearest preceding `function` line, so code inside anonymous closures is attributed to the
function above it; the line number is exact.

Bytes by site, pooled (`node causes.js`): serves `sendEnvelopeTo@1023` 68.6% of bytes / 59.9% of messages; S
requests (Tick 1743-1801 + 1411) ~12.3%; S answers 1548 3.5%; guild relay 1822 4.4%; all beacons ~11%; own
first-hop broadcasts `Y.BroadcastEnvelope@730` 0.4%.

## fields.jsonl fields

Common: `run`, `n`, `t`, `from`, `chan`, `to`, `tag`, `len`, `now` (= sender's server time).

* single payload frames (`B`, `S`, `W`, `E*`): `dec` = decoded object.
* `M`: `parts` = `[{len, hdr, tag, dec}]` (`hdr` = bytes of the `\t<len>:` part header).
* `C`: `msgId`, `i`, `tot`, `hdr` (bytes before the slice), `slice` (slice bytes). On the chunk that completes a
  reassembly (per sender, msgId, channel, receiver) also `assembled = {len, tag, dec}`.

`dec` by type (all strings are the addon's internal forms: Base64url for kid/pub/sig, hex for digests):

* `E`: `kind`, `author`, `kid` (derived = KeyId(pub)), `pub`, `ts`, `pow` (token), `powN` (its integer value),
  `sig`, `id` (Store.MakeEnvId), `itemKey`, `wire` (signed body string), `body`:
  P `{app, board, title, body, titlePacked, bodyPacked, tags}`, R `{app, root, parent, body, bodyPacked}`,
  V `{target, val}`, D `{target}`.
* `B`: `ver`, `scope`, `kid`, `digest`, `count`, `maxTs`, `pub`, `kidMatchesPub`, `bSums[8]`, `bCnts[8]`.
* `S`: `kind` (Q/A), `digest`, `shardIdx`, `shardBits`, `salt`, `saltN`, `bloomOnes` (set bits), `addressee`,
  `shardSum`, `shardCnt`, `bloomHex` (128 B as hex).
* `W`: `ids[]`, `addressee`.

## Loading

```js
// Node: stream it (the combined files are ~200 MB each)
const rl = require('readline').createInterface({ input: require('fs').createReadStream('frames.jsonl') });
rl.on('line', l => { const f = JSON.parse(l); const bytes = Buffer.from(f.b64, 'base64'); /* latin1: bytes.toString('latin1') */ });
```
```python
import json, base64
for line in open('frames.jsonl'):
    f = json.loads(line); raw = base64.b64decode(f['b64'])
```
Start with a single run file (`runs/guild.frames.jsonl`, ~45 MB) when iterating.

## Regenerating

```
cd <this folder>
./runall.sh                                   # the three captures, in parallel (~3-7 min wall)
node decode.js runs/guild.frames.jsonl runs/guild.fields.jsonl   # same for bnet, gate (~10-20 s each)
node combine.js                               # writes frames.jsonl / fields.jsonl with the run field
node audit.js > audit.json                    # numbers behind the report
```
Deterministic per seed (the sim is seeded; wasmoon pins the Lua string-hash seed).
