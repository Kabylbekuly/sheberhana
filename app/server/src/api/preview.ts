import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { PreviewSchema, PreviewStopResultSchema } from "@sheberhana/shared";
import type { Preview } from "@sheberhana/shared";
import type { ApiContext } from "./context.ts";
import type { EventBus } from "../core/bus.ts";
import { BoardError } from "../core/errors.ts";
import { getProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import { branchExists, ensureTaskWorktree, taskWorktree } from "../git/worktree.ts";
import { createPreviewManager } from "../runner/preview.ts";
import type { PreviewInfo, PreviewManager } from "../runner/preview.ts";

// Предпросмотр задачи: POST запускает dev-сервер проекта в рабочей копии задачи, GET — состояние и хвост вывода
// (сайт опрашивает, пока вкладка открыта — это и есть отметка «смотрят»), DELETE — погасить.
// Гаснет сам: по простою, при архивации или слиянии задачи, при остановке сервиса.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  const previews = createPreviewManager();
  const off = registerPreview(app, { db: ctx.db, bus: ctx.bus, previews });
  app.addHook("onClose", async () => {
    off();
    await previews.stopAll();
  });
}

const keyOf = (pid: number, id: string): string => `${pid}/${id}`;

function view(p: PreviewInfo): Preview {
  const { key: _key, pid: _pid, ...rest } = p;
  return PreviewSchema.parse(rest);
}

export function registerPreview(
  app: FastifyInstance,
  opts: { db: DatabaseSync; bus?: EventBus; previews: PreviewManager },
): () => void {
  const { db, bus, previews } = opts;
  type PT = { Params: { pid: string; id: string } };
  const base = "/api/projects/:pid/tasks/:id/preview";

  // POST одной задачи — по одному: два параллельных не создают копию дважды
  const locks = new Map<string, Promise<unknown>>();
  const perTask = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  };

  const projectOf = (raw: string) => {
    const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
    if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
    return p;
  };
  const taskOf = (pid: number, id: string) => {
    const t = getTask(db, pid, id);
    if (!t) throw new BoardError("not_found", `${id} не найдена`);
    return t;
  };

  app.post<PT>(base, async (req) => {
    const p = projectOf(req.params.pid);
    const t = taskOf(p.id, req.params.id);
    if (!p.preview) throw new BoardError("bad_request", "У проекта не настроен предпросмотр (поле preview)");
    if (t.status === "old") throw new BoardError("conflict", `${t.id} в архиве`);
    // слитой задаче предпросмотр не нужен: шина гасит его при слиянии, а здесь не даём запустить заново
    if (t.merged) throw new BoardError("conflict", `${t.id} уже слита`);
    const key = keyOf(p.id, t.id);
    const preview = p.preview;
    const info = await perTask(key, async () => {
      let cwd = taskWorktree(p.path, t.id);
      if (!fs.existsSync(cwd)) {
        if (!(await branchExists(p.path, "task/" + t.id))) {
          throw new BoardError("conflict", `У ${t.id} нет ни рабочей копии, ни ветки task/${t.id}`);
        }
        // копия как для исполнителя, но без догонки основной ветки: смотрим ветку такой, какая она есть
        const r = await ensureTaskWorktree(p.path, t.id, { setup: p.setup, clone_paths: p.clone_paths ?? [] });
        if (r.setupError) {
          // недонастроенную копию убираем (ветка остаётся), иначе следующий POST увидит каталог и пропустит setup
          const rm = await git(p.path, ["worktree", "remove", "--force", r.path]);
          let rmErr = rm.stderr.trim() || "код " + rm.code;
          if (rm.code !== 0 || fs.existsSync(r.path)) {
            // git не убрал — удаляем каталог сами и чистим запись о копии; rmSync может упасть (EACCES/EPERM)
            try {
              fs.rmSync(r.path, { recursive: true, force: true });
            } catch (err) {
              rmErr = (err as Error).message;
            }
            await git(p.path, ["worktree", "prune"]);
          }
          const left = fs.existsSync(r.path)
            ? `; недонастроенную копию ${r.path} убрать не удалось (${rmErr}) — удалите её вручную`
            : "";
          throw new BoardError("conflict", `Настройка рабочей копии не прошла: ${r.setupError}${left}`);
        }
        cwd = r.path;
      }
      // пока ждали очередь и настраивали копию, задачу могли архивировать или слить — гашение по task.changed
      // тогда уже прошло и ничего не нашло, поэтому сервер не запускаем
      const now = getTask(db, p.id, t.id);
      if (!now || now.status === "old") throw new BoardError("conflict", `${t.id} в архиве`);
      if (now.merged) throw new BoardError("conflict", `${t.id} слита, пока готовился предпросмотр`);
      return previews.start({ key, taskId: t.id, cwd, command: preview.command, urlPath: preview.url_path });
    });
    return view(info);
  });

  app.get<PT>(base, async (req) => {
    const p = projectOf(req.params.pid);
    const info = previews.get(keyOf(p.id, req.params.id));
    if (!info) throw new BoardError("not_found", `Предпросмотр ${req.params.id} не запущен`);
    return view(info);
  });

  app.delete<PT>(base, async (req) => {
    const p = projectOf(req.params.pid);
    // под тем же замком, что POST: иначе остановка во время настройки копии ничего не найдёт,
    // а сервер запустится сразу после неё
    const key = keyOf(p.id, req.params.id);
    const stopped = await perTask(key, () => previews.stop(key));
    return PreviewStopResultSchema.parse({ stopped });
  });

  // архивация (old) или слияние (merged) задачи — предпросмотр больше не нужен
  const off = bus?.on((e) => {
    if (e.type !== "task.changed") return;
    if (e.task.status === "old" || e.task.merged) void previews.stop(keyOf(e.project_id, e.task.id));
  });
  return () => off?.();
}
