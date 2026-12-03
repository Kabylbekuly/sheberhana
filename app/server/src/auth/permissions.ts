import type { DatabaseSync } from "node:sqlite";
import type { ProjectMemberRole } from "@sheberhana/shared";

// Права человека со своим входом (SPR-46-SERVER-USER_LOGIN). Список «разрешено человеку» — запрет по умолчанию:
// маршрут, которого здесь нет, доступен только владельцу (токен, кука сайта, телефон, MCP — по своим правилам).
// Запись — шаблон маршрута Fastify (как в app.get(...)), а не адрес: проверка идёт по req.routeOptions.url,
// поэтому тест сверяет список со всеми зарегистрированными маршрутами.
//
// Роль — в проекте (project_members): viewer читает, member ещё и пишет в чат, оставляет заметки
// и ведёт свои задачи-для-человека; роль owner в проекте — как member (настройки и исполнители — только владельцу sheberhana).
// Не участник проекта — 404, как будто проекта нет.

/** Какая роль в проекте нужна: viewer — чтение, member — запись. */
export type NeedRole = "viewer" | "member";

export interface UserRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Шаблон маршрута Fastify. */
  url: string;
  need: NeedRole;
  /** Маршрут без проекта в пути (свой профиль, выход, список проектов — он урезается до своих). */
  global?: true;
}

const P = "/api/projects/:pid";

export const USER_ROUTES: readonly UserRoute[] = [
  // без проекта: кто я, выход, свои проекты (список фильтруется в auth/guard.ts)
  { method: "GET", url: "/api/me", need: "viewer", global: true },
  { method: "POST", url: "/api/logout", need: "viewer", global: true },
  { method: "GET", url: "/api/projects", need: "viewer", global: true },
  // чтение своего проекта
  { method: "GET", url: "/api/projects/:id", need: "viewer" },
  { method: "GET", url: `${P}/tasks`, need: "viewer" },
  { method: "GET", url: `${P}/tasks/:id`, need: "viewer" },
  { method: "GET", url: `${P}/tasks/:id/links`, need: "viewer" },
  { method: "GET", url: `${P}/tasks/:id/files`, need: "viewer" },
  { method: "GET", url: `${P}/tasks/:id/files/:name`, need: "viewer" },
  { method: "GET", url: `${P}/room`, need: "viewer" },
  { method: "GET", url: `${P}/room/messages`, need: "viewer" },
  { method: "GET", url: `${P}/room/topics`, need: "viewer" },
  { method: "GET", url: `${P}/room/topics/:num`, need: "viewer" },
  { method: "GET", url: `${P}/kb`, need: "viewer" },
  { method: "GET", url: `${P}/kb/search`, need: "viewer" },
  { method: "GET", url: `${P}/kb/pages/:id`, need: "viewer" },
  { method: "GET", url: `${P}/decisions`, need: "viewer" },
  { method: "GET", url: `${P}/decisions/:num`, need: "viewer" },
  { method: "GET", url: `${P}/roadmap`, need: "viewer" },
  { method: "GET", url: `${P}/roadmap/:item`, need: "viewer" },
  // запись участника: чат команды, заметки к задачам, свои задачи-для-человека (SPR-46-SERVER-HUMAN_TASKS;
  // что задача назначена именно ему, проверяет сам маршрут через actorOf)
  { method: "POST", url: `${P}/room/messages`, need: "member" },
  { method: "POST", url: `${P}/tasks/:id/note`, need: "member" },
  { method: "POST", url: `${P}/tasks/:id/take-human`, need: "member" },
  { method: "POST", url: `${P}/tasks/:id/done-human`, need: "member" },
  // личное «Ждёт меня» и напоминания (SPR-46-SERVER-REMINDERS): список урезается до своих проектов в самом маршруте
  { method: "GET", url: "/api/me/waiting", need: "viewer", global: true },
  { method: "POST", url: "/api/me/reminders/read", need: "viewer", global: true },
  { method: "GET", url: `${P}/room/reminders`, need: "viewer" },
  // сборка большой задачи чата: маршруты, которые сами определяют, кто действует (actorOf / splitActor)
  // вложения чата — участнику проекта (SPR-45-SERVER-TG_ROOM_MEDIA), метрики — без цены (SPR-47-SERVER-ROOM_METRICS)
  { method: "GET", url: `${P}/room/files/:seg/:name`, need: "viewer" },
  { method: "GET", url: `${P}/room/metrics`, need: "viewer" },
  { method: "GET", url: `${P}/room/metrics.csv`, need: "viewer" },
  // раскладка по эскалации и график дежурств (SPR-46-SERVER-LEAD_ASSIGN): читать — участнику,
  // менять — только лиду комнаты, это проверяет splitActor в самом маршруте
  { method: "GET", url: `${P}/room/topics/:num/split`, need: "viewer" },
  { method: "POST", url: `${P}/room/topics/:num/split`, need: "member" },
  { method: "GET", url: `${P}/room/duty`, need: "viewer" },
  { method: "POST", url: `${P}/room/duty`, need: "member" },
  { method: "DELETE", url: `${P}/room/duty/:id`, need: "member" },
  // темы, предложения, голоса, ход обращения и вывод обсуждения — от себя (SPR-50-SERVER-ROOM_ACTOR, roomActor):
  // перепроверку ✓/✗ маршрут даёт только автору обращения, тестировщику комнаты и владельцу; «Принять»,
  // «Доработать», «Снять» — автору темы и владельцу. Смена статуса и связи тем — только владельцу.
  { method: "POST", url: `${P}/room/topics`, need: "member" },
  { method: "POST", url: `${P}/room/topics/:num/proposals`, need: "member" },
  { method: "POST", url: `${P}/room/proposals/:id/vote`, need: "member" },
  { method: "POST", url: `${P}/room/topics/:num/case`, need: "member" },
  { method: "POST", url: `${P}/room/topics/:num/accept`, need: "member" },
  { method: "POST", url: `${P}/room/topics/:num/rework`, need: "member" },
  { method: "POST", url: `${P}/room/topics/:num/drop`, need: "member" },
  // рабочий документ (SPR-54): чтение и поля — наблюдателю, создание/сохранение и ⌘K — участнику
  { method: "GET", url: `${P}/docs`, need: "viewer" },
  { method: "GET", url: `${P}/docs/entries`, need: "viewer" },
  { method: "POST", url: `${P}/docs`, need: "member" },
  { method: "GET", url: `${P}/docs/:id`, need: "viewer" },
  { method: "PUT", url: `${P}/docs/:id`, need: "member" },
  { method: "GET", url: `${P}/docs/:id/margin`, need: "viewer" },
  { method: "POST", url: `${P}/docs/:id/suggest`, need: "member" },
  { method: "POST", url: `${P}/docs/:id/choose`, need: "member" },
];

