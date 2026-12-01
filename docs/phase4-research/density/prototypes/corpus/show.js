const o=require(require('path').resolve(process.argv[2]));
for(const [k,v] of Object.entries(o.kinds)){console.log('==',k,'n',v.n,'bytes',v.totalBytes,'std',v.totalBitsStd,'state',v.totalBitsState,'real',v.totalBitsRealText,'tabs',v.tabs);for(const [f,r] of Object.entries(v.fields))console.log('  ',f.padEnd(14),String(r.bytes).padEnd(7),String(r.esc).padEnd(6),String(r.bitsStd).padEnd(8),String(r.bitsState).padEnd(8),r.realistic||'',r.note||'');}
console.log(JSON.stringify(o.extra));console.log(JSON.stringify(o.fill));
