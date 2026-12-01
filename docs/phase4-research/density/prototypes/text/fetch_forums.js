'use strict';
// Fetch public Blizzard (Discourse) forum topics as JSON. Raw data stays in ./raw/forums (scratch only).
// usage: node fetch_forums.js <host> <locale> <catSlug/id|latest> <pages> <maxTopics>
const fs = require('fs'), path = require('path');
const [host, loc, cat, pages = '3', maxT = '60'] = process.argv.slice(2);
const OUT = path.join(__dirname, 'raw', 'forums');
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(url, { headers: UA }); if (r.status === 200) return await r.json(); if (r.status === 429) { await sleep(5000); continue; } return null; }
    catch (e) { await sleep(2000); }
  }
  return null;
}
(async () => {
  const base = `https://${host}/${loc}/wow`;
  const ids = new Set();
  for (let p = 0; p < +pages; p++) {
    const u = cat === 'latest' ? `${base}/latest.json?page=${p}` : `${base}/c/${cat}.json?page=${p}`;
    const j = await get(u); if (!j || !j.topic_list) break;
    for (const t of j.topic_list.topics) ids.add(t.id);
    await sleep(400);
  }
  let n = 0;
  for (const id of ids) {
    if (n >= +maxT) break;
    const f = path.join(OUT, `${host.split('.')[0]}_${loc}_${id}.json`);
    if (fs.existsSync(f)) { n++; continue; }
    const j = await get(`${base}/t/${id}.json`);
    if (j && j.post_stream) {
      const posts = j.post_stream.posts.map((p) => ({ n: p.post_number, cooked: p.cooked }));
      fs.writeFileSync(f, JSON.stringify({ src: `${base}/t/${id}`, cat, title: j.title, posts }));
      n++;
    }
    await sleep(350);
  }
  console.log(host, loc, cat, 'topics', ids.size, 'saved', n);
})();
