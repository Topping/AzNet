-------------------------------------------------------------------------------
--  AzNet Base.lua - namespace, safe WoW 12.1 wrappers, URL-safe Base64, text
--  sanitization (defeating chat-escape / texture-bomb attacks), and compact
--  dictionary compression for <= 255-byte addon message frames.
-------------------------------------------------------------------------------
AzNet = AzNet or {}
AzNetDB = AzNetDB or {}
local A = AzNet

A.VERSION = 1
A.PREFIX = "AzNet1"

local byte, char, sub, gsub, find, format = string.byte, string.char, string.sub, string.gsub, string.find, string.format
local floor, min, max = math.floor, math.min, math.max
local concat = table.concat

-------------------------------------------------------------------------------
--  Safe client helpers (Midnight 12.1 secret-value & combat safe)
-------------------------------------------------------------------------------
function A.IsSecret(v)
    return issecretvalue ~= nil and issecretvalue(v) and true or false
end

function A.Plain(v)
    if A.IsSecret(v) then return nil end
    return v
end

function A.Num(v)
    if A.IsSecret(v) or type(v) ~= "number" or v ~= v then return nil end
    return v
end

A.failures = {}
function A.Quiet(label, fn, ...)
    if type(fn) ~= "function" then
        A.failures[label] = A.failures[label] or "missing"
        return false
    end
    local ok, r1, r2, r3, r4 = pcall(fn, ...)
    if not ok then
        A.failures[label] = A.failures[label] or tostring(r1)
        return false
    end
    return true, A.Plain(r1), A.Plain(r2), A.Plain(r3), A.Plain(r4)
end

function A.Print(msg)
    local cf = DEFAULT_CHAT_FRAME
    local line = "|cff5dcaa5AzNet|r " .. tostring(msg)
    if cf and cf.AddMessage then cf:AddMessage(line) elseif print then print(line) end
end

function A.Now()
    local ok, st = A.Quiet("GetServerTime", GetServerTime)
    if ok and A.Num(st) and st > 0 then return floor(st) end
    local okT, gt = A.Quiet("GetTime", GetTime)
    if okT and A.Num(gt) then return floor(gt) + 1700000000 end
    return 1700000000
end

function A.MonoTime()
    local ok, gt = A.Quiet("GetTime", GetTime)
    return (ok and A.Num(gt)) or 0
end

function A.InLockdown()
    local okC, c = A.Quiet("InCombatLockdown", InCombatLockdown)
    if okC and c then return true end
    if type(IsEncounterInProgress) == "function" then
        local okE, e = A.Quiet("IsEncounterInProgress", IsEncounterInProgress)
        if okE and e then return true end
    end
    return false
end

-- WoW Forever has no visible realms. Realm APIs return "" (or 0), characters have a first name and a surname,
-- and the chat server names every sender "First Last" (unique per region). Players are split into rulesets
-- instead, and nothing crosses a ruleset: a ruleset (with the region) is the scope of every store, signature and
-- sync. A.ScopeTag() is that scope as a short tag, for example "N3" = Normal (PvE) ruleset in region 3.
local RULESET_CODE = { N = true, P = true, R = true, Q = true, H = true }   -- Normal, PvP, RP, RP-PvP, Hardcore
local cachedRuleset, cachedRegion = nil, nil

local function gameRule(name)
    if not (C_GameRules and type(C_GameRules.IsGameRuleActive) == "function") then return nil end
    local rules = Enum and Enum.GameRule
    local rule = type(rules) == "table" and rules[name] or nil
    if rule == nil then return nil end
    local ok, on = A.Quiet("IsGameRuleActive", C_GameRules.IsGameRuleActive, rule)
    if not ok then return nil end
    return on == true
end

function A.Ruleset()
    if cachedRuleset then return cachedRuleset end
    local pvp, rp, hc = gameRule("PvPRuleset"), gameRule("RPRuleset"), gameRule("HardcoreRuleset")
    local code = (hc and "H") or (pvp and rp and "Q") or (pvp and "P") or (rp and "R") or "N"
    -- Cache only an answer the client actually gave (the API may not be ready before login).
    if pvp ~= nil or rp ~= nil or hc ~= nil then cachedRuleset = code end
    return code
