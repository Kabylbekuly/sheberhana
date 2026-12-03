import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { AutomationSchema, CreateAutomationSchema, UpdateAutomationSchema, automationPairError } from "@sheberhana/shared";
import type { Automation } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { nowSecond } from "../core/time.ts";
import { clearAutomationFires, deleteAutomation, getAutomation, insertAutomation, listAutomations, updateAutomation } from "../db/automations.ts";
import type { AutomationPatch } from "../db/automations.ts";
import { getProject } from "../db/projects.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerAutomations(app, { db: ctx.db });
}

type P = { Params: { pid: string } };
type PI = { Params: { pid: string; id: string } };

/** CRUD правил «когда → то» проекта: /api/projects/:pid/automations. */
export function registerAutomations(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  function rule(pid: number, raw: string): Automation {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const a = Number.isSafeInteger(id) ? getAutomation(db, id) : undefined;
    if (!a || a.project_id !== pid) throw new BoardError("not_found", `Автоматизация ${raw} не найдена`);
    return a;
  }

  app.get<P>("/api/projects/:pid/automations", async (req) =>
    listAutomations(db, { projectId: projectId(req.params.pid) }).map((a) => AutomationSchema.parse(a)),
  );

  app.get<PI>("/api/projects/:pid/automations/:id", async (req) => rule(projectId(req.params.pid), req.params.id));

  app.post<P>("/api/projects/:pid/automations", async (req, reply) => {
    const pid = projectId(req.params.pid);
    const data = parseBody(CreateAutomationSchema, req.body);
    const created = insertAutomation(db, {
      project_id: pid,
      when: data.when,
      then: data.then,
      ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
      time: nowSecond(),
    });
    reply.code(201);
    return created;
  });

  app.patch<PI>("/api/projects/:pid/automations/:id", async (req) => {
    const pid = projectId(req.params.pid);
    const current = rule(pid, req.params.id);
    const data = parseBody(UpdateAutomationSchema, req.body);
    const when = data.when ?? current.when;
    const then = data.then ?? current.then;
    const err = automationPairError(when.kind, then.kind);
    if (err) throw new BoardError("bad_request", `Неверные поля — then: ${err}`);
    const patch: AutomationPatch = { updated: nowSecond() };
    if (data.when) patch.when = data.when;
    if (data.then) patch.then = data.then;
    // другое расписание или повторное включение — пропущенное до этого момента не считается
    if (data.when) patch.checked = null;
    if (data.enabled !== undefined) {
      patch.enabled = data.enabled;
      if (data.enabled && !current.enabled) {
        patch.disabled_reason = "";
        patch.checked = null;
      }
    }
    // включили снова — счёт за час с нуля, иначе первое же срабатывание опять выключит правило
    if (data.enabled && !current.enabled) clearAutomationFires(db, current.id);
    return updateAutomation(db, current.id, patch)!;
  });

  app.delete<PI>("/api/projects/:pid/automations/:id", async (req, reply) => {
    const pid = projectId(req.params.pid);
    const raw = req.params.id;
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    // Удаление должно работать и для повреждённого JSON, без разбора правила.
    if (!Number.isSafeInteger(id) || !deleteAutomation(db, id, pid)) {
      throw new BoardError("not_found", `Автоматизация ${raw} не найдена`);
    }
    reply.code(204);
  });
}
