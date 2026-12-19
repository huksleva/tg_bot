import type { Ctx } from "./bot";
import { COMMUTE } from "./commute";
import { fetchLessons, humanDate, mskDate, mskHour } from "./schedule";
import { accessToken, columnLetter, readRange, setNote, writeRange } from "./sheets";
import { escapeHtml, type Button, type InlineKeyboard } from "./telegram";

/**
 * Посещаемость. Кнопка «Присутствую» под «В вуз» → список сегодняшних пар:
 * нажатие ставит или снимает галочку у пары, доля отмеченных сразу пишется в таблицу.
 * Кнопкой «Причина пропуска» можно написать причину. Если в день с парами отметки нет,
 * в 23:00 записывается 0. Бот сам ничего не присылает.
 *
 * Таблица — Google Таблица (ATTENDANCE_SHEET_ID), листы по месяцам («Декабрь»):
 * строка 1 — даты, строка 2 — доля посещённых пар (1, 0 или «=3/4») с заметкой,
 * на каких парах был (✅) и не был (❌), строка 3 — причина пропуска или «-».
 */

interface Mark {
  attended: number;
  total: number;
  picked?: number[]; // номера отмеченных пар в списке дня
  reason?: string; // причина пропуска; нет — в таблице «-»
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
/** Состояние диалога, пока бот ждёт причину пропуска: att:reason:<дата>:<id сообщения>. */
export const REASON_STATE = "att:reason:";
const today = () => mskDate(Math.floor(Date.now() / 1000));

const configured = (ctx: Ctx) => !!(ctx.env.GOOGLE_SA_JSON && ctx.env.ATTENDANCE_SHEET_ID);

/**
 * Кнопка-ссылка на таблицу: на телефоне откроется приложение Google Таблицы
 * (если установлено), на компьютере — браузер.
 */
export function sheetButton(ctx: Ctx): Button | null {
  const id = ctx.env.ATTENDANCE_SHEET_ID;
  return id ? { text: "📊 Открыть таблицу", url: `https://docs.google.com/spreadsheets/d/${encodeURIComponent(id)}/edit` } : null;
}

async function loadMark(ctx: Ctx, date: string): Promise<Mark | null> {
  const raw = await ctx.store.getSetting(markKey(date));
  return raw ? (JSON.parse(raw) as Mark) : null;
}

/**
 * Был ли сегодня хоть на одной паре — по галочкам «Присутствую».
 * Нет отметки или ни одной галочки — значит, не был (так же считает и автоматический 0 в 23:00).
 */
export async function attendedAny(ctx: Ctx, date: string) {
  const mark = await loadMark(ctx, date);
  return !!mark && mark.attended > 0;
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

/** Заметка к ячейке: какие пары были, а какие нет. */
export function lessonsNote(lessons: DayLesson[], picked: number[] = []) {
  return lessons.map((l, i) => `${picked.includes(i) ? "✅" : "❌"} ${l.start} ${l.name}`).join("\n");
}

/**
 * Записывает отметку в таблицу: долю, причину и заметку с парами. onlyIfEmpty — для
 * автоматического нуля: не трогать день, который уже заполнили руками.
 */
async function writeToSheet(ctx: Ctx, date: string, mark: Mark, lessons: DayLesson[], onlyIfEmpty: boolean) {
  const token = await accessToken(ctx.env.GOOGLE_SA_JSON!);
  const id = ctx.env.ATTENDANCE_SHEET_ID!;
  const sheet = MONTHS[Number(date.slice(5, 7)) - 1];
  const rows = await readRange(token, id, `'${sheet}'!1:2`);
  const column = (rows[0] ?? []).findIndex((cell) => isDateHeader(cell, date));
  if (column === -1) throw new Error(`в листе «${sheet}» нет столбца с датой ${humanDate(date)}`);
  const current = rows[1]?.[column];
  if (onlyIfEmpty && current !== undefined && current !== "") return;
  const col = columnLetter(column);
  const reason = mark.attended >= mark.total ? "-" : mark.reason?.trim() || "-";
  await writeRange(token, id, `'${sheet}'!${col}2:${col}3`, [[cellValue(mark.attended, mark.total)], [reason]]);
  await setNote(token, id, sheet, 1, column, lessonsNote(lessons, mark.picked));
}

async function sync(ctx: Ctx, date: string, mark: Mark, lessons: DayLesson[]): Promise<Mark> {
  if (!configured(ctx)) return mark;
  try {
    await writeToSheet(ctx, date, mark, lessons, mark.source === "auto");
    return { ...mark, synced: true, error: undefined };
  } catch (e) {
    console.error("Посещаемость: запись в таблицу", date, e);
    return { ...mark, synced: false, error: (e as Error).message };
  }
}

// ---------------- Кнопки ----------------

const shorten = (s: string, max = 30) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** По кнопке на пару: ✅ — иду, ▫️ — нет. Нажатие переключает. */
function lessonsKb(ctx: Ctx, date: string, lessons: DayLesson[], picked: Set<number>): InlineKeyboard {
  const rows: Button[][] = lessons.map((l, i) => [{
    text: `${picked.has(i) ? "✅" : "▫️"} ${l.start} ${shorten(l.name, 28)}${l.type ? ` · ${l.type}` : ""}`,
    callback_data: `att:t:${date}:${i}`,
  }]);
  // Причина нужна, только если пропущена хоть одна пара
  const last: Button[] = [];
  if (picked.size < lessons.length) last.push({ text: "✏️ Причина пропуска", callback_data: `att:r:${date}` });
  const sheet = sheetButton(ctx);
  if (sheet) last.push(sheet);
  if (last.length) rows.push(last);
  return { inline_keyboard: rows };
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
  const reason = mark?.reason && n < total ? `\nПричина пропуска: ${escapeHtml(mark.reason)}` : "";
  return `<b>📝 Посещаемость, ${humanDate(date)}</b>\n${summary}${reason}${statusLine(ctx, mark)}`;
}

/** Нажатия кнопок «att:…». */
export async function onAttendanceCallback(
  ctx: Ctx, data: string, chatId: number, userId: number, messageId: number, cbId: string, sentAt?: number,
) {
  // «Присутствую» без даты в кнопке — отмечаем день, когда пришло сообщение «В вуз», а не сегодня:
  // так можно отметиться и под вчерашним сообщением. Дата отправки не меняется при обновлении прогноза.
  const [, action, date = sentAt ? mskDate(sentAt) : today(), index] = data.split(":");
  let lessons: DayLesson[];
  try {
    lessons = await dayLessons(ctx, date);
  } catch {
    return void (await ctx.tg.answer(cbId, "Сайт расписания не ответил, попробуй позже"));
  }
  if (!lessons.length) return void (await ctx.tg.answer(cbId, date === today() ? "Сегодня пар нет" : `За ${humanDate(date)} пар не было`));

  let mark = await loadMark(ctx, date);
  if (action === "t") {
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= lessons.length) return void (await ctx.tg.answer(cbId));
    const picked = new Set(mark?.picked ?? []);
    if (picked.has(i)) picked.delete(i);
    else picked.add(i);
    await ctx.tg.answer(cbId, `${picked.has(i) ? "✅" : "Снято"}: ${shorten(lessons[i].name, 40)}`);
    const list = [...picked].sort((a, b) => a - b);
    mark = await sync(ctx, date, {
      attended: list.length, total: lessons.length, picked: list, reason: mark?.reason, source: "button", synced: false,
    }, lessons);
    await saveMark(ctx, date, mark);
  } else if (action === "r") {
    await ctx.store.setState(userId, `${REASON_STATE}${date}:${messageId}`);
    await ctx.tg.answer(cbId);
    return void (await ctx.tg.send(chatId,
      `Напиши причину пропуска за ${humanDate(date)} одним сообщением.\n<i>Отправь «-», если причины нет.</i>`,
      { inline_keyboard: [[{ text: "Отмена", callback_data: `att:rc:${date}` }]] }));
  } else if (action === "rc") {
    await ctx.store.setState(userId, null);
    await ctx.tg.answer(cbId, "Отменено");
    return void (await ctx.tg.edit(chatId, messageId, "Причину не записал."));
  } else {
    await ctx.tg.answer(cbId);
  }

  const text = screenText(ctx, date, lessons, mark);
  const kb = lessonsKb(ctx, date, lessons, new Set(mark?.picked ?? []));
  // «Присутствую» под «В вуз» — новое сообщение, остальные кнопки меняют то же самое
  if (action === "ask") await ctx.tg.send(chatId, text, kb);
  else await ctx.tg.edit(chatId, messageId, text, kb);
}

/**
 * Текст после «Причина пропуска» (state — из REASON_STATE). «-» — причины нет.
 * Обновляет сообщение с парами и таблицу.
 */
export async function onAttendanceReason(ctx: Ctx, state: string, text: string, chatId: number, userId: number) {
  await ctx.store.setState(userId, null);
  const [date, messageId] = state.slice(REASON_STATE.length).split(":");
  let lessons: DayLesson[];
  try {
    lessons = await dayLessons(ctx, date);
  } catch {
    return void (await ctx.tg.send(chatId, "Сайт расписания не ответил — причину не записал, попробуй позже."));
  }
  if (!lessons.length) return;
  const reason = text.trim() === "-" ? undefined : text.trim().slice(0, 200);
  const prev = await loadMark(ctx, date);
  // Причина без отметок — значит, не был ни на одной паре
  const mark = await sync(ctx, date, {
    attended: prev?.attended ?? 0, total: lessons.length, picked: prev?.picked ?? [], reason,
    source: "button", synced: false,
  }, lessons);
  await saveMark(ctx, date, mark);
  await ctx.tg.send(chatId, reason ? `Записал причину: ${escapeHtml(reason)}` : "Причину не указал — в таблице будет «-».");
  const id = Number(messageId);
  if (id) {
    await ctx.tg.edit(chatId, id, screenText(ctx, date, lessons, mark), lessonsKb(ctx, date, lessons, new Set(mark.picked ?? [])))
      .catch(() => undefined); // старое сообщение могли удалить
  }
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
    await saveMark(ctx, day, await sync(ctx, day, mark, await dayLessons(ctx, day)));
  }
}
