import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { DocResultSchema, isDocArea } from "@sheberhana/shared";
import type { DocResult } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import { isMerged } from "../core/rules.ts";
import { getProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import type { ApiContext } from "./context.ts";

// Результат документной задачи (TEXT, MARKETING): Markdown-файл из scope, прочитанный из ветки задачи
// (после слияния — из основной ветки) через git show. Читается только .md-путь из scope без «..».
// Текста в ответе нет ничего машинного, поэтому GET открыт телефону как остальные чтения задачи.

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerTaskDocument(app, { db: ctx.db });
}

/** Безопасный относительный путь .md внутри репозитория: без «..», абсолютных и обратных слэшей. */
export function safeDocPath(raw: string): string | null {
  const p = raw.trim().replace(/^\.\//, "");
  if (p === "" || p.startsWith("/") || p.includes("\\") || p.includes("\0") || p.includes(":")) return null;
  if (p.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return null;
  return /\.md$/i.test(p) ? p : null;
}

export function registerTaskDocument(app: FastifyInstance, opts: { db: DatabaseSync }): void {
  const { db } = opts;
  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/tasks/:id/document", async (req): Promise<DocResult> => {
    const pid = /^\d+$/.test(req.params.pid) ? Number(req.params.pid) : NaN;
    const project = Number.isSafeInteger(pid) ? getProject(db, pid) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${req.params.pid} не найден`);
    const task = getTask(db, project.id, req.params.id);
    if (!task) throw new BoardError("not_found", `${req.params.id} не найдена`);
    if (!isDocArea(task.area)) throw new BoardError("bad_request", "не документная задача");

    const paths = task.scope.map(safeDocPath).filter((p): p is string => p !== null);
    if (paths.length === 0) throw new BoardError("bad_request", "в scope нет безопасного пути документа .md");

    const refs = isMerged(task) ? [project.main_branch] : [task.branch || `task/${task.id}`, project.main_branch];
    const ready = task.status === "review" || task.status === "done";
    let found: { path: string; markdown: string } | undefined;
    for (const p of paths) {
      for (const ref of refs) {
        const r = await git(project.path, ["show", `refs/heads/${ref}:${p}`], { timeoutMs: 15_000 });
        if (r.code === 0) {
          found = { path: p, markdown: r.stdout };
          break;
        }
      }
      if (found) break;
    }
    return DocResultSchema.parse({
      task_id: task.id,
      path: found?.path ?? paths[0]!,
      markdown: found?.markdown ?? "",
      area: task.area,
      ready,
    });
  });
}
