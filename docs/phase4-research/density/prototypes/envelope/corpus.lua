-- Corpus driver: reads /payloads.txt (see prep.js), transcodes every payload, repacks every destination stream
-- with v1 rules, v2T (lossless transcoding, today's signatures) and v3 (new signed form, synthetic crypto bytes of
-- the exact sizes), decodes every v2/v3 frame back and checks it, and returns a JSON summary.
local A, E2 = AzNet, AzNet.Env2
local byte, char, sub, concat, floor, format = string.byte, string.char, string.sub, table.concat, math.floor, string.format
local CFG = __CFG or { windows = { 0, 1, 5.3 } }

local function unhex(h) return (string.gsub(h, "..", function(x) return char(tonumber(x, 16)) end)) end
local function sha(s) return A.Crypto.SHA256Raw(s) end

-- 1. load payloads -------------------------------------------------------------------------------------------
local streams, order = {}, {}
local f = assert(io.open("/payloads.txt", "rb"))
for line in f:lines() do
    local sid, t, now, chan, from, n, kind, hex = string.match(line, "^(%d+)\t([^\t]+)\t(%d+)\t(%u+)\t([^\t]*)\t(%d+)\t(%u)\t(%x*)$")
    if sid then
        local S = streams[sid]
        if not S then S = { chan = chan, from = from, P = {} }; streams[sid] = S; order[#order + 1] = sid end
        S.P[#S.P + 1] = { t = tonumber(t), now = tonumber(now), kind = kind, v1 = unhex(hex) }
    end
end
f:close()

local SENDER_AUTH = { GUILD = true, PARTY = true, RAID = true, WHISPER = true, INSTANCE_CHAT = true }

-- 2. classify + transcode ------------------------------------------------------------------------------------
local R = { payloads = 0, e = 0, eNotTranscodable = 0, v1ReencodeMismatch = 0, kinds = {}, legacyTags = {} }
local appOfTarget = {}
REC = {}
local function RECOVER(it) return REC[it.Rb] end  -- stand-in for C.Recover3 (real one: crypto3.lua)
local function inc(t, k, v) t[k] = (t[k] or 0) + (v or 1) end
local function synth(env)
    local h = sha("synth:" .. env.sig)
    local h2 = sha("synth2:" .. env.sig)
    return sub(h, 1, 24), sub(h2, 1, 16), sub(h2, 17, 24)
end
local function toV3(env, it2)
    local it = { kind = it2.kind, sigv = 3, author = it2.author, ts = it2.ts, val = it2.val, target = it2.target,
        root = it2.root, parent = it2.parent, board = it2.board, title = it2.title, body = it2.body, tags = it2.tags }
    local slug = it2.app
    if it.kind == "V" or it.kind == "D" then slug = appOfTarget[A.B64Encode(it2.target)] or "scrolls" end
    it.app = E2.AppHash(slug)
    it.Rb, it.s, it.e8 = synth(env)
    it.Y = it2.pub         -- stand-in key identity (the corpus crypto is a host stand-in; sizes are what matter)
    return it
end

for _, sid in ipairs(order) do
    local S = streams[sid]
    for _, p in ipairs(S.P) do
        R.payloads = R.payloads + 1
        if sub(p.v1, 1, 2) == "E\t" then
            R.e = R.e + 1
            local env = E2.V1Decode(p.v1)
            local it = env and E2.FromV1(env)
            if not it then R.eNotTranscodable = R.eNotTranscodable + 1
            else
                if E2.V1Encode(E2.ToV1(it)) ~= p.v1 then R.v1ReencodeMismatch = R.v1ReencodeMismatch + 1 end
                p.env, p.it2 = env, it
            end
        else inc(R.legacyTags, sub(p.v1, 1, 1)) end
    end
end
-- the target -> app map needs ids: recompute ids of P/R items like Store.MakeEnvId (kid = KeyId(pub))
local function kidOf(pubB64) return A.Crypto.KeyId(pubB64) end
for _, sid in ipairs(order) do
    for _, p in ipairs(streams[sid].P) do
        local e = p.env
        if e and (e.kind == "P" or e.kind == "R") and p.it2 then
            local stem = concat({ "AzNet-Env-v1", e.kind, e.author, kidOf(e.pub), tostring(e.ts), e.wire }, "\n")
            appOfTarget[A.Crypto.HashId(stem, 12)] = p.it2.app
        end
    end
end
for _, sid in ipairs(order) do
    for _, p in ipairs(streams[sid].P) do if p.it2 then p.it3 = toV3(p.env, p.it2); REC[p.it3.Rb] = p.it3.Y end end
end

-- 3. stand-alone sizes per kind -----------------------------------------------------------------------------
local function ctxOf(S, p) return { sender = SENDER_AUTH[S.chan] and S.from or nil, now = p.now } end
local SZ = {}
local function addSz(kind, field, v) SZ[kind] = SZ[kind] or { n = 0 }; local z = SZ[kind]; z[field] = (z[field] or 0) + v end
local nameBytes, nameChars, nNames = 0, 0, 0
for _, sid in ipairs(order) do
    local S = streams[sid]
    for _, p in ipairs(S.P) do
        if p.it2 then
            local k = p.it2.kind
            local ctx0 = { now = p.now }          -- no sender elision
            local ctxS = ctxOf(S, p)
            addSz(k, "n", 1)
            addSz(k, "v1", #p.v1)
            addSz(k, "v2", #E2.EncodeItem(p.it2, ctx0, E2.NewFrameState()) + 1)   -- +1 mask byte = alone in a frame
            addSz(k, "v2s", #E2.EncodeItem(p.it2, ctxS, E2.NewFrameState()) + 1)
            addSz(k, "v3", #E2.EncodeItem(p.it3, ctx0, E2.NewFrameState()) + 1)
            addSz(k, "v3s", #E2.EncodeItem(p.it3, ctxS, E2.NewFrameState()) + 1)
            -- same item after one by the same author in the frame (back-reference form)
            local st = E2.NewFrameState(); E2._stPush(st, p.it3)
            addSz(k, "v3ref", #E2.EncodeItem(p.it3, ctx0, st))
            local st2 = E2.NewFrameState(); E2._stPush(st2, p.it2)
            addSz(k, "v2ref", #E2.EncodeItem(p.it2, ctx0, st2))
            if ctxS.sender then addSz(k, "elidable", (ctxS.sender == p.it2.author) and 1 or 0) end
            nameBytes = nameBytes + E2.NameBytes(p.it2.author); nameChars = nameChars + #p.it2.author; nNames = nNames + 1
            if k == "P" or k == "R" then addSz(k, "text", #p.it2.body + #(p.it2.title or "") + #(p.it2.tags or "")) end
        end
    end
end
for k, z in pairs(SZ) do for fld, v in pairs(z) do if fld ~= "n" then z[fld] = floor(v / z.n * 100 + 0.5) / 100 end end end
R.sizes = SZ
R.name = { avgChars = nameChars / nNames, avgCodedBytes = nameBytes / nNames }

-- 4. packing ------------------------------------------------------------------------------------------------
local MAXRAW = E2.MAX_RAW
local function v1Frames(len) -- frames/bytes of a v1 payload sent alone
    if len <= 250 then return 1, len end
    local tot = floor((len + 214) / 215)
    local hdr = 2 + 3 + 1 + 1 + 1 + 1 + 1
    return tot, len + tot * hdr
end

local function packV1(S, W)
    local P, used, frames, bytes = S.P, {}, 0, 0
    for i = 1, #P do
        if not used[i] then
            used[i] = true
            local p = P[i]
            if #p.v1 > 250 then
                local fr, b = v1Frames(#p.v1); frames = frames + fr; bytes = bytes + b
            else
                local total, parts = 1 + #p.v1 + 5, { p.v1 }
                for j = i + 1, #P do
                    local q = P[j]
                    if q.t > p.t + W then break end
                    if not used[j] and #q.v1 <= 250 and total + #q.v1 + 5 <= 250 then
                        total = total + #q.v1 + 5; parts[#parts + 1] = q.v1; used[j] = true
                    end
                end
                local len = #parts[1]
                if #parts > 1 then
                    len = 1
                    for _, s in ipairs(parts) do len = len + 1 + #tostring(#s) + 1 + #s end
                end
                frames = frames + 1; bytes = bytes + len
            end
        end
    end
    return frames, bytes
end

local STATS = { idModes = {}, itemsPerFrame = {}, decodeErr = 0, mismatch = 0, items = 0, frames = 0 }
local CPU = { enc = 0, dec = 0, encItems = 0, decFrames = 0 }
local clock = os.clock

local function encodeP(p, which, ctx, st)
    local it = (which == 2) and p.it2 or p.it3
    if it then
        local b, I, T = E2.EncodeItem(it, ctx, st)
        return b, it, I, T
    end
    return E2.EncodeLegacy(p.v1), nil
end
STATS.modes = { [2] = {}, [3] = {} }
local function noteModes(which, it, I, T, W)
    if not it or W ~= CFG.windows[#CFG.windows] then return end
    local m = STATS.modes[which]
    inc(m, it.kind .. "I" .. I); inc(m, "T" .. T)
end

local function sameItem(a, b)
    for _, k in ipairs({ "kind", "sigv", "author", "ts", "val", "target", "root", "parent", "board", "title", "body", "app", "s", "pow", "nonce" }) do
        if a[k] ~= b[k] then return false, k end
    end
    if (a.tags or "") ~= (b.tags or "") then return false, "tags" end
    if a.sigv == 2 then
        if a.e16 ~= b.e16 or a.pub ~= b.pub then return false, "v2crypto" end
    else
        -- v3: R-form carries Rb (key recovered by the crypto layer), e-form carries e8 and inherits Y from its reference
        if b.Rb then if b.Rb ~= a.Rb or b.e8 then return false, "Rform" end
        elseif b.e8 then if b.e8 ~= a.e8 or b.Y ~= a.Y then return false, "eform" end
        else return false, "nocrypto" end
    end
    return true
end

local function packV2(S, W, which, check)
    local P, used, frames, bytes = S.P, {}, 0, 0
    local expect = {}       -- per emitted frame: list of payloads it must decode to
    local out = {}
    for i = 1, #P do
        if not used[i] then
            used[i] = true
            local p = P[i]
            local ctx = ctxOf(S, p)
            local t0 = clock()
            local st = E2.NewFrameState()
            local parts, len, members = {}, 0, {}
            local b, it, I0, T0 = encodeP(p, which, ctx, st)
            if #b > MAXRAW then
                -- chunk: all but the tail go out as own frames; the tail opens this frame
                local fresh = E2.NewFrameState()
                local alone = encodeP(p, which, ctx, fresh)
                local slice = MAXRAW - E2.CHUNK_HDR
                local tot = floor((#alone + slice - 1) / slice)
                local mid = (i % 1024)
                for c = 1, tot - 1 do
                    local fr = E2.Mask(E2.EncodeChunk(mid, c, tot, sub(alone, (c - 1) * slice + 1, c * slice), true))
                    out[#out + 1] = { frame = fr, ctx = ctx, members = {} }
                    frames = frames + 1; bytes = bytes + #fr
                end
                local tail = E2.EncodeChunk(mid, tot, tot, sub(alone, (tot - 1) * slice + 1), false)
                parts[1] = tail; len = #tail
                members[#members + 1] = { p = p, chunked = true }
            else
                parts[1] = b; len = #b
                if it then E2._stPush(st, it); noteModes(which, it, I0, T0, W) end
                members[#members + 1] = { p = p }
            end
            for j = i + 1, #P do
                local q = P[j]
                if q.t > p.t + W then break end
                if not used[j] and len < MAXRAW - 8 then
                    local bq, itq, Iq, Tq = encodeP(q, which, ctx, st)
                    if #bq <= MAXRAW and len + #bq <= MAXRAW then
                        parts[#parts + 1] = bq; len = len + #bq; used[j] = true
                        if itq then E2._stPush(st, itq); noteModes(which, itq, Iq, Tq, W) end
                        members[#members + 1] = { p = q }
                    end
                end
            end
            local fr = E2.Mask(concat(parts))
            CPU.enc = CPU.enc + (clock() - t0); CPU.encItems = CPU.encItems + #members
            frames = frames + 1; bytes = bytes + #fr
            out[#out + 1] = { frame = fr, ctx = ctx, members = members }
            if W == CFG.windows[#CFG.windows] then inc(STATS.itemsPerFrame, which .. ":" .. #members) end
        end
    end
    if check then
        -- decode everything back: reassemble chunks per stream, compare with the members in order
        local re = E2.NewReassembly()
        for _, o in ipairs(out) do
            local t0 = clock()
            local raw = E2.Unmask(o.frame)
            local rctx = { sender = o.ctx.sender, now = o.ctx.now + (CFG.rxSkew or 0), recover = RECOVER }
            local ents, err = E2.DecodeRaw(raw, rctx)
            local got = {}
            for _, en in ipairs(ents) do
                if en.t == "chunk" then
                    local whole = E2.Feed(re, "s", en)
                    if whole then
                        local sub2 = E2.DecodeRaw(whole, rctx)
                        got[#got + 1] = sub2[1]
                    elseif en.idx == en.tot then
                        got[#got + 1] = { t = "pendingTail" }
                    end
                else got[#got + 1] = en end
            end
            CPU.dec = CPU.dec + (clock() - t0); CPU.decFrames = CPU.decFrames + 1
            if err then STATS.decodeErr = STATS.decodeErr + 1 end
            -- members appear in frame order; chunked member = its tail (completed here since the other chunks came first)
            for m = 1, #o.members do
                local mem, g = o.members[m], got[m]
                STATS.items = STATS.items + 1
                local want = (which == 2) and mem.p.it2 or mem.p.it3
                if not g then STATS.mismatch = STATS.mismatch + 1; STATS.why = STATS.why or {}; inc(STATS.why, which .. ":missing")
                elseif want then
                    if g.t ~= "item" then STATS.mismatch = STATS.mismatch + 1; STATS.why = STATS.why or {}; inc(STATS.why, which .. ":notitem:" .. g.t)
                    else
                        local ok, why = sameItem(want, g.it)
                        if which == 2 and ok then ok = (E2.V1Encode(E2.ToV1(g.it)) == mem.p.v1); why = "v1bytes" end
                        if not ok then STATS.mismatch = STATS.mismatch + 1; STATS.why = STATS.why or {}; inc(STATS.why, which .. ":" .. tostring(why)) end
                    end
                else
                    if g.t ~= "legacy" or g.payload ~= mem.p.v1 then STATS.mismatch = STATS.mismatch + 1 end
                end
            end
        end
    end
    return frames, bytes
end

R.pack = {}
for _, W in ipairs(CFG.windows) do
    local row = { W = W, v1 = { f = 0, b = 0 }, v2 = { f = 0, b = 0 }, v3 = { f = 0, b = 0 } }
    for _, sid in ipairs(order) do
        local S = streams[sid]
        local f1, b1 = packV1(S, W); row.v1.f = row.v1.f + f1; row.v1.b = row.v1.b + b1
        local f2, b2 = packV2(S, W, 2, CFG.check); row.v2.f = row.v2.f + f2; row.v2.b = row.v2.b + b2
        local f3, b3 = packV2(S, W, 3, CFG.check); row.v3.f = row.v3.f + f3; row.v3.b = row.v3.b + b3
    end
    for _, k in ipairs({ "v1", "v2", "v3" }) do row[k].charged = row[k].b + 40 * row[k].f end
    R.pack[#R.pack + 1] = row
end
R.check = STATS
R.cpu = { encMsPerItem = CPU.enc * 1000 / math.max(1, CPU.encItems), decMsPerFrame = CPU.dec * 1000 / math.max(1, CPU.decFrames),
    encItems = CPU.encItems, decFrames = CPU.decFrames }

-- 5. JSON out ------------------------------------------------------------------------------------------------
local function J(v)
    local t = type(v)
    if t == "table" then
        local isArr = #v > 0
        local o = {}
        if isArr then for i = 1, #v do o[i] = J(v[i]) end; return "[" .. concat(o, ",") .. "]" end
        for k, x in pairs(v) do o[#o + 1] = format("%q", tostring(k)) .. ":" .. J(x) end
        return "{" .. concat(o, ",") .. "}"
    elseif t == "number" then return format("%.6g", v)
    elseif t == "string" then return format("%q", v)
    else return tostring(v) end
end
return J(R)
