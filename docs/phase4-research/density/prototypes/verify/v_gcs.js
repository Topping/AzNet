'use strict';
const fs=require('fs'),path=require('path');
const HEAD=path.resolve(__dirname,'..','..','..','..','..');
const {LuaFactory}=require(path.join(HEAD,'node_modules','wasmoon'));
const runjs=fs.readFileSync(path.resolve(__dirname,'..','control','run.js'),'utf8');
const SHIM=runjs.match(/const BIT_SHIM = `([\s\S]*?)`;/)[1];
(async()=>{
 const lua=await (new LuaFactory()).createEngine();
 await lua.doString(SHIM);
 lua.global.set('__PROTO',fs.readFileSync(path.resolve(__dirname,'..','control','proto.lua'),'utf8'));
 await lua.doString('package.preload["proto"]=function() return load(__PROTO,"=proto.lua")() end');
 console.log(await lua.doString(fs.readFileSync(path.join(__dirname,'v_gcs.lua'),'utf8')));
 lua.global.close();
})().catch(e=>{console.error(e);process.exit(1)});
