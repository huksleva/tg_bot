import type { ReplyKeyboard } from "./telegram";

export const BTN = {
  home: "Домой",
  uni: "В вуз",
  schedule: "Расписание",
  weather: "Погода",
  help: "Помощь",
} as const;

/** Под «В вуз»: отметить посещаемость (см. attendance.ts). */
export const ATTEND_BUTTON = { text: "✅ Присутствую", callback_data: "att:ask" };

export const mainMenu: ReplyKeyboard = {
  keyboard: [
    [{ text: BTN.home }, { text: BTN.uni }],
    [{ text: BTN.schedule }, { text: BTN.weather }],
    [{ text: BTN.help }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};
