'use strict';
// Fetch public Prat-3.0 SavedVariables (chat scrollback) from public GitHub repos via raw.githubusercontent.com.
// Raw files stay in ./raw/chat (scratch only).
const fs = require('fs'), path = require('path');
const OUT = path.join(__dirname, 'raw', 'chat');
const L = [
  ['rbutera/ModernClassic', 'WTF/Account/ZEROPOSITIVE/Dreadmist/Adhd/SavedVariables/Prat-3.0.lua'],
  ['rbutera/ModernClassic', 'WTF/Account/ZEROPOSITIVE/Dreadmist/Jelq/SavedVariables/Prat-3.0.lua'],
  ['rbutera/ModernClassic', 'WTF/Account/ZEROPOSITIVE/Dreadmist/Bankk/SavedVariables/Prat-3.0.lua'],
  ['rbutera/modernclassicmac', 'WTF/Account/ZEROPOSITIVE/Shazzrah/Baee/SavedVariables/Prat-3.0.lua'],
  ['rbutera/modernclassicmac', 'WTF/Account/ZEROPOSITIVE/Shazzrah/Raikun/SavedVariables/Prat-3.0.lua'],
  ['rbutera/modernclassicmac', 'WTF/Account/ZEROPOSITIVE/Zandalar Tribe/Babymama/SavedVariables/Prat-3.0.lua.bak'],
  ['code-monkie/wow-classic', 'WTF/Account/51097656#1/Doomhowl/Aldez/SavedVariables/Prat-3.0.lua'],
  ['code-monkie/wow-classic', 'WTF/Account/MIKEYKHAN/Dreamscythe/Khaeldez/SavedVariables/Prat-3.0.lua'],
  ['code-monkie/wow-classic', 'WTF/Account/MIKEYKHAN2003/Lava Lash/Akahune/SavedVariables/Prat-3.0.lua'],
  ['code-monkie/wow-classic', 'WTF/Account/51097656#1/Doomhowl/Stashexfer/SavedVariables/Prat-3.0.lua'],
  ['salty-max/wow_classic_wtf', 'WTF/Account/MASC666/Soulseeker/Gurdhil/SavedVariables/Prat-3.0.lua'],
  ['salty-max/wow_classic_wtf', 'WTF/Account/MASC666/Soulseeker/Hellefie/SavedVariables/Prat-3.0.lua.bak'],
  ['evansenter/wow_ui', '_retail_/WTF/Account/3R1/Illidan/Evan/SavedVariables/Prat-3.0.lua'],
  ['nickmarotta/WoW-Interface2', '_retail_/WTF/Account/79295674#3/Thrall/Eyowen/SavedVariables/Prat-3.0.lua'],
  ['nickmarotta/WoW-Interface2', '_classic_/WTF/Account/79295674#3/Thalnos/Slug/SavedVariables/Prat-3.0.lua'],
  ['nickmarotta/WoW-Interface2', '_retail_/WTF/Account/KEYBOARDKID131/Hyjal/Naakari/SavedVariables/Prat-3.0.lua.bak'],
  ['nickmarotta/WoW-Interface2', '_classic_/WTF/Account/KEYBOARDKID131/Thalnos/Corpsel/SavedVariables/Prat-3.0.lua.bak'],
  ['neonvoidx/wowbackup', '_forever_/WTF/Account/ROOTWARRIOR/91/Neon-Void/SavedVariables/Prat-3.0.lua.bak'],
  ['neonvoidx/wowbackup', '_forever_/WTF/Account/55061471#1/70/Many-Faced/SavedVariables/Prat-3.0.lua.bak'],
  ['neonvoidx/wowbackup', '_retail_/WTF/Account/55061471#1/Tichondrius/Stormclout/SavedVariables/Prat-3.0.lua.bak'],
  ['stevehulme/classic-era-config', 'Account/THELASTPOET/Zandalar Tribe/Rawnok/SavedVariables/Prat-3.0.lua.bak'],
  ['stevehulme/classic-era-config', 'Account/THELASTPOET/Stitches/Durthal/SavedVariables/Prat-3.0.lua.bak'],
  ['stevehulme/classic-era-config', 'Account/DEVPAC2/Wild Growth/Dearthal/SavedVariables/Prat-3.0.lua.bak'],
  ['jeremymec/wow-addons', 'WTF/Account/LEOPARD161/Frostmourne/Russellorbak/SavedVariables/Prat-3.0.lua'],
  ['nobrainmonkey/Wow-addons', 'WTF/Account/888941557#1/Illidan/Maweigavel/SavedVariables/Prat-3.0.lua'],
  ['BestLanguage/bless-fraternity', 'WTF/Account/157763925#1/碧玉矿洞/Ansible/SavedVariables/Prat-3.0.lua'],
];
(async () => {
  let i = 0;
  for (const [repo, p] of L) {
    i++;
    const url = `https://raw.githubusercontent.com/${repo}/HEAD/${p.split('/').map(encodeURIComponent).join('/')}`;
    const f = path.join(OUT, `chat${String(i).padStart(2, '0')}.lua`);
    if (fs.existsSync(f)) continue;
    const r = await fetch(url); const t = r.status === 200 ? Buffer.from(await r.arrayBuffer()) : null;
    if (t) fs.writeFileSync(f, t);
    fs.appendFileSync(path.join(OUT, 'sources.txt'), `chat${String(i).padStart(2, '0')}\t${r.status}\t${t ? t.length : 0}\t${repo}\t${p}\n`);
    console.log(i, r.status, t && t.length, repo, p);
  }
})();
