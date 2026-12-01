'use strict';
// Corpus -> coding units. Markers: 1 title, 2 post body, 3 reply.
const fs = require('fs'), path = require('path');
const C = JSON.parse(fs.readFileSync(path.join(__dirname, 'corpus.json'), 'utf8'));
const h32 = (str) => { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; };
function units(split, opt = {}) {
  const sel = C.filter((x) => (typeof split === 'function' ? split(x) : x.split === split));
  const buf = (x) => Buffer.from(opt.pack ? x.pack : x.text, 'utf8');
  const posts = new Map(), out = { post: [], title: [], reply: [], chat: [] };
  for (const x of sel) {
    if (x.kind === 'title' || x.kind === 'body') {
      if (!posts.has(x.thread)) posts.set(x.thread, { src: x.src, thread: x.thread, lang: x.lang, title: Buffer.alloc(0), body: Buffer.alloc(0) });
      posts.get(x.thread)[x.kind] = buf(x);
      if (x.kind === 'title') out.title.push({ src: x.src, thread: x.thread, lang: x.lang, fields: [{ m: 1, b: buf(x) }] });
    } else if (x.kind === 'reply') out.reply.push({ src: x.src, thread: x.thread, lang: x.lang, fields: [{ m: 3, b: buf(x) }] });
    else out.chat.push({ src: x.src, thread: x.thread, lang: x.lang, fields: [{ m: 1, b: buf(x) }] });
  }
  for (const p of posts.values()) out.post.push({ src: p.src, thread: p.thread, lang: p.lang, fields: [{ m: 1, b: p.title }, { m: 2, b: p.body }] });
  return out;
}
// training streams: posts (title+body), replies, chat (as titles). Title-only units are not added twice.
const trainStreams = (u) => [...u.post, ...u.reply, ...u.chat].map((x) => x.fields);
const isVal = (x) => x.split === 'train' && h32('v' + x.thread) % 5 === 0;
module.exports = { C, units, trainStreams, h32, isVal };
// JS port of Base.lua A.PackText (checked against the Lua output: 0 mismatches on all 24,247 corpus items)
const DICT_WORDS = [' the ', ' and ', ' for ', ' that ', ' with ', ' have ', ' this ', ' from ',
  ' looking ', ' group ', ' guild ', ' anyone ', ' Stormwind', ' Orgrimmar',
  ' Ironforge', ' Gadgetzan', ' Booty Bay', ' dungeon', ' raid ', ' server ',
  'need ', 'want ', 'selling ', 'buying ', ' crafting', ' enchant', ' portal',
  ' summon', ' tank ', ' healer', ' dps ', ' quest ', ' gold ', ' world ',
  ' people ', ' about ', ' would ', ' there ', ' their ', ' going ', ' right ',
  ' think ', ' really ', 'Thanks', ' party ', ' Run ', 'LFG ', 'WTB ', 'WTS '];
const DICT_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+,-./:;<=?';
function packJS(buf) {
  let s = Buffer.isBuffer(buf) ? buf.toString('latin1') : buf;
  if (!s) return Buffer.alloc(0);
  s = s.split('~').join('~~').split('\n').join('~^').split('\t').join('~_').split('|').join('~/').split('\0').join('');
  DICT_WORDS.forEach((w, i) => { s = s.split(w).join('~' + DICT_CHARS[i]); });
  return Buffer.from(s, 'latin1');
}
module.exports.packJS = packJS;
