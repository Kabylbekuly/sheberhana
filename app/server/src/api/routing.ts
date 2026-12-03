import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  COMPLEXITY_ORDER,
  ComplexityEstimateRequestSchema,
  ComplexityEstimateSchema,
  ComplexityUsageSchema,
  ProjectRoutingSchema,
  ProjectRoutingViewSchema,
  RoutingSettingsSchema,
  connectionAllowed,
  engineProvider,
} from "@sheberhana/shared";
import type { ByArea, ProjectRoutingView, RoutingRule, RoutingRules } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { getModelByKey } from "../db/agents.ts";
import { getProject } from "../db/projects.ts";
import { effectiveRouting, getProjectRouting, getRouting, setProjectRouting, setRouting } from "../db/routing.ts";
import type { EngineAdapter } from "../engines/types.ts";
import { estimateComplexity } from "../routing/estimate.ts";
import type { JevEstimator } from "../routing/jev.ts";
import { complexityUsage } from "../routing/report.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerRouting(app, { db: ctx.db, engines: ctx.engines, jev: ctx.jev });
}

export function registerRouting(
  app: FastifyInstance,
  opts: { db: DatabaseSync; engines: Record<string, EngineAdapter>; jev?: JevEstimator | undefined },
): void {
  const { db, engines, jev } = opts;

  function projectId(raw: string): number {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(id) || !getProject(db, id)) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return id;
  }

  // каждое непустое правило: движок есть в сервисе, модель — в каталоге и подходит к движку по способу подключения
  function checkRules(rules: RoutingRules, byArea?: ByArea): void {
    const all: RoutingRule[] = [];
    for (const level of COMPLEXITY_ORDER) {
      const rule = rules[level];
      if (rule) all.push(rule);
    }
    all.push(...Object.values(byArea ?? {}));
    for (const rule of all) {
      if (!Object.hasOwn(engines, rule.engine)) throw new BoardError("bad_request", `Движка ${rule.engine} нет в сервисе`);
      const model = getModelByKey(db, engineProvider(rule.engine), rule.model);
      if (!model) {
        throw new BoardError("bad_request", `Модели ${rule.model} для движка ${rule.engine} нет в каталоге`);
      }
      const deny = connectionAllowed(model.connection, rule.engine, rule.model);
      if (deny) throw new BoardError("bad_request", deny);
    }
  }

  function view(id: number): ProjectRoutingView {
    const override = getProjectRouting(db, id);
    return ProjectRoutingViewSchema.parse({
      project_id: id,
      override,
      effective: effectiveRouting(getRouting(db), override),
    });
  }

  app.get("/api/routing", async () => RoutingSettingsSchema.parse(getRouting(db)));

  app.put("/api/routing", async (req) => {
    const data = parseBody(RoutingSettingsSchema, req.body);
    checkRules(data.rules, data.by_area);
    // без by_area в теле таблица областей остаётся прежней; пустая {} очищает
    const keep = data.by_area ?? getRouting(db).by_area;
    setRouting(db, keep ? { ...data, by_area: keep } : data);
    return RoutingSettingsSchema.parse(getRouting(db));
  });

  app.get<{ Params: { pid: string } }>("/api/projects/:pid/routing", async (req) => view(projectId(req.params.pid)));

  app.put<{ Params: { pid: string } }>("/api/projects/:pid/routing", async (req) => {
    const id = projectId(req.params.pid);
    const data = parseBody(ProjectRoutingSchema, req.body);
    checkRules(data.rules, data.by_area);
    const keep = data.by_area ?? getProjectRouting(db, id).by_area;
    setProjectRouting(db, id, keep ? { ...data, by_area: keep } : data);
    return view(id);
  });

  app.post("/api/routing/estimate", async (req) => {
    const data = parseBody(ComplexityEstimateRequestSchema, req.body);
    // сначала Jev, если есть ключ и он уверен; иначе — формула по признакам
    const est = (jev ? await jev(data) : null) ?? estimateComplexity(data);
    return ComplexityEstimateSchema.parse(est);
  });

  app.get<{ Querystring: { project?: string } }>("/api/usage/complexity", async (req) => {
    const raw = req.query.project;
    const id = raw === undefined ? undefined : projectId(raw);
    return ComplexityUsageSchema.parse(complexityUsage(db, id));
  });
}
