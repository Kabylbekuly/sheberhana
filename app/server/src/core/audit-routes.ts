import type { AuditActor } from "@sheberhana/shared";
// Импорт из audit.ts, который реэкспортирует этот модуль: цикл безопасен, пока здесь
// на верхнем уровне импортированные функции не вызываются — только внутри функций.
import { actorFromWho, sanitizeAuditDetails, scrubSecretText, type AuditMetaOverride } from "./audit.ts";

/** Сколько результатов слияния попадает в details записи task.merge. */
const MAX_MERGE_RESULTS = 50;

/** Маршруты POST, которые только читают/проверяют и не меняют состояние сервиса. */
const SKIPPED_ROUTES = new Set([
  "POST /api/projects/inspect",
  "POST /api/projects/try-check",
  "POST /api/routing/estimate",
  "POST /api/engines/:name/ping",
]);

export function isAuditSkippedRoute(method: string, routeUrl: string): boolean {
  return SKIPPED_ROUTES.has(`${method.toUpperCase()} ${routeUrl}`);
}

/** Маршруты запуска фоновых исполнителей: события их воркеров пишутся шиной отдельно. */
const RUNNER_SPAWN_ROUTES = new Set([
  "POST /api/projects/:pid/runners",
  "POST /api/projects/:pid/runners/agent",
  "POST /api/projects/:pid/tasks/:id/start",
  "POST /api/projects/demo",
  "POST /api/launch",
]);

export function isRunnerSpawnRoute(method: string, routeUrl: string): boolean {
  return RUNNER_SPAWN_ROUTES.has(`${method.toUpperCase()} ${routeUrl}`);
}

