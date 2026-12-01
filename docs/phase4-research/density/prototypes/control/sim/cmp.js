const fs = require('fs'), path = require('path');
const arg = process.argv[2] || 'g';
const dir = fs.existsSync(arg) ? arg : path.join(__dirname, arg);
const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
const rows = [];
for (const f of files) {
  const o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const pc = o.perClient, cv = o.delivery.convergence || {};
  rows.push({ run: f.replace('.json', ''), pay: pc.payloadBps.toFixed(2), chg: pc.chargedBps.toFixed(2), p99: pc.payloadP99.toFixed(1),
    msg: pc.msgPerSec.toFixed(4), bc: pc.msgs.bc.toFixed(4), wh: pc.msgs.wh.toFixed(4), bn: pc.msgs.bn.toFixed(4),
    whP99: pc.msgsP99.wh.toFixed(3), bcP99: pc.msgsP99.bc.toFixed(3),
    ctl: pc.controlBps.toFixed(2), ctlMsg: pc.controlMsgPerSec.toFixed(4), B: pc.byKindBps.B.toFixed(2), S: pc.byKindBps.S.toFixed(2),
    fin: cv.final ? ['P', 'R', 'V'].map(k => (100 * cv.final[k]).toFixed(1)).join('/') : '',
    items: JSON.stringify(o.delivery.items) });
}
rows.sort((a, b) => a.run.localeCompare(b.run));
console.table(rows);
