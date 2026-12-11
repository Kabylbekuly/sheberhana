import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import type { ApiContext } from "./context.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  AnswerTaskSchema,
  ApproveSchema,
  ArchiveResultSchema,
  ArchiveSchema,
  CheckResultSchema,
  CreateTaskSchema,
  DiscoverTaskResultSchema,
  DiscoverTaskSchema,
  DoneSchema,
  ExpandScopeResultSchema,
  ExpandScopeSchema,
  HoldSchema,
  NextSchema,
  NoteSchema,
  RejectSchema,
  ReleaseSchema,
  ReturnTaskSchema,
  ReviewTakeSchema,
  StartTaskResultSchema,
  StartTaskSchema,
  TakeSchema,
  TaskDetailSchema,
  TaskDiffSchema,
  TaskIdSchema,
  TaskSchema,
  TaskStatusSchema,
  UpdateTaskSchema,
} from "@sheberhana/shared";
import type { Project } from "@sheberhana/shared";
import { actorFromWho, setAuditMeta } from "../core/audit.ts";
import type { Board } from "../core/board.ts";
import { getLive } from "../core/live-registry.ts";
import { BoardError } from "../core/errors.ts";
import { renderTaskFile } from "../core/taskfile.ts";
import type { TaskRelations } from "../core/taskfile.ts";
import { getProject } from "../db/projects.ts";
import { getPlan } from "../db/plans.ts";
import { getTask, getTaskDetail, getTaskFindings, listAllTasks, listTasks } from "../db/tasks.ts";
import { taskDiff } from "../git/diff.ts";
import { recordReviewerStars } from "../ratings/stars.ts";
import { git } from "../git/exec.ts";
import { branchExists, isClean, taskDir, taskWorktree } from "../git/worktree.ts";
import { runCheck } from "../runner/check.ts";
import { epicParentOf } from "../core/rules.ts";
import { getCheckSlots } from "../db/settings.ts";
import { rememberCheckedTree, treeOf } from "../runner/merge-queue.ts";
import type { AutoStart } from "../runner/autostart.ts";
import type { Pool } from "../runner/pool.ts";
import { stillWorking } from "../runner/task-abort.ts";
import { swarmStats } from "../runner/swarm.ts";
import { discoverTask, doneRules, expandTaskScope, hasBranchCommits, taskRunStep } from "../runner/session.ts";
import { parseBody } from "./errors.ts";

const ReadySchema = z.union([
  z.object({ ids: z.array(z.string()) }),
  z.object({ all: z.literal(true) }),
]);

function projectOf(db: DatabaseSync, raw: string): Project {
  const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const p = Number.isSafeInteger(id) ? getProject(db, id) : undefined;
  if (!p) throw new BoardError("not_found", `Проект ${raw} не найден`);
  return p;
}

function statusFilter(raw: unknown): ReturnType<typeof TaskStatusSchema.array>["_output"] | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") throw new BoardError("bad_request", "status: ожидается строка");
  const res = TaskStatusSchema.array().safeParse(raw.split(",").map((s) => s.trim()));
  if (!res.success) throw new BoardError("bad_request", `Неверный status: ${raw}`);
  return res.data;
}

function projectsFilter(raw: unknown): number[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  const bad = () => new BoardError("bad_request", "project: ожидаются номера через запятую");
  if (typeof raw !== "string") throw bad();
  const parts = raw.split(",").map((s) => s.trim());
  if (!parts.every((s) => /^\d+$/.test(s) && Number.isSafeInteger(Number(s)))) throw bad();
  return parts.map(Number);
}

// Убирает рабочую копию и ветку закрытой без выполнения задачи. true — копия с изменениями оставлена.
// Ветка удаляется через -D: работа по ней не нужна и вливаться не будет.
async function dropTaskWork(repo: string, id: string): Promise<boolean> {
  const wt = taskWorktree(repo, id);
  if (fs.existsSync(wt)) {
    const clean = await isClean(wt).catch(() => false);
    if (!clean) return true;
    const r = await git(repo, ["worktree", "remove", "--force", wt]);
    if (r.code !== 0 || fs.existsSync(wt)) return true;
  }
  const branch = "task/" + id;
  if (await branchExists(repo, branch)) await git(repo, ["branch", "-D", branch]);
  return false;
}

