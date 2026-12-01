-- Integrated corpus driver (density 5). Reads /payloads.txt + /keys.txt (prep2.js) and /realpool.txt (realpool.js).
-- For every payload: v1 decode (the Sync/Wire patterns) -> v2 parts (v2T and v3 envelopes with text coding, BEACON,
-- SUMMARY with GCS, PULL) -> packed per destination stream (first fit, windows from __CFG) -> masked frames ->
-- DecodeFrame -> semantic comparison with the original. Also packs the same streams with today's v1 rules (baseline),
-- and a size-only "real text" variant (post/reply text replaced by real forum/reddit text of the same raw length).
local A, W2 = AzNet, AzNet.Wire2
local byte, char, sub, concat, floor, format = string.byte, string.char, string.sub, table.concat, math.floor, string.format
local CFG = __CFG or { windows = { 0, 5.3 }, texts = { "synth", "real" } }
local TEXT = { id = 5, M = W2.TextModels[5] }
local SCOPE = "N1"
local clock = os.clock
local function unhex(h) return (string.gsub(h, "..", function(x) return char(tonumber(x, 16)) end)) end
local function sha(s) return A.Crypto.SHA256Raw(s) end
local function inc(t, k, v) t[k] = (t[k] or 0) + (v or 1) end

-- 1. load ------------------------------------------------------------------------------------------------------
local HK = {}
for line in io.lines("/keys.txt") do
    local i, h = string.match(line, "^(%d+)\t(%x+)$")
    if i then HK[tonumber(i)] = unhex(h) end