const ROUTE_ACTIONS: Record<string, string> = {
  // проекты
  "POST /api/projects": "project.create",
  "POST /api/projects/demo": "project.demo",
  "PATCH /api/projects/:id": "project.update",
  "POST /api/projects/:id/import-kit": "project.import_kit",
  // задачи
  "POST /api/projects/:pid/tasks": "task.create",
  "POST /api/projects/:pid/tasks/ready": "task.ready",
  "PATCH /api/projects/:pid/tasks/:id": "task.update",
  "POST /api/projects/:pid/tasks/:id/start": "task.start",
  "POST /api/projects/:pid/tasks/:id/take": "task.take",
  "POST /api/projects/:pid/next": "task.take",
  "POST /api/projects/:pid/tasks/:id/note": "task.note",
  "POST /api/projects/:pid/tasks/:id/hold": "task.hold",
  "POST /api/projects/:pid/tasks/:id/resume": "task.resume",
  "POST /api/projects/:pid/tasks/:id/answer": "task.answer",
  "POST /api/projects/:pid/tasks/:id/archive": "task.archive",
  "POST /api/projects/:pid/tasks/:id/release": "task.release",
  "POST /api/projects/:pid/tasks/:id/done": "task.done",
  "POST /api/projects/:pid/tasks/:id/check": "task.check",
  "POST /api/projects/:pid/review": "task.review_take",
  "POST /api/projects/:pid/tasks/:id/approve": "task.approve",
  "POST /api/projects/:pid/tasks/:id/reject": "task.reject",
  "POST /api/projects/:pid/tasks/:id/return": "task.return",
  "POST /api/projects/:pid/tasks/:id/rating": "task.rate",
  // вложения
  "POST /api/projects/:pid/tasks/:id/files": "file.upload",
  "DELETE /api/projects/:pid/tasks/:id/files/:name": "file.delete",
  // исполнители, слияние и расход
  "POST /api/projects/:pid/runners": "runners.start",
  "POST /api/projects/:pid/runners/agent": "runners.start_agent",
  "POST /api/projects/:pid/runners/stop": "runners.stop",
  "POST /api/runners/stop": "runners.stop_all",
  "POST /api/projects/:pid/reap": "runners.reap",
  "POST /api/projects/:pid/merge": "task.merge",
  "POST /api/usage/reconcile": "usage.reconcile",
  // планы
  "POST /api/projects/:pid/plans": "plan.create",
  "POST /api/projects/:pid/plans/quick-task": "plan.quick_task",
  "PATCH /api/projects/:pid/plans/:id": "plan.update",
  "POST /api/projects/:pid/plans/:id/approve": "plan.approve",
  "POST /api/projects/:pid/plans/:id/discard": "plan.discard",
  "POST /api/projects/:pid/plans/:id/stop": "plan.stop",
  // база знаний
  "POST /api/projects/:pid/kb/starter": "kb.starter",
  "POST /api/projects/:pid/kb/pages": "kb.page_create",
  "PATCH /api/projects/:pid/kb/pages/:id": "kb.page_update",
  "DELETE /api/projects/:pid/kb/pages/:id": "kb.page_delete",
  "POST /api/projects/:pid/kb/pages/:id/restore": "kb.page_restore",
  "POST /api/projects/:pid/kb/pages/:id/versions/:v/revert": "kb.page_revert",
  "POST /api/projects/:pid/kb/questions": "kb.question_create",
  "POST /api/projects/:pid/kb/questions/:id/answer": "kb.question_answer",
  "POST /api/projects/:pid/kb/draft": "kb.draft",
  "POST /api/projects/:pid/kb/fill": "kb.fill",
  "POST /api/projects/:pid/kb/proposals/accept-all": "kb.proposals_accept_all",
  "POST /api/projects/:pid/kb/proposals/:id/accept": "kb.proposal_accept",
  "POST /api/projects/:pid/kb/proposals/:id/reject": "kb.proposal_reject",
  // агенты, модели, роли
  "POST /api/agents": "agent.create",
  "POST /api/agents/batch": "agent.batch_create",
  "POST /api/agents/presets/install": "agent.presets_install",
  "POST /api/agents/presets/:key": "agent.preset_install",
  "PATCH /api/agents/:id": "agent.update",
  "POST /api/models": "model.create",
  "PATCH /api/models/:id": "model.update",
  "POST /api/roles": "role.create",
  "PATCH /api/roles/:id": "role.update",
  "DELETE /api/roles/:id": "role.delete",
  // запуск дня, маршрутизация, лимиты, копии
  "POST /api/launch": "launch.start",
  "POST /api/launch/stop": "launch.stop",
  "PUT /api/launch/settings": "launch.settings",
  "PUT /api/routing": "routing.update",
  "PUT /api/projects/:pid/routing": "project.routing_update",
  "PUT /api/limits": "limits.update",
  "PUT /api/backup": "backup.settings",
  "POST /api/backup/run": "backup.run",
  // уведомления и Telegram
  "POST /api/notifications/read-all": "notifications.read_all",
  "POST /api/notifications/:id/read": "notification.read",
  "PUT /api/notifications/settings": "notifications.settings",
  "PUT /api/notifications/telegram": "telegram.set_token",
  "POST /api/notifications/telegram/pair": "telegram.pair",
  "POST /api/notifications/telegram/test": "telegram.test",
  "DELETE /api/notifications/telegram": "telegram.remove",
  // оркестр
  "POST /api/projects/:id/orchestras": "orchestra.create",
  "PATCH /api/orchestras/:id": "orchestra.update",
  "POST /api/orchestras/:id/to-orchestra": "orchestra.to_orchestra",
  "POST /api/orchestras/:id/result": "orchestra.result",
  "POST /api/orchestras/:id/swarm": "orchestra.swarm",
  "POST /api/orchestras/:id/messages": "orchestra.message",
  "POST /api/orchestras/:id/rebuild": "orchestra.rebuild",
  "POST /api/orchestras/:id/team/approve": "orchestra.team_approve",
  "POST /api/orchestras/:id/roles": "orchestra.role_add",
  "PATCH /api/orchestras/:id/roles/:key": "orchestra.role_update",
  "DELETE /api/orchestras/:id/roles/:key": "orchestra.role_delete",
  "POST /api/orchestras/:id/pause": "orchestra.pause",
  "POST /api/orchestras/:id/resume": "orchestra.resume",
  "POST /api/orchestras/:id/stop": "orchestra.stop",
};

