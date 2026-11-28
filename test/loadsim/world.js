'use strict';
// Deterministic world construction for the load simulator: players, guilds, zones, parties, friend graphs
// and the schedule of user actions. Pure function of (cfg) - every partition/worker rebuilds the identical
// world from the same seed, so no topology has to be shipped between threads.
//
// The order of rng() draws is part of the simulator's observable behaviour (seed 42 baselines depend on it):
// do not reorder.

const SIM_START = 1000.0;

function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildWorld(cfg) {
  const { numPlayers, durationSec, guilds, hubWeights, charFriendDeg, bnetBridges,
          postsToPublish, repliesToPublish, votesToCast, coldJoiners } = cfg;
  const rng = mulberry32(cfg.seed || 42);
  const simTime = SIM_START;

  const players = [];
  const byName = new Map();
  const byBnet = new Map();

  for (let i = 0; i < numPlayers; i++) {
    const faction = i < Math.floor(numPlayers * 0.55) ? 'Alliance' : 'Horde';
    // Assign guild (85% in a guild, 15% guildless)
    const facGuilds = guilds.filter(g => g.faction === faction);
    let guild = null;
    if (rng() < 0.85 && facGuilds.length > 0) {
      guild = facGuilds[i % facGuilds.length].name;
    }
    // Assign zone (Pareto-ish concentration: ~40% in capital city AH, rest spread across world zones)
    const facZones = hubWeights.filter(z => z.faction === faction || z.faction === 'Both');
    const totalW = facZones.reduce((s, z) => s + z.weight, 0);
    let pick = rng() * totalW, zone = facZones[0].zone;
    for (const z of facZones) {
      pick -= z.weight;
      if (pick <= 0) { zone = z.zone; break; }
    }
    const isColdJoiner = i >= numPlayers - coldJoiners;
    const p = {
      idx: i,
      name: `P${i + 1}`,
      full: `P${i + 1}-Forever`,
      realm: 'Forever',
      faction,
      guild,
      party: null,
      zone,
      gameAccountID: 1000 + i,
      cold: isColdJoiner,
      online: !isColdJoiner,
      joinAt: isColdJoiner ? simTime + 30 + rng() * (durationSec * 0.5) : simTime,
      charFriends: [],
      bnetFriends: [],
      rxQueue: [],      // frames delivered at the start of the next 0.25 s step
      rxUnsorted: false,
      vm: null,
    };
    players.push(p);
    byName.set(p.name, p);
    byBnet.set(p.gameAccountID, p);
  }

  // Form dungeon 5-man parties for ~20% of players
  const parties = new Map(); // partyId -> Player[]
  for (const fac of ['Alliance', 'Horde']) {
    const pool = players.filter(p => p.faction === fac);
    const nParties = Math.floor(pool.length * 0.04);
    for (let k = 0; k < nParties; k++) {
      const pid = `${fac}_party_${k}`;
      for (let m = 0; m < 5 && k * 5 + m < pool.length; m++) {
        pool[k * 5 + m].party = pid;
        if (!parties.has(pid)) parties.set(pid, []);
        parties.get(pid).push(pool[k * 5 + m]);
      }
    }
  }

  // Wire random same-faction character friends
  for (const p of players) {
    const sameFac = players.filter(x => x.faction === p.faction && x.idx !== p.idx);
    for (let c = 0; c < charFriendDeg && sameFac.length > 0; c++) {
      const other = sameFac[Math.floor(rng() * sameFac.length)];
      if (!p.charFriends.includes(other)) {
        p.charFriends.push(other);
        other.charFriends.push(p);
      }
    }
  }

  // Wire cross-faction Battle.net friends
  const ally = players.filter(p => p.faction === 'Alliance');
  const horde = players.filter(p => p.faction === 'Horde');
  for (let b = 0; b < bnetBridges && ally.length && horde.length; b++) {
    const a = ally[Math.floor(rng() * ally.length)];
    const h = horde[Math.floor(rng() * horde.length)];
    if (!a.bnetFriends.includes(h)) {
      a.bnetFriends.push(h);
      h.bnetFriends.push(a);
    }
  }

  // Schedule user activity across [0, durationSec * 0.7] (the final 30% is left for convergence drain)
  const activeSpan = durationSec * 0.7;
  const events = [];
  for (let i = 0; i < postsToPublish; i++) {
    events.push({ at: simTime + 5 + rng() * activeSpan, kind: 'post', idx: i });
  }
  for (let i = 0; i < repliesToPublish; i++) {
    events.push({ at: simTime + 20 + rng() * activeSpan, kind: 'reply', idx: i });
  }
  for (let i = 0; i < votesToCast; i++) {
    events.push({ at: simTime + 25 + rng() * activeSpan, kind: 'vote', idx: i });
  }
  events.sort((a, b) => a.at - b.at);

  return {
    players, byName, byBnet, parties, events, rng,
    startTime: SIM_START,
    activityEndsAt: SIM_START + 25 + activeSpan, // upper bound of any scheduled action
  };
}

module.exports = { buildWorld, mulberry32, SIM_START };
