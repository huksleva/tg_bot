import type { Ctx } from "./bot";
import { COMMUTE } from "./commute";
import { fetchDay, humanDate, mskDate, mskHour } from "./schedule";
import { accessToken, columnLetter, readRange, writeCell } from "./sheets";
import type { InlineKeyboard } from "./telegram";

/**
 * Посещаемость. Кнопка «Присутствую» под «В вуз» → «на скольких парах из N».
 * Если в день с парами отметки нет, в 23:00 записывается 0. Бот сам ничего не присылает.
 *
 * Таблица — Google Таблица (ATTENDANCE_SHEET_ID), листы по месяцам («Декабрь»),
 * в строке 1 даты, в строке 2 доля посещённых пар: 1, 0 или «=3/4».
 */

interface Mark {
  attended: number;
  total: number;
  source: "button" | "auto";
  synced: boolean;
  error?: string;
}

/** С какого часа (по Москве) день без отметки считается пропущенным. */
const CLOSE_HOUR = 23;

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август",
  "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];

const markKey = (date: string) => `att:${date}`;
const countKey = (date: string) => `att:count:${date}`;
const closedKey = (date: string) => `att:closed:${date}`;
const PENDING = "att:pending";
const today = () => mskDate(Math.floor(Date.now() / 1000));

const configured = (ctx: Ctx) => !!(ctx.env.GOOGLE_SA_JSON && ctx.env.ATTENDANCE_SHEET_ID);

async function loadMark(ctx: Ctx, date: string): Promise<Mark | null> {
  const raw = await ctx.store.getSetting(markKey(date));
  return raw ? (JSON.parse(raw) as Mark) : null;
}

async function saveMark(ctx: Ctx, date: string, mark: Mark) {
  await ctx.store.setSetting(markKey(date), JSON.stringify(mark));
  const pending = new Set(JSON.parse((await ctx.store.getSetting(PENDING)) ?? "[]") as string[]);
  if (mark.synced) pending.delete(date);
  else pending.add(date);
  await ctx.store.setSetting(PENDING, JSON.stringify([...pending].sort()));
}

/** Сколько пар в этот день по расписанию (кэшируется на день). */
async function lessonCount(ctx: Ctx, date: string): Promise<number> {
  const cached = await ctx.store.getSetting(countKey(date));
  if (cached !== null) return Number(cached);
  const day = await fetchDay(COMMUTE.groupId, date);
  const count = day?.count ?? 0;
  await ctx.store.setSetting(countKey(date), String(count));
  return count;
}

// ---------------- Таблица ----------------

/** Значение ячейки в формате таблицы: 1, 0 или «=3/4». */
export const cellValue = (attended: number, total: number) =>
  attended === 0 ? 0 : attended >= total ? 1 : `=${attended}/${total}`;

/** Совпадает ли заголовок столбца с датой: серийный номер даты или текст «01.12.2026». */
export function isDateHeader(cell: unknown, date: string) {
  const [y, m, d] = date.split("-").map(Number);
  if (typeof cell === "number") return Math.floor(cell) === (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
  if (typeof cell !== "string") return false;
  const s = cell.trim();
  const dmy = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dmy) return Number(dmy[1]) === d && Number(dmy[2]) === m && Number(dmy[3]) === y;
  return s.slice(0, 10) === date;
}

/**
 * Записывает отметку в таблицу. onlyIfEmpty — для автоматического нуля:
 * не трогать ячейку, которую уже заполнили руками.
 */
async function writeToSheet(ctx: Ctx, date: string, mark: Mark, onlyIfEmpty: boolean) {
  const token = await accessToken(ctx.env.GOOGLE_SA_JSON!);
  const sheet = MONTHS[Number(date.slice(5, 7)) - 1];
  const rows = await readRange(token, ctx.env.ATTENDANCE_SHEET_ID!, `'${sheet}'!1:2`);
  const column = (rows[0] ?? []).findIndex((cell) => isDateHeader(cell, date));
  if (column === -1) throw new Error(`в листе «${sheet}» нет столбца с датой ${humanDate(date)}`);
  const current = rows[1]?.[column];
  if (onlyIfEmpty && current !== undefined && current !== "") return;
  await writeCell(token, ctx.env.ATTENDANCE_SHEET_ID!, `'${sheet}'!${columnLetter(column)}2`,
    cellValue(mark.attended, mark.total));
}

