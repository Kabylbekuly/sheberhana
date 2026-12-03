// Адрес сайта для людей (SPR-50-SERVER-SITE_URL_CHECK): ссылки входа по Telegram (`rooms/telegram-login.ts`),
// сводки чата (`api/rooms-digest.ts`) и статус сервиса (`api/health.ts`).
// Адреса на самой машине (`127.0.0.1`, `localhost`, `[::1]`) с телефона не открываются, поэтому для людей
// считаются отсутствующими, а в `/api/health` отдаётся явный признак и подсказка с примером tailnet.

export const SITE_URL_HINT =
  "Задайте SHEBERHANA_SITE_URL с адресом tailnet, например https://<машина>.<tailnet>.ts.net (подробнее — раздел телефона в app/README.md).";

export interface SiteUrlStatus {
  /** Настроенный `SHEBERHANA_SITE_URL` (без завершающего `/`); null — не задан. */
  site_url: string | null;
  /** true — адрес пригоден для ссылок людям (не 127.0.0.1/localhost/[::1] и валидный http/https). */
  site_url_public: boolean;
  /** Подсказка с примером tailnet, когда адрес не задан или недоступен людям; null — когда адрес пригоден. */
  site_url_hint: string | null;
}

function isLocalHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "0.0.0.0") return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(host)) return true;
  if (host === "[::1]" || host === "::1" || host === "[::]" || host === "::") return true;
  // IPv4-mapped IPv6 loopback (WHATWG URL нормализует [::ffff:127.0.0.1] в [::ffff:7f00:1])
  if (/^\[::ffff:(?:127(?:\.\d{1,3}){3}|7f[0-9a-f]{2}:[0-9a-f]{1,4})\]$/.test(host)) return true;
  return false;
}

/**
 * Адрес сайта для людей: нормализованный URL (без хвостовых `/`) или null, если адрес не задан,
 * невалидный, не http(s) или указывает на локальную машину (`127.0.0.1`, `localhost`, `[::1]`).
 */
export function publicSiteUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || isLocalHost(parsed.hostname)) return null;
  return trimmed.replace(/\/+$/, "");
}

/** Состояние `SHEBERHANA_SITE_URL` для `/api/health`: что задано, доступно ли людям и подсказка при проблеме. */
export function siteUrlStatus(raw: string | null | undefined = process.env.SHEBERHANA_SITE_URL): SiteUrlStatus {
  const trimmed = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  const configured = trimmed === "" ? null : trimmed;
  const pub = publicSiteUrl(configured);
  if (pub !== null) {
    return { site_url: pub, site_url_public: true, site_url_hint: null };
  }
  return { site_url: configured, site_url_public: false, site_url_hint: SITE_URL_HINT };
}
