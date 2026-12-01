'use strict';
// Build the sanitised corpus: extract items from raw forum/reddit/chat data, run AzNet's own
// Base.lua SanitizeText (in wasmoon) per field, split train/test by thread/source, write corpus.json.
// Item: { src, thread, kind: title|body|reply|chat, lang, text }  (text = sanitised, as signed)
const fs = require('fs'), path = require('path');
const HEAD = path.join(__dirname, '..', '..', 'aznet-head');
const { LuaFactory } = require(path.join(HEAD, 'node_modules', 'wasmoon'));
const RAW = path.join(__dirname, 'raw');

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', hellip: '...', mdash: '-', ndash: '-', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"' };
const decodeEnt = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
  if (e[0] === '#') { const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; }
  return ENT[e.toLowerCase()] ?? m;
});
function htmlToText(h) {
  h = h.replace(/<aside class="quote[\s\S]*?<\/aside>/g, ' ');          // drop quoted replies (duplicates)
  h = h.replace(/<blockquote[\s\S]*?<\/blockquote>/g, ' ');
  h = h.replace(/<div class="lightbox-wrapper[\s\S]*?<\/div>\s*<\/div>/g, ' ');
  h = h.replace(/<img[^>]*class="emoji[^"]*"[^>]*alt="([^"]*)"[^>]*>/g, '$1');
  h = h.replace(/<img[^>]*>/g, ' ');
  h = h.replace(/<br\s*\/?>/g, '\n').replace(/<\/(p|li|h\d|div|tr)>/g, '\n').replace(/<li>/g, '- ');
  h = h.replace(/<[^>]+>/g, '');
  h = decodeEnt(h);
  return h.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function mdToText(s) {
  s = decodeEnt(s);
  s = s.replace(/^>.*$/gm, '');                                  // quoted lines
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\((https?:[^)]*)\)/g, '$1');
  s = s.replace(/\*\*|__|~~|^#+\s*/gm, '').replace(/\\([*_#>\[\]()~-])/g, '$1');
  s = s.replace(/&#x200B;/g, '');
  return s.replace(/\n{3,}/g, '\n\n').trim();
}
const items = [];
const add = (src, thread, kind, lang, raw) => { if (raw && raw.trim()) items.push({ src, thread, kind, lang, raw }); };

// --- forums (Discourse): title -> title, first post -> body, later posts -> reply
for (const f of fs.readdirSync(path.join(RAW, 'forums'))) {
  const j = JSON.parse(fs.readFileSync(path.join(RAW, 'forums', f), 'utf8'));
  const [host, loc] = f.split('_');
  const src = `forum-${host}-${loc}`, thread = f.replace('.json', '');
  const lang = loc === 'en' ? 'en' : loc;
  add(src, thread, 'title', lang, decodeEnt(j.title));
  for (const p of j.posts) add(src, thread, p.n === 1 ? 'body' : 'reply', lang, htmlToText(p.cooked || ''));
}
// --- reddit (Arctic Shift): submission title/selftext, comments -> reply (thread = link_id / id)
for (const f of fs.readdirSync(path.join(RAW, 'reddit'))) {
  const sub = f.split('_')[0];
  const arr = JSON.parse(fs.readFileSync(path.join(RAW, 'reddit', f), 'utf8'));
  for (const x of arr) {
    if (f.includes('_posts')) {
      add('reddit-' + sub, 't3_' + x.id, 'title', 'en', decodeEnt(x.title || ''));
      const st = x.selftext || '';
      if (st && st !== '[removed]' && st !== '[deleted]') add('reddit-' + sub, 't3_' + x.id, 'body', 'en', mdToText(st));
    } else {
      const b = x.body || '';
      if (b && b !== '[removed]' && b !== '[deleted]') add('reddit-' + sub, x.link_id, 'reply', 'en', mdToText(b));
    }
  }
}
// --- chat (Prat-3.0 scrollback): lines with a player link; message text after the speaker
const unLua = (s) => s.replace(/\\(\d{1,3}|.)/g, (m, c) => (/^\d+$/.test(c) ? String.fromCharCode(+c) : c === 'n' ? '\n' : c));
const SRC2 = Object.fromEntries(fs.readFileSync(path.join(RAW, 'chat2', 'sources.tsv'), 'utf8').trim().split('\n').map((l) => { const c = l.split('\t'); return [c[0], c[4]]; }));
const seenChat = new Map();   // dedupe per character group (.lua and .lua.bak overlap)
for (const f of fs.readdirSync(path.join(RAW, 'chat2')).filter((x) => x.endsWith('.lua')).sort()) {
  const buf = fs.readFileSync(path.join(RAW, 'chat2', f), 'utf8');
  const grp = SRC2[f.replace('.lua', '')] || f;
  if (!seenChat.has(grp)) seenChat.set(grp, new Set());
  const seen = seenChat.get(grp);
  for (const line of buf.split('\n')) {
    const m = line.match(/^\s*"(.*)", -- \[\d+\]\s*$/) || line.match(/^\s*\["message"\] = "(.*)",\s*$/); if (!m) continue;
    const s = unLua(m[1]);
    const ip = s.indexOf('|Hplayer:'); if (ip < 0) continue;
    const ic = s.indexOf(': ', ip); if (ic < 0) continue;
    const msg = s.slice(ic + 2);
    if (seen.has(msg)) continue; seen.add(msg);
    add('chat', grp, 'chat', 'en', msg);
  }
}
// script-based language tag (overrides 'en' for Cyrillic/CJK/heavily accented text)
function langOf(t, dflt) {
  let cyr = 0, cjk = 0, hang = 0, lat = 0, acc = 0;
  for (const ch of t) { const c = ch.codePointAt(0); if (c >= 0x400 && c < 0x530) cyr++; else if (c >= 0x3040 && c < 0xA000) cjk++; else if (c >= 0xAC00 && c < 0xD7B0) hang++; else if (/[A-Za-z]/.test(ch)) lat++; else if (c >= 0xC0 && c < 0x250) acc++; }
  const n = cyr + cjk + hang + lat + acc; if (!n) return dflt;
  if (cyr / n > 0.3) return 'ru'; if (cjk / n > 0.2) return 'zh'; if (hang / n > 0.2) return 'ko';
  return dflt;
}
for (const it of items) it.lang = langOf(it.raw, it.lang);
const h32 = (str) => { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; };
(async () => {
  const lua = await new LuaFactory().createEngine();
  await lua.doString(fs.readFileSync(path.join(HEAD, 'Base.lua'), 'utf8'));
  const LIM = { title: [120, false], body: [900, true], reply: [500, true], chat: [255, false] };
  const out = [];
  for (const kind of Object.keys(LIM)) {
    const sel = items.filter((x) => x.kind === kind);
    lua.global.set('IN', sel.map((x) => x.raw.toWellFormed()));
    const res = await lua.doString(`local o = {} for i = 1, #IN do o[i] = AzNet.SanitizeText(IN[i], ${LIM[kind][0]}, ${LIM[kind][1]}) end return o`);
    sel.forEach((x, i) => {
      const t = res[i]; if (!t) return;
      const rawLen = Buffer.byteLength(x.raw), len = Buffer.byteLength(t);
      if (len > LIM[kind][0]) throw new Error('len');
      const test = (x.lang === 'en') && (h32(x.thread) % 4 === 0);
      out.push({ src: x.src, thread: x.thread, kind, lang: x.lang, split: x.lang === 'en' ? (test ? 'test' : 'train') : 'ood', rawLen, text: t });
    });
  }
  lua.global.close();
  fs.writeFileSync(path.join(__dirname, 'corpus.json'), JSON.stringify(out));
  const st = {};
  for (const x of out) { const k = x.split + '/' + x.kind; st[k] = st[k] || { n: 0, b: 0 }; st[k].n++; st[k].b += Buffer.byteLength(x.text); }
  console.log(st, 'items', out.length);
})().catch((e) => { console.error(e); process.exit(1); });
