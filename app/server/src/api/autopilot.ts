import type { FastifyInstance } from "fastify";
import { AutopilotActionSchema, AutopilotSettingsSchema, UpdateAutopilotSettingsSchema } from "@sheberhana/shared";
import type { AutopilotAction, ServerEvent } from "@sheberhana/shared";
import { createAutopilot } from "../autopilot/runner.ts";
import type { AutopilotDeps } from "../autopilot/runner.ts";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { getAction, getAutopilot, listActions, setAutopilot } from "../db/autopilot.ts";
import type { StoredAutopilotAction } from "../db/autopilot.ts";
import { getProject, listProjects } from "../db/projects.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

// Автопилот «Ждёт меня» (SPR-57): настройки проекта, журнал «Решил автопилот», отмена решения; сам проход — в сервисе.
//  - GET/PUT /api/projects/:pid/autopilot — настройка (включение очищает причину выключения);
//  - GET /api/autopilot/actions?project=&limit= — журнал, новые сначала (по умолчанию 50, не больше 500);
//  - POST /api/autopilot/actions/:id/undo — отмена владельцем; нельзя — 409 с причиной.
// Проход запускается событиями шины (задачи, планы, база знаний, запуски) с задержкой DEBOUNCE_MS, чтобы
// пачка событий дала один проход, и таймером раз в TICK_MS (вопросы базы знаний и сбои без событий).
// Доступ: людям со своим входом маршрутов нет (нет в auth/permissions.ts — запрет по умолчанию);
// телефону GET открыт по общим правилам token.ts, PUT и POST закрыты (нет в PHONE_WRITE_ALLOW).

export const DEBOUNCE_MS = 2000;
export const TICK_MS = 60_000;
export const ACTIONS_LIMIT_DEFAULT = 50;
export const ACTIONS_LIMIT_MAX = 500;

/** События, после которых в «Ждёт меня» могли появиться или измениться пункты. */
const TRIGGERS = new Set<ServerEvent["type"]>(["task.changed", "task.event", "plan.changed", "kb.changed", "run.finished", "runner.state"]);

export interface AutopilotApiOptions {
  /** Задержка прохода после события шины; null — шина не запускает проход. */
  debounceMs?: number | null;
  /** Период прохода по таймеру; null — без таймера (тесты). */
  tickMs?: number | null;
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { pool } = ctx;
  registerAutopilot(app, {
    db: ctx.db,
    board: ctx.board,
    bus: ctx.bus,
    mergeQueue: ctx.mergeQueue,
    swarm: ctx.swarm,
    listRunners: (pid) => pool.list(pid),
    waitTaskFree: (pid, taskId) => pool.waitTaskFree(pid, taskId),
    engines: ctx.engines,
    plansDir: ctx.plansDir,
    logsDir: ctx.logsDir,
  });
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function publicAction(a: StoredAutopilotAction): AutopilotAction {
  const { undo: _undo, ...rest } = a;
  return AutopilotActionSchema.parse(rest);
}

function intParam(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) throw new BoardError("bad_request", `Неверные поля — ${name}: нужно целое число`);
  return n;
}

export function registerAutopilot(app: FastifyInstance, deps: AutopilotDeps, opts: AutopilotApiOptions = {}) {
  const { db, bus } = deps;
  const autopilot = createAutopilot(deps);
  const debounceMs = opts.debounceMs === undefined ? DEBOUNCE_MS : opts.debounceMs;
  const tickMs = opts.tickMs === undefined ? TICK_MS : opts.tickMs;

  let closed = false;
  let pending: ReturnType<typeof setTimeout> | null = null;

  function run(): void {
    if (closed) return;
    autopilot.tick().catch((e: unknown) => {
      console.error(`автопилот: проход не удался — ${message(e)}`);
    });
  }

  /** Проход через debounceMs после последнего события; новые события в окне не добавляют проходов. */
  function schedule(): void {
    if (closed || debounceMs === null || pending) return;
    pending = setTimeout(() => {
      pending = null;
      run();
    }, debounceMs);
    pending.unref();
  }

  const off = debounceMs === null ? () => {} : bus.on((e) => {
    if (TRIGGERS.has(e.type)) schedule();
  });
  const timer = tickMs === null ? null : setInterval(run, tickMs);
  timer?.unref();

  app.addHook("onClose", async () => {
    closed = true;
    off();
    if (pending) clearTimeout(pending);
    pending = null;
    if (timer) clearInterval(timer);
    autopilot.dispose();
    await autopilot.idle();
  });

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  type P = { Params: { pid: string } };

  app.get<P>("/api/projects/:pid/autopilot", async (req) => AutopilotSettingsSchema.parse(getAutopilot(db, projectId(req.params.pid))));

  app.put<P>("/api/projects/:pid/autopilot", async (req) => {
    const pid = projectId(req.params.pid);
    const patch = parseBody(UpdateAutopilotSettingsSchema, req.body);
    const saved = setAutopilot(db, pid, patch);
    setAuditMeta(req, { target: "autopilot:settings", details: { project_id: pid, ...saved } });
    // включили — не ждать события или таймера
    if (patch.enabled === true) schedule();
    return saved;
  });

  app.get<{ Querystring: { project?: string; limit?: string } }>("/api/autopilot/actions", async (req) => {
    const pidRaw = req.query.project;
    const limit = intParam(req.query.limit, "limit") ?? ACTIONS_LIMIT_DEFAULT;
    if (limit < 1 || limit > ACTIONS_LIMIT_MAX) {
      throw new BoardError("bad_request", `Неверные поля — limit: от 1 до ${ACTIONS_LIMIT_MAX}`);
    }
    if (pidRaw !== undefined && pidRaw !== "") return listActions(db, projectId(pidRaw), limit).map(publicAction);
    // все проекты владельца, кроме архивных: по limit с каждого, общий порядок — новые сначала
    const all = listProjects(db)
      .filter((p) => !p.archived)
      .flatMap((p) => listActions(db, p.id, limit));
    all.sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : b.id - a.id));
    return all.slice(0, limit).map(publicAction);
  });

  app.post<{ Params: { id: string } }>("/api/autopilot/actions/:id/undo", async (req) => {
    const raw = req.params.id;
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const a = Number.isSafeInteger(id) ? getAction(db, id) : undefined;
    if (!a) throw new BoardError("not_found", `Решение автопилота ${raw} не найдено`);
    const done = await autopilot.undo(a.id, "owner");
    setAuditMeta(req, { target: `autopilot:action:${a.id}`, details: { project_id: a.project_id, action: a.action, task_id: a.task_id } });
    return done;
  });

  return autopilot;
}
