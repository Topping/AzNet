'use strict';
// Client / server limits on addon messages. The profiles themselves are DATA shared with
// test/load-sim.js: test/loadsim/client-limits.json (forever = default, retail, classic-yell, none),
// including which values were verified in-game. This module only turns a profile into the checks
// both engines run before every send, so the rules are applied identically to the real Lua and
// to the abstract model.

const path = require('node:path');
const { CH } = require('./world');

const SHARED = require(path.join(__dirname, '..', '..', 'loadsim', 'client-limits.json'));

function resolveProfile(client) {
  const name = (client && client.limits) || SHARED.default || 'forever';
  const src = SHARED.profiles[name];
  if (!src) throw new Error(`Unknown client.limits profile "${name}" (have: ${Object.keys(SHARED.profiles).join(', ')})`);
  const t = src.prefixThrottle || {};
  const enforce = src.enforce !== false;
  const p = {
    name, label: (src.description || name).split(' - ')[0].slice(0, 120), enforce,
    yell: !!(src.yell && src.yell.delivers), yellResult: (src.yell && src.yell.result) || 4,
    prefixBucket: t.burst ? {
      burst: t.burst, perSec: t.perSec, result: t.result || 3,
      whisperExempt: (t.exemptChatTypes || []).includes('WHISPER'),
      exemptionLiftedInInstances: !!t.exemptionLiftedInInstances,
      bnetExempt: true,                 // Battle.net game data is a different API (simulator assumption)
    } : null,
    offlineWhisperFails: enforce && !!(src.offlineWhisper && src.offlineWhisper.result),
    offlineWhisperResult: (src.offlineWhisper && src.offlineWhisper.result) || 0,
    lockdownBlocksSends: enforce && !!(src.lockdown && src.lockdown.applies),
    lockdownResult: (src.lockdown && src.lockdown.result) || 11,
    restrictedResult: (src.restrictedAccounts && src.restrictedAccounts.result) || 9,
    maxFrame: (src.maxFrameBytes && src.maxFrameBytes.value) || 255,
    bnetBucket: (src.bnetThrottle && src.bnetThrottle.burst) ? {
      burst: src.bnetThrottle.burst, perSec: src.bnetThrottle.perSec, result: src.bnetThrottle.result || 3,
    } : null,
    bnetNumericResult: !!src.bnetNumericResult,
  };
  // Everything the data file does not mark as verified, plus this simulator's own assumptions.
  const unverified = [];
  for (const [key, v] of Object.entries(src)) {
    if (!v || typeof v !== 'object') continue;
    if (v.verified === false) unverified.push(key);
    else if (v.verified && typeof v.verified === 'object') for (const [k, ok] of Object.entries(v.verified)) if (!ok) unverified.push(`${key}.${k}`);
  }
  unverified.push('Battle.net game data exempt from the prefix throttle (simulator assumption)');
  if (p.lockdownBlocksSends) unverified.push('lockdown = combat phase of an instanced group (simulator assumption)');
  p.unverified = unverified;
  if (client && client.overrides) Object.assign(p, client.overrides);
  return p;
}

class ClientLimits {
  constructor(world, sc) {
    this.world = world;
    this.p = resolveProfile(sc.client);
    const n = world.nAdopters;
    const b = this.p.prefixBucket;
    this.tok = b ? new Float32Array(n).fill(b.burst) : null;
    this.tokAt = b ? new Float64Array(n) : null;
    const bb = this.p.bnetBucket;
    this.bnetTok = bb ? new Float32Array(n).fill(bb.burst) : null;
    this.bnetTokAt = bb ? new Float64Array(n) : null;
    this.counts = { throttled: 0, bnetThrottled: 0, invalidChatType: 0, lockdownBlocked: 0, receiveOnlyBlocked: 0 };
    // Trial / veteran accounts can receive addon messages but not send them.
    this.receiveOnly = new Uint8Array(n);
    const share = (sc.adoption && sc.adoption.receiveOnlyShare) || 0;
    if (share > 0) {
      const { substream } = require('./rng');
      const rng = substream(sc.seed, 'receive-only');
      for (let s = 0; s < n; s++) if (rng() < share) this.receiveOnly[s] = 1;
    }
  }

  // Would the client API accept this send right now? Returns 0 (and consumes a throttle token) or
  // the Enum.SendAddonMessageResult value the profile gives for the refusal.
  check(player, chan, t) {
    const w = this.world, s = w.slot[player], p = this.p;
    if (this.receiveOnly[s]) { this.counts.receiveOnlyBlocked++; return p.restrictedResult; }
    if (chan === CH.YELL && !p.yell) { this.counts.invalidChatType++; return p.yellResult; }
    if (p.lockdownBlocksSends && w.combat[player] && w.instance[player]) { this.counts.lockdownBlocked++; return p.lockdownResult; }
    if (chan === CH.BNET && this.bnetTok) {
      const bb = p.bnetBucket;
      const tok = Math.min(bb.burst, this.bnetTok[s] + (t - this.bnetTokAt[s]) * bb.perSec);
      this.bnetTokAt[s] = t;
      if (tok < 1) {
        this.bnetTok[s] = tok;
        this.counts.throttled++;
        this.counts.bnetThrottled++;
        if (p.enforce) return bb.result;
      } else this.bnetTok[s] = tok - 1;
    }
    const b = p.prefixBucket;
    if (b) {
      const exempt = (chan === CH.BNET && b.bnetExempt) ||
        (chan === CH.WHISPER && b.whisperExempt && !(b.exemptionLiftedInInstances && w.instance[player]));
      if (!exempt) {
        const tok = Math.min(b.burst, this.tok[s] + (t - this.tokAt[s]) * b.perSec);
        this.tokAt[s] = t;
        if (tok < 1) {
          this.tok[s] = tok;
          this.counts.throttled++;
          if (p.enforce) return b.result;     // profile "none" counts the overrun but lets the frame through
        } else this.tok[s] = tok - 1;
      }
    }
    return 0;
  }

  inEncounter(player) { return this.p.lockdownBlocksSends && this.world.combat[player] === 1 && this.world.instance[player] === 1; }
}

module.exports = { ClientLimits, PROFILES: SHARED.profiles, resolveProfile, THROTTLE_RESULT: 3 };
