import type { Ctx } from "./bot";
import { mskTime } from "./schedule";
import type { InlineKeyboard } from "./telegram";

/**
 * Отопление в детской: термоголовка 40 на хабе Yubii Home, ею управляет Lua-сцена 12
 * «Регулировка t». Удалённый доступ Nice до хаба не доходит, поэтому связь обратная:
 * сцена «Бот» на хабе раз в минуту присылает сюда состояние (POST /hub) и забирает
 * команду, если она есть. Код сцены — hub/bot-scene.lua.
 *
 * Пока действует ручная команда, сцена 12 стоит на паузе (глобальная переменная
 * HeatScene40 = «состояние;до-когда»). Пауза кончилась или «По сценарию» — снова сцена.
 */

/** Что прислал хаб. */
export interface HubReport {
  sp?: number; // уставка головки, °C
  mode?: string; // Heat / Off
  dead?: boolean; // головка не на связи
  temp?: number; // термометр головки
  out?: number; // улица
  pauseUntil?: number; // до какого времени сцена 12 на паузе (unix)
  ack?: string; // id выполненной команды
  receivedAt: number;
}

type Action = { action: "boost" } | { action: "set"; sp: number; holdMin: number } | { action: "auto" };
interface Command {
  id: string;
  cmd: Action;
  label: string;
  chatId: number;
  messageId: number;
  at: number;
}

const REPORT = "heat:report";
const COMMAND = "heat:cmd";
const KEY = "heat:key";

export const MAX_SP = 28;
const MIN_SP = 5;
/** Сколько держится «Теплее/Холоднее», потом снова сцена. */
const HOLD_MIN = 180;
/** Хаб пишет раз в минуту; дольше трёх минут тишины — нет связи. */
const STALE_SEC = 180;

const nowSec = () => Math.floor(Date.now() / 1000);

async function load<T>(ctx: Ctx, key: string): Promise<T | null> {
  const raw = await ctx.store.getSetting(key);
  return raw ? (JSON.parse(raw) as T) : null;
}

// ---------------- Хаб ----------------

/**
 * Ключ хаба: секрет HUB_KEY из Cloudflare, а если его нет — первый присланный ключ
 * (длинный случайный, зашит в сцену на хабе) запоминается в базе.
 */
async function checkKey(ctx: Ctx, key: string | null) {
  if (!key || key.length < 32) return false;
  if (ctx.env.HUB_KEY) return key === ctx.env.HUB_KEY;
  const saved = await ctx.store.getSetting(KEY);
  if (saved) return key === saved;
  await ctx.store.setSetting(KEY, key);
  console.log("Отопление: ключ хаба сохранён");
  return true;
}

