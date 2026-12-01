// Static Lua 5.1 compatibility scan of the prototype files (strings and comments stripped first).
const fs = require('fs');
const files = ['env2.lua', 'crypto3.lua', 'corpus.lua', 'v3test.lua'];
const bad = [[/\/\//, 'integer division //'], [/[^~=<>]=?\s*~\s*[^=]/, null], [/<<|>>/, 'shift operator'], [/(^|[^.\w])&([^&]|$)/, 'bitwise &'], [/\|/, 'bitwise |'],
  [/\bgoto\b/, 'goto'], [/::\w+::/, 'label'], [/string\.pack|string\.unpack/, 'string.pack'], [/\butf8\./, 'utf8 lib'], [/math\.type|math\.tointeger/, 'math.type'], [/table\.move/, 'table.move'], [/\b0x[0-9a-fA-F]+p/, 'hex float']];
let n = 0;
for (const f of files) {
  let s = fs.readFileSync(f, 'latin1');
  s = s.replace(/--\[\[[\s\S]*?\]\]/g, '').replace(/--[^\n]*/g, '').replace(/"(\.|[^"\\n])*"/g, '""').replace(/'(\.|[^'\\n])*'/g, "''");
  s.split('\n').forEach((l, i) => { for (const [re, what] of bad) if (what && re.test(l)) { n++; console.log(f + ':' + (i + 1) + ' ' + what + ': ' + l.trim()); } if (/[^~]~[^=]/.test(l)) { n++; console.log(f + ':' + (i + 1) + ' bitwise ~: ' + l.trim()); } });
}
console.log(n ? n + ' findings' : 'no Lua 5.2+ syntax found');
