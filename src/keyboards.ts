import type { ReplyKeyboard } from "./telegram";

export const BTN = {
  home: "Домой",
  uni: "В вуз",
  schedule: "Расписание",
  weather: "Погода",
  heat: "Отопление",
  gpu: "Видеокарты",
  help: "Помощь", // кнопки в меню нет, но со старой клавиатуры ещё может прийти
} as const;

/** Под «В вуз»: отметить посещаемость (см. attendance.ts). */
export const ATTEND_BUTTON = { text: "✅ Присутствую", callback_data: "att:ask" };

export const mainMenu: ReplyKeyboard = {
  keyboard: [
    [{ text: BTN.home }, { text: BTN.uni }],
    [{ text: BTN.schedule }, { text: BTN.weather }],
    [{ text: BTN.heat }, { text: BTN.gpu }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};
