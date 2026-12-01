'use strict';
// Named run profiles: fixed sets of runs sized for a purpose.
//   quick     dev-loop check, about 30 s of wall time on this machine (24 logical cores)
//   standard  a few minutes: every preset, real-Lua runs of the small ones, one 100k-player realm,
//             the entangled-realm gate at 10,000 online
//   full      large-scale confidence: adds seeds, the 390-client Lua cold start and 100k clients
// Tasks run as parallel worker processes (lib/pool.js).
//
// Every profile also carries the entangled-realm gate (see entangled() below): the adoption ladder at a fixed
// realm (scaling: 'adoption'), a mesh-size sweep at fixed local degree (scaling: 'mesh'), one probe for the
// micro: budgets and real-Lua runs of the preset. run.js turns the groups into growth exponents.

const A = { engine: 'abstract' }, L = { engine: 'lua' };
const t = (scenario, set, extra) => ({ scenario, set, label: `${scenario}${set.players ? ' ' + set.players : ''} [${set.engine}]`, ...extra });

const E = 'entangled-realm';
const LADDER = [0.01, 0.05, 0.2, 0.5, 1];
// players: realm population of the ladder (online ~ half of it); mesh: populations at adoption 0.2.
function entangled({ players, mesh, duration, probe, lua, variants }) {
  const d = duration ? { duration } : {};
  const big = (a, p) => (a * p > 8000 ? { memMB: Math.round(120 + a * p * 0.06), heapMB: Math.round(1.6 * (120 + a * p * 0.06)) } : {});
  return [
    ...LADDER.map(a => ({ scenario: E, set: { ...A, ...d, players, 'adoption.rate': a }, label: `${E} ${players} a=${a} [abstract]`, group: 'ladder', scaling: 'adoption', ...big(a, players) })),
    ...mesh.map(p => ({ scenario: E, set: { ...A, ...d, players: p, 'adoption.rate': 0.2 }, label: `${E} ${p} a=0.2 mesh [abstract]`, group: 'mesh', scaling: 'mesh', ...big(0.2, p) })),
    ...(variants || []).map(([name, set]) => ({ scenario: name, set: { ...A, ...d, players, 'adoption.rate': 0.2, ...set }, label: `${name} ${players} a=0.2${Object.entries(set).map(([k, v]) => ' ' + k.replace(/^bnet\./, '') + '=' + v).join('')} [abstract]` })),
    { scenario: E, set: { ...A, ...probe.set }, label: `${E} probe ${probe.set.players} a=${probe.set['adoption.rate']}`, probe: { seeds: probe.seeds } },
    ...lua.map(l => ({ scenario: E, set: { ...L, ...l }, label: `${E} ${l.players || 20000} a=${l['adoption.rate']}${l.duration ? ' ' + l.duration + 's' : ''} [lua]` })),
  ];
}

const ABSTRACT_PRESETS = ['tiny-friends', 'single-guild', 'raid-night', 'capital-rush', 'low-adoption', 'bnet-bridge', 'launch-day', 'backlog-catchup', 'large-realm', 'multi-realm'];