end

function A.Region()
    if cachedRegion then return cachedRegion end
    local ok, r = A.Quiet("GetCurrentRegion", GetCurrentRegion)
    r = ok and A.Num(r) or nil
    if r then cachedRegion = floor(r) % 10 end
    return cachedRegion or 0
end

function A.ScopeTag()
    return A.Ruleset() .. tostring(A.Region())
end

function A.IsScopeTag(tag)
    return type(tag) == "string" and #tag == 2 and RULESET_CODE[sub(tag, 1, 1)] == true and find(sub(tag, 2, 2), "^%d$") ~= nil
end

local function cleanName(n)
    if type(n) ~= "string" or A.IsSecret(n) then return nil end
    n = gsub(n, "[%c|\t~]+", "")
    n = gsub(n, "^%s*(.-)%s*$", "%1")
    if n == "" then return nil end
    return n
end

-- "First Last", exactly as the chat server names this character as a sender.
function A.PlayerFullName()
    local first, last
    local ok, a, b = A.Quiet("UnitFullName", UnitFullName, "player")
    if ok then first, last = cleanName(a), cleanName(b) end
    if not first then
        ok, a, b = A.Quiet("UnitName", UnitName, "player")
        if ok then first, last = cleanName(a), cleanName(b) end
    end
    first = first or "Unknown"
    if last then return first .. " " .. last end
    return first
end

-- Display name. Forever names carry no realm part, so this is the full name.
function A.ShortName(full)
    if type(full) ~= "string" then return "?" end
    return full
end

-- Canonical author / peer name: the sender name as the chat server gives it, trimmed, with inner runs of blanks
-- collapsed to one space.
function A.NormalizeAuthor(who)
    who = cleanName(who)
    if not who then return nil end
    who = gsub(who, "%s+", " ")
    if #who > 48 then return nil end
    return who
end

function A.DB()
    if type(AzNetDB) ~= "table" then AzNetDB = {} end
    local db = AzNetDB
    if db.version ~= A.VERSION then
        db.version = A.VERSION
    end
    if type(db.cfg) ~= "table" then db.cfg = {} end
    if db.cfg.enabled == nil then db.cfg.enabled = true end
    db.cfg.yellBeacons = nil  -- removed option: SAY/YELL addon messages are InvalidChatType on the target client
    if db.cfg.whisperSync == nil then db.cfg.whisperSync = true end
    if db.cfg.friendBridge == nil then db.cfg.friendBridge = true end
    if type(db.identity) ~= "table" then db.identity = {} end
    if type(db.realms) ~= "table" then db.realms = {} end
    return db
end

-- One store per scope (ruleset + region): a character's data never mixes with another ruleset's.
function A.RealmDB()
    local db = A.DB()
    local scope = A.ScopeTag()
    local r = db.realms[scope]
    if type(r) ~= "table" then
        r = { certs = {}, envs = {}, peers = {}, mutes = {}, follows = {}, pins = {}, foreign = {} }
        db.realms[scope] = r
    end
    if type(r.certs) ~= "table" then r.certs = {} end
    if type(r.envs) ~= "table" then r.envs = {} end
    if type(r.peers) ~= "table" then r.peers = {} end
    if type(r.mutes) ~= "table" then r.mutes = {} end
    if type(r.follows) ~= "table" then r.follows = {} end
    if type(r.pins) ~= "table" then r.pins = {} end
    if type(r.foreign) ~= "table" then r.foreign = {} end
    return r
end

