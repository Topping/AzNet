'use strict';
// Fetch every Prat-3.0 SavedVariables file listed in prat_list.tsv (public GitHub search results) via raw.githubusercontent.com
const fs = require('fs'), path = require('path');
const OUT = path.join(__dirname, 'raw', 'chat2'); fs.mkdirSync(OUT, { recursive: true });
const rows = [...new Set(fs.readFileSync(path.join(__dirname, 'prat_list.tsv'), 'utf8').trim().split('\n'))].map((l) => l.split('\t'));
(async () => {
  let i = 0; const src = [];
  for (const [repo, p] of rows) {
    i++; const id = 'p' + String(i).padStart(3, '0');
    const url = `https://raw.githubusercontent.com/${repo}/HEAD/${p.split('/').map(encodeURIComponent).join('/')}`;
    const f = path.join(OUT, id + '.lua');
    let st = 'cached';
    if (!fs.existsSync(f)) { try { const r = await fetch(url); st = r.status; if (r.status === 200) fs.writeFileSync(f, Buffer.from(await r.arrayBuffer())); } catch (e) { st = 'err'; } }
    // group = repo + character directory (…/<Realm>/<Char>/SavedVariables/file)
    const parts = p.split('/'); const grp = repo + '/' + parts.slice(Math.max(0, parts.length - 4), parts.length - 2).join('/');
    src.push([id, st, repo, p, grp].join('\t'));
  }
  fs.writeFileSync(path.join(OUT, 'sources.tsv'), src.join('\n') + '\n');
  console.log('done', i);
})();
