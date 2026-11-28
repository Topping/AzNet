-- wow-mock.lua - just enough of the WoW API for tools/test/lua-run.test.js to load every addon file
-- and drive a short simulated session in fengari. Records what the addon did in __mock.
__mock = { t = 100, px = 300, py = -4700, inst = 1, frames = {}, waypoints = {}, log = {}, errors = {}, superTracking = false,
           speed = 0, taxi = false }

local noop = function() end
local frameMeta
local function newObject(kind, parent)
    local o = { __kind = kind, __scripts = {}, __events = {}, __shown = true, __parent = parent }
    return setmetatable(o, frameMeta)
end
local methods = {
    SetScript = function(self, name, fn) self.__scripts[name] = fn end,
    GetScript = function(self, name) return self.__scripts[name] end,
    RegisterEvent = function(self, e) self.__events[e] = true end,
    UnregisterEvent = function(self, e) self.__events[e] = nil end,
    UnregisterAllEvents = function(self) self.__events = {} end,
    CreateTexture = function(self) return newObject("Texture", self) end,
    CreateFontString = function(self) return newObject("FontString", self) end,
    Show = function(self) self.__shown = true end,
    Hide = function(self) self.__shown = false end,
    SetShown = function(self, v) self.__shown = v and true or false end,
    IsShown = function(self) return self.__shown end,
    GetWidth = function() return 1024 end,
    GetHeight = function() return 768 end,
    GetCenter = function() return 512, 384 end,
    GetEffectiveScale = function() return 1 end,
    GetPoint = function() return "CENTER", nil, "CENTER", 0, 0 end,
    SetText = function(self, t) self.__text = t end,
    GetText = function(self) return self.__text end,
    SetAtlas = function() return true end,
    HookScript = function(self, name, fn)
        local old = self.__scripts[name]
        self.__scripts[name] = old and function(...) old(...); fn(...) end or fn
    end,
    SetFont = function(self, path) self.__font = path; return true end,
    GetFont = function(self) return self.__font end,
    SetFocus = function(self) self.__focus = true end,
    ClearFocus = function(self) self.__focus = false end,
    SetAlpha = function(self, a) self.__alpha = a end,
    GetAlpha = function(self) return self.__alpha or 1 end,
    IsMouseOver = function() return false end,
    GetFrameLevel = function() return 1 end,
}
-- unknown methods (capitalised) are no-ops; other fields are nil, as on real frames
frameMeta = { __index = function(_, k) return methods[k] or (type(k) == "string" and string.find(k, "^%u") and noop) or nil end }

