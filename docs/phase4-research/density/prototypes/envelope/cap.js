const { create } = require('./host');
(async () => {
  const h = await create({ files: ['env2.lua'] });
  console.log(await h.run(`local E2 = AzNet.Env2
  local NOW = 1700000000
  local out = {}
  local names = { [11] = "Alice Forev", [14] = "Aldric Ashford", [17] = "Thorvald Ironvale" }
  for _, L in ipairs({11, 14, 17}) do
    for _, v in ipairs({2, 3}) do
      for _, same in ipairs({false, true}) do
        local st = E2.NewFrameState(); local used, n, alone = 0, 0, nil
        while true do
          local nm = same and names[L] or (string.char(65 + n % 26) .. names[L]:sub(2))
          local it = { kind = "V", sigv = v, author = nm, ts = NOW - 1, val = 1, target = string.rep("t", 9),
            pub = string.rep("p", 23) .. string.char(same and 1 or (n + 1)), e16 = string.rep("e", 16), s = string.rep("s", 16),
            Rb = string.rep("r", 24), e8 = string.rep("e", 8), app = E2.AppHash("scrolls") }
          it.Y = it.pub
          local b = E2.EncodeItem(it, { now = NOW }, st)
          if not alone then alone = #b + 1 end
          if used + #b > 249 then break end
          used = used + #b; n = n + 1; E2._stPush(st, it)
        end
        out[#out + 1] = string.format("name%d v%d %s: alone %d B, %d votes/msg (%d B used)", L, v, same and "same-author" or "distinct", alone, n, used + 1)
      end
    end
  end
  return table.concat(out, " | ")`));
})();