-------------------------------------------------------------------------------
--  Event bus for apps built on top of AzNet
-------------------------------------------------------------------------------
local listeners = {}
function A.On(ev, fn)
    if type(ev) ~= "string" or type(fn) ~= "function" then return end
    local list = listeners[ev]
    if not list then list = {}; listeners[ev] = list end
    list[#list + 1] = fn
end

function A.Emit(ev, ...)
    local list = listeners[ev]
    if not list then return end
    for i = 1, #list do
        local ok, err = pcall(list[i], ...)
        if not ok then
            local k = "listener:" .. ev
            A.failures[k] = A.failures[k] or tostring(err)
        end
    end
end

-------------------------------------------------------------------------------
--  URL-Safe Base64 (A-Z, a-z, 0-9, -, _): safe for WoW addon messages (no |)
-------------------------------------------------------------------------------
local B64_ENC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
local B64_CHAR = {}
local B64_DEC = {}
for i = 1, 64 do
    local c = sub(B64_ENC, i, i)
    B64_CHAR[i - 1] = c
    B64_DEC[byte(c)] = i - 1
end

function A.B64Encode(raw)
    if type(raw) ~= "string" or raw == "" then return "" end
    local out, n, k = {}, #raw, 1
    local i = 1
    while i <= n do
        local b1 = byte(raw, i)
        local b2 = i + 1 <= n and byte(raw, i + 1) or 0
        local b3 = i + 2 <= n and byte(raw, i + 2) or 0
        local v = b1 * 65536 + b2 * 256 + b3
        local c1 = floor(v / 262144) % 64
        local c2 = floor(v / 4096) % 64
        local c3 = floor(v / 64) % 64
        local c4 = v % 64
        out[k] = B64_CHAR[c1]
        out[k + 1] = B64_CHAR[c2]
        if i + 1 <= n then
            out[k + 2] = B64_CHAR[c3]
            if i + 2 <= n then
                out[k + 3] = B64_CHAR[c4]
                k = k + 4
            else
                k = k + 3
            end
        else
            k = k + 2
        end
        i = i + 3
    end
    return concat(out)
end

function A.B64Decode(enc)
    if type(enc) ~= "string" or enc == "" then return "" end
    local out, n, k = {}, #enc, 1
    local i = 1
    while i <= n do
        local v1 = B64_DEC[byte(enc, i)]
        local v2 = i + 1 <= n and B64_DEC[byte(enc, i + 1)] or nil
        if v1 == nil or v2 == nil then return nil end
        local v3 = i + 2 <= n and B64_DEC[byte(enc, i + 2)] or nil
        local v4 = i + 3 <= n and B64_DEC[byte(enc, i + 3)] or nil
        if i + 2 <= n and v3 == nil then return nil end
        if i + 3 <= n and v4 == nil then return nil end
        local n1 = v1 * 4 + floor(v2 / 16)
        out[k] = char(n1)
        k = k + 1
        if v3 ~= nil then
            local n2 = (v2 % 16) * 16 + floor(v3 / 4)
            out[k] = char(n2)
            k = k + 1
            if v4 ~= nil then
                local n3 = (v3 % 4) * 64 + v4
                out[k] = char(n3)
                k = k + 1
            end
        end
        i = i + 4
    end
    return concat(out)
end

function A.EncodeInt(n)
    n = floor(max(0, tonumber(n) or 0))
    if n == 0 then return "A" end
    local t = {}
    while n > 0 do
        t[#t + 1] = B64_CHAR[n % 64]
        n = floor(n / 64)
    end
    local out = {}
    for i = #t, 1, -1 do out[#out + 1] = t[i] end
    return concat(out)
end

function A.DecodeInt(s)
    if type(s) ~= "string" or s == "" or #s > 9 then return nil end
    local acc = 0.0
    for i = 1, #s do
        local d = B64_DEC[byte(s, i)]
        if d == nil then return nil end
        acc = acc * 64.0 + d
    end
    return acc
end

-------------------------------------------------------------------------------
--  Untrusted text sanitization (Security against UI / escape-sequence abuse)
--  Strips |T...|t texture bombs, |A...|a atlases, |K...|k BNet tokens, |H...|h
--  spoofed hyperlinks, |c/|r color overrides, NUL bytes, and excessive lines.
-------------------------------------------------------------------------------
function A.SanitizeText(s, maxLen, allowNewlines)
    if type(s) ~= "string" or A.IsSecret(s) then return "" end
    maxLen = maxLen or 500
    if #s > maxLen * 4 then s = sub(s, 1, maxLen * 4) end
    -- Strip WoW UI escape sequences before stripping stray pipes
    s = gsub(s, "|T.-|t", "")
    s = gsub(s, "|A.-|a", "")
    s = gsub(s, "|K.-|k", "")
    s = gsub(s, "|H.-|h(.-)|h", "%1")
    s = gsub(s, "|c%x%x%x%x%x%x%x%x", "")
    s = gsub(s, "|cn[^:]*:", "")
    s = gsub(s, "|r", "")
    s = gsub(s, "|", "/")
    if allowNewlines then
        s = gsub(s, "\r\n", "\n")
        s = gsub(s, "\r", "\n")
        -- Replace control bytes except \n (10)
        s = gsub(s, "[%z\1-\9\11-\31\127]", " ")
        -- Cap consecutive newlines to 2 and total newlines to 12
        s = gsub(s, "\n\n\n+", "\n\n")
        local nl = 0
        s = gsub(s, "\n", function()
            nl = nl + 1
            return nl <= 12 and "\n" or " "
        end)
    else
        s = gsub(s, "[%c\127]+", " ")
        s = gsub(s, "%s%s+", " ")
    end
    s = gsub(s, "^%s*(.-)%s*$", "%1")
    if #s > maxLen then
        s = sub(s, 1, maxLen)
        -- Avoid cutting inside a multi-byte UTF-8 continuation sequence
        while #s > 0 do
            local b = byte(s, #s)
            if b >= 128 and b < 192 then
                s = sub(s, 1, #s - 1)
            elseif b >= 192 then
                s = sub(s, 1, #s - 1)
                break
            else
                break
            end
        end
    end
    return s
end

function A.SanitizeSlug(s, maxLen)
    if type(s) ~= "string" or A.IsSecret(s) then return "" end
    s = string.lower(gsub(s, "^%s*(.-)%s*$", "%1"))
    s = gsub(s, "^[sr]/", "")
    s = gsub(s, "[^a-z0-9_%-]", "")
    maxLen = maxLen or 20
    if #s > maxLen then s = sub(s, 1, maxLen) end
    return s
end

-------------------------------------------------------------------------------
--  Wire-safe compact dictionary codec:
--  Compresses common English & WoW substrings using `~<code_char>` while
--  escaping `\`, `\n`, `\t`, `|`, and `~` so wire frames stay 100% single-line,
--  tab-delimited, NUL-free, and immune to WoW's pipe-escape validator.
-------------------------------------------------------------------------------
local DICT_WORDS = {
    " the ", " and ", " for ", " that ", " with ", " have ", " this ", " from ",
    " looking ", " group ", " guild ", " anyone ", " Stormwind", " Orgrimmar",
    " Ironforge", " Gadgetzan", " Booty Bay", " dungeon", " raid ", " server ",
    "need ", "want ", "selling ", "buying ", " crafting", " enchant", " portal",
    " summon", " tank ", " healer", " dps ", " quest ", " gold ", " world ",
    " people ", " about ", " would ", " there ", " their ", " going ", " right ",
    " think ", " really ", "Thanks", " party ", " Run ", "LFG ", "WTB ", "WTS ",
}
local DICT_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+,-./:;<=?"
local DICT_ENC, DICT_DEC = {}, {}
for i = 1, min(#DICT_WORDS, #DICT_CHARS) do
    local w = DICT_WORDS[i]
    local k = sub(DICT_CHARS, i, i)
    DICT_ENC[i] = { w, "~" .. k }
    DICT_DEC[k] = w
end

function A.PackText(s)
    if type(s) ~= "string" or s == "" then return "" end
    -- Escape ~, \, \n, \t, | first
    s = gsub(s, "~", "~~")
    s = gsub(s, "\n", "~^")
    s = gsub(s, "\t", "~_")
    s = gsub(s, "|", "~/")
    s = gsub(s, "%z", "")
    for i = 1, #DICT_ENC do
        local pair = DICT_ENC[i]
        if find(s, pair[1], 1, true) then
            s = gsub(s, pair[1], pair[2])
        end
    end
    return s
end

function A.UnpackText(s)
    if type(s) ~= "string" or s == "" then return "" end
    return (gsub(s, "~(.)", function(c)
        if c == "~" then return "~" end
        if c == "^" then return "\n" end
        if c == "_" then return "\t" end
        if c == "/" then return "/" end
        return DICT_DEC[c] or c
    end))
end