function parsePositiveInt(v: unknown): number | null {
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function tryParseJson(payload: unknown): unknown {
  if (typeof payload !== "string" || payload.length === 0) return undefined;
  if (payload[0] !== "{" && payload[0] !== "[") return undefined;
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

export interface RouteAuditInput {
  method: string;
  routeUrl: string;
  params: Record<string, string | undefined>;
  query: Record<string, unknown>;
  body: unknown;
  responsePayload: unknown;
  isMcp: boolean;
  meta?: AuditMetaOverride | undefined;
  secrets: readonly string[];
}

export interface ResolvedAudit {
  actor: AuditActor;
  action: string;
  target: string;
  project_id: number | null;
  details: Record<string, unknown>;
}

function fallbackAction(method: string, routeUrl: string): string {
  const parts = routeUrl
    .replace(/^\/api\/?/, "")
    .split("/")
    .filter((p) => p !== "" && !p.startsWith(":"));
  const base = parts.length > 0 ? parts.join(".") : "root";
  return `api.${method.toLowerCase()}.${base}`;
}

/** Собирает actor, action, target, project_id и очищенные details из успешного мутирующего HTTP-запроса. */
export function resolveRouteAudit(input: RouteAuditInput): ResolvedAudit | null {
  const method = input.method.toUpperCase();
  if (isAuditSkippedRoute(method, input.routeUrl)) return null;

  const key = `${method} ${input.routeUrl}`;
  const resp = tryParseJson(input.responsePayload);
  const respObj = resp && typeof resp === "object" && !Array.isArray(resp) ? (resp as Record<string, unknown>) : undefined;
  const bodyObj =
    input.body && typeof input.body === "object" && !Array.isArray(input.body) && !Buffer.isBuffer(input.body)
      ? (input.body as Record<string, unknown>)
      : undefined;

  const action = input.meta?.action ?? ROUTE_ACTIONS[key] ?? fallbackAction(method, input.routeUrl);

  // project_id
  let projectId: number | null = input.meta?.project_id !== undefined ? input.meta.project_id : null;
  if (projectId === null && input.meta?.project_id === undefined) {
    projectId =
      parsePositiveInt(input.params.pid) ??
      (input.routeUrl.startsWith("/api/projects/:id") ? parsePositiveInt(input.params.id) : null) ??
      (key === "POST /api/projects" ? parsePositiveInt(respObj?.id) : null) ??
      parsePositiveInt(respObj?.project_id) ??
      (respObj?.orchestra && typeof respObj.orchestra === "object"
        ? parsePositiveInt((respObj.orchestra as Record<string, unknown>).project_id)
        : null);
  }

  // actor: вызов через MCP всегда остаётся actor = "mcp"
  let actor: AuditActor = "owner";
  if (input.isMcp) {
    actor = "mcp";
  } else if (input.meta?.actor) {
    actor = input.meta.actor;
  } else if (
    (key === "POST /api/projects/:pid/tasks/:id/take" ||
      key === "POST /api/projects/:pid/next" ||
      key === "POST /api/projects/:pid/review" ||
      key === "POST /api/projects/:pid/tasks/:id/approve" ||
      key === "POST /api/projects/:pid/tasks/:id/reject") &&
    typeof bodyObj?.agent === "string" &&
    bodyObj.agent.trim() !== ""
  ) {
    actor = actorFromWho(bodyObj.agent);
  } else if (key === "POST /api/projects/:pid/tasks/:id/note" && typeof bodyObj?.who === "string") {
    actor = actorFromWho(bodyObj.who);
  }

  // target
  let target = input.meta?.target ?? "";
  if (target === "") {
    if (key === "POST /api/projects") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `project:${id}` : "project";
    } else if (input.routeUrl.startsWith("/api/projects/:id/orchestras")) {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `orchestra:${id}` : `project:${input.params.id ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:id")) {
      target = `project:${input.params.id ?? ""}`;
    } else if (key === "POST /api/projects/:pid/tasks") {
      target = String(respObj?.id ?? bodyObj?.id ?? "");
    } else if (key === "POST /api/projects/:pid/next" || key === "POST /api/projects/:pid/review") {
      target = String(respObj?.id ?? `project:${input.params.pid ?? ""}`);
    } else if (key === "POST /api/projects/:pid/tasks/:id/files") {
      const name = typeof input.query.name === "string" ? input.query.name.trim() : "";
      target = name ? `${input.params.id ?? ""}/${name}` : (input.params.id ?? "");
    } else if (key === "DELETE /api/projects/:pid/tasks/:id/files/:name") {
      target = `${input.params.id ?? ""}/${input.params.name ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:pid/tasks/:id")) {
      target = input.params.id ?? "";
    } else if (key === "POST /api/projects/:pid/merge") {
      target = typeof bodyObj?.id === "string" && bodyObj.id !== "" ? bodyObj.id : `project:${input.params.pid ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:pid/plans/:id")) {
      target = `plan:${input.params.id ?? ""}`;
    } else if (key === "POST /api/projects/:pid/plans" || key === "POST /api/projects/:pid/plans/quick-task") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `plan:${id}` : `project:${input.params.pid ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:pid/kb/pages/:id")) {
      target = `kb:${input.params.id ?? ""}`;
    } else if (key === "POST /api/projects/:pid/kb/pages") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `kb:${id}` : `project:${input.params.pid ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:pid/kb/questions/:id")) {
      target = `kb_question:${input.params.id ?? ""}`;
    } else if (key === "POST /api/projects/:pid/kb/questions") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `kb_question:${id}` : `project:${input.params.pid ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:pid/kb/proposals/:id")) {
      target = `kb_proposal:${input.params.id ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/projects/:pid")) {
      target = `project:${input.params.pid ?? ""}`;
    } else if (key === "POST /api/agents") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `agent:${id}` : "agent";
    } else if (key === "PATCH /api/agents/:id") {
      target = `agent:${input.params.id ?? ""}`;
    } else if (key === "POST /api/agents/presets/:key") {
      target = `preset:${input.params.key ?? ""}`;
    } else if (key === "POST /api/models") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `model:${id}` : "model";
    } else if (key === "PATCH /api/models/:id") {
      target = `model:${input.params.id ?? ""}`;
    } else if (key === "POST /api/roles") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `role:${id}` : "role";
    } else if (key === "PATCH /api/roles/:id" || key === "DELETE /api/roles/:id") {
      target = `role:${input.params.id ?? ""}`;
    } else if (key === "POST /api/launch" || key === "POST /api/launch/stop") {
      const id = parsePositiveInt(respObj?.id);
      target = id !== null ? `launch:${id}` : "launch";
    } else if (key === "PUT /api/launch/settings") {
      target = "launch:settings";
    } else if (input.routeUrl.startsWith("/api/notifications/telegram")) {
      target = "telegram";
    } else if (key === "POST /api/notifications/:id/read") {
      target = `notification:${input.params.id ?? ""}`;
    } else if (input.routeUrl.startsWith("/api/orchestras/:id")) {
      target = `orchestra:${input.params.id ?? ""}`;
    } else {
      target = input.routeUrl;
    }
  }

  // details: файлы и Telegram никогда не попадают содержимым/токенами
  let details: Record<string, unknown>;
  if (key === "POST /api/projects/:pid/tasks/:id/files") {
    const name = typeof input.query.name === "string" ? scrubSecretText(input.query.name.trim(), input.secrets) : "";
    details = {
      ...(name ? { name } : {}),
      ...(Buffer.isBuffer(input.body) ? { size: input.body.length } : {}),
    };
  } else if (key === "DELETE /api/projects/:pid/tasks/:id/files/:name") {
    details = input.params.name ? { name: scrubSecretText(input.params.name, input.secrets) } : {};
  } else if (key === "PUT /api/notifications/telegram") {
    details = { configured: true };
  } else if (
    key === "POST /api/notifications/telegram/pair" ||
    key === "POST /api/notifications/telegram/test" ||
    key === "DELETE /api/notifications/telegram"
  ) {
    details = {};
  } else if (key === "POST /api/projects/:pid/merge" && Array.isArray(resp)) {
    details = sanitizeAuditDetails(
      {
        results: resp.slice(0, MAX_MERGE_RESULTS).map((r) =>
          r && typeof r === "object"
            ? { id: (r as Record<string, unknown>).id, result: (r as Record<string, unknown>).result }
            : r,
        ),
      },
      { secrets: input.secrets },
    );
  } else {
    details = sanitizeAuditDetails(input.meta?.details ?? input.body, { secrets: input.secrets });
  }

  return { actor, action, target, project_id: projectId, details };
}
