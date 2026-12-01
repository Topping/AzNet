const { create } = require('./host');
(async () => {
  const h = await create();
  const out = await h.run(`
    local A, W2 = AzNet, AzNet.Wire2
    local t = {}
    local it = { kind="P", sigv=2, author="Aldric Ashford", ts=1700000000, pow="B", pub=string.rep("p",24), e16=string.rep("e",16), s=string.rep("s",16),
      app="scrolls", board="tavern", title=A.PackText("LFG Deadmines need healer"), body=A.PackText("Looking for a healer and one dps for Deadmines run, leaving from Stormwind in 10 minutes. Whisper me!"), tags="" }
    local ctx = { now = 1700000010, text = { id = 5, M = W2.TextModels[5] } }
    local b, I, T, coded = W2.EncodeItem(it, ctx, W2.NewFrameState())
    t[#t+1] = "P bytes " .. #b .. " coded " .. tostring(coded) .. " literal " .. #W2.EncodeItem(it, {now=ctx.now}, W2.NewFrameState())
    local fr = W2.Mask(b)
    local ents, err = W2.DecodeFrame(fr, { now = 1700000012 })
    t[#t+1] = "decoded " .. #ents .. " " .. tostring(err) .. " title ok " .. tostring(ents[1].it.title == it.title) .. " body ok " .. tostring(ents[1].it.body == it.body)
    local env = W2.ToV1(ents[1].it)
    t[#t+1] = W2.V1Encode(env) == W2.V1Encode(W2.ToV1(it)) and "v1 identical" or "v1 DIFF"
    -- beacon + summary + pull
    local bc = W2.EncodeBeacon({ scope="N1", digest="ABCDEFGH", sketch=true, count=300, bSum={1,2,3,4,5,6,7,8}, bCnt={1,2,3,4,5,6,7,8}, pub=string.rep("k",24), feat=39, holdKey=true })
    local hks = {}; for i=1,85 do hks[i] = A.Crypto.SHA256Raw("k"..i):sub(1,8) end
    local sm = assert(W2.EncodeSummary({ kind="Q", shardBits=1, shardIdx=1, digest="12345678", salt=4242, shardSum=7, shardCnt=9, hks=hks, P=6, addr=W2.AddrHash("Aldric Ashford") }))
    local pl = W2.EncodePull({ "abcd", "efgh" })
    t[#t+1] = "beacon " .. #bc .. " summary " .. #sm .. " pull " .. #pl
    local frames, meta = W2.Pack({ {ctl=bc, t=0}, {ctl=sm, t=0}, {ctl=pl, t=0}, {it=it, t=0, now=1700000010} }, ctx, {})
    t[#t+1] = "frames " .. #frames .. " sizes " .. #frames[1] .. "," .. tostring(frames[2] and #frames[2])
    for _, f in ipairs(frames) do
      local e, er = W2.DecodeFrame(f, { now = 1700000010 })
      for _, x in ipairs(e) do
        if x.t == "summary" then local ok = 0; for i=1,85 do if W2.SummaryHas(x.s, hks[i]) then ok = ok + 1 end end; t[#t+1] = "summary members hit " .. ok .. "/85 n=" .. x.s.n end
        if x.t == "beacon" then t[#t+1] = "beacon feat " .. tostring(x.b.feat) .. " bSum8 " .. x.b.bSum[8] .. " cnt8 " .. x.b.bCnt[8] end
        if x.t == "pull" then t[#t+1] = "pull " .. #x.p.prefixes end
        if x.t == "item" then t[#t+1] = "item " .. x.it.kind end
      end
      if er then t[#t+1] = "ERR " .. er end
    end
    return table.concat(t, "\\n")
  `);
  console.log(out);
  h.close();
})().catch(e => { console.error(e); process.exit(1); });