const BY_KEY = new Map(USER_ROUTES.map((r) => [`${r.method} ${r.url}`, r]));

/** Запись списка для метода и шаблона маршрута; HEAD — как GET. Нет — undefined (только владельцу). */
export function userRoute(method: string, routeUrl: string | undefined): UserRoute | undefined {
  if (routeUrl === undefined) return undefined;
  const m = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  return BY_KEY.get(`${m} ${routeUrl}`);
}

/** Роль человека в проекте; не участник — undefined. */
export function projectRole(db: DatabaseSync, userId: number, projectId: number): ProjectMemberRole | undefined {
  const r = db.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").get(projectId, userId) as
    | { role: string }
    | undefined;
  return r ? (r.role as ProjectMemberRole) : undefined;
}

/** id проектов, где человек участник (любая роль). */
export function memberProjectIds(db: DatabaseSync, userId: number): Set<number> {
  const rows = db.prepare("SELECT project_id FROM project_members WHERE user_id = ?").all(userId) as { project_id: number }[];
  return new Set(rows.map((r) => Number(r.project_id)));
}

/** id проекта из параметров пути (`:pid`, у `/api/projects/:id` — `:id`); не число — null. */
export function routeProjectId(routeUrl: string, params: unknown): number | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const raw = routeUrl === "/api/projects/:id" ? p.id : p.pid;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export type Access = { ok: true } | { ok: false; status: 403 | 404; message: string };

const RANK: Record<ProjectMemberRole, number> = { viewer: 0, member: 1, owner: 1 };
const NEED_RANK: Record<NeedRole, number> = { viewer: 0, member: 1 };

/**
 * Можно ли человеку этот запрос. Маршрута нет в списке — 403 (только владелец); проект чужой или его нет — 404;
 * роли мало (наблюдатель пишет) — 403.
 */
export function userAccess(db: DatabaseSync, userId: number, method: string, routeUrl: string | undefined, params: unknown): Access {
  const route = userRoute(method, routeUrl);
  if (!route) return { ok: false, status: 403, message: "доступно только владельцу sheberhana" };
  if (route.global) return { ok: true };
  const pid = routeProjectId(route.url, params);
  const role = pid === null ? undefined : projectRole(db, userId, pid);
  if (role === undefined) return { ok: false, status: 404, message: "нет такого проекта" };
  if (RANK[role] < NEED_RANK[route.need]) return { ok: false, status: 403, message: "наблюдатель проекта может только читать" };
  return { ok: true };
}
