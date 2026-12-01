// Real-text pool for the size-only "real text" variant: English test-split items of the text lane's corpus
// (sanitised raw text), one per line: kind \t hex(text). kinds: T title, B post body, R reply.
const fs = require('fs'), path = require('path');
const corpusPath = path.resolve(process.env.AZNET_TEXT_CORPUS || path.join(__dirname, '..', 'text', 'corpus.json'));
if (!fs.existsSync(corpusPath)) {
  console.error(`Missing unarchived text corpus: expected ${corpusPath} (set AZNET_TEXT_CORPUS if stored externally).`);
  process.exit(1);
}
const C = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
const out = [];
for (const x of C) {
  if (x.split !== 'test' || x.lang !== 'en') continue;
  const k = x.kind === 'title' ? 'T' : x.kind === 'body' ? 'B' : x.kind === 'reply' ? 'R' : null;
  if (!k || !x.text) continue;
  out.push(k + '\t' + Buffer.from(x.text, 'utf8').toString('hex'));
}
fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'data', 'realpool.txt'), out.join('\n') + '\n');
console.log('pool', out.length, ['T', 'B', 'R'].map(k => k + ':' + out.filter(l => l[0] === k).length).join(' '));