function CreateFrame(kind, name, parent)
    local f = newObject(kind, parent)
    __mock.frames[#__mock.frames + 1] = f
    if name then _G[name] = f end
    return f
end
UIParent = newObject("Frame")
WorldFrame = newObject("Frame")
DEFAULT_CHAT_FRAME = { AddMessage = function(_, m) __mock.log[#__mock.log + 1] = m end }
SlashCmdList = {}

function GetTime() return __mock.t end
function GetServerTime() return math.floor(__mock.t) + 1700000000 end
function UnitPosition(u) if __mock.inst == nil then return nil end return __mock.px, __mock.py, 0, __mock.inst end
function GetPlayerFacing() return 0 end
function GetUnitSpeed() return __mock.speed, 7, 4.5, 4.7 end
function IsMounted() return false end
function GetShapeshiftForm() return 0 end
function UnitOnTaxi() return __mock.taxi end
function IsSwimming() return false end
function IsFlying() return false end
function IsOutdoors() return true end
function UnitFactionGroup() return "Horde", "Horde" end
function UnitClass() return "Warrior", "WARRIOR", 1 end
function UnitName() return "Tester" end
function GetRealmName() return "Testrealm" end
function GetBindLocation() return "Orgrimmar" end
function GetItemCount() return 1 end
function GetCameraZoom() return 5 end
function GetCVar() return "90" end
function IsPlayerSpell() return false end
function IsSpellKnown() return false end
C_Container = { GetItemCooldown = function() return 50, 3600, 1 end }   -- hearthstone used at t = 50: ready in ~1 h
C_Spell = { GetSpellCooldown = function() return { startTime = 0, duration = 0, isEnabled = true, isActive = false } end }
C_TaxiMap = {
    GetTaxiNodesForMap = function(m) if m == 1414 then return { { nodeID = 23, isUndiscovered = false }, { nodeID = 25, isUndiscovered = false }, { nodeID = 40, isUndiscovered = not __mock.knowGadgetzan } } end return {} end,
    GetAllTaxiNodes = function() return {} end,
}
function CreateVector2D(x, y) return { x = x, y = y, GetXY = function(self) return self.x, self.y end } end
UiMapPoint = { CreateFromCoordinates = function(id, x, y) return { uiMapID = id, position = CreateVector2D(x, y) } end }

-- uiMaps: Durotar (1411) and Kalimdor (1414): world rectangles {minX, maxX, minY, maxY}
local RECTS = { [1411] = { 1, -1716.67, 1808.33, -7250, -1962.5 }, [1413] = { 1, -5000, 1500, -5000, 1500 }, [1414] = { 1, -12000, 12000, -6000, 6000 } }
C_Map = {
    GetBestMapForUnit = function() if __mock.px < -1716 then return 1413 end return 1411 end,
    GetWorldPosFromMapPos = function(id, v)
        local r = RECTS[id]
        if not r then return nil end
        -- uiToWorld (tools/lib/db2.js): x = maxX - uy * (maxX - minX), y = maxY - ux * (maxY - minY)
        return r[1], CreateVector2D(r[3] - v.y * (r[3] - r[2]), r[5] - v.x * (r[5] - r[4]))
    end,
    CanSetUserWaypointOnMap = function() return true end,
    SetUserWaypoint = function(p)
        __mock.waypoints[#__mock.waypoints + 1] = { id = p.uiMapID, x = p.position.x, y = p.position.y }
        __mock.userWaypoint = p
    end,
    GetUserWaypoint = function() return __mock.userWaypoint end,
    ClearUserWaypoint = function() __mock.userWaypoint = nil; __mock.cleared = (__mock.cleared or 0) + 1 end,
    HasUserWaypoint = function() return __mock.userWaypoint ~= nil end,
    GetMapInfo = function(id) return { name = "Zone " .. tostring(id) } end,
}
C_SuperTrack = {
    IsSuperTrackingUserWaypoint = function() return __mock.superTracking end,
    SetSuperTrackedUserWaypoint = function(v) __mock.superTracking = v; __mock.superTrackCalls = (__mock.superTrackCalls or 0) + 1 end,
}
local nav = newObject("Frame")
C_Navigation = {
    GetFrame = function() return nav end,
    HasValidScreenPosition = function() return true end,
    WasClampedToScreen = function() return __mock.clamped or false end,
    GetDistance = function() return 28 end,
    GetTargetState = function() return 0 end,
}
AzerothTripviewDB = { sync = { Testrealm = { OG_UC = { e = 1700000000, q = 1.5, at = 1700000050, src = "ride" }, OG_GG = { e = 1699999000, q = 4, at = 1700000000, src = "seed", by = "the server clock" } } } }

function __fire(event, ...)
    for _, f in ipairs(__mock.frames) do
        local fn = f.__scripts.OnEvent
        if fn and f.__events[event] then fn(f, event, ...) end
    end
end
-- UI support
Minimap = newObject("Frame")
UISpecialFrames = {}
GameTooltip = newObject("Frame")
function hooksecurefunc(t, name, fn) local old = t[name]; t[name] = function(...) local r = old(...); fn(...); return r end end
function IsAltKeyDown() return __mock.alt or false end
function GetCursorPosition() return 500, 400 end
function GetPhysicalScreenSize() return 1920, 1080 end
-- phone mode status bar (UI/Phone.lua)
function GetGameTime() return 14, 5 end
function GetNetStats() return 0, 0, 40, 95 end
function GetInventoryItemDurability(slot) if slot == 1 then return 30, 100 elseif slot == 5 then return 50, 100 end return nil end
-- runs a frame's script as the game would
function __script(f, name, ...) local fn = f.__scripts[name]; if fn then return fn(f, ...) end end

function __tick(dt)
    __mock.t = __mock.t + dt
    for _, f in ipairs(__mock.frames) do
        local fn = f.__scripts.OnUpdate
        if fn then fn(f, dt) end
    end
end
