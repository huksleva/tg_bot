/**
 * Google Таблицы через сервисный аккаунт: JWT подписывается ключом из GOOGLE_SA_JSON,
 * за него выдаётся токен доступа на час. Таблицу нужно открыть на редактирование
 * для client_email сервисного аккаунта.
 */

interface ServiceAccount {
  client_email: string;
  private_key: string;
}

let cached: { token: string; until: number; email: string } | null = null;

const b64url = (data: ArrayBuffer | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function signingKey(pem: string) {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

export function parseServiceAccount(json: string): ServiceAccount {
  const sa = JSON.parse(json) as Partial<ServiceAccount>;
  if (!sa.client_email || !sa.private_key) throw new Error("В GOOGLE_SA_JSON нет client_email или private_key");
  return { client_email: sa.client_email, private_key: sa.private_key };
}

/** Токен доступа к Google Таблицам. */
export async function accessToken(saJson: string): Promise<string> {
  const sa = parseServiceAccount(saJson);
  const now = Math.floor(Date.now() / 1000);
  if (cached && cached.email === sa.client_email && cached.until > now + 60) return cached.token;

  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", await signingKey(sa.private_key), new TextEncoder().encode(`${header}.${claims}`),
  );
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${b64url(signature)}`,
    }),
    signal: AbortSignal.timeout(10000),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!res.ok || !data.access_token) throw new Error(`Google: не выдан токен (${data.error_description ?? res.status})`);
  cached = { token: data.access_token, until: now + (data.expires_in ?? 3600), email: sa.client_email };
  return data.access_token;
}

/** Запрос к Sheets API; range — в нотации A1, например «'Декабрь'!1:2». */
async function sheetsCall(token: string, sheetId: string, path: string, init?: RequestInit) {
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Google Таблицы: HTTP ${res.status} ${body}`);
  }
  return res.json() as Promise<{ values?: unknown[][] }>;
}

export async function readRange(token: string, sheetId: string, range: string) {
  const data = await sheetsCall(token, sheetId,
    `/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
  return data.values ?? [];
}

/** Записывает значения как будто их ввели руками: «=3/4» станет формулой. */
export async function writeRange(token: string, sheetId: string, range: string, values: (string | number)[][]) {
  await sheetsCall(token, sheetId, `/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`, {
    method: "PUT",
    body: JSON.stringify({ range, values }),
  });
}

const tabIds = new Map<string, Map<string, number>>();

/** Числовой id листа по названию (нужен для batchUpdate). */
async function tabId(token: string, sheetId: string, title: string) {
  let tabs = tabIds.get(sheetId);
  if (!tabs?.has(title)) {
    const data = (await sheetsCall(token, sheetId, "?fields=sheets.properties(sheetId,title)")) as unknown as {
      sheets?: { properties: { sheetId: number; title: string } }[];
    };
    tabs = new Map((data.sheets ?? []).map((s) => [s.properties.title, s.properties.sheetId]));
    tabIds.set(sheetId, tabs);
  }
  const id = tabs.get(title);
  if (id === undefined) throw new Error(`нет листа «${title}»`);
  return id;
}

/** Заметка к ячейке (видна при наведении). row и column — с нуля. */
export async function setNote(token: string, sheetId: string, tab: string, row: number, column: number, note: string) {
  const id = await tabId(token, sheetId, tab);
  await sheetsCall(token, sheetId, ":batchUpdate", {
    method: "POST",
    body: JSON.stringify({
      requests: [{
        updateCells: {
          start: { sheetId: id, rowIndex: row, columnIndex: column },
          rows: [{ values: [{ note }] }],
          fields: "note",
        },
      }],
    }),
  });
}

/** Номер столбца (с нуля) -> буквы: 0 -> A, 26 -> AA. */
export function columnLetter(index: number) {
  let s = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
