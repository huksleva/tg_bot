/**
 * Погода у дома по данным Open-Meteo и подсказка, что надеть.
 * Координаты — точка погодной сетки рядом с домом.
 */
const forecastUrl = "https://api.open-meteo.com/v1/forecast?latitude=60.03&longitude=30.21" +
  "&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code," +
  "wind_speed_10m,wind_gusts_10m,wind_direction_10m" +
  "&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_gusts_10m" +
  "&daily=uv_index_max&forecast_hours=12&forecast_days=1&wind_speed_unit=ms&timezone=Europe%2FMoscow";

/** Сколько часов вперёд смотреть: на столько обычно уходишь из дома. */
const OUTLOOK_HOURS = 12;

interface Forecast {
  current: {
    time: string;
    temperature_2m: number;
    apparent_temperature: number;
    relative_humidity_2m: number;
    precipitation: number;
    weather_code: number;
    wind_speed_10m: number;
    wind_gusts_10m: number;
    wind_direction_10m: number;
  };
  hourly: {
    time: string[];
    temperature_2m: number[];
    apparent_temperature: number[];
    precipitation_probability: (number | null)[];
    precipitation: number[];
    weather_code: number[];
    wind_gusts_10m: number[];
  };
  daily?: { uv_index_max?: (number | null)[] };
}

const degrees = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0, signDisplay: "exceptZero" });
const num = (t: number) => degrees.format(Math.round(t) || 0).replace("-", "−");
const deg = (t: number) => `${num(t)} °C`;
const ms = (v: number) => `${Math.round(v)} м/с`;
const hour = (iso: string) => iso.slice(11, 16);

/** Коды погоды WMO. */
function describeCode(code: number): { icon: string; text: string } {
  if (code === 0) return { icon: "☀️", text: "Ясно" };
  if (code === 1) return { icon: "🌤", text: "Преимущественно ясно" };
  if (code === 2) return { icon: "⛅️", text: "Переменная облачность" };
  if (code === 3) return { icon: "☁️", text: "Пасмурно" };
  if (code === 45 || code === 48) return { icon: "🌫", text: "Туман" };
  if (code >= 51 && code <= 55) return { icon: "🌦", text: "Морось" };
  if (code === 56 || code === 57) return { icon: "🧊", text: "Ледяная морось" };
  if (code === 61) return { icon: "🌧", text: "Небольшой дождь" };
  if (code === 63) return { icon: "🌧", text: "Дождь" };
  if (code === 65) return { icon: "🌧", text: "Сильный дождь" };
  if (code === 66 || code === 67) return { icon: "🧊", text: "Ледяной дождь" };
  if (code === 71) return { icon: "🌨", text: "Небольшой снег" };
  if (code === 73) return { icon: "🌨", text: "Снег" };
  if (code === 75) return { icon: "❄️", text: "Сильный снег" };
  if (code === 77) return { icon: "🌨", text: "Снежная крупа" };
  if (code >= 80 && code <= 82) return { icon: "🌦", text: code === 82 ? "Сильный ливень" : "Ливень" };
  if (code === 85 || code === 86) return { icon: "🌨", text: "Снегопад" };
  if (code >= 95) return { icon: "⛈", text: "Гроза" };
  return { icon: "🌡", text: "Погода" };
}

type Precip = "rain" | "snow" | "ice" | null;

function precipKind(code: number): Precip {
  if ([56, 57, 66, 67].includes(code)) return "ice";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if ((code >= 51 && code <= 65) || (code >= 80 && code <= 82) || code >= 95) return "rain";
  return null;
}

const WIND_FROM = ["северный", "северо-восточный", "восточный", "юго-восточный", "южный", "юго-западный", "западный", "северо-западный"];
const windFrom = (deg: number) => WIND_FROM[Math.round(((deg % 360) + 360) % 360 / 45) % 8];

/** Часы с заметными осадками на ближайшие часы. */
function precipWindow(h: Forecast["hourly"], n: number, nowCode: number) {
  const wet: number[] = precipKind(nowCode) ? [0] : [];
  for (let i = wet.length; i < n; i++) {
    if ((h.precipitation_probability[i] ?? 0) >= 40 || h.precipitation[i] >= 0.2) wet.push(i);
  }
  if (!wet.length) return null;
  const first = wet[0];
  const last = wet[wet.length - 1];
  const chance = Math.max(...wet.map((i) => h.precipitation_probability[i] ?? 0));
  const kinds = new Set(wet.map((i) => precipKind(i === 0 && precipKind(nowCode) ? nowCode : h.weather_code[i])).filter(Boolean));
  const what = kinds.has("ice") ? "ледяной дождь" : kinds.has("snow") && kinds.has("rain") ? "снег с дождём"
    : kinds.has("snow") ? "снег" : "дождь";
  const endHour = h.time[last + 1] ? hour(h.time[last + 1]) : null;
  const to = last < n - 1 && endHour ? ` до ${endHour}` : "";
  const from = first === 0 ? (to ? "" : " идёт и не закончится") : ` с ${hour(h.time[first])}`;
  const icon = kinds.has("snow") && !kinds.has("rain") ? "🌨" : "☔️";
  return { text: `${icon} ${what[0].toUpperCase()}${what.slice(1)}${from}${to}${chance ? `, вероятность до ${chance}%` : ""}`, kinds };
}