/** Подключение из папки api/ (app.ts). */
const SYNC_GIT_TIMEOUT_MS = 60_000;

/**
 * Подзадача эпика перед done: влить ветку эпика в ветку задачи (merge, не rebase) и прогнать check_fast на сведённом
 * дереве. Ветки эпика ещё нет — сводить не с чем, ok. Конфликт — merge --abort, дерево остаётся чистым.
 */
export async function syncEpicBranch(db: DatabaseSync, p: Project, dir: string, epicBranch: string): Promise<{ ok: boolean; output: string }> {
  const opts = { timeoutMs: SYNC_GIT_TIMEOUT_MS };
  const has = await git(dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${epicBranch}`], opts);
  if (has.code !== 0) return { ok: true, output: "" };
  const m = await git(dir, ["merge", "--no-edit", epicBranch], opts);
  if (m.code !== 0) {
    await git(dir, ["merge", "--abort"], opts);
    return { ok: false, output: `конфликт слияния с веткой ${epicBranch}:\n${m.stdout}${m.stderr}` };
  }
  const fast = (p.check_fast ?? "").trim().replaceAll("{main}", epicBranch);
  if (fast === "") return { ok: true, output: "" };
  const r = await runCheck(dir, fast, { kind: "fast", lines: 40, limit: () => getCheckSlots(db, "fast") });
  return { ok: r.ok, output: r.output };
}

export function register(app: FastifyInstance, ctx: ApiContext): void {
  registerTasks(app, { db: ctx.db, board: ctx.board, autoStart: ctx.autoStart, pool: ctx.pool });
}

export function registerTasks(
  app: FastifyInstance,
  opts: { db: DatabaseSync; board: Board; autoStart?: Pick<AutoStart, "startTask">; pool?: Pick<Pool, "waitTaskFree"> },
): void {
  const { db, board, autoStart, pool } = opts;

  app.get<{ Querystring: { status?: string; project?: string; archived?: string } }>("/api/tasks", async (req) => {
    const status = statusFilter(req.query.status);
    const projectIds = projectsFilter(req.query.project);
    const archived = req.query.archived === "1" || req.query.archived === "true";
    return listAllTasks(db, { status, projectIds, archived }).map((t) => ({ ...TaskSchema.parse(t), ...taskRunStep(db, t.project_id, t.id) }));
  });
  const base = "/api/projects/:pid";
  type P = { Params: { pid: string } };
  type PT = { Params: { pid: string; id: string } };
  type PTIf = PT & { Querystring: { if_status?: string } };
  /**
   * Необязательное условие ?if_status=<статус> у PATCH и hold: запись только если задача сейчас в этом статусе, иначе 409.
   * Проверка — синхронно перед синхронной записью board, в том же тике: статус не сменится между ними (ключ чата правит
   * свою задачу сам только пока она черновик — mcp/http.ts). Условие только сужает запрос, поэтому открыто всем.
   */
  const requireStatus = (pid: number, id: string, want: string | undefined): void => {
    if (want === undefined) return;
    const t = getTask(db, pid, id);
    if (!t) throw new BoardError("not_found", `Задача ${id} не найдена`);
    if (t.status !== want) throw new BoardError("conflict", `Задача ${id} в статусе ${t.status}, а не ${want}`);
  };

  app.get<P & { Querystring: { status?: string; parent?: string } }>(`${base}/tasks`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const status = statusFilter(req.query.status);
    const parent = req.query.parent;
    if (parent !== undefined && !TaskIdSchema.safeParse(parent).success) {
      throw new BoardError("bad_request", `Неверный parent: ${String(parent)}`);
    }
    return listTasks(db, p.id, { ...(status ? { status } : {}), ...(parent !== undefined ? { parent } : {}) }).map((t) =>
      ({ ...TaskSchema.parse(t), ...taskRunStep(db, p.id, t.id) }),
    );
  });

  app.post<P>(`${base}/tasks`, async (req, reply) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(CreateTaskSchema, req.body);
    const t = board.create(p.id, data);
    setAuditMeta(req, { target: t.id, details: { title: t.title, priority: t.priority, status: t.status } });
    reply.code(201);
    return TaskSchema.parse(t);
  });

  // статические пути (/tasks/ready) регистрируются до /tasks/:id — find-my-way и так отдаёт им приоритет
  app.post<P>(`${base}/tasks/ready`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ReadySchema, req.body);
    const ids = board.ready(p.id, "all" in data ? "all" : data.ids);
    return ids.map((id) => TaskSchema.parse(getTask(db, p.id, id)));
  });

  app.get<PT>(`${base}/tasks/:id`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const d = getTaskDetail(db, p.id, req.params.id);
    if (!d) throw new BoardError("not_found", `${req.params.id} не найдена`);
    const swarm = swarmStats(db, d);
    return { ...TaskDetailSchema.parse(swarm ? { ...d, swarm } : d), ...taskRunStep(db, p.id, d.id) };
  });

  app.patch<PTIf>(`${base}/tasks/:id`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(UpdateTaskSchema, req.body);
    requireStatus(p.id, req.params.id, req.query.if_status);
    const updated = board.update(p.id, req.params.id, data);
    setAuditMeta(req, { target: updated.id, details: { fields: Object.keys(data) } });
    return TaskSchema.parse(updated);
  });

  app.get<PT>(`${base}/tasks/:id/file`, async (req, reply) => {
    const p = projectOf(db, req.params.pid);
    const d = getTaskDetail(db, p.id, req.params.id);
    if (!d) throw new BoardError("not_found", `${req.params.id} не найдена`);
    const { body, events, ...task } = d;
    reply.header("content-type", "text/markdown; charset=utf-8");
    const rel: TaskRelations = {};
    const parent = task.parent_id ? getTask(db, p.id, task.parent_id) : undefined;
    if (parent) rel.parent = { id: parent.id, title: parent.title };
    if (task.children) {
      rel.children = listTasks(db, p.id, { parent: task.id }).map((c) => ({ id: c.id, title: c.title, status: c.status }));
    }
    return renderTaskFile(TaskSchema.parse(task), body, events, rel);
  });

  app.get<PT>(`${base}/tasks/:id/diff`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const t = getTask(db, p.id, req.params.id);
    if (!t) throw new BoardError("not_found", `${req.params.id} не найдена`);
    const diff = await taskDiff({ repo: p.path, mainBranch: p.main_branch, id: t.id, merged: t.merged || undefined });
    // находки линз — рядом с диффом: сайт показывает их у строк, как замечания
    const findings = getTaskFindings(db, p.id, t.id);
    return TaskDiffSchema.parse(findings ? { ...diff, findings } : diff);
  });

  // Запустить исполнителя, который возьмёт именно эту задачу; нельзя — 409 с причиной (пустой scope, зависимость,
  // пересечение scope, предел max_runners). Задача в ответе — как была до взятия: исполнитель возьмёт её позже.
  if (autoStart) {
    app.post<PT>(`${base}/tasks/:id/start`, async (req) => {
      const p = projectOf(db, req.params.pid);
      const data = parseBody(StartTaskSchema, req.body ?? {});
      let released = false;
      if (data.release) {
        const draft = getTask(db, p.id, req.params.id);
        if (draft?.status === "draft") {
          if (draft.plan_id != null && getPlan(db, draft.plan_id)?.status !== "approved") {
            throw new BoardError("conflict", `${draft.id} — черновик плана, который ещё не утверждён: выпустить его нельзя`);
          }
          board.ready(p.id, [draft.id]);
          released = true;
        }
      }
      let runner: string;
      try {
        runner = autoStart.startTask(p.id, req.params.id).runner;
      } catch (e) {
        // выпуск не откатываем: задачу возьмёт следующий свободный исполнитель
        if (released && e instanceof BoardError) {
          throw new BoardError(e.code, `${req.params.id} выпущена в очередь, но не запущена: ${e.message}`);
        }
        throw e;
      }
      const task = getTask(db, p.id, req.params.id);
      return StartTaskResultSchema.parse({ task: TaskSchema.parse(task), runner });
    });
  }

  app.post<PT>(`${base}/tasks/:id/take`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(TakeSchema, req.body);
    const t = board.take(p.id, req.params.id, data.agent, { force: data.force });
    setAuditMeta(req, {
      actor: actorFromWho(data.agent),
      target: t.id,
      details: { agent: data.agent, ...(data.force ? { force: true } : {}) },
    });
    return TaskSchema.parse(t);
  });

  app.post<P>(`${base}/next`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(NextSchema, req.body);
    const t = board.next(p.id, data.agent, data.area);
    if (!t) throw new BoardError("not_found", `свободных задач для ${data.agent} нет`);
    setAuditMeta(req, {
      actor: actorFromWho(data.agent),
      target: t.id,
      details: { agent: data.agent, ...(data.area ? { area: data.area } : {}) },
    });
    return TaskSchema.parse(t);
  });

  app.post<PT>(`${base}/tasks/:id/note`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(NoteSchema, req.body);
    board.note(p.id, req.params.id, data.who, data.text);
    return TaskSchema.parse(getTask(db, p.id, req.params.id));
  });

  app.post<PTIf>(`${base}/tasks/:id/hold`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(HoldSchema, req.body);
    requireStatus(p.id, req.params.id, req.query.if_status);
    const t = board.hold(p.id, req.params.id, data.reason, "owner");
    // пул уже прерывает исполнителя по событию hold_owner; ответ — когда он ушёл с задачи (не дольше 30 с)
    if (pool) await pool.waitTaskFree(p.id, t.id);
    return TaskSchema.parse(getTask(db, p.id, t.id) ?? t);
  });

  // Пока на задаче живой исполнитель (по пулу, а не по owner), снятие паузы ждёт его ухода (до 30 с), иначе 409:
  // иначе задачу возьмёт второй исполнитель в ту же рабочую копию.
  app.post<PT>(`${base}/tasks/:id/resume`, async (req) => {
    const p = projectOf(db, req.params.pid);
    // живая сессия ждёт ответа: исполнитель на задаче и должен остаться — снятие паузы уходит ему (core/board.ts)
    if (pool && getTask(db, p.id, req.params.id)?.status === "hold" && !getLive(db, p.id, req.params.id)?.waitingAnswer()) {
      const who = await pool.waitTaskFree(p.id, req.params.id);
      if (who) throw new BoardError("conflict", stillWorking(who));
    }
    return TaskSchema.parse(board.resume(p.id, req.params.id));
  });

  // Ответ владельца на вопрос паузы: вариант (с 1) и/или текст → заметка «владелец: …» и снятие с паузы.
  app.post<PT>(`${base}/tasks/:id/answer`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(AnswerTaskSchema, req.body ?? {});
    return TaskSchema.parse(board.answer(p.id, req.params.id, data));
  });

  // Закрыть без выполнения. Ветку task/<ID> и чистую рабочую копию убираем; с несохранёнными изменениями — оставляем.
  app.post<PT>(`${base}/tasks/:id/archive`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ArchiveSchema, req.body);
    const t = board.archive(p.id, req.params.id, data.reason, "owner");
    const left = await dropTaskWork(p.path, t.id);
    return ArchiveResultSchema.parse({ ...t, left_worktree: left });
  });

  app.post<PT>(`${base}/tasks/:id/release`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ReleaseSchema, req.body ?? {});
    return TaskSchema.parse(board.release(p.id, req.params.id, data.reason));
  });

  app.post<PT>(`${base}/tasks/:id/done`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(DoneSchema, req.body ?? {});
    const id = req.params.id;
    const task = getTask(db, p.id, id);
    const check = task?.check ?? "";
    const dir = () => taskDir(p.path, id);
    const epicParent = task ? epicParentOf(task, listTasks(db, p.id)) : undefined;
    const epicBranch = epicParent ? `task/${epicParent.id}` : "";
    const res = await board.done(p.id, id, {
      force: data.force,
      review: p.review,
      guards: {
        isClean: () => isClean(dir()),
        check: async () => {
          const r = await runCheck(dir(), check);
          // дерево, на котором проверка прошла: слияние того же дерева не гоняет тесты второй раз
          if (r.ok && !r.skipped) rememberCheckedTree(db, p.id, await treeOf(dir()));
          return r;
        },
        rules: () => doneRules(dir(), p.main_branch),
        committed: () => hasBranchCommits(dir(), p.main_branch),
        ...(epicBranch ? { syncEpic: () => syncEpicBranch(db, p, dir(), epicBranch) } : {}),
      },
    });
    return TaskSchema.parse(res.task);
  });

  app.post<PT>(`${base}/tasks/:id/check`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const task = getTask(db, p.id, req.params.id);
    if (!task) throw new BoardError("not_found", `${req.params.id} не найдена`);
    return CheckResultSchema.parse(await runCheck(taskDir(p.path, task.id), task.check));
  });

  app.post<P>(`${base}/review`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ReviewTakeSchema, req.body);
    const t = board.reviewTake(p.id, data.agent, { id: data.id, area: data.area });
    if (!t) throw new BoardError("not_found", `свободных задач для ${data.agent} нет`);
    setAuditMeta(req, { actor: actorFromWho(data.agent), target: t.id, details: { agent: data.agent } });
    return TaskSchema.parse(t);
  });

  app.post<PT>(`${base}/tasks/:id/approve`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ApproveSchema, req.body);
    const t = board.approve(p.id, req.params.id, data.agent, data.text);
    if (data.stars !== undefined) {
      recordReviewerStars(db, {
        project_id: p.id,
        task_id: t.id,
        agent: data.agent,
        stars: data.stars,
        ...(data.text !== undefined ? { text: data.text } : {}),
      });
    }
    setAuditMeta(req, {
      actor: actorFromWho(data.agent),
      target: t.id,
      details: { agent: data.agent, ...(data.stars !== undefined ? { stars: data.stars } : {}) },
    });
    return TaskSchema.parse(t);
  });

  app.post<PT>(`${base}/tasks/:id/reject`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(RejectSchema, req.body);
    const t = board.reject(p.id, req.params.id, data.agent, data.text);
    setAuditMeta(req, { actor: actorFromWho(data.agent), target: t.id, details: { agent: data.agent } });
    return TaskSchema.parse(t);
  });

  // «Вернуть с замечанием»: закрытая, но не влитая задача — обратно исполнителю (с OWNER_RETURN_MAX-го раза — на паузу).
  app.post<PT>(`${base}/tasks/:id/return`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ReturnTaskSchema, req.body);
    return TaskSchema.parse(board.returnByOwner(p.id, req.params.id, data));
  });

  // Расширить scope активной задачи свободным путём без паузы; при конфликте с work/review — 409 с причиной.
  app.post<PT>(`${base}/tasks/:id/expand-scope`, async (req) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(ExpandScopeSchema, req.body);
    const res = expandTaskScope(
      { db, board, projectId: p.id, taskId: req.params.id, ...(data.who ? { who: data.who } : {}) },
      { path: data.path, reason: data.reason },
    );
    setAuditMeta(req, {
      action: "task.expand_scope",
      ...(data.who ? { actor: actorFromWho(data.who) } : {}),
      target: res.task.id,
      details: { path: res.path, reason: data.reason },
    });
    return ExpandScopeResultSchema.parse({ ...res, task: TaskSchema.parse(res.task) });
  });

  // Создать найденную по ходу работы задачу в текущем спринте со ссылкой в журнале, не прерывая текущую.
  app.post<PT>(`${base}/tasks/:id/discover`, async (req, reply) => {
    const p = projectOf(db, req.params.pid);
    const data = parseBody(DiscoverTaskSchema, req.body);
    const res = discoverTask(
      { db, board, projectId: p.id, taskId: req.params.id, ...(data.who ? { who: data.who } : {}) },
      {
        title: data.title,
        scope: data.scope,
        ...(data.body !== undefined ? { body: data.body } : {}),
        ...(data.priority !== undefined ? { priority: data.priority } : {}),
        ...(data.area !== undefined ? { area: data.area } : {}),
      },
    );
    setAuditMeta(req, {
      action: "task.discover",
      ...(data.who ? { actor: actorFromWho(data.who) } : {}),
      target: res.task.id,
      details: { source_task_id: res.source_task_id, title: res.task.title, scope: res.task.scope },
    });
    reply.code(201);
    return DiscoverTaskResultSchema.parse({ ...res, task: TaskSchema.parse(res.task) });
  });
}
