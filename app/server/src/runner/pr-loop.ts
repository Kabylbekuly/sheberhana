import type { DatabaseSync } from "node:sqlite";
import type { MergeResult, Project, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import { getTask, getTaskDetail, listTasks, updateTask } from "../db/tasks.ts";
import { listProjects } from "../db/projects.ts";
import { git, gitOk } from "../git/exec.ts";
import { createGithub, isTrusted, type Github, type PrView } from "../git/github.ts";
import { taskWorktree } from "../git/worktree.ts";
import { runCheck } from "./check.ts";
import { getCheckSlots } from "../db/settings.ts";
import { branchChangedFiles } from "../kb/upkeep.ts";
import { LENSES_PENDING } from "../core/review.ts";

/** Обработка одной задачи; вызывающий сериализует её с очередью слияния проекта. */
export function createPrProcessor(deps: {
  db: DatabaseSync;
  board: Board;
  github?: Github;
  afterMerged?: (project: Project, task: Task, changed: string[]) => Promise<void>;
}) {
  const { db, board } = deps;
  const gh = deps.github ?? createGithub();
  /** signal — остановка опроса: гасит запущенные gh/git/check и не даёт начать новые шаги. */
  /**
   * createOnly — «Создать PR» из панели задачи: только отправить ветку и открыть PR (или найти открытый);
   * не сливать, не опрашивать CI и не трогать закрытый или влитый PR.
   */
  return async (project: Project, task: Task, manual = false, signal?: AbortSignal, createOnly = false): Promise<MergeResult> => {
    const { id, project_id: pid } = task;
    const repo = project.path;
    const net = { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: "0" }, ...(signal ? { signal } : {}) };
    const skip = (message: string): MergeResult => ({ id, result: "skipped", message });
    if (signal?.aborted) return skip("Опрос PR остановлен");
    const current = () => {
      // После остановки не меняем ни задачу, ни GitHub: все необратимые шаги идут после current().
      if (signal?.aborted) return false;
      const t = getTask(db, pid, id);
      return t?.status === "done" && !t.merged && !t.lenses_pending && t.updated === task.updated;
    };
    try {
      db.prepare("INSERT OR IGNORE INTO task_pr_state (project_id, task_id) VALUES (?, ?)").run(pid, id);
      const state = db.prepare("SELECT * FROM task_pr_state WHERE project_id = ? AND task_id = ?").get(pid, id)!;
      const seen = new Set(JSON.parse(String(state.seen)) as string[]);
      let view: PrView | undefined;
      if (task.pr_number) view = await gh.view(repo, task.pr_number, signal);
      async function finish(v: PrView): Promise<MergeResult> {
        if (!v.mergeCommit?.oid) return skip("GitHub пока не вернул коммит слияния");
        if (!current()) return skip("Состояние задачи изменилось");
        const branch = (await gitOk(repo, ["branch", "--show-current"])).stdout.trim();
        if (branch !== project.main_branch) return skip(`PR влит; для git pull переключите главную папку на ${project.main_branch}`);
        const changed = await branchChangedFiles(repo, project.main_branch, `task/${id}`);
        const pulled = await git(repo, ["pull", "--ff-only", "origin", project.main_branch], net);
        if (pulled.code !== 0) return skip(`PR влит; git pull не прошёл: ${pulled.stderr}`);
        if (!current()) return skip("Состояние задачи изменилось");
        board.markMerged(pid, id, v.mergeCommit.oid, project.main_branch, false);
        try { await deps.afterMerged?.(project, task, changed); }
        catch (e) {
          return { id, result: "merged", sha: v.mergeCommit.oid, message: `PR #${v.number} влит; ошибка обработки после слияния: ${String(e)}` };
        }
        return { id, result: "merged", sha: v.mergeCommit.oid, message: `PR #${v.number} влит` };
      }
      if (createOnly && view && view.state !== "OPEN") return skip(`PR #${view.number} уже ${view.state === "MERGED" ? "влит" : "закрыт"}: ${view.url}`);
      if (view?.state === "MERGED") return await finish(view);
      if (view && view.state !== "OPEN") {
        // Закрытый вручную PR не открываем сами: пауза владельцу; после снятия с паузы и закрытия задачи будет новый PR.
        if (!current()) return skip("Состояние задачи изменилось");
        const reason = `PR #${view.number} закрыт без слияния; снимите с паузы, чтобы после закрытия задачи создать новый PR`;
        board.hold(pid, id, reason, "auto", true);
        return skip(reason);
      }
      const head = (await gitOk(repo, ["rev-parse", `refs/heads/task/${id}`])).stdout.trim();
      if (state.pushed_sha !== head || !task.pr_number) {
        const check = await runCheck(taskWorktree(repo, id), task.check, { lines: 60, limit: () => getCheckSlots(db, "full"), ...(signal ? { signal } : {}) });
        if (!check.ok) {
          if (!current()) return skip("Состояние задачи изменилось");
          const key = `precheck:${head}`;
          const text = `Проверка перед отправкой PR не прошла:\n${check.output}`;
          // Тот же коммит уже возвращали — второй возврат ничего не даст: пауза вместо повторов каждую минуту.
          if (seen.has(key)) board.hold(pid, id, text, "auto");
          else board.returnFromPr(pid, id, text, [key]);
          return { id, result: "bounced", message: text };
        }
        if (!current()) return skip("Состояние задачи изменилось");
        if ((await gitOk(repo, ["rev-parse", `refs/heads/task/${id}`])).stdout.trim() !== head) return skip("Ветка изменилась во время проверки; повторим проверку");
        const pushed = await git(repo, ["push", "origin", `${head}:refs/heads/task/${id}`], net);
        if (pushed.code !== 0) return skip(`Не удалось отправить ветку PR: ${pushed.stderr}`);
        if (!task.pr_number) {
          const body = getTaskDetail(db, pid, id)!.body;
          const summary = /(?:^|\n)## Итог\s*\n([\s\S]*?)(?=\n## |$)/.exec(body)?.[1]?.trim() ?? "";
          const pr = await gh.find(repo, `task/${id}`, project.main_branch, signal) ??
            await gh.create(repo, `task/${id}`, project.main_branch, task.title, summary, signal);
          task = updateTask(db, pid, id, { pr_number: pr.number, pr_url: pr.url, pr_ready: false });
          board.note(pid, id, "sheber", `PR #${pr.number}: ${pr.url}`);
        }
        db.prepare("UPDATE task_pr_state SET pushed_sha = ? WHERE project_id = ? AND task_id = ?").run(head, pid, id);
        updateTask(db, pid, id, { pr_ready: false });
        // Новый head может ещё не иметь зарегистрированных проверок. Оценка — со следующего опроса.
        return skip(`PR #${task.pr_number} отправлен; ждём CI и ревью`);
      }
      if (createOnly) return skip(`PR #${task.pr_number} уже открыт: ${task.pr_url ?? view?.url ?? ""}`.trim());
      view ??= await gh.view(repo, task.pr_number!, signal);
      if (view.headRefOid !== head) return skip("Ждём проверок отправленного коммита PR");
      const login = await gh.login(repo, signal);
      const comments = await gh.comments(repo, task.pr_number!, signal);
      const feedback: { key: string; text: string }[] = [];
      for (const c of comments) if (c.user?.login !== login && isTrusted(c.author_association) && c.body.trim()) {
        feedback.push({ key: `comment:${c.id}:${c.updated_at}`, text: `${c.user?.login ?? "reviewer"}: ${c.path}:${c.line ?? c.original_line ?? "—"}\n${c.body}` });
      }
      for (const c of [...(view.comments ?? []), ...(view.reviews ?? [])]) if (c.author?.login !== login && isTrusted(c.authorAssociation) && c.body.trim()) {
        feedback.push({ key: `review:${c.id}:${"updatedAt" in c ? c.updatedAt : c.submittedAt}`, text: `${c.author?.login ?? "reviewer"}: ${c.body}` });
      }
      if (view.mergeable === "CONFLICTING") feedback.push({
        key: `conflict:${head}`, text: `Конфликт: влей ${project.main_branch} в ветку и разреши конфликт (git fetch origin; git merge origin/${project.main_branch}), пройди проверку и закрой задачу.`,
      });
      const checks = view.statusCheckRollup ?? [];
      const failed = checks.filter((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(c.conclusion || c.state || ""));
      const logErrors: string[] = [];
      for (const c of failed) {
        const url = c.detailsUrl || c.targetUrl || "";
        const key = `ci:${head}:${c.name ?? c.context}:${url}:${c.startedAt ?? ""}:${c.completedAt ?? ""}`;
        if (seen.has(key)) continue;
        const runId = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
        let log = "";
        if (runId) {
          // Лог ещё не готов или gh недоступен: пропускаем только эту проверку без отметки seen (повтор
          // на следующем опросе), остальные замечания этого коммита возвращаются как обычно.
          if (signal?.aborted) return skip("Опрос PR остановлен");
          try { log = await gh.failedLog(repo, runId, signal); }
          catch (e) { logErrors.push(`${c.name ?? c.context ?? "проверка"}: ${String(e)}`); continue; }
        }
        feedback.push({ key, text: `CI: ${c.name ?? c.context ?? "проверка"} (${c.conclusion || c.state})\n${url}\n${log}` });
      }
      if (!current()) return skip("Состояние задачи изменилось");
      const fresh = feedback.filter((f) => !seen.has(f.key));
      if (fresh.length) {
        board.returnFromPr(pid, id, fresh.map((f) => f.text).join("\n\n"), fresh.map((f) => f.key));
        return { id, result: "bounced", message: fresh.map((f) => f.text).join("\n\n") };
      }
      if (logErrors.length) return skip(`CI упал, лог пока недоступен; повторим: ${logErrors.join("; ")}`);
      // Без единой проверки PR не «зелёный»: every() на пустом массиве дал бы true.
      const green = checks.length > 0 && checks.every((c) =>
        c.state ? c.state === "SUCCESS" : c.status === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion ?? ""));
      const ready = green && view.mergeable === "MERGEABLE" &&
        (view.reviewDecision === "APPROVED" || (manual && view.reviewDecision === ""));
      if (task.pr_ready !== ready) {
        updateTask(db, pid, id, { pr_ready: ready });
        board.note(pid, id, "sheber", ready ? "PR готов к слиянию" : "PR снова ждёт CI или ревью");
        task = getTask(db, pid, id)!;
      }
      if (!ready) return skip("PR ждёт зелёного CI, разрешения конфликтов и одобрения ревью");
      if (!manual && !project.auto_merge) return skip("PR готов к слиянию");
      // Слияние необратимо: задачу могли переназначить или поставить на паузу во время запросов к gh.
      if (!current()) return skip("Состояние задачи изменилось");
      await gh.merge(repo, task.pr_number!, head, signal);
      // Слияние уже на GitHub: отметку делает finish на этом или следующем опросе (ветка MERGED).
      return await finish(await gh.view(repo, task.pr_number!, signal));
    } catch (e) {
      return skip(String(e));
    }
  };
}

