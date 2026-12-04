/**
 * Живое демо (сборка с VITE_DEMO=1, GitHub Pages): сервиса нет — на запросы сайта отвечает снимок ответов API,
 * записанный с демо-экземпляра на выдуманном проекте (`app/scripts/demo/serve.ts`). Изменения не сохраняются:
 * запись отвечает понятной ошибкой, отметки «прочитано» молча проходят. В обычную сборку этот файл не попадает.
 */
import type { SocketCtor, SocketLike } from "../events.ts";
import snapshot from "./snapshot.json";

interface Recorded {
  status: number;
  type: string;
  body: string;
}

export const DEMO_REPO_URL = "https://github.com/Kabylbekuly/sheberhana";
export const DEMO_WRITE_MESSAGE = `Это демо на выдуманных данных: изменения не сохраняются. Поставьте Sheberhana у себя — ${DEMO_REPO_URL}`;

const recorded = snapshot as Record<string, Recorded>;

/** Первая запись для пути без учёта запроса: даты и пределы в адресе у демо и у снимка расходятся. */
const byPath = new Map<string, Recorded>();
for (const [url, r] of Object.entries(recorded)) {
  const p = url.split("?")[0]!;
  if (!byPath.has(p)) byPath.set(p, r);
}

// ---------- даты снимка «сегодня»: самое свежее событие — несколько минут назад, а не в день записи

/** Даты сервиса в JSON: "2026-12-04", "2026-12-04 04:25" и "2026-12-04 04:25:36" (местное время). */
const DATE_RE = /"(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?"/g;
const pad = (n: number) => String(n).padStart(2, "0");

/** Поля с датой в будущем (сброс лимита и т. п.): по ним момент записи не считается, иначе сдвиг выходит отрицательным. */
const FUTURE_KEY = /reset|until|expire|due|next/i;
const KEYED_DATE_RE = new RegExp(`"(\\w+)":${DATE_RE.source}`, "g");

/** Момент записи снимка: самая поздняя дата со временем среди прошедших событий. */
export function latestTime(bodies: Iterable<string>): number {
  let max = 0;
  for (const body of bodies) {
    for (const m of body.matchAll(KEYED_DATE_RE)) {
      if (m[5] === undefined || FUTURE_KEY.test(m[1]!)) continue;
      const t = new Date(+m[2]!, +m[3]! - 1, +m[4]!, +m[5], +m[6]!, +(m[7] ?? 0)).getTime();
      if (t > max) max = t;
    }
  }
  return max;
}

/** Сдвиг всех дат тела на `deltaMs`; формат каждой даты сохраняется. */
export function shiftDates(body: string, deltaMs: number): string {
  if (deltaMs === 0) return body;
  return body.replace(DATE_RE, (_all, y: string, mo: string, d: string, h?: string, mi?: string, s?: string) => {
    const t = new Date(+y, +mo - 1, +d, h === undefined ? 12 : +h, mi === undefined ? 0 : +mi, s === undefined ? 0 : +s);
    const n = new Date(t.getTime() + deltaMs);
    const date = `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`;
    if (h === undefined) return `"${date}"`;
    const time = `${pad(n.getHours())}:${pad(n.getMinutes())}`;
    return s === undefined ? `"${date} ${time}"` : `"${date} ${time}:${pad(n.getSeconds())}"`;
  });
}

const latest = latestTime(Object.values(recorded).map((r) => r.body));
const DELTA_MS = latest > 0 ? Math.max(0, Date.now() - 3 * 60_000 - latest) : 0;

const json = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Ответ демо на запрос к API; не API — undefined (запрос уходит в сеть как есть). */
export function demoResponse(method: string, url: URL): Response | undefined {
  if (!url.pathname.startsWith("/api/")) return undefined;
  if (method === "GET" || method === "HEAD") {
    const r = recorded[url.pathname + url.search] ?? byPath.get(url.pathname);
    if (!r) {
      console.debug(`демо: в снимке нет ответа на ${url.pathname}${url.search}`);
      return json(404, { error: "not_found", message: "В демо этих данных нет." });
    }
    return new Response(shiftDates(r.body, DELTA_MS), { status: r.status, headers: { "content-type": r.type || "application/json" } });
  }
  // отметки «прочитано» и «видел» — без ошибки: иначе колокольчик и списки ругаются на каждое открытие
  if (/\/(read|read-all|seen)$/.test(url.pathname)) return json(204, null);
  return json(403, { error: "demo", message: DEMO_WRITE_MESSAGE });
}

/** Сокет событий демо: соединение «есть», событий нет. */
class DemoSocket implements SocketLike {
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  constructor(_url: string) {
    setTimeout(() => this.onopen?.(new Event("open")), 0);
  }
  close(): void {}
}

function banner(): void {
  const el = document.createElement("a");
  el.href = DEMO_REPO_URL;
  el.target = "_blank";
  el.rel = "noopener";
  el.textContent = "Демо на выдуманных данных · изменения не сохраняются · GitHub ↗";
  el.setAttribute("data-demo-banner", "");
  Object.assign(el.style, {
    position: "fixed",
    left: "50%",
    transform: "translateX(-50%)",
    bottom: "12px",
    zIndex: "2147483647",
    padding: "6px 12px",
    borderRadius: "999px",
    font: "500 12px/1.4 system-ui, sans-serif",
    background: "#f5b72f",
    color: "#111318",
    textDecoration: "none",
    boxShadow: "0 2px 12px rgba(0,0,0,.35)",
  });
  document.body.appendChild(el);
}

/** Подменяет fetch, ставит плашку демо и отдаёт сокет событий для connectEvents. */
export function installDemo(): SocketCtor {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const url = new URL(req ? req.url : String(input), window.location.origin);
    const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
    return demoResponse(method, url) ?? realFetch(input, init);
  };
  banner();
  return DemoSocket;
}
