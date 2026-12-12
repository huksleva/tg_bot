export interface Env {
  DB: D1Database;
  /** Секрет: токен от @BotFather */
  BOT_TOKEN: string;
  /** Секрет: пароль, который Telegram прикладывает к каждому запросу вебхука */
  WEBHOOK_SECRET: string;
  /** Необязательно: ID пользователей через запятую, кому бот отвечает. Пусто — всем. */
  ALLOWED_IDS?: string;
  /** Адрес функции-посредника в Яндекс.Облаке (для прогноза транспорта) */
  RELAY_URL?: string;
  /** Секрет: пароль посредника */
  RELAY_SECRET?: string;
  /** Необязательно, секрет: ключ ScrapingBee — цены с Авито, Ozon и DNS (см. gpu.ts) */
  SCRAPER_KEY?: string;
  /** Секрет: JSON-ключ сервисного аккаунта Google (для таблицы посещаемости) */
  GOOGLE_SA_JSON?: string;
  /** ID Google Таблицы посещаемости (из её адреса) */
  ATTENDANCE_SHEET_ID?: string;
  /** Необязательно: ключ хаба Yubii (иначе запоминается первый присланный, см. heating.ts) */
  HUB_KEY?: string;
  /** Только для тестов: адрес Bot API */
  TELEGRAM_API?: string;
}
