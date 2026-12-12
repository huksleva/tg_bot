import type { Ctx } from "./bot";
import type { Env } from "./env";
import { escapeHtml, type InlineKeyboard } from "./telegram";

/**
 * Цены на видеокарты в России. Кнопка «Видеокарты» / команда /gpu.
 *
 * Магазины (Регард, Яндекс Маркет, Онлайнтрейд, XCOM, e-katalog; Wildberries, Ozon, Авито, DNS,
 * Ситилинк — когда пускают: обычно закрыты защитой от ботов)
 * загружает посредник в Яндекс.Облаке (relay/prices.js), бот оставляет только нужную модель,
 * отбрасывает ноутбуки, сборки и аксессуары и считает по магазину минимум и медиану.
 * Для ориентира — рекомендованная цена NVIDIA в долларах по курсу ЦБ.
 * Если задан секрет SCRAPER_KEY (ключ ScrapingBee), Авито, Ozon и DNS загружаются через него —
 * это ~90 кредитов за обновление, поэтому результат кэшируется на 3 часа (без ключа — на 20 минут).
 * Кнопка «Обновить» собирает заново.
 */

interface Model {
  key: string;
  name: string;
  query: string;
  match: RegExp;
  /** Рекомендованная цена NVIDIA (MSRP), $ */
  msrpUsd: number;
  /** Разумные границы цены в ₽: дешевле — аксессуар или обман, дороже — сборка */
  min: number;
  max: number;
}

export const MODELS: Model[] = [
  { key: "5070ti", name: "RTX 5070 Ti", query: "rtx 5070 ti", match: /5070\s*-?\s*ti\b/i, msrpUsd: 749, min: 45_000, max: 400_000 },
  { key: "5080", name: "RTX 5080", query: "rtx 5080", match: /5080(?!\s*-?\s*(ti|super))/i, msrpUsd: 999, min: 65_000, max: 500_000 },
];

/** Слова в названии, по которым это не отдельная видеокарта. */
const EXCLUDE = /ноутбук|laptop|компьютер|системный блок|\bпк\b|сборк|моноблок|блок питания|водоблок|кабел|кронштейн|держател|бэкплейт|backplate|коробк|запчаст|неисправ|нерабоч|super|аренд|майнинг ферм/i;

interface Item { title: string; price: number; url: string | null }
interface ShopResult { id: string; name: string; items?: Item[]; error?: string }
interface RelayAnswer { query: string; at: number; scraperCost?: number; shops: ShopResult[] }

interface ShopStats { name: string; count: number; min?: Item; median?: number; error?: string; used?: boolean }
interface ModelReport { model: Model; shops: ShopStats[]; best?: Item & { shop: string } }
interface Report { at: number; usdRate: number | null; models: ModelReport[] }

const CACHE_KEY = "gpu:report";
const cacheSec = (env: Env) => (env.SCRAPER_KEY ? 3 * 3600 : 20 * 60);

/** Оставляет товары этой модели и считает цены по магазину. */
export function summarize(model: Model, shops: ShopResult[]): ModelReport {
  const stats: ShopStats[] = shops.map((s) => {
    if (s.error) return { name: s.name, count: 0, error: s.error };
    const items = (s.items ?? [])
      .filter((it) => model.match.test(it.title) && !EXCLUDE.test(it.title) && it.price >= model.min && it.price <= model.max)
      .sort((a, b) => a.price - b.price);
    if (!items.length) return { name: s.name, count: 0 };
    return { name: s.name, count: items.length, min: items[0], median: items[Math.floor((items.length - 1) / 2)].price, used: s.id === "avito" };
  });
  // Лучшая цена — среди новых (Авито с б/у не в счёт)
  let best: ModelReport["best"];
  for (const s of stats) {
    if (s.min && !s.used && (!best || s.min.price < best.price)) best = { ...s.min, shop: s.name };
  }
  return { model, shops: stats, best };
}

const rub = (n: number) => `${Math.round(n).toLocaleString("ru-RU").replace(/ /g, " ")} ₽`;
const link = (text: string, url: string | null) => (url ? `<a href="${escapeHtml(url).replace(/"/g, "&quot;")}">${text}</a>` : text);

