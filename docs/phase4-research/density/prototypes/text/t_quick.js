const K = require('./codecs.js'), D = require('./data.js');
const tr = D.units('train'), te = D.units('test');
const T = D.trainStreams(tr);
for (const order of [0,1,2,3]) {
  const t0=Date.now();
  const m = K.trainPPM(T, { order, minCtx: [0, 20, 40, 60], minSym: 2, escMul: 0.6 });
  let inb=0,outb=0,ok=0,n=0;
  for (const cat of ['post','reply','title','chat']) {
    let i2=0,o2=0;
    for (const u of te[cat]) { const e=K.ppmEncodeAC(m,u.fields); const d=K.ppmDecodeAC(m,e,u.fields.map(f=>f.m)); n++; if (d.every((b,i)=>b.equals(u.fields[i].b))) ok++; const L=u.fields.reduce((a,f)=>a+f.b.length,0); i2+=L; o2+=e.length; }
    process.stdout.write(`${cat} ${(100*o2/i2).toFixed(1)}%  `); inb+=i2; outb+=o2;
  }
  console.log(`| o${order} all ${(100*outb/inb).toFixed(1)}% bpc ${(8*outb/inb).toFixed(2)} ok ${ok}/${n} table`, K.ppmTableBytes(m), (Date.now()-t0)+'ms');
}
