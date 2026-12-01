'use strict';
// Scenario loading: defaults <- preset/file <- CLI overrides.
// A scenario is plain JSON; see test/sim/README.md for the field reference.

const fs = require('node:fs');
const path = require('node:path');

const SCENARIO_DIR = path.join(__dirname, '..', 'scenarios');

const DEFAULTS = {
  name: 'unnamed',
  description: '',
  seed: 1,
  players: 200,          // total characters in the population (adopters + non-adopters)
  duration: 600,         // simulated seconds
  step: 0.25,            // engine step (s); frames sent in step k are delivered in step k+1
  engine: 'auto',        // 'lua' | 'abstract' | 'auto' (lua up to luaMaxAdopters adopters)
  luaMaxAdopters: 3000,  // 3,000 real-Lua clients x 900 s take about a minute on 24 threads (lib/lua-par.js)
  luaRuntime: null,      // 'wasmoon' | 'fengari'; null = wasmoon when installed (see lib/lua-host.js)
  luaWorkers: 'auto',    // worker threads for the lua engine: number, or 'auto' (see lib/lua-par.js luaWorkerCount)
  luaMinPerWorker: 48,   // 'auto' only: fewest Lua clients per worker thread

  realms: { count: 1, allianceShare: 0.5, sizeSkew: 0 },

  // Only a fraction of players run AzNet. guildCorrelation > 0 clusters adoption inside guilds.
  // receiveOnlyShare: adopters on trial / veteran accounts, which can receive addon messages but not send.
  adoption: { rate: 1.0, guildCorrelation: 0.5, receiveOnlyShare: 0 },

  // Client / server addon-message rules: 'forever' (default), 'retail', 'classic-yell', 'none'.
  // See lib/limits.js; `overrides` patches individual fields of the profile.
  client: { limits: 'forever', overrides: null },

  // Heavy-tailed guild sizes: P(size) ~ size^-sizeAlpha on [minSize, maxSize].
  // `fixed` (array of sizes) bypasses the generator, e.g. [40] for a single guild.
  guilds: { guildedShare: 0.8, sizeAlpha: 1.6, minSize: 2, maxSize: 600, fixed: null },

  // Character friends (WHISPER): same faction, mostly same realm.
  friends: { meanDegree: 4, degreeSigma: 0.8, maxDegree: 100, inGuildShare: 0.4, closure: 0.3, crossRealmShare: 0 },

  // Battle.net friends (BNET): cross guild / faction / realm.
  bnet: { meanDegree: 5, degreeSigma: 0.9, maxDegree: 200, inGuildShare: 0.3, closure: 0.3, crossFactionShare: 0.3, crossRealmShare: 0.15 },

  // Temporary groups. Rates are formations per online player per hour.
  groups: {
    partyRatePerPlayerHour: 0.4, raidRatePerPlayerHour: 0.02,
    partySize: 5, raidSize: [10, 40],
    fromGuild: 0.4, fromFriends: 0.2,            // remaining seats are strangers (group finder)
    partyDurationMin: 25, raidDurationMin: 120,
    inInstanceShare: 0.8, crossRealm: true, crossFaction: false,
    scheduled: [],                               // [{ at, kind, size, count, guild: 'top', durationMin, fill }]
  },

  // Proximity. A "cell" is one yell-range neighbourhood (an AH, a quest hub, a road).
  world: {
    hubsPerFaction: 2, hubCells: 3, zones: 12, cellsPerZone: 6,
    hubShare: 0.45,                              // probability that a move ends in a capital hub
    dwellHubSec: 300, dwellWorldSec: 120,
    transitShare: 0.25, transitDwellSec: [3, 15], // passers-by: in range for seconds
    cellCap: 150,                                // players per yell-range cell before the realm "layers" it
    yellCrossFaction: false,
  },

  sessions: {
    initialOnline: 0.9,                          // share of population online at t=0
    meanSessionMin: 0,                           // 0 disables login/logout churn
    diurnal: { amplitude: 0, startHour: 20, peakHour: 21 },
    coldJoin: { share: 0, window: [0.1, 0.5] },  // adopters who first appear mid-run with empty stores
    afkShare: 0.08,
  },

  behaviour: {
    combat: { soloDuty: 0.2, soloBurstSec: 20, groupDuty: 0.5, groupBurstSec: 60, raidBurstSec: 240 },
  },

  // User activity. If `posts` is a number it is an exact count spread over activeWindow;
  // otherwise postsPerAdopterHour drives a Poisson process.
  activity: {
    posts: null, postsPerAdopterHour: 0.6,
    repliesPerPost: 2, votesPerPost: 6, popularitySigma: 1.0,
    replyTauSec: 180, voteTauSec: 90,
    posterZipf: 1.1, lurkerShare: 0.7,
    activeWindow: [0.02, 0.7],
    titleLen: [20, 70], bodyLenMean: 140, bodyLenSigma: 0.9, replyLenMean: 60,
    preseed: { posts: 0, votesPerPost: 0 },      // content already converged before t=0
    script: null,                                // [{ t, kind: 'P'|'R'|'V'|'VC'|'cold-login'|'logout'|'login'|'party' }] single events
    apps: null,                                  // optional array of per-app specs for multiapp-* scenarios
  },

  // Protocol constants. Applied to the real Lua where the addon exposes them
  // (Sync.BEACON_*, Sync.SYNC_PEER_COOLDOWN, Wire.RATE_*) and to the abstract model.
  protocol: {
    beaconGuildSec: null, beaconYellSec: null, beaconFriendsSec: null, syncPeerCooldown: null,
    rateBytesPerSec: null, burstBytes: null,
    maxEnvs: null, gcTarget: null, ttlSeconds: null,
  },

  // Relay policy for multi-app: 'all' (D3, default) or 'installers' (D2, only store/relay installed apps).
  relayPolicy: 'all',

  // Optional mixed-version cohorts: { cohorts: [{ id, share, strict, emitExt, extBeacon, extPostShare }] }
  versionMix: null,

  // The server only forwards addon frames to clients that registered the prefix.
  server: { deliverToNonAdopters: false },

  metrics: { sampleSec: 5, trackedPosts: 64, coldConvergeShare: 0.95, timelySec: 240 },

  trace: { enabled: true, maxNodes: 6000, maxClusters: 1500, maxMessages: 60000, featured: 6 },
};

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over || {})) {
    if (isObj(over[k]) && isObj(base[k])) out[k] = merge(base[k], over[k]);
    else out[k] = over[k];
  }
  return out;
}

