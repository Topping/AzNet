'use strict';
// Fetch public Reddit comments/posts from the Arctic Shift archive API (reddit.com itself returns 403).
// Raw JSON stays in ./raw/reddit (scratch only). usage: node fetch_reddit.js
const fs = require('fs'), path = require('path');
const OUT = path.join(__dirname, 'raw', 'reddit');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const API = 'https://arctic-shift.photon-reddit.com/api';
async function get(url) {
  for (let i = 0; i < 6; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'corpus-research/0.1' } });
      const j = await r.json().catch(() => null);
      if (r.status === 200 && j && j.data) return j.data;
    } catch (e) { /* retry */ }
    await sleep(3000 + 2000 * i);
  }
  return null;
}
const SUBS = ['classicwow', 'wow', 'wowguilds', 'woweconomy', 'WoWHardcore', 'wownoob', 'wowservers', 'ClassicWoWTrade'];
const DAYS = ['2024-02-11', '2024-05-20', '2024-08-03', '2024-11-14', '2025-01-09', '2025-03-22', '2025-06-01', '2025-09-15'];
const next = (d) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };
(async () => {
  for (const sub of SUBS) for (const day of DAYS) for (const kind of ['comments', 'posts']) {
    const f = path.join(OUT, `${sub}_${day}_${kind}.json`);
    if (fs.existsSync(f)) continue;
    const fields = kind === 'comments' ? 'id,link_id,body' : 'id,title,selftext';
    const d = await get(`${API}/${kind}/search?subreddit=${sub}&after=${day}&before=${next(day)}&limit=100&fields=${fields}`);
    if (d) fs.writeFileSync(f, JSON.stringify(d));
    console.log(sub, day, kind, d ? d.length : 'FAIL');
    await sleep(1200);
  }
  console.log('DONE');
})();
