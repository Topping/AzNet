'use strict';
// Deterministic world construction for the load simulator: players, guilds, zones, parties, friend graphs
// and the schedule of user actions. Pure function of (cfg) - every partition/worker rebuilds the identical
// world from the same seed, so no topology has to be shipped between threads.
//
// The order of rng() draws is part of the simulator's observable behaviour (seed 42 baselines depend on it):
// do not reorder.

const SIM_START = 1000.0;

function mulberry32(seed) {
  let state = seed;
  const fn = function () {
    let t = (state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  fn.getState = () => state;
  fn.setState = (s) => { state = s; };
  return fn;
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
      full: `P${i + 1} Forever`,           // Forever names are "First Last" (no realm)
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

  const world = {
    players, byName, byBnet, parties, events, rng,
    startTime: SIM_START,
    activityEndsAt: SIM_START + 25 + activeSpan, // upper bound of any scheduled action
    micro: null,
  };
  if (cfg.micro) applyMicro(world, cfg);
  return world;
}

// ---- micro-scenarios: exactly one injected event in an otherwise quiet network ------------------------
// The tier's normal activity and cold logins are squeezed into the first ~30% of the run (warm-up); the event
// is injected at 60%. Its network cost is the DIFFERENCE between the run with the event and the matching
// control run with the same seed: both are bit-identical up to the injection, so the difference is exactly
// what the event induced (attribution-free). Applied after all rng draws, so the topology is unchanged.
const MICRO = {
  // variant: control it is compared against (null = it is a control / standalone)
  control: null,            // warm-up only
  'control-voted': null,    // warm-up + player 1 upvotes the first post at 45%
  'control-absent': null,   // warm-up, the designated late player never logs in
  'control-leave': null,    // warm-up, the designated player logs out 30 s before the injection time
  idle: null,               // no user activity at all, everybody online from the start
  post: 'control',          // player 1 publishes one new post
  reply: 'control',         // player 1 replies to the first post
  vote: 'control',          // player 1 upvotes the first post
  votechange: 'control-voted', // player 1 flips its earlier upvote to a downvote
  roster: 'control',        // GROUP_ROSTER_UPDATE fires for the members of one party
  coldlogin: 'control-absent',   // the designated player logs in with an empty store
  offline: 'control-absent',     // ... and drops offline 12 s later, in the middle of being caught up
  syncedlogin: 'control-leave',  // the designated player logs back in 30 s after logging out
};

function applyMicro(world, cfg) {
  const variant = cfg.micro;
  if (!(variant in MICRO)) throw new Error(`unknown micro-scenario "${variant}"; available: ${Object.keys(MICRO).join(', ')}`);
  const { players, events, startTime: t0 } = world;
  const D = cfg.durationSec;
  const T = t0 + 0.6 * D;
  world.micro = { variant, control: MICRO[variant], injectAt: T, injectAtSec: 0.6 * D };
  if (variant === 'idle') {
    events.length = 0;
    for (const p of players) { p.cold = false; p.online = true; p.joinAt = t0; }
    world.activityEndsAt = t0;
    return;
  }
  const squeeze = (t) => t0 + (t - t0) * 0.4;
  for (const ev of events) ev.at = squeeze(ev.at);
  for (const p of players) if (p.cold) p.joinAt = squeeze(p.joinAt);
  world.activityEndsAt = squeeze(world.activityEndsAt);
  const X = players[players.length - 1]; // designated late / leaving player (one of the cold joiners)
  const act = (kind, extra) => events.push({ at: T, kind, idx: 9000, micro: true, actor: 0, target: 0, ...extra });
  switch (variant) {
    case 'post': act('post'); break;
    case 'reply': act('reply'); break;
    case 'vote': act('vote', { val: 1 }); break;
    case 'control-voted': events.push({ at: t0 + 0.45 * D, kind: 'vote', idx: 9001, micro: true, actor: 0, target: 0, val: 1 }); break;
    case 'votechange':
      events.push({ at: t0 + 0.45 * D, kind: 'vote', idx: 9001, micro: true, actor: 0, target: 0, val: 1 });
      act('vote', { val: -1, label: 'votechange' });
      break;
    case 'roster': act('roster'); break;
    case 'control-absent': X.joinAt = Infinity; break;
    case 'coldlogin': X.joinAt = T; break;
    case 'offline': X.joinAt = T; X.leaveAt = T + 12; break;
    case 'control-leave': X.leaveAt = T - 30; break;
    case 'syncedlogin': X.leaveAt = T - 30; X.rejoinAt = T; break;
    default: break;
  }
  events.sort((a, b) => a.at - b.at);
}

// Is player p online at simulated time t (after the presence changes of that step were applied)?
function isOnlineAt(p, t) {
  if (t < p.joinAt) return false;
  if (p.leaveAt !== undefined && t >= p.leaveAt) return p.rejoinAt !== undefined && t >= p.rejoinAt;
  return true;
}

function microVariantConfig(world, cfg, variant) {
  const D = cfg.durationSec;
  const T = world.startTime + 0.6 * D;
  const control = MICRO[variant];
  const X = world.players[world.players.length - 1];
  const act = (kind, extra) => ({ at: T, kind, idx: 9000, micro: true, actor: 0, target: 0, ...extra });
  let extraEvent = null, leaveAt, joinAt = X.joinAt, rejoinAt;
  switch (variant) {
    case 'post': extraEvent = act('post'); break;
    case 'reply': extraEvent = act('reply'); break;
    case 'vote': extraEvent = act('vote', { val: 1 }); break;
    case 'control-voted': extraEvent = { at: world.startTime + 0.45 * D, kind: 'vote', idx: 9001, micro: true, actor: 0, target: 0, val: 1 }; break;
    case 'votechange': extraEvent = act('vote', { val: -1, label: 'votechange' }); break;
    case 'roster': extraEvent = act('roster'); break;
    case 'control-absent': joinAt = Infinity; break;
    case 'coldlogin': joinAt = T; break;
    case 'offline': joinAt = T; leaveAt = T + 12; break;
    case 'control-leave': leaveAt = T - 30; break;
    case 'syncedlogin': leaveAt = T - 30; rejoinAt = T; break;
    default: break;
  }
  return { micro: { variant, control, injectAt: T, injectAtSec: 0.6 * D }, extraEvent, joinAt, leaveAt, rejoinAt };
}

module.exports = { buildWorld, mulberry32, isOnlineAt, MICRO, SIM_START, microVariantConfig };