/** POST /hub от сцены на хабе: принимает состояние, отдаёт команду. */
export async function onHubRequest(ctx: Ctx, request: Request): Promise<Response> {
  if (!(await checkKey(ctx, request.headers.get("X-Hub-Key")))) return new Response("Forbidden", { status: 403 });
  const body = (await request.json().catch(() => ({}))) as Partial<HubReport>;
  const report: HubReport = {
    sp: num(body.sp), mode: str(body.mode), dead: body.dead === true, temp: num(body.temp), out: num(body.out),
    pauseUntil: num(body.pauseUntil), ack: str(body.ack), receivedAt: nowSec(),
  };
  await ctx.store.setSetting(REPORT, JSON.stringify(report));

  const pending = await load<Command>(ctx, COMMAND);
  if (pending && report.ack === pending.id) {
    // Команда выполнена — обновляем сообщение, с которого её отправили
    await ctx.store.setSetting(COMMAND, "");
    await ctx.tg.edit(pending.chatId, pending.messageId, screenText(report, null), heatKb)
      .catch((e) => console.warn("Отопление: не обновил сообщение", e));
    return Response.json({});
  }
  return Response.json(pending ? { cmd: { id: pending.id, ...pending.cmd } } : {});
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

// ---------------- Экран ----------------

export const heatKb: InlineKeyboard = {
  inline_keyboard: [
    [{ text: "🔥 Прогрев на час", callback_data: "heat:boost" }],
    [{ text: "➖ Холоднее", callback_data: "heat:down" }, { text: "➕ Теплее", callback_data: "heat:up" }],
    [{ text: "↩️ По сценарию", callback_data: "heat:auto" }, { text: "🔄 Обновить", callback_data: "heat:refresh" }],
  ],
};

/**
 * Цвет кольца головки по инструкции FIBARO (FGT-001): Off — белое, полностью открыта
 * (Manufacturer specific) — пурпурное, в Heat цвет зависит от уставки: 16° и ниже синее … 24° и выше красное.
 */
const RING: [number, string][] = [
  [16, "🔵 синее"], [17, "🩵 голубое"], [18, "🩵 бирюзовое"], [19, "🟢 светло-зелёное"], [20, "🟢 зелёное"],
  [21, "🟢 салатовое"], [22, "🟡 жёлтое"], [23, "🟠 оранжевое"],
];

export function ringColor(mode?: string, sp?: number) {
  if (mode === "Off") return "⚪ белое";
  if (mode && /manufacturer|fullpower/i.test(mode)) return "🟣 фиолетовое";
  if (sp === undefined) return null;
  const t = Math.round(sp);
  return RING.find(([max]) => t <= max)?.[1] ?? "🔴 красное";
}

const deg = (v?: number) => (v === undefined ? "—" : `${Number.isInteger(v) ? v : v.toFixed(1)}°`);

export function screenText(r: HubReport | null, pending: Command | null) {
  const title = "<b>🔥 Отопление — детская</b>";
  if (!r) {
    return `${title}\nХаб ещё не выходил на связь. Проверь, что на нём включена сцена «Бот».`;
  }
  const lines = [title, `В комнате: <b>${deg(r.temp)}</b> · на улице ${deg(r.out)}`];
  const paused = (r.pauseUntil ?? 0) > nowSec();
  let head: string;
  if (r.mode === "Off") head = paused ? `выключена (вручную до ${mskTime(r.pauseUntil!)})` : "выключена (ночь по сценарию)";
  else if (paused && r.sp === MAX_SP) head = `<b>${deg(r.sp)}</b>, прогрев до ${mskTime(r.pauseUntil!)}`;
  else if (paused) head = `<b>${deg(r.sp)}</b>, вручную до ${mskTime(r.pauseUntil!)}`;
  else head = `<b>${deg(r.sp)}</b>, по сценарию`;
  lines.push(`Головка: ${head}`);
  const ring = ringColor(r.mode, r.sp);
  if (ring) lines.push(`Кольцо: ${ring}`);
  if (r.dead) lines.push("⚠️ Головка не на связи с хабом");

  const notes: string[] = [];
  if (pending) notes.push(`⏳ «${pending.label}» — хаб выполнит в течение минуты`);
  if (nowSec() - r.receivedAt > STALE_SEC) notes.push(`Хаб не на связи с ${mskTime(r.receivedAt)}`);
  else notes.push(`Хаб на связи, данные на ${mskTime(r.receivedAt)}`);
  return `${lines.join("\n")}\n\n<i>${notes.join("\n")}</i>`;
}

export async function showHeating(ctx: Ctx, chatId: number) {
  const [r, pending] = await Promise.all([load<HubReport>(ctx, REPORT), load<Command>(ctx, COMMAND)]);
  await ctx.tg.send(chatId, screenText(r, pending), heatKb);
}

/** Нажатия «heat:…». */
export async function onHeatingCallback(ctx: Ctx, data: string, chatId: number, messageId: number, cbId: string) {
  const r = await load<HubReport>(ctx, REPORT);
  let pending = await load<Command>(ctx, COMMAND);
  const action = data.slice("heat:".length);

  if (action !== "refresh") {
    let cmd: Action;
    let label: string;
    if (action === "boost") {
      cmd = { action: "boost" };
      label = "Прогрев на час";
    } else if (action === "auto") {
      cmd = { action: "auto" };
      label = "По сценарию";
    } else if (action === "up" || action === "down") {
      // Несколько нажатий до того, как хаб забрал команду, складываются
      const base = pending?.cmd.action === "set" ? pending.cmd.sp
        : r?.mode === "Off" || r?.sp === undefined ? 20 : r.sp;
      const sp = Math.max(MIN_SP, Math.min(MAX_SP, Math.round(base) + (action === "up" ? 1 : -1)));
      cmd = { action: "set", sp, holdMin: HOLD_MIN };
      label = `${sp}° на ${HOLD_MIN / 60} ч`;
    } else {
      return void (await ctx.tg.answer(cbId));
    }
    pending = { id: crypto.randomUUID().slice(0, 8), cmd, label, chatId, messageId, at: nowSec() };
    await ctx.store.setSetting(COMMAND, JSON.stringify(pending));
    await ctx.tg.answer(cbId, `${label} — отправлено`);
  } else {
    await ctx.tg.answer(cbId);
  }
  await ctx.tg.edit(chatId, messageId, screenText(r, pending), heatKb).catch(() => undefined); // «не изменилось»
}