export function reportText(r: Report): string {
  const time = new Date(r.at * 1000).toLocaleString("ru-RU", {
    timeZone: "Europe/Moscow", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
  });
  const blocks = r.models.map(({ model, shops, best }) => {
    const head = best
      ? `<b>${model.name}</b> — от <b>${rub(best.price)}</b> (${escapeHtml(best.shop)})\n${link(escapeHtml(best.title.slice(0, 70)), best.url)}`
      : `<b>${model.name}</b> — новых предложений не нашёл`;
    const lines = shops.flatMap((s) => (s.min ? [{ ...s, min: s.min }] : [])).map((s) => {
      const median = s.count > 2 && s.median !== s.min.price ? `, обычно ~${rub(s.median!)}` : "";
      return `• ${escapeHtml(s.name)}${s.used ? " (б/у и новые)" : ""}: ${link(`от ${rub(s.min.price)}`, s.min.url)}${median} · ${s.count} шт.`;
    });
    const msrp = r.usdRate
      ? `\n<i>Рекомендованная цена NVIDIA: $${model.msrpUsd} ≈ ${rub(model.msrpUsd * r.usdRate)} по курсу ЦБ (без НДС и наценки)</i>`
      : `\n<i>Рекомендованная цена NVIDIA: $${model.msrpUsd}</i>`;
    return `${head}\n${lines.join("\n")}${msrp}`;
  });
  // Недоступные магазины — одной строкой в конце, без подробностей
  const failed = [...new Set(r.models.flatMap((m) => m.shops.filter((s) => !s.min).map((s) => s.name)))];
  const footer = failed.length ? `\n\n<i>Не пустили или нет в продаже: ${escapeHtml(failed.join(", "))}</i>` : "";
  return `<b>🎮 Цены на видеокарты</b> · ${time}\n\n${blocks.join("\n\n")}${footer}`;
}

const refreshKb: InlineKeyboard = { inline_keyboard: [[{ text: "🔄 Обновить", callback_data: "gpu:refresh" }]] };

async function relayPrices(env: Env, query: string): Promise<RelayAnswer> {
  const res = await fetch(`${env.RELAY_URL}?prices=${encodeURIComponent(query)}`, {
    headers: { "X-Relay-Secret": env.RELAY_SECRET!, ...(env.SCRAPER_KEY ? { "X-Scraper-Key": env.SCRAPER_KEY } : {}) },
    signal: AbortSignal.timeout(58_000), // ScrapingBee с браузером бывает небыстрым
  });
  if (!res.ok) throw new Error(`посредник: HTTP ${res.status}`);
  return (await res.json()) as RelayAnswer;
}

/** Курс доллара ЦБ РФ (зеркало cbr-xml-daily.ru). */
async function usdRate(): Promise<number | null> {
  try {
    const res = await fetch("https://www.cbr-xml-daily.ru/daily_json.js", { signal: AbortSignal.timeout(5000) });
    const data = (await res.json()) as { Valute?: { USD?: { Value?: number } } };
    return data.Valute?.USD?.Value ?? null;
  } catch {
    return null;
  }
}

async function buildReport(ctx: Ctx): Promise<Report> {
  if (!ctx.env.RELAY_URL || !ctx.env.RELAY_SECRET) throw new Error("посредник не настроен");
  const [rate, ...answers] = await Promise.all([usdRate(), ...MODELS.map((m) => relayPrices(ctx.env, m.query))]);
  const cost = answers.reduce((sum, a) => sum + (a.scraperCost ?? 0), 0);
  if (cost) console.log(`Цены на видеокарты: ScrapingBee потратил ${cost} кредитов`);
  const report: Report = {
    at: Math.floor(Date.now() / 1000),
    usdRate: rate,
    models: MODELS.map((m, i) => summarize(m, answers[i].shops)),
  };
  await ctx.store.setSetting(CACHE_KEY, JSON.stringify(report));
  return report;
}

async function cachedReport(ctx: Ctx): Promise<Report | null> {
  const raw = await ctx.store.getSetting(CACHE_KEY);
  if (!raw) return null;
  const r = JSON.parse(raw) as Report;
  // Регулярки модели в JSON не сохраняются — подставляем из кода
  r.models.forEach((mr) => (mr.model = MODELS.find((m) => m.key === mr.model.key) ?? mr.model));
  return Date.now() / 1000 - r.at < cacheSec(ctx.env) ? r : null;
}

const WAIT = "🎮 Собираю цены по магазинам, это до минуты…";

/** Кнопка «Видеокарты» / команда /gpu. */
export async function showGpuPrices(ctx: Ctx, chatId: number) {
  const cached = await cachedReport(ctx);
  if (cached) return void (await ctx.tg.send(chatId, reportText(cached), refreshKb));
  const msg = await ctx.tg.send(chatId, WAIT);
  await ctx.tg.edit(chatId, msg.message_id, await safeText(ctx), refreshKb);
}

/** Кнопка «Обновить». */
export async function onGpuCallback(ctx: Ctx, data: string, chatId: number, messageId: number, cbId: string) {
  if (data !== "gpu:refresh") return void (await ctx.tg.answer(cbId));
  await ctx.tg.answer(cbId, "Обновляю…");
  await ctx.tg.edit(chatId, messageId, WAIT);
  await ctx.tg.edit(chatId, messageId, await safeText(ctx), refreshKb);
}

async function safeText(ctx: Ctx) {
  try {
    return reportText(await buildReport(ctx));
  } catch (e) {
    console.error("Цены на видеокарты", e);
    return `Не удалось собрать цены: ${escapeHtml((e as Error).message)}`;
  }
}
