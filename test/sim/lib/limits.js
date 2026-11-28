'use strict';
// Client / server limits on addon messages, as data. Both engines ask the same
// ClientLimits object before every send, so the rules are applied identically
// to the real Lua and to the abstract model.
//
// `forever` is the owner's target client (WoW Forever 1.60.1, which runs the
// retail 12.x UI/API). Each profile lists which of its values were verified
// in-game and which are inferred; the report prints the unverified ones.

const { CH } = require('./world');

// Enum.SendAddonMessageResult values the addon's Wire.lua distinguishes.
const RESULT = { OK: 0, THROTTLE: 3, INVALID_CHAT_TYPE: 4, GENERAL_ERROR: 9 };

const PROFILES = {
  forever: {
    label: 'WoW Forever 1.60.1 (retail 12.x API)',
    yell: false,                        // SendAddonMessage(..., "YELL") returns InvalidChatType
    prefixBucket: { burst: 10, perSec: 1, whisperExemptOutsideInstance: true, bnetExempt: true },
    offlineWhisperFails: true,          // TargetOffline result + system error line
    lockdownBlocksSends: true,          // no addon comms during an active encounter
    maxFrame: 255, bnetMaxFrame: 4078,
    verified: ['YELL returns InvalidChatType (4)', 'per-prefix bucket of 10 on GUILD with AddonMessageThrottle (3)', 'whispers outside instances are exempt from the bucket'],
    unverified: ['bucket refill of 1 message/s', 'bucket applies to PARTY/RAID and to whispers inside instances', 'Battle.net game data is exempt from the bucket',
      'offline whisper returns a failure result', 'sends fail during an encounter (modelled as instanced group combat)'],
  },
  retail: { extends: 'forever', label: 'Retail 12.x' },
  'classic-yell': {
    label: 'Study variant: yell-range addon messages deliver (Classic behaviour)',
    yell: true,
    prefixBucket: { burst: 10, perSec: 1, whisperExemptOutsideInstance: true, bnetExempt: true },
    offlineWhisperFails: true, lockdownBlocksSends: false, maxFrame: 255, bnetMaxFrame: 4078,
    verified: [], unverified: ['everything: this profile is a what-if, not a client'],
  },
  none: {
    label: 'No client limits (pre-limits behaviour of this simulator)',
    yell: true, prefixBucket: null, offlineWhisperFails: false, lockdownBlocksSends: false, maxFrame: 255, bnetMaxFrame: 1000,
    verified: [], unverified: [],
  },
};

function resolveProfile(client) {
  const name = (client && client.limits) || 'forever';
  let p = PROFILES[name];
  if (!p) throw new Error(`Unknown client.limits profile "${name}" (have: ${Object.keys(PROFILES).join(', ')})`);
  if (p.extends) p = { ...PROFILES[p.extends], ...p };
  const out = { ...p, name, ...(client && client.overrides ? client.overrides : {}) };
  return out;
}

class ClientLimits {
  constructor(world, sc) {
    this.world = world;
    this.p = resolveProfile(sc.client);
    const n = world.nAdopters;
    const b = this.p.prefixBucket;
    this.tok = b ? new Float32Array(n).fill(b.burst) : null;
    this.tokAt = b ? new Float64Array(n) : null;
    this.counts = { throttled: 0, invalidChatType: 0, lockdownBlocked: 0, receiveOnlyBlocked: 0 };
    // Trial / veteran accounts can receive addon messages but not send them.
    this.receiveOnly = new Uint8Array(n);
    const share = (sc.adoption && sc.adoption.receiveOnlyShare) || 0;
    if (share > 0) {
      const { substream } = require('./rng');
      const rng = substream(sc.seed, 'receive-only');
      for (let s = 0; s < n; s++) if (rng() < share) this.receiveOnly[s] = 1;
    }
  }

  // Would the client API accept this send right now? Consumes a bucket token on success.
  check(player, chan, t) {
    const w = this.world, s = w.slot[player], p = this.p;
    if (this.receiveOnly[s]) { this.counts.receiveOnlyBlocked++; return RESULT.GENERAL_ERROR; }
    if (chan === CH.YELL && !p.yell) { this.counts.invalidChatType++; return RESULT.INVALID_CHAT_TYPE; }
    if (p.lockdownBlocksSends && w.combat[player] && w.instance[player]) { this.counts.lockdownBlocked++; return RESULT.GENERAL_ERROR; }
    const b = p.prefixBucket;
    if (b) {
      const exempt = (chan === CH.BNET && b.bnetExempt) || (chan === CH.WHISPER && b.whisperExemptOutsideInstance && !w.instance[player]);
      if (!exempt) {
        const tok = Math.min(b.burst, this.tok[s] + (t - this.tokAt[s]) * b.perSec);
        this.tokAt[s] = t;
        if (tok < 1) { this.tok[s] = tok; this.counts.throttled++; return RESULT.THROTTLE; }
        this.tok[s] = tok - 1;
      }
    }
    return RESULT.OK;
  }

  inEncounter(player) { return this.p.lockdownBlocksSends && this.world.combat[player] === 1 && this.world.instance[player] === 1; }
}

module.exports = { ClientLimits, PROFILES, RESULT, resolveProfile };
