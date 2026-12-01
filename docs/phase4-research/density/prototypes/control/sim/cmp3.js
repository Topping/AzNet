const fs = require('fs'), path = require('path');
const dir = path.join(__dirname, 'g3');
const by = {};
for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
  const o = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const v = f.replace(/_s\d\.json$/, ''), seed = f.match(/_s(\d)/)[1];
  const pc = o.perClient, F = o.ST.framing, cv = o.delivery.convergence.final;
  (by[v] = by[v] || {})[seed] = { pay: pc.payloadBps, chg: pc.chargedBps, msg: pc.msgPerSec, bn: pc.msgs.bn, wh: pc.msgs.wh, bc: pc.msgs.bc,
    whP99: pc.msgsP99.wh, ctl: pc.controlBps, ctlMsg: pc.controlMsgPerSec, B: pc.byKindBps.B, S: pc.byKindBps.S,
    msgPerEnv: (F.contentMsgs || 0) / (F.envTx || 1), envTx: F.envTx, conv: (cv.P + cv.R + cv.V) / 3, V: cv.V,
    items: o.delivery.items.posts + o.delivery.items.replies + o.delivery.items.votes,
    payPerMsg: F.payloadBytes / F.msgs };
}
const keys = ['pay', 'chg', 'msg', 'bn', 'wh', 'whP99', 'ctl', 'ctlMsg', 'B', 'S', 'msgPerEnv', 'payPerMsg', 'conv', 'items'];
const base = by['base'];
const rows = [];
for (const [v, seeds] of Object.entries(by)) {
  const r = { v, n: Object.keys(seeds).length };
  for (const k of keys) {
    const vals = Object.keys(seeds).map(s => seeds[s][k]);
    r[k] = (vals.reduce((a, b) => a + b, 0) / vals.length);
    // paired delta vs base on the same seeds
    if (v !== 'base' && base) {
      const d = Object.keys(seeds).filter(s => base[s]).map(s => (seeds[s][k] - base[s][k]) / base[s][k]);
      if (['pay', 'chg', 'msg', 'ctl', 'ctlMsg', 'msgPerEnv', 'B', 'S'].includes(k)) r['d_' + k] = (100 * d.reduce((a, b) => a + b, 0) / d.length).toFixed(1) + '%';
    }
    r[k] = +r[k].toFixed(k === 'msg' || k === 'bn' || k === 'wh' || k === 'ctlMsg' || k === 'msgPerEnv' || k === 'conv' ? 4 : 2);
  }
  rows.push(r);
}
rows.sort((a, b) => a.v.localeCompare(b.v));
console.table(rows.map(r => ({ v: r.v, n: r.n, pay: r.pay, d_pay: r.d_pay, chg: r.chg, d_chg: r.d_chg, msg: r.msg, d_msg: r.d_msg, ctl: r.ctl, d_ctl: r.d_ctl, ctlMsg: r.ctlMsg, B: r.B, S: r.S, msgPerEnv: r.msgPerEnv, d_mpe: r.d_msgPerEnv, conv: r.conv, items: r.items, whP99: r.whP99 })));
fs.writeFileSync(path.join(__dirname, 'g3_summary.json'), JSON.stringify(rows, null, 1));
