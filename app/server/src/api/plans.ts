import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CreatePlanSchema, RenamePlanSchema, SWARM_MAX_PARALLEL } from "@sheberhana/shared";
import type { Plan } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { getPlan, listPlans, updatePlan } from "../db/plans.ts";
import { getProject } from "../db/projects.ts";
import type { Planner } from "../planning/planner.ts";
import { approvePlan, discardPlan, isSwarmPlan, planDetail, planListItem } from "../planning/view.ts";
import type { Swarm } from "../runner/swarm.ts";
import { parseBody } from "./errors.ts";

export interface PlansDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  /** Нет — не задана папка планов: запуск и остановка недоступны. */
  planner?: Planner;
  /** Рой: запускается после утверждения плана быстрой задачи с parallel > 1. */
  swarm?: Pick<Swarm, "start">;
}

const NO_PLANNER = "планирование не настроено: не задана папка планов";

/** Тело быстрой задачи — те же правила, что QuickTaskSchema в @sheberhana/shared (plan.ts). */
const QuickTaskBody = z.object({
  text: z.string().trim().min(1).max(5000),
  engine: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  parallel: z.number().int().min(1).max(SWARM_MAX_PARALLEL).optional(),
});

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, board, bus, swarm, planner } = ctx;
  registerPlans(app, { db, board, bus, swarm, ...(planner ? { planner } : {}) });
}

export function registerPlans(app: FastifyInstance, deps: PlansDeps): void {
  const { db, planner } = deps;

  function pid(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  function plan(projectId: number, raw: string): Plan {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const found = Number.isSafeInteger(id) ? getPlan(db, id) : undefined;
    if (!found || found.project_id !== projectId) throw new BoardError("not_found", `План ${raw} не найден`);
    return found;
  }

  type P = { Params: { pid: string } };
  type PI = { Params: { pid: string; id: string } };

  app.post<P>("/api/projects/:pid/plans", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(CreatePlanSchema, req.body);
    if (!planner) throw new BoardError("conflict", NO_PLANNER);
    const created = await planner.start(projectId, body);
    reply.code(201);
    return created;
  });

  // быстрая задача: пара строк владельца → техлид пишет задачу и подзадачи → владелец утверждает план
  app.post<P>("/api/projects/:pid/plans/quick-task", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const body = parseBody(QuickTaskBody, req.body);
    if (!planner) throw new BoardError("conflict", NO_PLANNER);
    const created = await planner.startQuickTask(projectId, body);
    reply.code(201);
    return created;
  });

  app.get<P>("/api/projects/:pid/plans", async (req) => listPlans(db, pid(req.params.pid)).map((p) => planListItem(db, p)));

  app.get<PI>("/api/projects/:pid/plans/:id", async (req) => planDetail(db, plan(pid(req.params.pid), req.params.id)));

  // владелец переименовывает план
  app.patch<PI>("/api/projects/:pid/plans/:id", async (req) => {
    const p = plan(pid(req.params.pid), req.params.id);
    const body = parseBody(RenamePlanSchema, req.body);
    const next = updatePlan(db, p.id, { title: body.title, updated: nowSecond() });
    deps.bus.emit({ type: "plan.changed", project_id: next.project_id, plan: next });
    return planListItem(db, next);
  });

  app.post<PI>("/api/projects/:pid/plans/:id/approve", async (req) => {
    const res = approvePlan(deps, plan(pid(req.params.pid), req.params.id));
    if (res.plan.status === "approved" && isSwarmPlan(db, res.plan)) deps.swarm?.start(res.plan);
    return res;
  });

  app.post<PI>("/api/projects/:pid/plans/:id/discard", async (req) =>
    discardPlan(deps, plan(pid(req.params.pid), req.params.id)),
  );

  app.post<PI>("/api/projects/:pid/plans/:id/stop", async (req) => {
    const p = plan(pid(req.params.pid), req.params.id);
    if (!planner) throw new BoardError("conflict", NO_PLANNER);
    return planner.stop(p.project_id, p.id);
  });
}
