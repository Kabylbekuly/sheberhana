import fs from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  CheckSlotStatsSchema,
  MergeRequestSchema,
  ReapSchema,
  StartAgentSchema,
  StartRunnersSchema,
  StopAllResultSchema,
  StopRunnersSchema,
  UsageCutEnum,
  UsagePeriodEnum,
  UsageReconcileSchema,
} from "@sheberhana/shared";
import type { ApiError, Run, Usage } from "@sheberhana/shared";
import { reconcileState, reconcileUsage } from "../quota/reconcile.ts";
import { BoardError } from "../core/errors.ts";
import { getAgent } from "../db/agents.ts";
import { buildQuota, runWeekPercents } from "../db/quota.ts";
import { getProject } from "../db/projects.ts";
import { getRun, getUsage, listRuns, usageSummary } from "../db/runs.ts";
import { getCheckSlots } from "../db/settings.ts";
import { checkSlotStats } from "../runner/check-slots.ts";
import type { MergeQueue } from "../runner/merge-queue.ts";
import type { Pool } from "../runner/pool.ts";
import { runLogPath } from "../runner/worker.ts";
import { getRunStep } from "../runner/session.ts";
import { parseBody } from "./errors.ts";

export interface RunsDeps {
  db: DatabaseSync;
  pool: Pool;
  mergeQueue: MergeQueue;
  /** Папка логов запусков; нет — лог любого запуска пуст. */
  logsDir?: string;
}

function parseId(raw: string): number {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return id;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, pool, mergeQueue, logsDir } = ctx;
  registerRuns(app, { db, pool, mergeQueue, ...(logsDir ? { logsDir } : {}) });
}

