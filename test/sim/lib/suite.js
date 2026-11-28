'use strict';
// Named run profiles: fixed sets of runs sized for a purpose.
//   quick     dev-loop check, well under a minute of wall time on this machine
//   standard  a few minutes: every preset, real-Lua runs of the small ones, one 100k-player realm
//   full      large-scale confidence: adds seeds, the 390-client Lua cold start and 100k clients
// Tasks run as parallel worker processes (lib/pool.js).

const A = { engine: 'abstract' }, L = { engine: 'lua' };
const t = (scenario, set, extra) => ({ scenario, set, label: `${scenario}${set.players ? ' ' + set.players : ''} [${set.engine}]`, ...extra });

const ABSTRACT_PRESETS = ['tiny-friends', 'single-guild', 'raid-night', 'capital-rush', 'low-adoption', 'bnet-bridge', 'launch-day', 'backlog-catchup', 'large-realm', 'multi-realm'];

const PROFILES = {
  quick: () => [
    t('tiny-friends', { ...L, duration: 300 }),
    t('single-guild', { ...L, duration: 240 }),
    ...ABSTRACT_PRESETS.map(p => t(p, { ...A, duration: 600 })),
    t('large-realm', { ...A, players: 30000, duration: 600 }),
  ],
  standard: () => [
    t('tiny-friends', L), t('single-guild', L), t('bnet-bridge', L), t('backlog-catchup', L), t('raid-night', L),
    ...ABSTRACT_PRESETS.map(p => t(p, A)),
    t('large-realm', { ...A, players: 100000 }, { memMB: 3000 }),
  ],
  full: () => [
    t('tiny-friends', L), t('single-guild', L), t('bnet-bridge', L), t('backlog-catchup', L), t('raid-night', L), t('capital-rush', L),
    t('launch-day', { ...L, players: 1300, duration: 600 }),
    ...[1, 2, 3].flatMap(seed => ABSTRACT_PRESETS.map(p => t(p, { ...A, seed }))),
    t('large-realm', { ...A, players: 100000 }, { memMB: 3000 }),
    t('large-realm', { ...A, players: 100000, 'adoption.rate': 1, duration: 600 }, { memMB: 18000, heapMB: 24000 }),
  ],
};

const COLS = ['adopters', 'conv.posts', 'conv.votes', 'conv.certs', 'tx.avg', 'msg60.p99', 'wtargets.p99', 'srv.per-adopter', 'amp.deliv/needed', 'throttled', 'whisper.offline', 'budgets.failed', 'wall.s'];

module.exports = { PROFILES, COLS };