const PROFILES = {
  quick: () => [
    t('tiny-friends', { ...L, duration: 300 }),
    t('single-guild', { ...L, duration: 240 }),
    ...ABSTRACT_PRESETS.map(p => t(p, { ...A, duration: 600 })),
    t('large-realm', { ...A, players: 30000, duration: 600 }),
    ...entangled({ players: 4000, mesh: [2000, 4000, 8000, 16000], duration: 600,
      probe: { set: { players: 2000, 'adoption.rate': 0.2 }, seeds: 4 }, lua: [{ players: 2000, 'adoption.rate': 0.05, duration: 300 }] }),
  ],
  standard: () => [
    t('tiny-friends', L), t('single-guild', L), t('bnet-bridge', L), t('backlog-catchup', L), t('raid-night', L),
    ...ABSTRACT_PRESETS.map(p => t(p, A)),
    t('large-realm', { ...A, players: 100000 }, { memMB: 3000 }),
    ...entangled({ players: 20000, mesh: [5000, 10000, 20000, 40000],
      variants: [['entangled-realm-low', {}], ['entangled-realm-high', {}],
        ...[0.1, 0.3].flatMap(r => [0.1, 0.3].map(f => [E, { 'bnet.crossRealmShare': r, 'bnet.crossFactionShare': f }]))],
      probe: { set: { players: 4000, 'adoption.rate': 0.2 }, seeds: 8 }, lua: [{ 'adoption.rate': 0.01 }, { players: 4000, 'adoption.rate': 0.1, duration: 600 }] }),
  ],
  full: () => [
    t('tiny-friends', L), t('single-guild', L), t('bnet-bridge', L), t('backlog-catchup', L), t('raid-night', L), t('capital-rush', L),
    t('launch-day', { ...L, players: 1300, duration: 600 }),
    ...[1, 2, 3].flatMap(seed => ABSTRACT_PRESETS.map(p => t(p, { ...A, seed }))),
    t('large-realm', { ...A, players: 100000 }, { memMB: 3000 }),
    t('large-realm', { ...A, players: 100000, 'adoption.rate': 1, duration: 600 }, { memMB: 18000, heapMB: 24000 }),
    ...entangled({ players: 20000, mesh: [5000, 10000, 20000, 40000, 80000],
      variants: [['entangled-realm-low', {}], ['entangled-realm-high', {}],
        ...[0.1, 0.3].flatMap(r => [0.1, 0.3].map(f => [E, { 'bnet.crossRealmShare': r, 'bnet.crossFactionShare': f }]))],
      probe: { set: { players: 4000, 'adoption.rate': 0.2 }, seeds: 16 }, lua: [{ 'adoption.rate': 0.01 }, { 'adoption.rate': 0.05 }] }),
  ],
  exploratory: () => {
    const big = (a, p) => (a * p > 8000 ? { memMB: Math.round(120 + a * p * 0.06), heapMB: Math.round(1.6 * (120 + a * p * 0.06)) } : {});
    return [
      ...LADDER.map(a => ({
        scenario: 'entangled-realm-scaled',
        set: { ...A, players: 20000, 'adoption.rate': a },
        label: `entangled-realm-scaled 20000 a=${a} [abstract]`,
        group: 'scaled-ladder', scaling: 'adoption',
        ...big(a, 20000),
      })),
      t('mixed-version', A),
      t('multiapp-noisy', A),
      { scenario: 'multiapp-niche', set: A, label: 'multiapp-niche D3 [abstract]' },
      { scenario: 'multiapp-niche', set: { ...A, relayPolicy: 'installers' }, label: 'multiapp-niche D2 [abstract]' },
      { scenario: 'multiapp-raidnight', set: A, label: 'multiapp-raidnight realm [abstract]', memMB: 2400, heapMB: 3800 },
      { scenario: 'multiapp-raidnight', set: { ...A, 'activity.apps.1.scope': 'group' }, label: 'multiapp-raidnight group [abstract]', memMB: 2200, heapMB: 3500 },
      t('multiapp-sybil-slugs', A),
      t('multiapp-store-full', A),
    ];
  },
  exploratoryQuick: () => [
    ...[0.2, 0.5, 1].map(a => ({
      scenario: 'entangled-realm-scaled',
      set: { ...A, players: 4000, duration: 600, 'adoption.rate': a },
      label: `entangled-realm-scaled 4000 a=${a} [abstract]`,
      group: 'scaled-ladder', scaling: 'adoption',
    })),
    t('mixed-version', { ...A, players: 1000, duration: 300 }),
    t('multiapp-noisy', { ...A, players: 1000, duration: 300 }),
    t('multiapp-niche', { ...A, players: 1000, duration: 300 }),
  ],
};

const COLS = ['adopters', 'conv.posts', 'conv.votes', 'conv.certs', 'tx.avg', 'msg60.p99', 'wtargets.p99', 'srv.per-adopter', 'amp.deliv/needed', 'throttled', 'whisper.offline', 'budgets.failed', 'wall.s'];

module.exports = { PROFILES, COLS };