end
local POOL = { T = {}, B = {}, R = {} }
for line in io.lines("/realpool.txt") do
    local k, h = string.match(line, "^(%u)\t(%x+)$")
    if k then local t = POOL[k]; t[#t + 1] = unhex(h) end
end
local streams, order = {}, {}
for line in io.lines("/payloads.txt") do
    local sid, t, now, chan, from, n, kind, hex, aux = string.match(line, "^(%d+)\t([^\t]+)\t(%d+)\t(%u+)\t([^\t]*)\t(%d+)\t(%u)\t(%x*)\t?(.*)$")
    if sid then
        local S = streams[sid]
        if not S then S = { chan = chan, from = from, P = {} }; streams[sid] = S; order[#order + 1] = sid end
        S.P[#S.P + 1] = { t = tonumber(t), now = tonumber(now), kind = kind, v1 = unhex(hex), aux = aux or "" }
    end
end

local SENDER_AUTH = { GUILD = true, PARTY = true, RAID = true, WHISPER = true, INSTANCE_CHAT = true }
local R = { payloads = 0, byTag = {}, fail = {}, failN = 0, checks = {}, sizes = {}, gcs = { members = 0, fn = 0, probes = 0, fp = 0, nOver255 = 0, P = {} },
    text = { coded = 0, literal = 0, rawBytes = 0, codedBytes = 0, maxRatio = 0 } }
local function fail(why) R.failN = R.failN + 1; inc(R.fail, why) end

-- 2. transcode -------------------------------------------------------------------------------------------------
local appOfTarget = {}
local function kidOf(pubB64) return A.Crypto.KeyId(pubB64) end
local function bloomFp(n) return (1 - math.exp(-3 * n / 1024)) ^ 3 end
local function pFor(n)
    local P = math.ceil(-math.log(math.max(1e-12, bloomFp(n))) / math.log(2))
    if P < 6 then P = 6 end
    if P > 15 then P = 15 end
    return P
end
local function synthV3(env, it2)
    local it = { kind = it2.kind, sigv = 3, author = it2.author, ts = it2.ts, val = it2.val, target = it2.target,
        root = it2.root, parent = it2.parent, board = it2.board, title = it2.title, body = it2.body, tags = it2.tags }
    local slug = it2.app
    if it.kind == "V" or it.kind == "D" then slug = appOfTarget[A.B64Encode(it2.target)] or "scrolls" end
    it.app = W2.AppHash(slug)
    local h = sha("synth3:" .. env.sig)
    it.e8, it.s, it.Y = sub(h, 1, 8), sub(h, 9, 24), it2.pub     -- key-prefixed v3: pub travels, e8 + s16
    if it.kind == "P" or it.kind == "R" then
        -- PoW ground into ts with a 60 s cap: ~39% of P/R items still carry a nonce (geometric, p = 1/64)
        local u = byte(h, 25) / 256
        if u < 0.39 then
            local v = (byte(h, 26) * 256 + byte(h, 27) + 0.5) / 65536
            it.nonce = floor(math.log(v) / math.log(63 / 64))
        end
    end
    return it
end
-- real-text substitute of the same raw length (size-only variant)
local function realOf(kindPool, packed, seed)
    local raw = A.UnpackText(packed)
    local L = #raw
    if L == 0 then return packed end
    local pool = POOL[kindPool]
    local h = byte(sha("rt:" .. seed), 1) * 256 + byte(sha("rt:" .. seed), 2)
    local s = nil
    for k = 0, #pool - 1 do
        local c = pool[(h + k) % #pool + 1]
        if #c >= L then s = c; break end
    end
    if not s then s = concat(pool, " ", 1, 40) end
    s = sub(s, 1, L)
    while #s > 0 and byte(s, #s) >= 128 and byte(s, #s) < 192 do s = sub(s, 1, #s - 1) end   -- no split UTF-8 tail
    while #s > 0 and byte(s, #s) >= 192 do s = sub(s, 1, #s - 1) end
    return A.PackText(s)
end

local nE, nB, nS, nW = 0, 0, 0, 0
for _, sid in ipairs(order) do
    local S = streams[sid]
    for _, p in ipairs(S.P) do
        R.payloads = R.payloads + 1
        local tag = sub(p.v1, 1, 1)
        if tag == "E" then
            local env = W2.V1Decode(p.v1)
            local it = env and W2.FromV1(env)
            if not it then fail("E:transcode") else
                if W2.V1Encode(W2.ToV1(it)) ~= p.v1 then fail("E:v1reencode") end
                p.env, p.it2, p.k = env, it, env.kind
                if env.kind == "P" or env.kind == "R" then
                    local stem = concat({ "AzNet-Env-v1", env.kind, env.author, kidOf(env.pub), tostring(env.ts), env.wire }, "\n")
                    appOfTarget[A.Crypto.HashId(stem, 12)] = it.app
                end
            end
            nE = nE + 1
        elseif tag == "B" then
            local b = W2.V1DecodeB(p.v1)
            if not b or sub(p.aux, 1, 1) ~= "B" then fail("B:decode") else
                local mode, hold, pin = sub(p.aux, 2, 2), sub(p.aux, 3, 3) == "1", sub(p.aux, 4, 4) == "1"
                if not b.bSum then fail("B:nosketch") end
                p.k, p.b, p.bmode, p.bpin = "B", b, mode, pin
                local enc = { scope = b.scope, digest = b.digest, holdKey = hold }
                if mode ~= "s" then enc.sketch, enc.count, enc.bSum, enc.bCnt = true, b.count, b.bSum, b.bCnt end
                if mode == "f" then enc.pub, enc.feat = b.pub, 39 end
                p.ctl = W2.EncodeBeacon(enc)
                p.bhold = hold
            end
            nB = nB + 1
        elseif tag == "S" then
            local s = W2.V1DecodeS(p.v1)
            local mem, non = string.match(p.aux, "^S([%d,]*)|([%d,]*)|")
            if not s or not mem then fail("S:decode") else
                local hks, nonh = {}, {}
                for i in string.gmatch(mem, "%d+") do hks[#hks + 1] = HK[tonumber(i)] end
                for i in string.gmatch(non, "%d+") do nonh[#nonh + 1] = HK[tonumber(i)] end
                local P = pFor(#hks)
                inc(R.gcs.P, "P" .. P)
                local enc = { kind = s.kind, shardBits = s.shardBits, shardIdx = s.shardIdx, digest = s.digest, salt = (s.saltN or 0) % 65536,
                    shardSum = s.shardSum, shardCnt = s.shardCnt, hks = hks, P = P, addr = (s.addressee ~= "") and W2.AddrHash(s.addressee) or nil }
                local c, err = W2.EncodeSummary(enc)
                if not c then R.gcs.nOver255 = R.gcs.nOver255 + 1; p.legacy = true; p.k = "S"
                else p.ctl, p.k, p.s, p.senc, p.nonh = c, "S", s, enc, nonh end
            end
            nS = nS + 1
        elseif tag == "W" then
            local w = W2.V1DecodeW(p.v1)
            if not w or #w.ids == 0 then fail("W:decode") else
                local pre = {}
                for i, id in ipairs(w.ids) do local raw = W2.IdToRaw(id); if not raw then fail("W:id") else pre[i] = sub(raw, 1, 4) end end
                p.ctl = W2.EncodePull(pre, (w.addressee ~= "") and W2.AddrHash(w.addressee) or nil)
                p.k, p.w, p.wpre = "W", w, pre
            end
            nW = nW + 1
        else p.k = "L"; p.legacy = true end
        inc(R.byTag, p.k or "?")
    end
end
for _, sid in ipairs(order) do
    for _, p in ipairs(streams[sid].P) do
        if p.it2 then
            p.it3 = synthV3(p.env, p.it2)
            -- real-text variant (size only)
            if p.it2.kind == "P" or p.it2.kind == "R" then
                local seed = p.env.sig
                local r2 = {}
                for k, v in pairs(p.it2) do r2[k] = v end
                if p.it2.kind == "P" then r2.title = realOf("T", p.it2.title, seed .. "t"); r2.body = realOf("B", p.it2.body, seed .. "b")
                else r2.body = realOf("R", p.it2.body, seed .. "r") end
                p.it2r = r2
                local r3 = {}
                for k, v in pairs(p.it3) do r3[k] = v end
                r3.title, r3.body = r2.title, r2.body
                p.it3r = r3
                p.v1r = W2.V1Encode(W2.ToV1(r2))
            end
        end
    end
end

-- 3. stand-alone sizes per kind (one item alone in a frame, mask byte included) --------------------------------
local SZ = {}
local function addSz(k, f, v) SZ[k] = SZ[k] or { n = 0 }; SZ[k][f] = (SZ[k][f] or 0) + v end
for _, sid in ipairs(order) do
    local S = streams[sid]
    for _, p in ipairs(S.P) do
        local k = p.k
        if k then
            addSz(k, "n", 1); addSz(k, "v1", #p.v1)
            if p.it2 then
                local c0 = { now = p.now }
                local ct = { now = p.now, text = TEXT }
                addSz(k, "v2T_notext", #W2.EncodeItem(p.it2, c0, W2.NewFrameState()) + 1)
                local b2, _, _, coded = W2.EncodeItem(p.it2, ct, W2.NewFrameState())
                addSz(k, "v2T", #b2 + 1)
                addSz(k, "v3", #W2.EncodeItem(p.it3, ct, W2.NewFrameState()) + 1)
                local st = W2.NewFrameState(); W2._stPush(st, p.it3)
                addSz(k, "v3_backref", #W2.EncodeItem(p.it3, ct, st))
                if p.it2r then
                    addSz(k, "v1_real", #p.v1r)
                    addSz(k, "v2T_real_notext", #W2.EncodeItem(p.it2r, c0, W2.NewFrameState()) + 1)
                    local br, _, _, cr = W2.EncodeItem(p.it2r, ct, W2.NewFrameState())
                    addSz(k, "v2T_real", #br + 1)
                    addSz(k, "v3_real", #W2.EncodeItem(p.it3r, ct, W2.NewFrameState()) + 1)
                    -- text bytes: literal packed vs coded (real)
                    local lit = (k == "P") and (#p.it2r.title + #p.it2r.body) or #p.it2r.body
                    addSz(k, "realPacked", lit)
                    addSz(k, "realRaw", #A.UnpackText(p.it2r.body) + ((k == "P") and #A.UnpackText(p.it2r.title) or 0))
                    addSz(k, "realCodedItems", cr and 1 or 0)
                    addSz(k, "synthPacked", (k == "P") and (#p.it2.title + #p.it2.body) or #p.it2.body)
                    addSz(k, "synthCodedItems", coded and 1 or 0)
                end
            elseif p.ctl then addSz(k, "v2", #p.ctl + 1)
                if k == "B" then addSz("B_" .. p.bmode, "n", 1); addSz("B_" .. p.bmode, "v2", #p.ctl + 1); addSz("B_" .. p.bmode, "v1", #p.v1) end
            end
        end
    end
end
for k, z in pairs(SZ) do for f, v in pairs(z) do if f ~= "n" and not string.find(f, "Items") then z[f] = floor(v / z.n * 100 + 0.5) / 100 end end end
R.sizes = SZ

-- 4. packing ---------------------------------------------------------------------------------------------------
local function v1Chunks(len) local tot = floor((len + 214) / 215); return tot, len + tot * 10 end
-- v1 baseline: today's Flush (first fit within the window), M part header "\t<len>:" , C header 10 B
local function packV1(S, W, real, acc)
    local P, used = S.P, {}
    for i = 1, #P do
        if not used[i] then
            used[i] = true
            local p = P[i]
            local v1 = (real and p.v1r) or p.v1
            if #v1 > 250 then
                local fr, b = v1Chunks(#v1)
                acc.msgs = acc.msgs + fr; acc.bytes = acc.bytes + b
                inc(acc.kb, p.k, #v1); inc(acc.kb, "framing", b - #v1); inc(acc.km, p.k, fr)
            else
                local total, parts = 1 + #v1 + 5, { p }
                for j = i + 1, #P do
                    local q = P[j]
                    if q.t > p.t + W then break end
                    local qv = (real and q.v1r) or q.v1
                    if not used[j] and #qv <= 250 and total + #qv + 5 <= 250 then total = total + #qv + 5; parts[#parts + 1] = q; used[j] = true end
                end
                local len, body = 0, 0
                if #parts == 1 then len = #v1; body = len
                else
                    len = 1
                    for _, q in ipairs(parts) do local qv = (real and q.v1r) or q.v1; len = len + 1 + #tostring(#qv) + 1 + #qv; body = body + #qv end
                end
                acc.msgs = acc.msgs + 1; acc.bytes = acc.bytes + len
                inc(acc.kb, "framing", len - body)
                for _, q in ipairs(parts) do local qv = (real and q.v1r) or q.v1; inc(acc.kb, q.k, #qv); inc(acc.km, q.k, #qv / body) end
            end
        end
    end
end

local CHK = { frames = 0, items = 0, mismatch = 0, why = {}, decErr = 0, nulInFrame = 0, oversize = 0, firstByteBad = 0, maskEsc = 0 }
local CPU = { enc = 0, dec = 0, frames = 0, parts = 0, decMax = 0 }
local MODES = {}
local function cmpBeacon(p, b)
    local o = p.b
    if b.digest ~= o.digest or b.scope ~= o.scope or b.holdKey ~= p.bhold then return "B:hdr" end
    if p.bmode ~= "s" then
        if b.count ~= o.count % 65536 then return "B:count" end
        for i = 1, 8 do if b.bSum[i] ~= o.bSum[i] then return "B:sum" .. i end; if b.bCnt[i] ~= o.bCnt[i] then return "B:cnt" end end
    end
    if p.bmode == "f" then
        if b.pub ~= o.pub then return "B:pub" end
        if A.Crypto.KeyId(A.B64Encode(b.pub)) ~= A.B64Encode(o.kid) then return "B:kid" end
        if b.feat ~= 39 then return "B:feat" end
    elseif not p.bpin then return "B:pin" end
    return nil
end
local function cmpSummary(p, m)
    local s, e = p.s, p.senc
    if m.kind ~= s.kind or m.digest ~= s.digest or m.shardIdx ~= s.shardIdx or m.shardBits ~= s.shardBits or m.salt ~= e.salt
        or m.shardSum ~= s.shardSum or m.shardCnt ~= s.shardCnt % 256 or m.n ~= #e.hks or m.P ~= e.P then return "S:hdr" end
    if (m.addr or "") ~= (e.addr or "") then return "S:addr" end
    if not p.gcsCounted then
        p.gcsCounted = true
        local G = R.gcs
        for _, hk in ipairs(e.hks) do G.members = G.members + 1; if not W2.SummaryHas(m, hk) then G.fn = G.fn + 1 end end
        for _, hk in ipairs(p.nonh) do G.probes = G.probes + 1; if W2.SummaryHas(m, hk) then G.fp = G.fp + 1; G.fpExpect = (G.fpExpect or 0) end end
        G.fpExpect = (G.fpExpect or 0) + #p.nonh * (1 - math.exp(-1 / 2 ^ m.P))
    end
    return nil
end
local function cmpItem(want, g, which, p, real)
    for _, k in ipairs({ "kind", "sigv", "author", "ts", "val", "target", "root", "parent", "board", "title", "body", "app", "s", "pow", "nonce" }) do
        if want[k] ~= g[k] then return which .. ":" .. k end
    end
    if (want.tags or "") ~= (g.tags or "") then return which .. ":tags" end
    if g.invalid then return which .. ":invalid" end
    if want.sigv == 2 then
        if want.e16 ~= g.e16 or want.pub ~= g.pub then return which .. ":crypto" end
        if not real and W2.V1Encode(W2.ToV1(g)) ~= p.v1 then return which .. ":v1bytes" end
    else
        if want.e8 ~= g.e8 or want.Y ~= g.Y then return which .. ":crypto3" end
        if W2.Canon(want, SCOPE) ~= W2.Canon(g, SCOPE) then return which .. ":canon" end
    end
    return nil
end

local function partOf(p, which, real, opt)
    if p.ctl and opt and ((p.k == "B" and not opt.ctlB) or ((p.k == "S" or p.k == "W") and not opt.ctlS)) then
        return { legacy = p.v1, t = p.t, now = p.now, src = p }
    end
    if p.it2 then
        local it = (which == 3) and ((real and p.it3r) or p.it3) or ((real and p.it2r) or p.it2)
        return { it = it, t = p.t, now = p.now, src = p }
    end
    if p.ctl then return { ctl = p.ctl, t = p.t, now = p.now, src = p } end
    return { legacy = p.v1, t = p.t, now = p.now, src = p }
end

local function packV2(S, W, which, real, acc, opt)
    local parts = {}
    for i, p in ipairs(S.P) do parts[i] = partOf(p, which, real, opt) end
    local ctx = { sender = SENDER_AUTH[S.chan] and S.from or nil, text = TEXT, now = S.P[1].now }
    if opt and opt.text == false then ctx.text = nil end
    local t0 = clock()
    local frames, meta = W2.Pack(parts, ctx, { window = W, stats = acc.packStats })
    CPU.enc = CPU.enc + (clock() - t0); CPU.parts = CPU.parts + #parts
    if not frames then fail("pack:" .. tostring(meta)); return end
    local re = W2.NewReassembly()
    local check = not (opt and opt.nocheck)
    for fi, f in ipairs(frames) do
        acc.msgs = acc.msgs + 1; acc.bytes = acc.bytes + #f
        CHK.frames = CHK.frames + 1
        if #f > 250 then CHK.oversize = CHK.oversize + 1 end
        if string.find(f, "\0", 1, true) then CHK.nulInFrame = CHK.nulInFrame + 1 end
        local fb = byte(f, 1)
        if fb < 128 and fb ~= 2 then CHK.firstByteBad = CHK.firstByteBad + 1 end
        if fb == 2 then CHK.maskEsc = CHK.maskEsc + 1 end
        local mem = meta[fi]
        local body = 0
        for _, m in ipairs(mem) do body = body + m.n end
        inc(acc.kb, "framing", #f - body)
        for _, m in ipairs(mem) do inc(acc.kb, m.p.src.k, m.n); inc(acc.km, m.p.src.k, m.n / body) end
        -- decode back
        if check then
        local head = mem[1].p
        local rctx = { sender = ctx.sender, now = head.now + (CFG.rxSkew or 0) }
        local t1 = clock()
        local ents, err = W2.DecodeFrame(f, rctx)
        local dt = clock() - t1
        CPU.dec = CPU.dec + dt; CPU.frames = CPU.frames + 1; if dt > CPU.decMax then CPU.decMax = dt end
        if err or not ents or ents.v1 then CHK.decErr = CHK.decErr + 1 end
        ents = ents or {}
        local ei = 1
        for _, m in ipairs(mem) do
            CHK.items = CHK.items + 1
            local p = m.p.src
            local en = ents[ei]; ei = ei + 1
            local why = nil
            local g = nil
            if not en then why = "missing"
            elseif m.role == "chunk" or m.role == "tail" then
                if en.t ~= "chunk" then why = "notchunk" else
                    local whole = W2.Feed(re, "s", en)
                    if m.role == "tail" then
                        if not whole then why = "tailIncomplete" else
                            local sub2 = W2.DecodeRaw(whole, rctx)
                            g = sub2[1]
                        end
                    end
                end
            else g = en end
            if not why and g then
                if m.p.it then
                    if g.t ~= "item" then why = "notitem" else
                        why = cmpItem(m.p.it, g.it, (which == 3) and "v3" or "v2T", p, real)
                        if not why then
                            local key = (which == 3 and "v3" or "v2T") .. ":" .. g.it.kind
                            if g.it.textCoded then inc(MODES, key .. ":textCoded") end
                        end
                    end
                elseif m.p.ctl then
                    if p.k == "B" then if g.t == "beacon" then why = cmpBeacon(p, g.b) else why = "notbeacon" end
                    elseif p.k == "S" then if g.t == "summary" then why = cmpSummary(p, g.s) else why = "notsummary" end
                    elseif p.k == "W" then
                        if g.t ~= "pull" then why = "notpull" else
                            if #g.p.prefixes ~= #p.wpre then why = "W:k" end
                            for i = 1, #p.wpre do if g.p.prefixes[i] ~= p.wpre[i] then why = "W:prefix" end end
                            local wa = (p.w.addressee ~= "") and W2.AddrHash(p.w.addressee) or nil
                            if (g.p.addr or "") ~= (wa or "") then why = "W:addr" end
                        end
                    end
                else
                    if g.t ~= "legacy" or g.payload ~= p.v1 then why = "legacy" end
                end
            end
            if why then CHK.mismatch = CHK.mismatch + 1; inc(CHK.why, why)
                if (CHK.dbgN or 0) < 5 then CHK.dbgN = (CHK.dbgN or 0) + 1; local ts = {}; for _, x in ipairs(ents) do ts[#ts+1] = x.t end; local ms = {}; for _, x in ipairs(mem) do ms[#ms+1] = x.p.src.k .. "/" .. x.role .. "/" .. x.n end
                    CHK.dbg = (CHK.dbg or "") .. " ## " .. why .. " ents=" .. table.concat(ts, ",") .. " mem=" .. table.concat(ms, ",") .. " err=" .. tostring(err) .. " flen=" .. #f end
            end
        end
        end -- check
    end
end

R.pack = {}
local texts = CFG.texts or { "synth" }
if CFG.waterfall then
    -- cumulative technique steps (no decode check: the full run checks every frame)
    local STEPS = {
        { name = "a_v1_today" },
        { name = "b_frame_binaryEnvelope", which = 2, opt = { text = false, ctlB = false, ctlS = false } },
        { name = "c_plus_textCoding", which = 2, opt = { text = true, ctlB = false, ctlS = false } },
        { name = "d_plus_beaconItem", which = 2, opt = { text = true, ctlB = true, ctlS = false } },
        { name = "e_plus_gcsSummary_pull", which = 2, opt = { text = true, ctlB = true, ctlS = true } },
        { name = "f_plus_v3signature", which = 3, opt = { text = true, ctlB = true, ctlS = true } },
    }
    R.waterfall = {}
    for _, W in ipairs(CFG.windows) do
        for _, txt in ipairs(texts) do
            for _, st in ipairs(STEPS) do
                local acc = { msgs = 0, bytes = 0, kb = {}, km = {}, packStats = {} }
                if st.opt then st.opt.nocheck = true end
                for _, sid in ipairs(order) do
                    local S = streams[sid]
                    if not st.which then packV1(S, W, txt == "real", acc) else packV2(S, W, st.which, txt == "real", acc, st.opt) end
                end
                acc.charged = acc.bytes + 40 * acc.msgs
                acc.step, acc.W, acc.text = st.name, W, txt
                R.waterfall[#R.waterfall + 1] = acc
            end
        end
    end
    CFG.windows = {}
end
for _, W in ipairs(CFG.windows) do
    for _, txt in ipairs(texts) do
        local real = (txt == "real")
        local row = { W = W, text = txt }
        for _, fmt in ipairs({ "v1", "v2T", "v3" }) do
            local acc = { msgs = 0, bytes = 0, kb = {}, km = {}, packStats = {} }
            for _, sid in ipairs(order) do
                local S = streams[sid]
                if fmt == "v1" then packV1(S, W, real, acc) else packV2(S, W, (fmt == "v3") and 3 or 2, real, acc) end
            end
            acc.charged = acc.bytes + 40 * acc.msgs
            row[fmt] = acc
        end
        R.pack[#R.pack + 1] = row
    end
end
R.check = CHK
R.modes = MODES
R.cpu = { encMsPerPart = CPU.enc * 1000 / math.max(1, CPU.parts), decMsPerFrame = CPU.dec * 1000 / math.max(1, CPU.frames), decMaxMs = CPU.decMax * 1000, frames = CPU.frames }
R.counts = { E = nE, B = nB, S = nS, W = nW }

-- 5. JSON -------------------------------------------------------------------------------------------------------
local function J(v)
    local t = type(v)
    if t == "table" then
        local isArr = #v > 0
        local o = {}
        if isArr then for i = 1, #v do o[i] = J(v[i]) end; return "[" .. concat(o, ",") .. "]" end
        for k, x in pairs(v) do o[#o + 1] = format("%q", tostring(k)) .. ":" .. J(x) end
        return "{" .. concat(o, ",") .. "}"
    elseif t == "number" then return format("%.8g", v)
    elseif t == "string" then return format("%q", v)
    else return tostring(v) end
end
return J(R)
