// Пробный проект первого запуска (projects/demo.ts): кнопка «Попробовать на демо-проекте» на пустой главной.
import type { FastifyInstance } from "fastify";
import { DemoProjectRequestSchema, DemoProjectResultSchema } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import { openDemoProject, type DemoDeps } from "../projects/demo.ts";
import type { ApiContext } from "./context.ts";
import { parseBody } from "./errors.ts";

/** Подключение из папки api/ (app.ts). SHEBERHANA_DEMO_DIR — другая папка демо-проекта (по умолчанию ~/sheberhana-demo). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const base = process.env.SHEBERHANA_DEMO_DIR;
  registerDemoProject(app, { db: ctx.db, board: ctx.board, autoStart: ctx.autoStart, engines: ctx.engines, ...(base ? { base } : {}) });
}

export function registerDemoProject(app: FastifyInstance, deps: DemoDeps): void {
  app.post("/api/projects/demo", async (req, reply) => {
    const { lang } = parseBody(DemoProjectRequestSchema, req.body ?? {});
    const r = await openDemoProject(deps, lang);
    setAuditMeta(req, {
      project_id: r.project.id,
      target: `project:${r.project.id}`,
      details: { name: r.project.name, created: r.created, ...(r.runner ? { runner: r.runner } : {}) },
    });
    reply.code(r.created ? 201 : 200);
    return DemoProjectResultSchema.parse(r);
  });
}
