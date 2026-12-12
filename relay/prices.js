/**
 * Цены в российских магазинах для бота (режим посредника ?prices=<запрос>).
 *
 * Магазины отвечают российским адресам охотнее, поэтому страницы загружает посредник
 * в Яндекс.Облаке, разбирает их и отдаёт боту коротко: по каждому магазину список
 * { title, price, url } или ошибку. Фильтровать по модели будет бот (src/gpu.ts).
 *
 * Разбор общий для всех: JSON-LD (schema.org Product/Offer), встроенные JSON-состояния
 * страниц (__NEXT_DATA__ и т.п.) и микроразметка itemprop. Так разметка магазина может
 * меняться, а цены всё равно находятся. Многие магазины прячутся за защитой от ботов —
 * тогда в ответе честная ошибка, а не пусто.
 *
 * Запасной путь — ScrapingBee (scrapingbee.com): если бот прислал ключ (заголовок X-Scraper-Key),
 * то Авито, Ozon и DNS, не пустившие напрямую, загружаются через его прокси с российскими адресами
 * (DNS — ещё и в настоящем браузере). Это платно: Авито и Ozon — 10 кредитов, DNS — 25,
 * поэтому сначала всегда пробуем бесплатно напрямую.
 */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const HTML_HEADERS = {
  "User-Agent": UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.5",
};
const MAX_ITEMS = 60;

/** Страницы магазинов. Только фиксированные адреса — посредник не открывает что попало. */
const SHOPS = {
  wb: { name: "Wildberries", run: wildberries },
  ozon: { name: "Ozon", run: ozon },
  avito: {
    name: "Авито",
    run: (q, ctx) => htmlShop(`https://www.avito.ru/rossiya/tovary_dlya_kompyutera/komplektuyuschie/videokarty?q=${enc(q)}&s=1`,
      "https://www.avito.ru", ctx, { js: false }),
  },
  dns: {
    name: "DNS",
    run: (q, ctx) => htmlShop(`https://www.dns-shop.ru/search/?q=${enc(q)}&category=17a89aab16404e77`,
      "https://www.dns-shop.ru", ctx, { js: true, waitFor: ".product-buy__price" }, dnsItems),
  },
  citilink: { name: "Ситилинк", run: (q) => htmlShop(`https://www.citilink.ru/search/?text=${enc(q)}`, "https://www.citilink.ru") },
  regard: { name: "Регард", run: (q) => htmlShop(`https://www.regard.ru/catalog?search=${enc(q)}`, "https://www.regard.ru") },
  market: { name: "Яндекс Маркет", run: (q) => htmlShop(`https://market.yandex.ru/search?text=${enc(q)}&hid=91031`, "https://market.yandex.ru") },
  onlinetrade: { name: "Онлайнтрейд", run: (q) => htmlShop(`https://www.onlinetrade.ru/sitesearch.html?query=${enc(q)}`, "https://www.onlinetrade.ru") },
  xcom: { name: "XCOM", run: (q) => htmlShop(`https://www.xcom-shop.ru/search/?q=${enc(q)}`, "https://www.xcom-shop.ru") },
  ekatalog: { name: "e-katalog", run: (q) => htmlShop(`https://www.e-katalog.ru/ek-list.php?search_=${enc(q)}`, "https://www.e-katalog.ru") },
};

const enc = encodeURIComponent;

/** Все магазины параллельно; каждый либо с товарами, либо с ошибкой. scraperKey — ключ ScrapingBee или пусто. */
async function prices(query, scraperKey) {
  const q = String(query || "").slice(0, 60);
  const ctx = { key: scraperKey || null, cost: 0 };
  const results = await Promise.all(Object.entries(SHOPS).map(async ([id, shop]) => {
    const t = Date.now();
    try {
      const items = (await shop.run(q, ctx)).filter(validItem).slice(0, MAX_ITEMS);
      return { id, name: shop.name, ms: Date.now() - t, items };
    } catch (e) {
      return { id, name: shop.name, ms: Date.now() - t, error: String((e && e.message) || e).slice(0, 120) };
    }
  }));
  return { query: q, at: Math.floor(Date.now() / 1000), scraperCost: ctx.cost, shops: results };
}

function validItem(it) {
  return it && typeof it.title === "string" && it.title.length > 3 && Number.isFinite(it.price) && it.price >= 1000 && it.price <= 2_000_000;
}

// ---------------- Загрузка ----------------

