'use strict';
const fs=require('fs'),path=require('path');
const HEAD=path.resolve(__dirname,'..','..','..','..','..');
const {LuaFactory}=require(path.join(HEAD,'node_modules','wasmoon'));
const SHIM_TEAM=fs.readFileSync(path.resolve(__dirname,'..','control','run.js'),'utf8').match(/const BIT_SHIM = `([\s\S]*?)`;/)[1];
const SHIM_FAST=`
local function s32(x) x = x & 0xffffffff; if x >= 0x80000000 then return x - 0x100000000 end; return x end
bit={band=function(a,b) return s32(math.tointeger(a)&math.tointeger(b)) end,
 bor=function(a,b) return s32(math.tointeger(a)|math.tointeger(b)) end,
 bxor=function(a,b) return s32(math.tointeger(a)~math.tointeger(b)) end,
 bnot=function(a) return s32(~math.tointeger(a)) end,
 lshift=function(a,n) return s32((math.tointeger(a)&0xffffffff)<<n) end,
 rshift=function(a,n) return s32((math.tointeger(a)&0xffffffff)>>n) end}
`;
const SHIM_COUNT=`
__n=0
local o=bit; bit={}
for k,f in pairs(o) do bit[k]=function(...) __n=__n+1 return f(...) end end
`;
(async()=>{
 for (const [name,shim,count] of [['team',SHIM_TEAM,false],['fast',SHIM_FAST,false],['nobit',null,false],['count',SHIM_FAST,true]]){
  const lua=await (new LuaFactory()).createEngine();
  if(shim) await lua.doString(shim);
  if(count) await lua.doString(SHIM_COUNT);
  await lua.doString(fs.readFileSync(path.join(HEAD,'test','wow-mock.lua'),'utf8'));
  await lua.doString(fs.readFileSync(path.join(HEAD,'Base.lua'),'utf8'));
  await lua.doString(fs.readFileSync(path.join(HEAD,'Crypto.lua'),'utf8'));
  const r=await lua.doString(`
   local C=AzNet.Crypto
   local msg="AzNet-BF:"..'Abc'..":".."abcdefghijkl:1790000000"
   local N=300
   local t0=os.clock(); for i=1,N do C.SHA256Raw(msg..i) end
   local ms=(os.clock()-t0)*1000/N
   local bf=C.BloomNew("Abc"); local t1=os.clock(); for i=1,180 do C.BloomAdd(bf,"abcdefghijkl:"..(1790000000+i)) end
   local b180=(os.clock()-t1)*1000
   return string.format("perSHA=%.4fms #msg=%d build180=%.1fms bitcalls/sha=%s", ms, #msg+3, b180, __n and (__n/(N+180)) or "-")`);
  console.log(name, r); lua.global.close();
 }
})();
