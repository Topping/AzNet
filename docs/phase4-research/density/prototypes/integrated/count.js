const fs=require('fs'),path=require('path'),rl=require('readline');
const run=process.argv[2];
if(!run){console.error('Usage: node count.js <gate|guild|bnet>');process.exit(1);}
const runsDir=path.resolve(process.env.AZNET_CORPUS_RUNS||path.join(__dirname,'..','corpus','runs'));
const fieldsFile=path.join(runsDir,run+'.fields.jsonl');
if(!fs.existsSync(fieldsFile)){console.error('Missing unarchived corpus input: expected '+fieldsFile+' (set AZNET_CORPUS_RUNS if stored externally).');process.exit(1);}
(async()=>{const it=rl.createInterface({input:fs.createReadStream(fieldsFile)});
const keys=new Set(); let S=0, sb={}, ones=0;
const decs=(f)=>{ if(f.tag==='M') return f.parts.map(p=>p.dec); if(f.tag==='C') return f.assembled?[f.assembled.dec]:[]; return [f.dec]; };
for await (const l of it){const f=JSON.parse(l); for(const d of decs(f)){ if(!d) continue; if(d.itemKey) keys.add(d.itemKey); if(d.t==='S'||d.bloomHex){S++; sb[d.shardBits]=(sb[d.shardBits]||0)+1; ones+=d.bloomOnes;} }}
console.log(run, 'keys',keys.size,'S',S,JSON.stringify(sb),'meanOnes',ones/S);})();
