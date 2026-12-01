const { create } = require('./host');
(async () => {
  const h = await create({ files: ['env2.lua'] });
  console.log(await h.run(`local E2 = AzNet.Env2
    local big = string.rep("x", 600)
    local f1 = E2.Mask(E2.EncodeChunk(5, 1, 3, big:sub(1,246), true))
    local f2 = E2.Mask(E2.EncodeChunk(5, 2, 3, big:sub(247,492), true))
    local t = E2.EncodeChunk(5, 3, 3, big:sub(493), false)
    local f3 = E2.Mask(t)
    local re = E2.NewReassembly(); local out = {}
    for _, f in ipairs({f1,f2,f3}) do local ents, err = E2.DecodeRaw(E2.Unmask(f), {now=1}); for _, e in ipairs(ents) do out[#out+1] = e.t .. ":" .. tostring(e.msgId) .. "/" .. tostring(e.idx) .. "/" .. tostring(e.tot) .. "/" .. #e.slice; local w = E2.Feed(re, "s", e); if w then out[#out+1] = "WHOLE " .. #w end end; if err then out[#out+1]=err end end
    return table.concat(out, " ")`));
})();