/** Что надеть: по самой низкой «ощущаемой» температуре за время вне дома. */
function clothes(feelsMin: number, precip: Set<Precip> | null, gusts: number, uv: number, tempMin: number, tempMax: number) {
  const base =
    feelsMin <= -20 ? "пуховик, термобельё, тёплая шапка, шарф и варежки"
    : feelsMin <= -10 ? "зимняя куртка или пуховик, шапка, шарф и перчатки"
    : feelsMin <= 0 ? "тёплая куртка, шапка и перчатки"
    : feelsMin <= 8 ? "демисезонная куртка, лёгкая шапка"
    : feelsMin <= 15 ? "лёгкая куртка или ветровка"
    : feelsMin <= 22 ? "кофта или толстовка — можно без куртки"
    : "лёгкая одежда, футболка";
  const extra: string[] = [];
  if (precip?.has("rain") || precip?.has("ice")) extra.push(tempMax > 0 ? "зонт и непромокаемая обувь" : "непромокаемая обувь");
  else if (precip?.has("snow")) extra.push("капюшон и непромокаемая обувь");
  if (precip && tempMin <= 1 && tempMax >= -3) extra.push("обувь с нескользящей подошвой — может быть скользко");
  if (gusts >= 12) extra.push("ветрозащитная одежда — сильные порывы");
  if (uv >= 3) extra.push("солнцезащитный крем и очки");
  return [base, ...extra];
}

/** Погода у дома: сейчас, на ближайшие часы и что надеть. */
export async function homeWeather(): Promise<string> {
  try {
    const response = await fetch(forecastUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Open-Meteo: HTTP ${response.status}`);
    const data = (await response.json()) as Partial<Forecast>;
    const c = data.current;
    const h = data.hourly;
    if (!c || !h || typeof c.temperature_2m !== "number") throw new Error("Open-Meteo: неполный ответ");

    const n = Math.min(OUTLOOK_HOURS, h.time.length);
    const temps = h.temperature_2m.slice(0, n).concat(c.temperature_2m);
    const feels = h.apparent_temperature.slice(0, n).concat(c.apparent_temperature);
    const tempMin = Math.min(...temps);
    const tempMax = Math.max(...temps);
    const feelsMin = Math.min(...feels);
    const gusts = Math.max(c.wind_gusts_10m, ...h.wind_gusts_10m.slice(0, n));
    const uv = data.daily?.uv_index_max?.[0] ?? 0;
    const precip = precipWindow(h, n, c.weather_code);
    const now = describeCode(c.weather_code);

    const lines = [
      `<b>🌡 У дома ${deg(c.temperature_2m)}</b>, ощущается как ${deg(c.apparent_temperature)}`,
      `${now.icon} ${now.text}`,
      `💨 Ветер ${windFrom(c.wind_direction_10m)}, ${ms(c.wind_speed_10m)}, порывы до ${ms(c.wind_gusts_10m)}`,
      `💧 Влажность ${Math.round(c.relative_humidity_2m)}%`,
      ...(uv >= 3 ? [`😎 УФ-индекс до ${Math.round(uv)}`] : []),
      "",
      `<b>Ближайшие ${n} ч</b>`,
      (num(tempMin) === num(tempMax) ? `Около ${deg(tempMin)}` : `От ${num(tempMin)} до ${deg(tempMax)}`) +
        `, ощущается до ${deg(feelsMin)}`,
      precip ? precip.text : "Без осадков",
      "",
      `<b>👕 Что надеть</b>`,
      ...clothes(feelsMin, precip?.kinds ?? null, gusts, uv, tempMin, tempMax).map((s) => `• ${s[0].toUpperCase()}${s.slice(1)}`),
      "",
      `<i>Open-Meteo · ${hour(c.time)}</i>`,
    ];
    return lines.join("\n");
  } catch (error) {
    console.error("Погода у дома", error);
    return "Погода у дома сейчас недоступна. Попробуй чуть позже.";
  }
}
