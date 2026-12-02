-- Сцена «Бот» для хаба Yubii Home (Lua-сцена, триггер — cron каждую минуту:
-- { conditions = { { isTrigger = true, operator = "match", property = "cron",
--   type = "date", value = { "*", "*", "*", "*", "*", "*" } } }, operator = "any" }).
--
-- Раз в минуту отправляет боту состояние отопления в детской и забирает команду:
-- «Прогрев на час», «Теплее/Холоднее», «По сценарию». Пока действует команда,
-- сцена 12 «Регулировка t» стоит на паузе: HeatScene40 = «состояние;до-когда».
-- KEY — длинная случайная строка; в репозиторий её не класть.

local URL = "https://my-tg-bot.leonid005xc.workers.dev/hub"
local KEY = "ВСТАВЬ_КЛЮЧ"
local DEV, SENSOR, SCENE = 40, 41, 12 -- термоголовка, её термометр, сцена «Регулировка t»
local GV = "HeatScene40"
local MAX_SP, MIN_SP = 28, 5

local function gvParts()
  local gv = tostring(fibaro.getGlobalVariable(GV) or "")
  return gv:match("^([^;]*)") or "", tonumber(gv:match(";(%d+)")) or 0
end

local function report(ack)
  local dev = api.get("/devices/" .. DEV) or {}
  local p = dev.properties or {}
  local w = api.get("/weather") or {}
  local _, pauseUntil = gvParts()
  return {
    sp = tonumber(p.heatingThermostatSetpoint), mode = p.thermostatMode, dead = p.dead == true,
    temp = tonumber(fibaro.getValue(SENSOR, "value")), out = tonumber(w.Temperature),
    pauseUntil = pauseUntil, ack = ack,
  }
end

local function apply(cmd)
  local state = gvParts()
  local now = os.time()
  if cmd.action == "boost" then
    fibaro.call(DEV, "setThermostatMode", "Heat")
    fibaro.call(DEV, "setHeatingThermostatSetpoint", MAX_SP)
    fibaro.setGlobalVariable(GV, state .. ";" .. (now + 3600))
  elseif cmd.action == "set" then
    local sp = math.max(MIN_SP, math.min(MAX_SP, tonumber(cmd.sp) or 20))
    fibaro.call(DEV, "setThermostatMode", "Heat")
    fibaro.call(DEV, "setHeatingThermostatSetpoint", sp)
    fibaro.setGlobalVariable(GV, state .. ";" .. (now + (tonumber(cmd.holdMin) or 180) * 60))
  elseif cmd.action == "auto" then
    fibaro.setGlobalVariable(GV, state .. ";0")
    fibaro.scene("execute", { SCENE })
  end
  fibaro.debug("bot", "команда: " .. tostring(cmd.action))
end

local function send(body, onCmd)
  net.HTTPClient():request(URL, {
    options = {
      method = "POST", timeout = 20000, data = json.encode(body),
      headers = { ["Content-Type"] = "application/json", ["X-Hub-Key"] = KEY },
    },
    success = function(r)
      if r.status ~= 200 then fibaro.debug("bot", "бот ответил HTTP " .. tostring(r.status)) return end
      local ok, res = pcall(json.decode, r.data)
      if ok and type(res) == "table" and res.cmd and onCmd then onCmd(res.cmd) end
    end,
    error = function(e) fibaro.debug("bot", "нет связи с ботом: " .. tostring(e)) end,
  })
end

send(report(), function(cmd)
  apply(cmd)
  -- Подтверждение со свежим состоянием: бот сразу обновит сообщение
  setTimeout(function() send(report(cmd.id)) end, 5000)
end)
