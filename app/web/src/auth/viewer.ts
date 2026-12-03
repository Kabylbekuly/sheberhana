/**
 * Кто открыл сайт и что ему показывать (SPR-46-WEB-LOGIN, docs/TEAM-CHAT.md «Участники и роли»).
 * Данные — `GET /api/me` (тот же запрос, что у «Людей», `pages/people/owner.ts`). Скрытие пунктов — удобство:
 * права проверяет сервис (`server/src/auth/permissions.ts`).
 */
import { useQuery } from "@tanstack/react-query";
import type { ProjectMemberRole } from "@sheberhana/shared";
import { ApiError, getMe, qk } from "../api.ts";
import type { Me } from "../api.ts";

/**
 * - `pending` — ответа ещё нет: сайт рисуется как раньше (владельцу ничего не меняется);
 * - `signed-out` — ни сессии, ни токена владельца (401): экран «Войдите»;
 * - `owner` — владелец (токен, телефон) или ответ не получен по другой причине — всё как раньше;
 * - `person` — человек со своим входом по ссылке из Telegram.
 */
export type Viewer = { kind: "pending" } | { kind: "signed-out" } | { kind: "owner"; me: Me | null } | { kind: "person"; me: Me };

/** Вид по ответу `GET /api/me`. */
export function viewerOf(data: Me | undefined, error: unknown): Viewer {
  // 401 — вход истёк, отозван или выход: прежний ответ «кто я» больше не верен
  if (error instanceof ApiError && error.status === 401) return { kind: "signed-out" };
  if (data) return data.actor.kind === "user" ? { kind: "person", me: data } : { kind: "owner", me: data };
  if (error) return { kind: "owner", me: null };
  return { kind: "pending" };
}

/** Кто открыл сайт. Ответ общий для всего сайта и держится 5 минут; выход сбрасывает его. */
export function useViewer(): Viewer {
  const me = useQuery({ queryKey: qk.me(), queryFn: getMe, staleTime: 5 * 60_000, retry: false });
  return viewerOf(me.data, me.error);
}

/** Человек ли со своим входом (а не владелец). */
export const isPerson = (v: Viewer): v is { kind: "person"; me: Me } => v.kind === "person";

/** Роль человека в проекте `pid`; не участник или проект не выбран — `null`. */
export function roleIn(me: Me, pid: number | null): ProjectMemberRole | null {
  if (pid === null) return null;
  return me.projects.find((p) => p.id === pid)?.role ?? null;
}

/** Может ли писать в проекте (чат, заметки): владелец — всегда, наблюдатель — нет. */
export function canWriteIn(v: Viewer, pid: number | null): boolean {
  if (!isPerson(v)) return true;
  const role = roleIn(v.me, pid);
  return role !== null && role !== "viewer";
}

/** Можно ли писать в проекте `pid` тому, кто открыл сайт (поля ввода наблюдателю не показывают). */
export function useCanWrite(pid: number | null): boolean {
  return canWriteIn(useViewer(), pid);
}

const PID = String.raw`/p/\d+`;

/**
 * Разделы, которые открыты человеку со своим входом: «Ждёт меня», доска, задача, чат и темы, документы, база знаний
 * (чтение) и решения своего проекта. Остальное — владельцу (исполнители, слияние, настройки, движки,
 * модели, расход, бэкап, ключи).
 */
const PERSON_PATHS: readonly RegExp[] = [
  /^\/$/,
  /^\/login\/[^/]+$/,
  new RegExp(`^${PID}$`),
  new RegExp(`^${PID}/tasks/(?!new$|quick$)[^/]+$`),
  new RegExp(`^${PID}/chat$`),
  // отчёт чата: метрики участнику отдаются без цены (SPR-47-SERVER-ROOM_METRICS), сводки — только владельцу
  new RegExp(`^${PID}/chat/report$`),
  new RegExp(`^${PID}/room/\\d+$`),
  new RegExp(`^${PID}/docs$`),
  new RegExp(`^${PID}/docs/\\d+$`),
  new RegExp(`^${PID}/kb$`),
  new RegExp(`^${PID}/kb/\\d+$`),
  new RegExp(`^${PID}/kb/decisions$`),
  new RegExp(`^${PID}/kb/decisions/\\d+$`),
];

/** Открыт ли адрес человеку со своим входом. */
export function personPath(pathname: string): boolean {
  const p = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return PERSON_PATHS.some((re) => re.test(p));
}
