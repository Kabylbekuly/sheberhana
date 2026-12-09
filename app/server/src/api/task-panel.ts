import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { MergeResultSchema, TaskCiSchema, TaskFileViewSchema, TaskPanelSchema, TaskTreeSchema } from "@sheberhana/shared";
import type { MergeResult, Project, Task, TaskCi } from "@sheberhana/shared";
import { setAuditMeta } from "../core/audit.ts";
import type { Board } from "../core/board.ts";
import { BoardError } from "../core/errors.ts";
import { getLive } from "../core/live-registry.ts";
import { isMerged } from "../core/rules.ts";
import { ciState, panelBlockers, panelChecks } from "../core/task-panel.ts";
import { listLensRounds } from "../db/lens-rounds.ts";
import { getProject } from "../db/projects.ts";
import { getTask, listEvents } from "../db/tasks.ts";
import { git } from "../git/exec.ts";
import { createGithub, type Github } from "../git/github.ts";
import { readTaskFile, taskFilesSource, taskTree } from "../git/task-files.ts";
import { branchExists } from "../git/worktree.ts";
import type { MergeQueue } from "../runner/merge-queue.ts";
import { createPrProcessor, openTaskPr } from "../runner/pr-loop.ts";
import type { ApiContext } from "./context.ts";

// Правая панель задачи (как у Orca): что мешает кнопкам решения, проверки, CI по PR, дерево рабочей копии и
// просмотр файла, «Создать PR». Слияние, возврат и пауза — прежние маршруты (merge, return, hold).
// Чтение файлов — только внутри рабочей копии задачи (git/task-files.ts); абсолютных путей машины ответы не несут,
// поэтому телефону (GET открыт по token.ts) они отдаются как есть.

/** Подключение из папки api/ (app.ts). */
export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerTaskPanel(app, { db: ctx.db, board: ctx.board, mergeQueue: ctx.mergeQueue });
}

/** remote origin на GitHub (https или ssh). */
export async function hasGithub(repo: string): Promise<boolean> {
  const r = await git(repo, ["remote", "get-url", "origin"]);
  return r.code === 0 && /(^|[@/.])github\.com[:/]/i.test(r.stdout.trim());
}

/** Конфликтует ли ветка задачи с основной: git merge-tree без записи в рабочую копию; не вышло — null. */
export async function branchConflicts(repo: string, main: string, id: string): Promise<boolean | null> {
  const r = await git(repo, ["merge-tree", "--write-tree", "--no-messages", `refs/heads/${main}`, `refs/heads/task/${id}`], {
    timeoutMs: 20_000,
  });
  if (r.code === 0) return false;
  if (r.code === 1 && r.stdout.trim() !== "") return true;
  return null;
}

export function registerTaskPanel(
  app: FastifyInstance,
  opts: {
    db: DatabaseSync;
    board: Board;
    mergeQueue: Pick<MergeQueue, "exclusive">;
    github?: Github;
    /** «Создать PR» (в тестах — подмена); по умолчанию код PR из pr-loop.ts без слияния. */
    openPr?: (project: Project, id: string) => Promise<MergeResult>;
  },
): void {
  const { db, mergeQueue } = opts;
  const gh = opts.github ?? createGithub();
  const processPr = createPrProcessor({ db, board: opts.board, github: gh });
  const openPr = opts.openPr ?? ((project: Project, id: string) => openTaskPr(processPr, db, project, id));
  const base = "/api/projects/:pid/tasks/:id";
  type PT = { Params: { pid: string; id: string } };
  type PTQ = PT & { Querystring: { path?: string; dir?: string } };

  const target = (rawPid: string, id: string): { project: Project; task: Task } => {
    const pid = /^\d+$/.test(rawPid) ? Number(rawPid) : NaN;
    const project = Number.isSafeInteger(pid) ? getProject(db, pid) : undefined;
    if (!project) throw new BoardError("not_found", `Проект ${rawPid} не найден`);
    const task = getTask(db, project.id, id);
    if (!task) throw new BoardError("not_found", `${id} не найдена`);
    return { project, task };
  };

  app.get<PT>(`${base}/panel`, async (req) => {
    const { project, task } = target(req.params.pid, req.params.id);
    const repo = project.path;
    const [github, branch] = await Promise.all([hasGithub(repo), branchExists(repo, `task/${task.id}`)]);
    const conflict = branch && !isMerged(task) ? await branchConflicts(repo, project.main_branch, task.id) : null;
    const live = getLive(db, project.id, task.id)?.view().live === true;
    const facts = { github, mergeMode: project.merge_mode ?? "local", mainBranch: project.main_branch, branch, live, conflict };
    return TaskPanelSchema.parse({
      github,
      merge_mode: facts.mergeMode,
      branch,
      worktree: (await taskFilesSource(repo, task.id)).kind === "worktree",
      live,
      conflict,
      blockers: panelBlockers(task, facts),
      checks: panelChecks(task, listEvents(db, project.id, task.id), listLensRounds(db, project.id, task.id)),
    });
  });

  // CI по PR задачи: gh pr view; PR нет — пустой ответ; gh недоступен — причина в error, не 500.
  app.get<PT>(`${base}/ci`, async (req) => {
    const { project, task } = target(req.params.pid, req.params.id);
    if (!task.pr_number) return TaskCiSchema.parse({ pr: null, checks: [] });
    const fallback: TaskCi = {
      pr: { number: task.pr_number, url: task.pr_url ?? "", state: "", mergeable: "" },
      checks: [],
    };
    try {
      const v = await gh.view(project.path, task.pr_number);
      return TaskCiSchema.parse({
        pr: { number: v.number, url: v.url, state: v.state, mergeable: v.mergeable },
        checks: (v.statusCheckRollup ?? []).map((c) => {
          const url = c.detailsUrl || c.targetUrl;
          return { name: c.name || c.context || "проверка", state: ciState(c), ...(url ? { url } : {}) };
        }),
      });
    } catch (e) {
      return TaskCiSchema.parse({ ...fallback, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
    }
  });

  app.get<PTQ>(`${base}/tree`, async (req) => {
    const { project, task } = target(req.params.pid, req.params.id);
    return TaskTreeSchema.parse(await taskTree(await taskFilesSource(project.path, task.id), req.query.dir));
  });

  app.get<PTQ>(`${base}/tree/file`, async (req) => {
    const { project, task } = target(req.params.pid, req.params.id);
    return TaskFileViewSchema.parse(await readTaskFile(await taskFilesSource(project.path, task.id), req.query.path));
  });

  // «Создать PR»: через очередь слияния проекта и код PR (pr-loop.ts), только отправка ветки и открытие PR.
  app.post<PT>(`${base}/pr`, async (req) => {
    const { project, task } = target(req.params.pid, req.params.id);
    if (!(await hasGithub(project.path))) throw new BoardError("conflict", "у проекта нет GitHub (remote origin): PR открыть негде");
    // под замком очереди слияния проекта: не пересекается со слиянием и опросом PR
    const r = await mergeQueue.exclusive(project.id, () => openPr(project, task.id));
    setAuditMeta(req, { target: task.id, details: { pr: r.result } });
    return MergeResultSchema.parse(r);
  });
}