export function registerRuns(app: FastifyInstance, deps: RunsDeps): void {
  const { db, pool, mergeQueue } = deps;

  function pid(raw: string): number {
    const id = parseId(raw);
    if (!getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  // запуск исполнителей — только на включённом проекте
  function activePid(raw: string): number {
    const id = pid(raw);
    const project = getProject(db, id);
    if (project?.archived) {
      throw new BoardError(
        "conflict",
        `Проект «${project.name}» отключён — верните его в списке проектов, чтобы запускать исполнителей`,
      );
    }
    return id;
  }

  type P = { Params: { pid: string } };

  app.post<P>("/api/projects/:pid/runners", async (req, reply) => {
    const id = activePid(req.params.pid);
    const body = parseBody(StartRunnersSchema, req.body);
    const res = await pool.start(id, body);
    reply.code(201);
    return res;
  });

  app.post<P>("/api/projects/:pid/runners/agent", async (req, reply) => {
    const id = activePid(req.params.pid);
    const body = parseBody(StartAgentSchema, req.body);
    const res = await pool.startAgent(id, body);
    reply.code(201);
    return res;
  });

  // формат — по-прежнему массив Runner; почему новый исполнитель сейчас не стартует (память, процессор) или
  // живой ждёт свободную сессию движка («ждёт движок claude: 6/6») — заголовок X-Sheberhana-Waiting, текст в
  // encodeURIComponent; нет ни того ни другого — заголовка нет. Ждущий движок исполнитель несёт причину и в reason.
  app.get("/api/runners", async (_req, reply) => {
    const why = pool.waiting();
    if (why) reply.header("x-sheberhana-waiting", encodeURIComponent(why));
    return pool.listAll();
  });

  // проверки на машине: сколько идёт и ждёт слот (полные и быстрые) и текущие лимиты из настроек
  app.get("/api/checks", async () => CheckSlotStatsSchema.parse(checkSlotStats((kind) => getCheckSlots(db, kind))));

  app.post("/api/runners/stop", async () => StopAllResultSchema.parse({ stopped: await pool.stopEverything() }));

  app.get<P>("/api/projects/:pid/runners", async (req) => pool.list(pid(req.params.pid)));

  app.get<{ Params: { pid: string; name: string } }>("/api/projects/:pid/runners/:name/log", async (req) => ({
    lines: pool.log(pid(req.params.pid), req.params.name),
  }));

  app.post<P>("/api/projects/:pid/runners/stop", async (req) => {
    const id = pid(req.params.pid);
    const body = parseBody(StopRunnersSchema, req.body ?? {});
    return { stopped: await pool.stop(id, body.name) };
  });

  app.post<P>("/api/projects/:pid/reap", async (req) => {
    const id = pid(req.params.pid);
    const body = parseBody(ReapSchema, req.body ?? {});
    return { returned: pool.reap(id, body.minutes ?? 60) };
  });

  app.post<P>("/api/projects/:pid/merge", async (req) => {
    const id = pid(req.params.pid);
    const body = parseBody(MergeRequestSchema, req.body ?? {});
    return mergeQueue.mergeAll(id, body.id);
  });

  app.get<P & { Querystring: { task?: string } }>("/api/projects/:pid/runs", async (req) => {
    const id = pid(req.params.pid);
    const task = req.query.task;
    const runs: Run[] = listRuns(db, task ? { projectId: id, taskId: task } : { projectId: id });
    const pct = runWeekPercents(db);
    return runs.map((r): { run: Run; usage: Usage | null } => {
      const p = pct.get(r.id);
      const run: Run = p ? { ...r, week_pct: p.pct, estimate: p.estimate } : r;
      const step = getRunStep(db, r.id);
      if (step) run.last_step = step;
      return { run, usage: getUsage(db, r.id) ?? null };
    });
  });

  // лог запуска: текст модели, шаги и итог — по строке на событие
  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/runs/:id/log", async (req, reply) => {
    const projectId = pid(req.params.pid);
    const raw = req.params.id;
    const runId = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const run = Number.isSafeInteger(runId) ? getRun(db, runId) : undefined;
    if (!run || run.project_id !== projectId) throw new BoardError("not_found", `Запуск ${raw} не найден`);
    let text = "";
    if (deps.logsDir) {
      try {
        text = await fs.readFile(runLogPath(deps.logsDir, run.id), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    reply.type("text/plain; charset=utf-8");
    return text;
  });

  app.get<{ Querystring: { by?: string; project?: string; agent?: string; period?: string } }>("/api/usage", async (req) => {
    const by = UsageCutEnum.safeParse(req.query.by);
    if (!by.success) {
      throw new BoardError("bad_request", `Неверное поле by — допустимо: ${UsageCutEnum.options.join(", ")}`);
    }
    const period = req.query.period === undefined ? { success: true as const, data: "week" as const } : UsagePeriodEnum.safeParse(req.query.period);
    if (!period.success) {
      throw new BoardError("bad_request", `Неверное поле period — допустимо: ${UsagePeriodEnum.options.join(", ")}`);
    }
    const raw = req.query.project;
    const projectId = raw === undefined ? undefined : pid(raw);
    const rawAgent = req.query.agent;
    let agentId: number | undefined;
    if (rawAgent !== undefined) {
      agentId = /^\d+$/.test(rawAgent) ? Number(rawAgent) : NaN;
      if (!Number.isSafeInteger(agentId)) throw new BoardError("bad_request", `Неверное поле agent — нужен номер агента`);
      if (!getAgent(db, agentId)) throw new BoardError("not_found", `Агент ${rawAgent} не найден`);
    }
    const summary = usageSummary(db, by.data, projectId, agentId, period.data);
    // недельные лимиты движков: сколько ушло и осталось в процентах, когда сбрасывается
    const limits = buildQuota(db).engines.map((e) => ({
      engine: e.engine,
      used_pct: e.week.used_pct ?? null,
      left_pct: e.week.left_pct ?? null,
      resets_at: e.week.resets_at,
      source: e.week.source ?? null,
    }));
    return { ...summary, limits };
  });

  // сверка нашего расхода с ccusage: сохранённые итоги и запуск по запросу; нет ccusage в PATH — { available: false }
  app.get("/api/usage/reconcile", async () => UsageReconcileSchema.parse(reconcileState(db)));

  app.post("/api/usage/reconcile", async (_req, reply) => {
    try {
      return UsageReconcileSchema.parse(await reconcileUsage(db));
    } catch (e) {
      // ccusage упал или вывел не то — это не ошибка запроса и не внутренняя ошибка сервиса
      const body: ApiError = { error: "ccusage_failed", message: e instanceof Error ? e.message : String(e) };
      reply.code(502);
      return body;
    }
  });
}
