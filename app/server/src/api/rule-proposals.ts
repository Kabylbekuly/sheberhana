import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
  ApplyRuleProposalSchema,
  ProjectRoutingViewSchema,
  RuleProposalSchema,
  connectionAllowed,
  engineProvider,
} from "@sheberhana/shared";
import type { ProjectRoutingView, RuleProposal } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { BoardError } from "../core/errors.ts";
import { getModelByKey } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import { effectiveRouting, getProjectRouting, getRouting, setProjectRouting } from "../db/routing.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { buildModelAreaReport } from "../routing/exam-report.ts";
import { proposeRules } from "../routing/rule-proposals.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRuleProposals(app, { db: ctx.db, engines: ctx.engines });
}

// Доступ с телефона: GET .../rule-proposals открыт намеренно (счётчики по областям и моделям, без данных машины);
// POST .../apply меняет настройки проекта — читающему с телефона не нужен, в PHONE_READ_DENY как запись не входит.
export function registerRuleProposals(
  app: FastifyInstance,
  deps: { db: DatabaseSync; engines: Record<string, EngineAdapter> },
): void {
  const { db, engines } = deps;

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  function proposals(id: number): RuleProposal[] {
    const eff = effectiveRouting(getRouting(db), getProjectRouting(db, id));
    const current: Record<string, { engine: string; model: string }> = {};
    for (const [area, e] of Object.entries(eff.by_area ?? {})) current[area] = e.rule;
    return proposeRules(buildModelAreaReport(db, id), current);
  }

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/rule-proposals", async (req) =>
    proposals(projectId(req.params.pid)).map((p) => RuleProposalSchema.parse(p)),
  );

  app.post<{ Params: { pid: string } }>("/api/projects/:pid/rule-proposals/apply", async (req): Promise<ProjectRoutingView> => {
    const id = projectId(req.params.pid);
    const body = parseBody(ApplyRuleProposalSchema, req.body);
    const area = body.area.toUpperCase();
    const found = proposals(id).find((p) => p.area.toUpperCase() === area && p.engine === body.engine && p.model === body.model);
    if (!found) throw new BoardError("conflict", `Предложение для области ${area} устарело или не существует`);

    if (!Object.hasOwn(engines, body.engine)) throw new BoardError("bad_request", `Движка ${body.engine} нет в сервисе`);
    const model = getModelByKey(db, engineProvider(body.engine), body.model);
    if (!model) throw new BoardError("bad_request", `Модели ${body.model} для движка ${body.engine} нет в каталоге`);
    const deny = connectionAllowed(model.connection, body.engine, body.model);
    if (deny) throw new BoardError("bad_request", deny);

    const own = getProjectRouting(db, id);
    setProjectRouting(db, id, { ...own, by_area: { ...(own.by_area ?? {}), [area]: { engine: body.engine, model: body.model } } });
    setAuditMeta(req, {
      target: `project:${id}`,
      details: { area, engine: body.engine, model: body.model, previous: found.current },
    });
    return ProjectRoutingViewSchema.parse({
      project_id: id,
      override: getProjectRouting(db, id),
      effective: effectiveRouting(getRouting(db), getProjectRouting(db, id)),
    });
  });
}
