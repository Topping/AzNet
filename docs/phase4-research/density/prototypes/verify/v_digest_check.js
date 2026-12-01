'use strict';
const path=require('path'),fs=require('fs');
const host=require('./host.js');
(async()=>{const h=await host.create({});
 const keys=JSON.parse(fs.readFileSync(path.join(__dirname,'zero_set16.json'),'utf8'));
 await h.lua.global.set('KEYS',keys);
 console.log(await h.run(`local C=AzNet.Crypto local d={0,0,0,0}
 for i=1,#KEYS do local h=C.SHA256Raw(KEYS[i]) local b1,b2,b3,b4,b5,b6,b7,b8=h:byte(1,8)
 local w={b1*256+b2,b3*256+b4,b5*256+b6,b7*256+b8} for j=1,4 do d[j]=(d[j]+w[j])%65521 end end
 return ("%d keys, digest contribution %04x%04x%04x%04x"):format(#KEYS,d[1],d[2],d[3],d[4])`));
 h.close();})();