export type PrProcessor = ReturnType<typeof createPrProcessor>;

/**
 * «Создать PR» из панели задачи (api/task-panel.ts): только закрытая невлитая задача, тем же кодом PR, но без
 * слияния и опроса CI (createOnly). Вызывающий держит замок очереди слияния проекта (mergeQueue.exclusive).
 * Работает и у проекта с локальным слиянием, если у него есть GitHub.
 */
export async function openTaskPr(process: PrProcessor, db: DatabaseSync, project: Project, id: string): Promise<MergeResult> {
  const task = getTask(db, project.id, id);
  if (!task) return { id, result: "skipped", message: `${id} не найдена` };
  const no =
    task.status !== "done"
      ? `${id} не в done/ — PR открывают только для закрытой задачи`
      : task.merged
        ? "уже влита"
        : task.lenses_pending
          ? LENSES_PENDING(id)
          : null;
  return no ? { id, result: "skipped", message: no } : process(project, task, true, undefined, true);
}

/**
 * Опрос раз в минуту; повторы тика не перекрываются. Остановка отменяет активный тик (signal гасит
 * вызовы gh/git/check) и ждёт его не дольше stopWaitMs — сервис не висит минутами на таймаутах gh.
 */
export function createPrLoop(deps: {
  db: DatabaseSync;
  process: (projectId: number, id: string, signal: AbortSignal) => Promise<unknown>;
  afterTick?: () => void;
  onError?: (error: unknown) => void;
  /** Период опроса; по умолчанию минута (тесты — короче). */
  intervalMs?: number;
  /** Сколько stop() ждёт отменённый тик; по умолчанию 10 с (гашение группы процессов — до 3 с). */
  stopWaitMs?: number;
}) {
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let ac = new AbortController();
  function tick(): Promise<void> {
    if (active) return active;
    if (stopped) return Promise.resolve();
    const signal = ac.signal;
    active = (async () => {
      for (const p of listProjects(deps.db)) {
        if (stopped) break;
        if (p.archived || p.merge_mode !== "pr") continue;
        for (const t of listTasks(deps.db, p.id, { status: ["done"] })) {
          if (stopped) break;
          if (!t.merged && !t.lenses_pending) {
            try { await deps.process(p.id, t.id, signal); }
            catch (e) { deps.onError?.(e); }
          }
        }
      }
      if (!stopped) deps.afterTick?.();
    })().catch((e) => { deps.onError?.(e); }).finally(() => { active = undefined; });
    return active;
  }
  return {
    tick,
    start() {
      if (timer) return;
      stopped = false;
      if (ac.signal.aborted) ac = new AbortController();
      timer = setInterval(() => { void tick(); }, deps.intervalMs ?? 60_000);
      timer.unref();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      ac.abort();
      if (!active) return;
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([active, new Promise<void>((r) => { wait = setTimeout(r, deps.stopWaitMs ?? 10_000); })]);
      clearTimeout(wait);
    },
  };
}
