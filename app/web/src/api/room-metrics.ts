/**
 * Отчёт чата команды (docs/TEAM-CHAT.md, этап 5 «Отчёты»; SPR-47): метрики за период, выгрузка CSV и сводки.
 * Маршруты сервиса — `server/src/api/rooms-metrics.ts` и `rooms-digest.ts`. Ключи — под префиксом чата проекта
 * (`["room", pid, …]`): `refreshRoom` сбрасывает и их.
 */
import { RoomMetricsSchema } from "@sheberhana/shared";
import type { RoomMetrics } from "@sheberhana/shared";
import { P, list, obj, request } from "./client.ts";
import type { Parser } from "./client.ts";

/** Период запроса: дни YYYY-MM-DD, `to` включительно. Нет полей — по умолчанию сервиса (последние 7 дней). */
export interface RoomMetricsRange {
  from?: string;
  to?: string;
}

const query = (r: RoomMetricsRange = {}): string => {
  const q = new URLSearchParams();
  if (r.from) q.set("from", r.from);
  if (r.to) q.set("to", r.to);
  const s = q.toString();
  return s ? `?${s}` : "";
};

const R = (pid: number) => `${P(pid)}/room`;

/** Метрики чата за период со сравнением с прошлым; цена (`cost`) — только владельцу, участнику — null. */
export const getRoomMetrics = (pid: number, range: RoomMetricsRange = {}): Promise<RoomMetrics> =>
  request(RoomMetricsSchema, "GET", `${R(pid)}/metrics${query(range)}`);

/** Адрес выгрузки тем периода в CSV (скачивается ссылкой, вход — кукой сайта). */
export const roomMetricsCsvUrl = (pid: number, range: RoomMetricsRange = {}): string => `${R(pid)}/metrics.csv${query(range)}`;

// ── Сводки (только владельцу) ───────────────────────────────────────────────────────────────────────────
// Схемы сводок живут в сервисе (`server/src/rooms/digest-settings.ts`), в shared их нет — разбор описан здесь.

export type DigestKind = "owner" | "group";

/** Расписание: cron (минуты часы * * дни недели), пустая строка — сводка выключена. */
export interface DigestSettings {
  owner_cron: string;
  group_cron: string;
}

export interface DigestRun {
  kind: DigestKind;
  slot: string;
  status: string;
  at: string;
  note: string;
}

export interface RoomDigest {
  settings: DigestSettings;
  defaults: DigestSettings;
  runs: DigestRun[];
}

const str: Parser<string> = {
  parse(x) {
    if (typeof x !== "string") throw new Error("ожидалась строка");
    return x;
  },
};
const kind: Parser<DigestKind> = {
  parse(x) {
    if (x !== "owner" && x !== "group") throw new Error("ожидалось owner или group");
    return x;
  },
};
const settings = obj<DigestSettings>({ owner_cron: str, group_cron: str });
const RoomDigestParser = obj<RoomDigest>({
  settings,
  defaults: settings,
  runs: list(obj<DigestRun>({ kind, slot: str, status: str, at: str, note: str })),
});

export const getRoomDigest = (pid: number): Promise<RoomDigest> => request(RoomDigestParser, "GET", `${R(pid)}/digest`);
export const setRoomDigest = (pid: number, patch: Partial<DigestSettings>): Promise<RoomDigest> =>
  request(RoomDigestParser, "PUT", `${R(pid)}/digest`, patch);
/** Текст сводки сейчас, без отправки. */
export const previewRoomDigest = (pid: number, k: DigestKind): Promise<{ kind: DigestKind; text: string }> =>
  request(obj<{ kind: DigestKind; text: string }>({ kind, text: str }), "POST", `${R(pid)}/digest/preview`, { kind: k });

export const roomMetricsKeys = {
  roomMetrics: (pid: number, range: RoomMetricsRange = {}) => ["room", pid, "metrics", range.from ?? "", range.to ?? ""] as const,
  roomDigest: (pid: number) => ["room", pid, "digest"] as const,
};
