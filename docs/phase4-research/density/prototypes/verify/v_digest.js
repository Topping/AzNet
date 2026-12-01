'use strict';
// Wagner k-tree (k=16) zero-sum search on AzNet's additive digest: words = bytes 1-8 of SHA-256("<id>:<ts>"), summed mod 65521.
const crypto=require('crypto'), fs=require('fs'), path=require('path');
const args=process.argv.slice(2);
const noWrite=args.includes('--no-write');
const posArgs=args.filter(a=>!a.startsWith('--'));
const MOD=65521, K=16, LOG=Number(posArgs[0]||15), N=1<<LOG;
const B64='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
let hashes=0;
function words(key){hashes++;const h=crypto.createHash('sha256').update(key).digest();return [h.readUInt16BE(0)%MOD,h.readUInt16BE(2)%MOD,h.readUInt16BE(4)%MOD,h.readUInt16BE(6)%MOD];}
function rid(){let s='';const b=crypto.randomBytes(12);for(let i=0;i<12;i++)s+=B64[b[i]&63];return s;}
const t0=Date.now();
let lists=[];
for(let l=0;l<K;l++){const L=[];for(let i=0;i<N;i++){const key=rid()+':'+(1790000000+i);L.push({v:words(key),keys:[key]});}lists.push(L);}
for(let level=0;level<4;level++){
  const next=[];
  for(let i=0;i<lists.length;i+=2){
    const A=lists[i],B=lists[i+1];const idx=new Map();
    for(const b of B){const c=b.v[level];if(!idx.has(c))idx.set(c,[]);idx.get(c).push(b);}
    const M=[];
    for(const a of A){const want=(MOD-a.v[level])%MOD;const bs=idx.get(want);if(!bs)continue;
      for(const b of bs){M.push({v:a.v.map((x,j)=>(x+b.v[j])%MOD),keys:a.keys.concat(b.keys)});if(M.length>4*N)break;}}
    next.push(M);
  }
  lists=next;
  console.log('level',level+1,'list sizes',lists.map(L=>L.length).join(','));
}
const sol=lists[0].find(x=>x.v.every(c=>c===0));
console.log('hashes',hashes,'ms',Date.now()-t0,'solutions',lists[0].filter(x=>x.v.every(c=>c===0)).length);
if(sol){
  const check=[0,0,0,0];
  for(const k of sol.keys){const w=words(k);for(let j=0;j<4;j++)check[j]=(check[j]+w[j])%MOD;}
  if(noWrite){console.log('zero-sum set of',sol.keys.length,'item keys found (--no-write; check='+check.join(',')+')');}
  else{fs.writeFileSync(path.join(__dirname,'zero_set.json'),JSON.stringify(sol.keys));console.log('zero-sum set of',sol.keys.length,'item keys written');}
}
