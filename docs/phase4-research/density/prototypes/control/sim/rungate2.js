'use strict';
// Pure-Node replacement for rungate2.sh (Windows sandbox bash.exe crashes with 0xC0000022).
// Runs all 36 g3/ simulation jobs (12 variants x 3 seeds) at bounded concurrency.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SIM_DIR = __dirname;
const G3_DIR = path.join(SIM_DIR, 'g3');
fs.mkdirSync(G3_DIR, { recursive: true });
const doneFile = path.join(G3_DIR, 'done.txt');
fs.writeFileSync(doneFile, '');

const VARIANTS = ['base', 'bv1', 'slice240', 'all-v1', 'bcond', 'gcseq', 'm1', 'c4', 'tailm', 'all-v2', 'all-v2,bnet560', 'bnet560'];
const SEEDS = [1, 2, 3];
const jobs = [];
for (const seed of SEEDS) {
  for (const v of VARIANTS) {
    jobs.push({ o: `${v.replace(/,/g, '+')}_s${seed}`, v, seed });
  }
}

const concArg = process.argv.find((a) => a.startsWith('--concurrency='));
const CONCURRENCY = Math.max(1, Number(concArg ? concArg.split('=')[1] : 4));

let idx = 0;
let active = 0;
let failed = 0;

function runNext() {
  while (active < CONCURRENCY && idx < jobs.length) {
    const job = jobs[idx++];
    active++;
    const jsonRel = path.join('g3', `${job.o}.json`);
    const logPath = path.join(G3_DIR, `${job.o}.log`);
    const logStream = fs.createWriteStream(logPath);
    const t0 = Date.now();
    const child = spawn(
      process.execPath,
      ['--max-old-space-size=6000', path.join(SIM_DIR, 'simrun.js'), jsonRel, job.v, `seed=${job.seed}`, 'adoption.rate=1'],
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

console.log(`Running ${jobs.length} g3 jobs with concurrency=${CONCURRENCY}...`);
runNext();
