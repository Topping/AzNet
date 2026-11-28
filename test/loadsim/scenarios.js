'use strict';
// Scenario tiers of the load simulator (selected with --tier <numPlayers>).

const SCENARIOS = [
  {
    label: '1. Small Niche (20 players)',
    numPlayers: 20, durationSec: 240,
    guilds: [{ name: 'A1', faction: 'Alliance' }, { name: 'H1', faction: 'Horde' }],
    hubWeights: [
      { zone: 'Stormwind', faction: 'Alliance', weight: 6 }, { zone: 'Elwynn', faction: 'Alliance', weight: 4 },
      { zone: 'Orgrimmar', faction: 'Horde', weight: 6 }, { zone: 'Barrens', faction: 'Horde', weight: 4 },
    ],
    charFriendDeg: 2, bnetBridges: 2,
    postsToPublish: 4, repliesToPublish: 6, votesToCast: 12, coldJoiners: 3,
  },
  {
    label: '2. Medium Community (80 players)',
    numPlayers: 80, durationSec: 240,
    guilds: [
      { name: 'A1', faction: 'Alliance' }, { name: 'A2', faction: 'Alliance' },
      { name: 'H1', faction: 'Horde' }, { name: 'H2', faction: 'Horde' },
    ],
    hubWeights: [
      { zone: 'Stormwind_AH', faction: 'Alliance', weight: 5 }, { zone: 'Ironforge', faction: 'Alliance', weight: 3 }, { zone: 'Tanaris', faction: 'Alliance', weight: 4 },
      { zone: 'Orgrimmar_AH', faction: 'Horde', weight: 5 }, { zone: 'Undercity', faction: 'Horde', weight: 2 }, { zone: 'Tanaris', faction: 'Horde', weight: 4 },
    ],
    charFriendDeg: 3, bnetBridges: 5,
    postsToPublish: 10, repliesToPublish: 20, votesToCast: 40, coldJoiners: 10,
  },
  {
    label: '3. Large Realm (200 players, 60 in SW/Org AH, 80-member guilds)',
    numPlayers: 200, durationSec: 240,
    guilds: [
      { name: 'MegaAlly', faction: 'Alliance' }, { name: 'SmallAlly', faction: 'Alliance' },
      { name: 'MegaHorde', faction: 'Horde' }, { name: 'SmallHorde', faction: 'Horde' },
    ],
    hubWeights: [
      { zone: 'Stormwind_AH', faction: 'Alliance', weight: 6 }, { zone: 'Ironforge', faction: 'Alliance', weight: 2 }, { zone: 'World_A1', faction: 'Alliance', weight: 4 },
      { zone: 'Orgrimmar_AH', faction: 'Horde', weight: 6 }, { zone: 'ThunderBluff', faction: 'Horde', weight: 2 }, { zone: 'World_H1', faction: 'Horde', weight: 4 },
    ],
    charFriendDeg: 3, bnetBridges: 10,
    postsToPublish: 16, repliesToPublish: 35, votesToCast: 80, coldJoiners: 25,
  },
  {
    label: '4. Huge Stress (500 players, 150-player Mega-Guilds & Crowded Capitals)',
    numPlayers: 500, durationSec: 240,
    guilds: [
      { name: 'AllyMega1', faction: 'Alliance' }, { name: 'AllyMega2', faction: 'Alliance' }, { name: 'AllyMid', faction: 'Alliance' },
      { name: 'HordeMega1', faction: 'Horde' }, { name: 'HordeMega2', faction: 'Horde' }, { name: 'HordeMid', faction: 'Horde' },
    ],
    hubWeights: [
      { zone: 'Stormwind_AH', faction: 'Alliance', weight: 6 }, { zone: 'Ironforge_AH', faction: 'Alliance', weight: 3 },
      { zone: 'World_EK', faction: 'Alliance', weight: 3 }, { zone: 'World_Kal', faction: 'Alliance', weight: 3 },
      { zone: 'Orgrimmar_AH', faction: 'Horde', weight: 6 }, { zone: 'Undercity', faction: 'Horde', weight: 2 },
      { zone: 'World_EK_H', faction: 'Horde', weight: 3 }, { zone: 'World_Kal_H', faction: 'Horde', weight: 4 },
    ],
    charFriendDeg: 4, bnetBridges: 20,
    postsToPublish: 25, repliesToPublish: 60, votesToCast: 150, coldJoiners: 50,
  },
];

module.exports = { SCENARIOS };
