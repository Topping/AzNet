// mean of seeds per variant; paired deltas vs base (base: this folder's base_s1 + control lane g3/base_s2,3, same engine path)
const fs = require('fs'), path = require('path');
const dirs = [path.join(__dirname, 'g'), path.resolve(__dirname, '..', '..', 'control', 'sim', 'g3')];
const by = {};
for (const d of dirs) for (const f of fs.readdirSync(d).filter(f => f.endsWith('.json'))) {
  const v = f.replace(/_s\d\.json$/, ''), seed = f.match(/_s(\d)/)[1];
  if (d !== dirs[0] && v !== 'base' && v !== 'all-v2' && v !== 'all-v2+bnet560') continue;
  if (by[v] && by[v][seed]) continue;
  const o = JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
  const pc = o.perClient, F = o.ST.framing, cv = o.delivery.convergence.final;
  (by[v] = by[v] || {})[seed] = { pay: pc.payloadBps, chg: pc.chargedBps, msg: pc.msgPerSec, ctl: pc.controlBps, ctlMsg: pc.controlMsgPerSec,
    B: pc.byKindBps.B, S: pc.byKindBps.S, P: pc.byKindBps.P, R: pc.byKindBps.R, V: pc.byKindBps.V, conv: (cv.P + cv.R + cv.V) / 3, convV: cv.V,
    items: o.delivery.items.posts + o.delivery.items.replies + o.delivery.items.votes, whP99: pc.msgsP99.wh, pay99: pc.payloadP99 };
}
const keys = ['pay', 'chg', 'msg', 'ctl', 'ctlMsg', 'B', 'S', 'P', 'R', 'V', 'conv', 'items', 'whP99', 'pay99'];
const out = [];
for (const [v, seeds] of Object.entries(by)) {
  const r = { v, seeds: Object.keys(seeds).join('') };
  for (const k of keys) {
    const ss = Object.keys(seeds); r[k] = +(ss.reduce((a, s) => a + seeds[s][k], 0) / ss.length).toFixed(k === 'msg' || k === 'ctlMsg' || k === 'conv' ? 4 : 2);
    if (v !== 'base' && by.base) { const ps = ss.filter(s => by.base[s]); if (['pay', 'chg', 'msg', 'ctl', 'B', 'S'].includes(k)) r['d_' + k] = (100 * ps.reduce((a, s) => a + (seeds[s][k] - by.base[s][k]) / by.base[s][k], 0) / ps.length).toFixed(1) + '%'; }
  }
  out.push(r);
}
console.table(out.map(r => ({ v: r.v, s: r.seeds, pay: r.pay, d_pay: r.d_pay, chg: r.chg, d_chg: r.d_chg, msg: r.msg, d_msg: r.d_msg, ctl: r.ctl, d_ctl: r.d_ctl, B: r.B, S: r.S, conv: r.conv, items: r.items, whP99: r.whP99 })));
fs.writeFileSync(path.join(__dirname, 'summary.json'), JSON.stringify(out, null, 1));
