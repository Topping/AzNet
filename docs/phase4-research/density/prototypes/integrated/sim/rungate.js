'use strict';
// Pure-Node replacement for rungate.sh (Windows sandbox bash.exe crashes with 0xC0000022).
// Runs base_s1, base-real_s1, int2/int3 (seeds 1-3), and int2/int3+bnet560 (seed 1) at bounded concurrency.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SIM_DIR = __dirname;
const G_DIR = path.join(SIM_DIR, 'g');
fs.mkdirSync(G_DIR, { recursive: true });
const doneFile = path.join(G_DIR, 'done.txt');
fs.writeFileSync(doneFile, '');

const jobs = [
  { o: 'base_s1', v: 'base', seed: 1 },
  { o: 'base-real_s1', v: 'base-real', seed: 1 },
  { o: 'int2_s1', v: 'int2', seed: 1 },
  { o: 'int3_s1', v: 'int3', seed: 1 },
  { o: 'int2_s2', v: 'int2', seed: 2 },
  { o: 'int3_s2', v: 'int3', seed: 2 },
  { o: 'int2_s3', v: 'int2', seed: 3 },
  { o: 'int3_s3', v: 'int3', seed: 3 },
  { o: 'int2+bnet560_s1', v: 'int2,bnet560', seed: 1 },
  { o: 'int3+bnet560_s1', v: 'int3,bnet560', seed: 1 },
];

const concArg = process.argv.find((a) => a.startsWith('--concurrency='));
const CONCURRENCY = Math.max(1, Number(concArg ? concArg.split('=')[1] : 4));

let idx = 0;
let active = 0;
let failed = 0;

function runNext() {
  while (active < CONCURRENCY && idx < jobs.length) {
    const job = jobs[idx++];
    active++;
    const jsonRel = path.join('g', `${job.o}.json`);
    const logPath = path.join(G_DIR, `${job.o}.log`);
    const logStream = fs.createWriteStream(logPath);
    const t0 = Date.now();
    const child = spawn(
      process.execPath,
      ['--max-old-space-size=6000', path.join(SIM_DIR, 'simint.js'), jsonRel, job.v, `seed=${job.seed}`, 'adoption.rate=1'],
      { cwd: SIM_DIR, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    child.stdout.pipe(logStream);
    child.stderr.pipe(logStream);
    child.on('close', (code) => {
      logStream.end();
      const sec = Math.round((Date.now() - t0) / 1000);
      const line = `${job.o} ${sec}s exit=${code}\n`;
      fs.appendFileSync(doneFile, line);
      process.stdout.write(line);
      if (code !== 0) failed++;
      active--;
      if (idx < jobs.length) runNext();
      else if (active === 0) {
        fs.appendFileSync(doneFile, 'ALLDONE\n');
        console.log(`ALLDONE (jobs=${jobs.length}, failed=${failed})`);
        if (failed > 0) process.exit(1);
      }
    });
  }
}

console.log(`Running ${jobs.length} integrated/sim/g jobs with concurrency=${CONCURRENCY}...`);
runNext();
