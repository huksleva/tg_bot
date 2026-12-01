import type { Ctx } from "./bot";
import { COMMUTE } from "./commute";
import { fetchLessons, humanDate, mskDate, mskHour } from "./schedule";
import { accessToken, columnLetter, readRange, writeCell } from "./sheets";
import { escapeHtml, type InlineKeyboard } from "./telegram";

/**
 * Посещаемость. Кнопка «Присутствую» под «В вуз» → список сегодняшних пар:
 * нажатие ставит или снимает галочку у пары, доля отмеченных сразу пишется в таблицу.
 * Если в день с парами отметки нет, в 23:00 записывается 0. Бот сам ничего не присылает.
 *
 * Таблица — Google Таблица (ATTENDANCE_SHEET_ID), листы по месяцам («Декабрь»),
 * в строке 1 даты, в строке 2 доля посещённых пар: 1, 0 или «=3/4».
 */

interface Mark {
  attended: number;
  total: number;
  picked?: number[]; // номера отмеченных пар в списке дня
  source: "button" | "auto";
  synced: boolean;
  error?: string;
}

/** С какого часа (по Москве) день без отметки считается пропущенным. */
const CLOSE_HOUR = 23;

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август",
  "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];

const markKey = (date: string) => `att:${date}`;
const lessonsKey = (date: string) => `att:lessons:${date}`;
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

interface DayLesson {
  start: string;
  end: string;
  name: string;
  type?: string; // лекц, лаб, практ
}

/** Пары дня по расписанию, без повторов по подгруппам (кэшируются на день). */
async function dayLessons(ctx: Ctx, date: string): Promise<DayLesson[]> {
  const cached = await ctx.store.getSetting(lessonsKey(date));
  if (cached !== null) return JSON.parse(cached) as DayLesson[];
  const unique = new Map<string, DayLesson>();
  for (const l of await fetchLessons(COMMUTE.groupId, date)) {
    const key = `${l.start}-${l.end}`;
    if (!unique.has(key)) unique.set(key, { start: l.start, end: l.end, name: l.name ?? "Пара", type: l.type });
  }
  const minutes = (t: string) => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
  const list = [...unique.values()].sort((x, y) => minutes(x.start) - minutes(y.start));
  await ctx.store.setSetting(lessonsKey(date), JSON.stringify(list));
  return list;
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

const shorten = (s: string, max = 30) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** По кнопке на пару: ✅ — иду, ▫️ — нет. Нажатие переключает. */
function lessonsKb(date: string, lessons: DayLesson[], picked: Set<number>): InlineKeyboard {
  return {
    inline_keyboard: lessons.map((l, i) => [{
      text: `${picked.has(i) ? "✅" : "▫️"} ${l.start} ${shorten(l.name, 28)}${l.type ? ` · ${l.type}` : ""}`,
      callback_data: `att:t:${date}:${i}`,
    }]),
  };
}

function statusLine(ctx: Ctx, mark: Mark | null) {
  if (!mark) return "";
  if (!configured(ctx)) return "\n<i>Таблица не подключена — отметка сохранена в боте и попадёт в таблицу после подключения.</i>";
  if (mark.synced) return "\n<i>Записано в таблицу.</i>";
  return `\n<i>В таблицу записать не удалось (${escapeHtml(mark.error ?? "ошибка")}), повторю через минуту.</i>`;
}

function screenText(ctx: Ctx, date: string, lessons: DayLesson[], mark: Mark | null) {
  const n = mark?.attended ?? 0;
  const total = lessons.length;
  const summary = mark
    ? `Отмечено: <b>${n} из ${total}</b> пар (${Math.round((n / total) * 100)}%).`
    : "Отметь пары, на которые идёшь.";
  return `<b>📝 Посещаемость, ${humanDate(date)}</b>\n${summary}${statusLine(ctx, mark)}`;
}

/** Нажатия кнопок «att:…». */
export async function onAttendanceCallback(ctx: Ctx, data: string, chatId: number, messageId: number, cbId: string) {
  const [, action, date = today(), index] = data.split(":");
  let lessons: DayLesson[];
  try {
    lessons = await dayLessons(ctx, date);
  } catch {
    return void (await ctx.tg.answer(cbId, "Сайт расписания не ответил, попробуй позже"));
  }
  if (!lessons.length) return void (await ctx.tg.answer(cbId, "Сегодня пар нет"));

  let mark = await loadMark(ctx, date);
  if (action === "t") {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= lessons.length) return void (await ctx.tg.answer(cbId));
    const picked = new Set(mark?.picked ?? []);
    if (picked.has(i)) picked.delete(i);
    else picked.add(i);
    await ctx.tg.answer(cbId, `${picked.has(i) ? "✅" : "Снято"}: ${shorten(lessons[i].name, 40)}`);
    const list = [...picked].sort((a, b) => a - b);
    mark = await sync(ctx, date, { attended: list.length, total: lessons.length, picked: list, source: "button", synced: false });
    await saveMark(ctx, date, mark);
  } else {
    await ctx.tg.answer(cbId);
  }

  const text = screenText(ctx, date, lessons, mark);
  const kb = lessonsKb(date, lessons, new Set(mark?.picked ?? []));
  // «Присутствую» под «В вуз» — новое сообщение, остальные кнопки меняют то же самое
  if (action === "ask") await ctx.tg.send(chatId, text, kb);
  else await ctx.tg.edit(chatId, messageId, text, kb);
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
    const total = (await dayLessons(ctx, date)).length; // сайт не ответил — попробуем на следующей минуте
    if (total > 0 && !(await loadMark(ctx, date))) {
      await saveMark(ctx, date, { attended: 0, total, picked: [], source: "auto", synced: false });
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