async function sync(ctx: Ctx, date: string, mark: Mark): Promise<Mark> {
  if (!configured(ctx)) return mark;
  try {
    await writeToSheet(ctx, date, mark, mark.source === "auto");
    return { ...mark, synced: true, error: undefined };
  } catch (e) {
    console.error("Посещаемость: запись в таблицу", date, e);
    return { ...mark, synced: false, error: (e as Error).message };
  }
}

// ---------------- Кнопки ----------------

function pickKb(date: string, total: number): InlineKeyboard {
  const buttons = Array.from({ length: total + 1 }, (_, k) => ({
    text: k === 0 ? "Не был" : `${k} из ${total}`,
    callback_data: `att:set:${date}:${k}:${total}`,
  }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 4) rows.push(buttons.slice(i, i + 4));
  return { inline_keyboard: rows };
}

const editKb = (date: string): InlineKeyboard => ({
  inline_keyboard: [[{ text: "Изменить", callback_data: `att:edit:${date}` }]],
});

function markLine(mark: Mark) {
  const percent = Math.round((mark.attended / mark.total) * 100);
  return `${mark.attended} из ${mark.total} пар (${percent}%)`;
}

function statusLine(ctx: Ctx, mark: Mark) {
  if (!configured(ctx)) return "<i>Таблица не подключена — отметка сохранена в боте и попадёт в таблицу после подключения.</i>";
  if (mark.synced) return "<i>Записано в таблицу.</i>";
  return `<i>В таблицу записать не удалось (${mark.error ?? "ошибка"}), повторю через минуту.</i>`;
}

async function pickText(ctx: Ctx, date: string, total: number) {
  const mark = await loadMark(ctx, date);
  const now = mark ? `\nСейчас отмечено: ${markLine(mark)}.` : "";
  return `<b>📝 Посещаемость, ${humanDate(date)}</b>\nПар по расписанию: ${total}. На скольких был или будешь?${now}`;
}

/** Нажатия кнопок «att:…». */
export async function onAttendanceCallback(ctx: Ctx, data: string, chatId: number, messageId: number, cbId: string) {
  const [, action, date = today(), k, n] = data.split(":");

  if (action === "ask" || action === "edit") {
    let total: number;
    try {
      total = await lessonCount(ctx, date);
    } catch {
      return void (await ctx.tg.answer(cbId, "Сайт расписания не ответил, попробуй позже"));
    }
    if (!total) return void (await ctx.tg.answer(cbId, "Сегодня пар нет"));
    await ctx.tg.answer(cbId);
    const text = await pickText(ctx, date, total);
    // «Присутствую» под «В вуз» — новое сообщение, «Изменить» — то же самое
    if (action === "ask") await ctx.tg.send(chatId, text, pickKb(date, total));
    else await ctx.tg.edit(chatId, messageId, text, pickKb(date, total));
    return;
  }

  if (action === "set") {
    const attended = Number(k);
    const total = Number(n);
    if (!Number.isInteger(attended) || !Number.isInteger(total) || total <= 0) return void (await ctx.tg.answer(cbId));
    await ctx.tg.answer(cbId, "Записываю…");
    const mark = await sync(ctx, date, { attended, total, source: "button", synced: false });
    await saveMark(ctx, date, mark);
    await ctx.tg.edit(chatId, messageId,
      `<b>📝 Посещаемость, ${humanDate(date)}</b>\n✅ Отмечено: ${markLine(mark)}.\n${statusLine(ctx, mark)}`,
      editKb(date));
    return;
  }

  await ctx.tg.answer(cbId);
}

// ---------------- Cron ----------------

/**
 * Раз в минуту: в 23:00 закрывает день (нет отметки при парах — 0)
 * и дописывает в таблицу отметки, которые не удалось записать сразу.
 */
export async function runAttendance(ctx: Ctx) {
  const t = Math.floor(Date.now() / 1000);
  const date = mskDate(t);
  if (mskHour(t) >= CLOSE_HOUR && !(await ctx.store.getSetting(closedKey(date)))) {
    const total = await lessonCount(ctx, date); // сайт не ответил — попробуем на следующей минуте
    if (total > 0 && !(await loadMark(ctx, date))) {
      await saveMark(ctx, date, { attended: 0, total, source: "auto", synced: false });
      console.log(`Посещаемость ${date}: отметки нет, записываю 0 из ${total}`);
    }
    await ctx.store.setSetting(closedKey(date), "1");
  }

  if (!configured(ctx)) return;
  const pending = JSON.parse((await ctx.store.getSetting(PENDING)) ?? "[]") as string[];
  for (const day of pending) {
    const mark = await loadMark(ctx, day);
    if (!mark) continue;
    await saveMark(ctx, day, await sync(ctx, day, mark));
  }
}
