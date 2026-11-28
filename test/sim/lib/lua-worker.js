'use strict';
// Worker-thread entry for the multi-threaded Lua engine: runs one partition (see lib/lua-par.js).
const { parentPort, workerData } = require('node:worker_threads');

require('./lua-par').workerMain(parentPort, workerData)
  .catch((e) => parentPort.postMessage({ type: 'error', error: e.stack || String(e) }));