function listPresets() {
  if (!fs.existsSync(SCENARIO_DIR)) return [];
  return fs.readdirSync(SCENARIO_DIR).filter(f => f.endsWith('.json')).map(f => f.replace(/\.json$/, '')).sort();
}

function readScenarioFile(nameOrFile) {
  let file = nameOrFile;
  if (!fs.existsSync(file)) file = path.join(SCENARIO_DIR, nameOrFile + '.json');
  if (!fs.existsSync(file)) {
    throw new Error(`Unknown scenario "${nameOrFile}". Presets: ${listPresets().join(', ')}`);
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw.extends) return merge(readScenarioFile(raw.extends), raw);
  if (!raw.name) raw.name = path.basename(file, '.json');
  return raw;
}

function parseValue(s) {
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (s !== '' && !isNaN(Number(s))) return Number(s);
  if (/^[[{]/.test(s)) { try { return JSON.parse(s); } catch (_) { /* fall through */ } }
  return s;
}

function setPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[parts[parts.length - 1]] = value;
}

function getPath(obj, dotted) {
  let o = obj;
  for (const p of dotted.split('.')) { if (o == null) return undefined; o = o[p]; }
  return o;
}

// overrides: { 'a.b': value, ... } applied last.
function loadScenario(nameOrFile, overrides = {}) {
  const sc = merge(structuredClone(DEFAULTS), nameOrFile ? readScenarioFile(nameOrFile) : {});
  for (const [k, v] of Object.entries(overrides)) setPath(sc, k, v);
  validate(sc);
  return sc;
}

function validate(sc) {
  const bad = (m) => { throw new Error('Invalid scenario: ' + m); };
  if (!(sc.players >= 2)) bad('players must be >= 2');
  if (!(sc.duration > 0)) bad('duration must be > 0');
  if (!(sc.adoption.rate > 0 && sc.adoption.rate <= 1)) bad('adoption.rate must be in (0, 1]');
  if (!(sc.realms.count >= 1)) bad('realms.count must be >= 1');
  if (!(sc.step > 0 && sc.step <= 1)) bad('step must be in (0, 1]');
  if (!['auto', 'lua', 'abstract'].includes(sc.engine)) bad('engine must be auto | lua | abstract');
  if (!['all', 'installers'].includes(sc.relayPolicy)) bad('relayPolicy must be all | installers');
}

module.exports = { DEFAULTS, loadScenario, listPresets, merge, setPath, getPath, parseValue, SCENARIO_DIR };
