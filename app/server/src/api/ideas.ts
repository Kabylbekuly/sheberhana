import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { IdeaListQuerySchema, IdeaSchema } from "@sheberhana/shared";
import type { Idea } from "@sheberhana/shared";
import { getAuditMeta, setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { archiveIdea, unarchiveIdea } from "../db/ideas.ts";
import { getProject } from "../db/projects.ts";
import type { OrchestraRunner } from "../orchestra/rounds.ts";
import type { Pool } from "../runner/pool.ts";
import { parseBody } from "./errors.ts";
import { TEAM_WAIT_TEXT, filterIdeas, findIdeaByKey, listIdeas, num, outcomeOf, str } from "./ideas-list.ts";
import type { IdeaArchiveFilter, Row } from "./ideas-list.ts";

export { filterIdeas, listIdeas, outcomeOf };
export type { IdeaArchiveFilter };

export interface IdeasDeps {
  db: DatabaseSync;
  pool?: Pick<Pool, "listAll"> | undefined;
  orchestraRunner?: Pick<OrchestraRunner, "writing"> | undefined;
}

/** Причина отказа архивации (409), если по идее сейчас работает агент; null — архивировать можно. */
function activeAgentReason(db: DatabaseSync, idea: Idea, deps: IdeasDeps): string | null {
  // 1. Чат идеи и/или оркестр цепочки
  for (const oid of [idea.links.chat, idea.links.orchestra]) {
    if (oid === null) continue;
    const o = db.prepare("SELECT id, kind, status FROM orchestras WHERE id = ?").get(oid) as Row | undefined;
    if (!o) continue;
    const label = o.kind === "idea" ? "чат" : "оркестр";
    if ((deps.orchestraRunner?.writing(oid).length ?? 0) > 0) {
      return `По идее сейчас работает агент (${label} №${oid}) — сначала остановите его`;
    }
    if (str(o.status) === "running") {
      // В ожидании одобрения команды (без автопилота) цикл уже завершён и агент не работает.
      const lastBuild = db
        .prepare("SELECT id FROM orchestra_builds WHERE orchestra_id = ? ORDER BY number DESC LIMIT 1")
        .get(oid) as Row | undefined;
      const lastSys = lastBuild
        ? (db
            .prepare("SELECT text FROM orchestra_messages WHERE build_id = ? AND kind = 'system' ORDER BY id DESC LIMIT 1")
            .get(num(lastBuild.id)) as Row | undefined)
        : undefined;
      if (!str(lastSys?.text).startsWith(TEAM_WAIT_TEXT)) {
        return `По идее сейчас идёт ${label} №${oid} — сначала остановите его`;
      }
    }
  }

  // 2. План и задачи плана
  if (idea.links.plan !== null) {
    const planId = idea.links.plan;
    const plan = db.prepare("SELECT id, status, run_id FROM plans WHERE id = ?").get(planId) as Row | undefined;
    if (plan) {
      if (str(plan.status) === "running") {
        return `По идее сейчас идёт планирование (план №${planId}) — сначала остановите его`;
      }
      if (plan.run_id !== null && plan.run_id !== undefined) {
        const run = db.prepare("SELECT id FROM runs WHERE id = ? AND status = 'running'").get(num(plan.run_id));
        if (run) return `По идее сейчас идёт планирование (план №${planId}) — сначала остановите его`;
      }
    }

    const workingTask = db
      .prepare("SELECT id FROM tasks WHERE plan_id = ? AND status = 'work' ORDER BY id LIMIT 1")
      .get(planId) as Row | undefined;
    if (workingTask) {
      return `По идее сейчас исполняется задача ${str(workingTask.id)} — сначала остановите исполнителя`;
    }

    const runningTaskRun = db
      .prepare(
        `SELECT r.task_id FROM runs r
         JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
         WHERE t.plan_id = ? AND r.status = 'running' ORDER BY r.id LIMIT 1`,
      )
      .get(planId) as Row | undefined;
    if (runningTaskRun) {
      return `По идее сейчас работает агент по задаче ${str(runningTaskRun.task_id)} — сначала остановите исполнителя`;
    }

    if (deps.pool) {
      const planTaskIds = new Set(
        (db.prepare("SELECT id FROM tasks WHERE plan_id = ?").all(planId) as Row[]).map((r) => str(r.id)),
      );
      const live = deps.pool
        .listAll()
        .find((r) => r.alive && r.project_id === idea.project_id && r.task_id !== null && planTaskIds.has(r.task_id));
      if (live) {
        return `По идее сейчас работает исполнитель ${live.name} по задаче ${live.task_id} — сначала остановите исполнителя`;
      }
    }
  } else if (idea.links.main_task !== null) {
    const mainId = idea.links.main_task;
    const t = db
      .prepare("SELECT id, status FROM tasks WHERE project_id = ? AND id = ?")
      .get(idea.project_id, mainId) as Row | undefined;
    if (t && str(t.status) === "work") {
      return `По идее сейчас исполняется задача ${mainId} — сначала остановите исполнителя`;
    }
    const run = db
      .prepare("SELECT id FROM runs WHERE project_id = ? AND task_id = ? AND status = 'running' LIMIT 1")
      .get(idea.project_id, mainId);
    if (run) {
      return `По идее сейчас работает агент по задаче ${mainId} — сначала остановите исполнителя`;
    }
    const live = deps.pool
      ?.listAll()
      .find((r) => r.alive && r.project_id === idea.project_id && r.task_id === mainId);
    if (live) {
      return `По идее сейчас работает исполнитель ${live.name} по задаче ${mainId} — сначала остановите исполнителя`;
    }
  }

  return null;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerIdeas(app, { db: ctx.db, pool: ctx.pool, orchestraRunner: ctx.orchestraRunner });
}

/**
 * Список и архив идей: GET /api/ideas, POST /api/ideas/:key/archive, POST /api/ideas/:key/unarchive.
 * Доступ: /api пускает токен владельца, куку сайта и сессию телефона (app.ts). Чтение GET /api/ideas
 * открыто с телефона намеренно (не в PHONE_READ_DENY); запись archive/unarchive с телефона закрыта
 * намеренно (их нет в PHONE_WRITE_ALLOW в token.ts). Автор архивации определяется сервером по сессии/токену,
 * поля тела запроса не принимаются.
 */
export function registerIdeas(app: FastifyInstance, deps: IdeasDeps): void {
  const { db } = deps;
  app.get("/api/ideas", async (req): Promise<Idea[]> => {
    const q = parseBody(IdeaListQuerySchema, req.query ?? {});
    if (q.project !== undefined && !getProject(db, q.project)) throw new BoardError("not_found", `Проект ${q.project} не найден`);
    const archived: IdeaArchiveFilter = q.archived === "1" ? "archived" : "active";
    return filterIdeas(listIdeas(db, { ...(q.project === undefined ? {} : { projectId: q.project }), archived }), q);
  });

  app.post<{ Params: { key: string } }>("/api/ideas/:key/archive", async (req): Promise<Idea> => {
    const idea = findIdeaByKey(db, req.params.key);
    if (!idea) throw new BoardError("not_found", `Идея ${req.params.key} не найдена`);
    const busy = activeAgentReason(db, idea, deps);
    if (busy) throw new BoardError("conflict", busy);
    const actor = getAuditMeta(req)?.actor ?? "owner";
    const saved = archiveIdea(db, idea.key, actor, nowSecond());
    setAuditMeta(req, {
      action: "idea.archive",
      target: idea.key,
      project_id: idea.project_id,
      details: { title: idea.title, stage: idea.stage },
    });
    return IdeaSchema.parse({ ...idea, archived_at: saved.archived_at });
  });

  app.post<{ Params: { key: string } }>("/api/ideas/:key/unarchive", async (req): Promise<Idea> => {
    const idea = findIdeaByKey(db, req.params.key);
    if (!idea) throw new BoardError("not_found", `Идея ${req.params.key} не найдена`);
    unarchiveIdea(db, idea.key);
    setAuditMeta(req, {
      action: "idea.unarchive",
      target: idea.key,
      project_id: idea.project_id,
      details: { title: idea.title, stage: idea.stage },
    });
    return IdeaSchema.parse({ ...idea, archived_at: null });
  });
}
