'use strict';
// Runs all 7 verify/ scripts deterministically (using --no-write on v_digest.js so zero_set.json is preserved),
// archives stdout/stderr logs under verify/logs/, and writes verify/RESULTS.md.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const VERIFY_DIR = __dirname;
const LOGS_DIR = path.join(VERIFY_DIR, 'logs');
fs.mkdirSync(LOGS_DIR, { recursive: true });

const SCRIPTS = [
  { name: 'v_digest', args: ['v_digest.js', '--no-write'] },
  { name: 'v_digest_check', args: ['v_digest_check.js'] },
  { name: 'v_env', args: ['v_env.js'] },
  { name: 'v_gcs', args: ['v_gcs.js'] },
  { name: 'v_text', args: ['v_text.js'] },
  { name: 'v_text2', args: ['v_text2.js'] },
  { name: 'sha_time', args: ['sha_time.js'] },
];

const summaryLines = [];
const mdLines = [
  '# Density Prototype Verification Results (`verify/`)',
  '',
  `Generated: ${new Date().toISOString()}`,
  `Node: ${process.version}`,
  '',
  '| Script | Exit | Wall (ms) | Log |',
  '|---|---:|---:|---|',
];

let failed = 0;
for (const s of SCRIPTS) {
  const t0 = Date.now();
  const res = spawnSync(process.execPath, s.args, { cwd: VERIFY_DIR, encoding: 'utf8' });
  const ms = Date.now() - t0;
  const code = res.status == null ? 1 : res.status;
  if (code !== 0) failed++;
  const combined = (res.stdout || '') + (res.stderr ? (res.stdout ? '\n--- STDERR ---\n' : '') + res.stderr : '');
  fs.writeFileSync(path.join(LOGS_DIR, `${s.name}.log`), combined);
  const sumLine = `${s.name}: exit=${code} wallMs=${ms}`;
  summaryLines.push(sumLine);
  console.log(sumLine);
  mdLines.push(`| \`node ${s.args.join(' ')}\` | ${code} | ${ms} | \`logs/${s.name}.log\` |`);
}

mdLines.push('', '## Captured Outputs', '');
for (const s of SCRIPTS) {
  const body = fs.readFileSync(path.join(LOGS_DIR, `${s.name}.log`), 'utf8').trim();
  mdLines.push(`### \`${s.name}\``, '', '```', body, '```', '');
}

fs.writeFileSync(path.join(LOGS_DIR, 'summary.txt'), summaryLines.join('\n') + '\n');
fs.writeFileSync(path.join(VERIFY_DIR, 'RESULTS.md'), mdLines.join('\n'));
console.log(`ALL DONE (scripts=${SCRIPTS.length}, failed=${failed})`);
if (failed > 0) process.exit(1);