async function get(url, headers = HTML_HEADERS, timeoutMs = 15000) {
  let res;
  try {
    res = await fetch(url, { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const name = e && e.name;
    throw new Error(name === "TimeoutError" || name === "AbortError" ? `нет ответа за ${timeoutMs / 1000} с` : `нет связи`);
  }
  const body = await res.text();
  if (res.status === 401 || res.status === 403 || res.status === 429 || looksLikeBotWall(body)) {
    throw new Error(`защита от ботов (HTTP ${res.status})`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return body;
}

/**
 * Сначала напрямую; не пустили и есть ключ ScrapingBee — через него.
 * proxy: { js, waitFor } — нужен ли браузер и какого элемента ждать; null — только напрямую.
 */
async function fetchPage(url, headers, ctx, proxy) {
  try {
    return await get(url, headers, proxy && ctx.key ? 7000 : 15000);
  } catch (e) {
    if (!proxy || !ctx.key) throw e;
    return viaScrapingBee(url, ctx, proxy);
  }
}

async function viaScrapingBee(url, ctx, proxy) {
  const params = new URLSearchParams({
    url, premium_proxy: "true", country_code: "ru", render_js: proxy.js ? "true" : "false", timeout: "40000",
  });
  if (proxy.waitFor) params.set("wait_for", proxy.waitFor);
  let res;
  try {
    res = await fetch(`https://app.scrapingbee.com/api/v1/?${params}`, {
      headers: { Authorization: `Bearer ${ctx.key}` },
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw new Error("ScrapingBee не ответил");
  }
  ctx.cost += Number(res.headers.get("spb-cost") || 0);
  const body = await res.text();
  if (res.status === 401) throw new Error("ScrapingBee: кончились кредиты или неверный ключ");
  if (!res.ok) throw new Error(`ScrapingBee: HTTP ${res.status}`);
  if (looksLikeBotWall(body)) throw new Error("защита от ботов, даже через ScrapingBee");
  return body;
}

function looksLikeBotWall(body) {
  if (body.length > 60000) return false; // настоящая страница с товарами большая
  return /captcha|showcaptcha|Доступ ограничен|Подтвердите, что вы не робот|antibot|qrator|Проверка браузера|are not a robot/i.test(body);
}

// ---------------- Магазины со своим API ----------------

async function wildberries(q) {
  const headers = { "User-Agent": UA, Accept: "application/json", Origin: "https://www.wildberries.ru", Referer: "https://www.wildberries.ru/" };
  let lastError = null;
  // Номер версии API у WB меняется — пробуем от новых к старым
  for (const v of ["v18", "v14", "v13", "v9"]) {
    const url = `https://search.wb.ru/exactmatch/ru/common/${v}/search?ab_testing=false&appType=1&curr=rub&dest=-1257786&lang=ru&page=1&query=${enc(q)}&resultset=catalog&sort=popular&spp=30`;
    try {
      const data = JSON.parse(await get(url, headers, 8000));
      const products = (data.data && data.data.products) || data.products || [];
      return products.map((p) => {
        const size = (p.sizes || []).find((s) => s.price && s.price.product);
        const kop = size ? size.price.product : p.salePriceU || p.priceU;
        return {
          title: [p.brand, p.name].filter(Boolean).join(" "),
          price: Math.round(Number(kop) / 100),
          url: `https://www.wildberries.ru/catalog/${p.id}/detail.aspx`,
        };
      });
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("нет ответа");
}

async function ozon(q, ctx) {
  const url = `https://www.ozon.ru/api/entrypoint-api.bx/page/json/v2?url=${enc(`/search/?text=${q}&category=15720`)}`;
  const raw = await fetchPage(url, { ...HTML_HEADERS, Accept: "application/json" }, ctx, { js: false });
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error("Ozon прислал не данные, а страницу"); }
  const items = [];
  for (const [key, raw] of Object.entries(data.widgetStates || {})) {
    if (!/search|tile|catalog/i.test(key) || typeof raw !== "string") continue;
    let state;
    try { state = JSON.parse(raw); } catch { continue; }
    for (const it of state.items || []) {
      const strings = [];
      collectStrings(it, strings);
      const priceText = strings.find((s) => /^\d[\d\s  ]*₽$/.test(s.trim()));
      const title = strings.filter((s) => /rtx|geforce|видеокарт/i.test(s)).sort((a, b) => b.length - a.length)[0];
      const link = it.action && it.action.link;
      if (priceText && title) {
        items.push({ title, price: Number(priceText.replace(/\D/g, "")), url: link ? new URL(link, "https://www.ozon.ru").href.split("?")[0] : null });
      }
    }
  }
  if (!items.length && !Object.keys(data.widgetStates || {}).length) throw new Error("страница без товаров");
  return items;
}

function collectStrings(v, out, depth = 0) {
  if (depth > 8 || out.length > 400) return;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out, depth + 1));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out, depth + 1));
}

// ---------------- Общий разбор HTML ----------------

async function htmlShop(url, base, ctx = { key: null, cost: 0 }, proxy = null, ownParser = null) {
  const html = await fetchPage(url, HTML_HEADERS, ctx, proxy);
  const own = ownParser ? ownParser(html, base) : [];
  // Товар без ссылки (например, общая «цена от» по странице) ведёт на саму страницу поиска
  const items = (own.length ? own : extract(html, base)).map((it) => ({ ...it, url: it.url || url }));
  if (!items.length && html.length < 30000) throw new Error("страница без товаров");
  return items;
}

/** Все товары, которые удалось найти на странице, без повторов. */
function extract(html, base) {
  const found = [];
  // 1. JSON-LD
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const data = safeJson(m[1]);
    if (data) walk(data, found, base);
  }
  // 2. Встроенные JSON-состояния: <script type="application/json">, __NEXT_DATA__, window.__X__ = {...}
  for (const m of html.matchAll(/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const data = safeJson(m[1]);
    if (data) walk(data, found, base);
  }
  for (const m of html.matchAll(/window\.__[A-Za-z_]+__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/g)) {
    const data = safeJson(m[1]);
    if (data) walk(data, found, base);
  }
  // 3. Микроразметка: блок с itemprop="name" и itemprop="price" (Авито и др.)
  {
    for (const block of html.split(/data-marker=["']item["']|itemtype=["']https?:\/\/schema\.org\/Product["']/i).slice(1)) {
      const chunk = block.slice(0, 8000);
      const price = chunk.match(/itemprop=["']price["'][^>]*content=["'](\d+)/i);
      const name = chunk.match(/itemprop=["']name["'][^>]*content=["']([^"']+)/i)
        || chunk.match(/title=["']([^"']{8,200})["']/i);
      const href = chunk.match(/href=["']([^"'#]+)["']/i);
      if (price && name) found.push({ title: decode(name[1]), price: Number(price[1]), url: href ? absolute(href[1], base) : null });
    }
  }
  const seen = new Set();
  return found.filter((it) => {
    const key = `${it.title}|${it.price}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** DNS: карточки каталога (цены появляются после работы скриптов, поэтому страница — из браузера). */
function dnsItems(html, base) {
  const out = [];
  for (const block of html.split(/class="catalog-product\b/).slice(1)) {
    const c = block.slice(0, 8000);
    const name = c.match(/catalog-product__name[^>]*>\s*(?:<span>)?([^<]+)/);
    const href = c.match(/catalog-product__name[^>]*href="([^"]+)"/) || c.match(/href="(\/product\/[^"]+)"/);
    const price = c.match(/product-buy__price[^>]*>([\d\s\u00a0\u2009]+)/);
    if (name && price) out.push({ title: decode(name[1]), price: Number(price[1].replace(/\D/g, "")), url: href ? absolute(href[1], base) : null });
  }
  return out;
}

const TITLE_KEYS = ["name", "title", "shortName", "productName", "fullName"];
const PRICE_KEYS = ["price", "lowPrice", "salePrice", "currentPrice", "finalPrice", "priceValue", "minPrice", "offers"];

/** Обходит JSON и собирает объекты, похожие на товар: есть название и цена. */
function walk(v, out, base, depth = 0) {
  if (depth > 14 || out.length > 400 || !v || typeof v !== "object") return;
  if (Array.isArray(v)) return v.forEach((x) => walk(x, out, base, depth + 1));
  const title = TITLE_KEYS.map((k) => v[k]).find((x) => typeof x === "string" && /\d{4}/.test(x));
  if (title) {
    const price = priceOf(v);
    if (price) {
      const url = [v.url, v.link, v.href, v.webUrl].find((x) => typeof x === "string");
      out.push({ title: decode(title), price, url: url ? absolute(url, base) : null });
    }
  }
  for (const x of Object.values(v)) if (x && typeof x === "object") walk(x, out, base, depth + 1);
}

function priceOf(v, depth = 0) {
  if (depth > 3 || !v || typeof v !== "object") return null;
  for (const k of PRICE_KEYS) {
    const p = v[k];
    if (typeof p === "number" && p >= 1000) return Math.round(p);
    if (typeof p === "string" && /^\s*\d[\d\s., ]*(₽|руб)?\s*$/.test(p)) {
      const n = Math.round(Number(p.replace(/[\s ₽руб]/g, "").replace(",", ".")));
      if (n >= 1000) return n;
    }
    if (p && typeof p === "object") {
      const inner = Array.isArray(p) ? p[0] : p;
      for (const ik of ["current", "value", "amount", "price", "actual", "lowPrice", "sale"]) {
        const x = inner && inner[ik];
        if (typeof x === "number" && x >= 1000) return Math.round(x);
        if (typeof x === "string" && /^\d+(\.\d+)?$/.test(x) && Number(x) >= 1000) return Math.round(Number(x));
      }
      const deeper = priceOf(inner, depth + 1);
      if (deeper) return deeper;
    }
  }
  return null;
}

function safeJson(s) {
  try { return JSON.parse(s.trim()); } catch { return null; }
}

function absolute(href, base) {
  try { return new URL(decode(href), base).href; } catch { return null; }
}

function decode(s) {
  return String(s)
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

module.exports = { prices, extract };
