'use strict';
// Shared path resolution for the AzNet test + simulation harness.
//
//   Addon Lua   : the repo itself (parent of test/) by default, so repo edits are what gets tested.
//                 Set AZNET_ADDON_DIR to test another copy (e.g. the live Interface/AddOns/AzNet folder).
//   fengari     : repo-local devDependency (`npm install`, pinned 0.1.5), falling back to the copy that
//                 ships with the Transit addon's tools (AZNET_TRANSIT_DIR overrides that location).
//   wow-mock.lua: test/wow-mock.lua (vendored from Transit), same fallback.
const fs = require('node:fs');
const path = require('node:path');

const REPO_DIR = path.resolve(__dirname, '..');
const ADDON_DIR = process.env.AZNET_ADDON_DIR ? path.resolve(process.env.AZNET_ADDON_DIR) : REPO_DIR;
const TRANSIT_DIR = process.env.AZNET_TRANSIT_DIR
  ? path.resolve(process.env.AZNET_TRANSIT_DIR)
  : path.resolve('f:/blizzard/World of Warcraft/_forever_/Interface/AddOns/Transit');

const AZNET_FILES = ['Base.lua', 'Crypto.lua', 'Store.lua', 'Wire.lua', 'Sync.lua'];

function loadFengari() {
  try {
    return { mod: require('fengari'), from: path.dirname(require.resolve('fengari/package.json')) };
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
  }
  const fallback = path.join(TRANSIT_DIR, 'tools', 'node_modules', 'fengari');
  try {
    return { mod: require(fallback), from: fallback };
  } catch (e) {
    throw new Error(
      'fengari not found. Run `npm install` in ' + REPO_DIR +
      ' (or set AZNET_TRANSIT_DIR to a Transit addon checkout with tools/node_modules). Tried: ' + fallback);
  }
}

function resolveWowMock() {
  const local = path.join(__dirname, 'wow-mock.lua');
  if (fs.existsSync(local)) return local;
  return path.join(TRANSIT_DIR, 'tools', 'test', 'wow-mock.lua');
}

const { mod: fengari, from: FENGARI_DIR } = loadFengari();
const WOW_MOCK_PATH = resolveWowMock();

function readAddonFile(name) {
  return fs.readFileSync(path.join(ADDON_DIR, name), 'utf8');
}

module.exports = {
  REPO_DIR, ADDON_DIR, TRANSIT_DIR, AZNET_FILES,
  fengari, FENGARI_DIR, WOW_MOCK_PATH,
  TEST_SEED: Number(process.env.AZNET_TEST_SEED || 2),
  readAddonFile,
  readWowMock: () => fs.readFileSync(WOW_MOCK_PATH, 'utf8'),
};
