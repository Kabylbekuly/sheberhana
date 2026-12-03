import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { RunFeedItemSchema, RunFeedSchema } from "@sheberhana/shared";
import type { RunFeed, RunFeedItem } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getRun } from "../db/runs.ts";
import { readRunFeed } from "../runner/run-feed.ts";
import { runLogPath } from "../runner/worker.ts";

// Лента запуска: лог запуска разобранными шагами (runner/run-feed.ts).
// GET открыт телефону намеренно: те же данные, что уже открытый `/runs/:id/log`.

export interface RunFeedDeps {
  db: DatabaseSync;
  /** Папка логов запусков; нет — лента любого запуска пуста. */
  logsDir?: string;
  /** Чтение ленты из файла; по умолчанию `readRunFeed` (подмена — для тестов). */
  readFeed?: typeof readRunFeed;
}

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const { db, logsDir } = ctx;
  registerRunFeed(app, { db, ...(logsDir ? { logsDir } : {}) });
}

function numId(raw: unknown): number {
  return typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
}

export function registerRunFeed(app: FastifyInstance, deps: RunFeedDeps): void {
  const { db } = deps;
  const readFeed = deps.readFeed ?? readRunFeed;
  app.get<{ Params: { pid: string; id: string } }>("/api/projects/:pid/runs/:id/feed", async (req) => {
    const projectId = numId(req.params.pid);
    if (!Number.isSafeInteger(projectId) || !getProject(db, projectId)) {
      throw new BoardError("not_found", `Проект ${req.params.pid} не найден`);
    }
    const runId = numId(req.params.id);
    const run = Number.isSafeInteger(runId) ? getRun(db, runId) : undefined;
    if (!run || run.project_id !== projectId) throw new BoardError("not_found", `Запуск ${req.params.id} не найден`);
    const feed: RunFeed = deps.logsDir
      ? await readFeed(runLogPath(deps.logsDir, run.id), run.id, run.started)
      : { run_id: run.id, items: [], truncated: false, bytes: 0 };
    // битый пункт не роняет всю ленту: пропускается с записью в лог сервиса
    const items: RunFeedItem[] = [];
    let skipped = 0;
    for (const item of feed.items) {
      const ok = RunFeedItemSchema.safeParse(item);
      if (ok.success) items.push(ok.data);
      else {
        skipped += 1;
        req.log.warn({ runId: run.id, at: item.at, kind: item.kind, issues: ok.error.issues }, "лента запуска: пункт не прошёл схему, пропущен");
      }
    }
    return RunFeedSchema.parse({ ...feed, items, truncated: feed.truncated || skipped > 0 });
  });
}
