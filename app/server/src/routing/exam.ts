import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { COMPLEXITY_ORDER, EXAM_DEFAULT_BUDGET_USD, EXAM_MACHINE_SLOTS, ExamSchema, engineProvider } from "@sheberhana/shared";
import type { Complexity, EngineEvent, Exam, ExamOutcome, Project, StartExam, Task } from "@sheberhana/shared";
import { priceUsage } from "../core/budget.ts";
import { BoardError } from "../core/errors.ts";
import { renderTaskFile } from "../core/taskfile.ts";
import { nowSecond } from "../core/time.ts";
import { getModelByKey } from "../db/agents.ts";
import {
  examCost,
  examSummary,
  finishExam,
  getExam,
  insertExam,
  listExamItems,
  listExams,
  runningExams,
  skipPendingItems,
  updateExamItem,
} from "../db/exams.ts";
import type { ExamItemResult, ExamRow, NewExamItem } from "../db/exams.ts";
import { getProject } from "../db/projects.ts";
import { getCheckSlots } from "../db/settings.ts";
import { getTaskDetail, listTasks } from "../db/tasks.ts";
import type { EngineAdapter, EngineJob, EngineSession } from "../engines/types.ts";
import { diffFileLines } from "../git/diff.ts";
import { git, sh } from "../git/exec.ts";
import { SETUP_TIMEOUT_MS, addExamWorktree, removeExamWorktree, worktreeBase } from "../git/worktree.ts";
import { runCheck } from "../runner/check.ts";
import { workerPrompt } from "../runner/worker.ts";

// Экзамен модели на своих задачах: влитые задачи проекта повторяются новой моделью от состояния main до задачи
// (первый родитель коммита слияния), затем check и сравнение с влитым диффом. Доска не меняется, ничего не
// вливается и не пушится; копия и ветка экзамена удаляются после каждой задачи.

export const EXAM_STOP_REASON = "остановлен владельцем";
export const EXAM_RESTART_REASON = "сервис перезапущен — экзамен прерван";
export const EXAM_AGENT = "exam";
const EXAM_MAX_TURNS = 200;

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SUMMARY_PLACEHOLDER = "<!-- Заполняет исполнитель при закрытии: что сделано, какие файлы, что не вошло. -->";

/**
 * Файл задачи для экзамена: тело без решения — «Итог» пуст, отметки критериев сняты, «Журнал» убран;
 * в шапке нет следов работы (влита, расход, проверяющий, возвраты, причина паузы).
 */
export function examTaskBody(body: string): string {
  const out: string[] = [];
  let skip = false;
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    const h = /^## +(.+?)\s*$/.exec(line);
    if (h) {
      const title = h[1]!;
      skip = /^Журнал/i.test(title) || /^Итог/i.test(title);
      if (/^Итог/i.test(title)) out.push("## Итог", SUMMARY_PLACEHOLDER, "");
      if (skip) continue;
    }
    if (skip) continue;
    out.push(line.replace(/^(\s*- )\[[xX]\]/, "$1[ ]"));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "") + "\n";
}

export function examTaskFile(task: Task, body: string): string {
  const clean: Task = {
    id: task.id,
    project_id: task.project_id,
    title: task.title,
    sprint: task.sprint,
    area: task.area,
    priority: task.priority,
    status: "work",
    owner: EXAM_AGENT,
    branch: task.branch,
    scope: task.scope,
    depends_on: task.depends_on,
    check: task.check,
    cost: 0,
    tokens: 0,
    returns: 0,
    created: task.created,
    updated: task.updated,
    ...(task.engine ? { engine: task.engine } : {}),
    ...(task.complexity ? { complexity: task.complexity } : {}),
  };
  return renderTaskFile(clean, examTaskBody(body), []);
}

/** Сравнение экзаменного диффа с влитым: файлы — по объединению, размер — по числу изменённых строк. */
export function compareDiffs(expected: Map<string, number>, actual: Map<string, number>) {
  const union = new Set([...expected.keys(), ...actual.keys()]);
  let matched = 0;
  for (const f of actual.keys()) if (expected.has(f)) matched++;
  const lines = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const exp = lines(expected);
  return {
    files_expected: expected.size,
    files_actual: actual.size,
    files_matched: matched,
    file_match: union.size === 0 ? null : Math.round((matched / union.size) * 1000) / 1000,
    size_ratio: exp === 0 ? null : Math.round((lines(actual) / exp) * 1000) / 1000,
  };
}

/** Коммит слияния с двумя родителями: его первый родитель — main до задачи. Иначе null. */
async function mergeBase(repo: string, merged: string): Promise<string | null> {
  if (!SHA_RE.test(merged)) return null;
  const second = await git(repo, ["rev-parse", "--verify", "--quiet", `${merged}^2`]);
  if (second.code !== 0) return null;
  const first = await git(repo, ["rev-parse", "--verify", "--quiet", `${merged}^1`]);
  return first.code === 0 ? first.stdout.trim() : null;
}

/**
 * Задачи экзамена: влитые задачи проекта с настоящим коммитом слияния, свежие первыми,
 * по возможности поровну по сложности (по кругу easy → normal → hard). Без сложности — normal.
 */
export async function pickExamTasks(
  db: DatabaseSync,
  project: Project,
  size: number,
  complexity?: Complexity,
  area?: string,
): Promise<NewExamItem[]> {
  const merged = listTasks(db, project.id, { status: ["done", "old"] })
    .filter((t) => t.merged !== undefined && SHA_RE.test(t.merged))
    .filter((t) => !area || t.area === area)
    .filter((t) => !complexity || (t.complexity ?? "normal") === complexity)
    .sort((a, b) => (a.updated === b.updated ? b.id.localeCompare(a.id) : a.updated < b.updated ? 1 : -1));
  const buckets = new Map<Complexity, Task[]>(COMPLEXITY_ORDER.map((l) => [l, []]));
  for (const t of merged) buckets.get(t.complexity ?? "normal")!.push(t);
  const out: NewExamItem[] = [];
  while (out.length < size && [...buckets.values()].some((b) => b.length > 0)) {
    for (const level of COMPLEXITY_ORDER) {
      if (out.length >= size) break;
      const b = buckets.get(level)!;
      // кандидат без настоящего коммита слияния (ветка уже была в main) — следующий того же уровня
      while (b.length > 0) {
        const t = b.shift()!;
        if ((await mergeBase(project.path, t.merged!)) === null) continue;
        out.push({ task_id: t.id, title: t.title, complexity: level, area: t.area, merged: t.merged! });
        break;
      }
    }
  }
  return out;
}

/** Сессия доски экзамена: done и hold только записываются, доска не меняется. */
export function examSession(rec: { outcome: ExamOutcome; text: string }): EngineSession {
  const ok = (message: string) => Promise.resolve({ ok: true, message });
  const no = (message: string) => Promise.resolve({ ok: false, message });
  return {
    note: () => ok("экзамен: заметка записана"),
    hold(reason) {
      if (rec.outcome !== "done") {
        rec.outcome = "hold";
        rec.text = reason;
      }
      return ok("экзамен: пауза записана, доска не меняется — заверши работу");
    },
    done() {
      rec.outcome = "done";
      rec.text = "";
      return ok("экзамен: done записан, проверку запустит экзамен — заверши работу");
    },
    approve: () => no("экзамен: проверка не для исполнителя"),
    reject: () => no("экзамен: проверка не для исполнителя"),
    expandScope: () => no("экзамен: scope не расширяется — работай в пределах scope"),
    discover: () => no("экзамен: новые задачи не создаются"),
  };
}

function examHelp(job: EngineJob): string {
  const id = job.taskId ?? "";
  return [
    `Доска: команда sheber (note, hold, done).`,
    `По ходу работы пиши sheber note ${id} ${job.agent} "что сделано".`,
    `Закрыть задачу: sheber done ${id}. Поставить на паузу: sheber hold ${id} "конкретная причина".`,
  ].join("\n");
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export interface ExamRunnerDeps {
  db: DatabaseSync;
  engines: Record<string, EngineAdapter>;
  /** Живые исполнители пула: экзамен ждёт, пока их вместе с ним меньше EXAM_MACHINE_SLOTS. */
  liveRunners: () => number;
  /** Период ожидания свободного места; по умолчанию 10 с. */
  pollMs?: number;
  log?: (line: string) => void;
}

export function createExamRunner(deps: ExamRunnerDeps) {
  const { db, engines } = deps;
  const pollMs = deps.pollMs ?? 10_000;
  const log = deps.log ?? (() => undefined);
  const live = new Map<number, { ac: AbortController; done: Promise<void> }>();
  /** Задач экзамена, идущих прямо сейчас (для общего предела на машину). */
  let busy = 0;
  /** start выбирает задачи (await) — место экзамена уже занято. */
  let starting = false;

  function view(id: number): Exam | null {
    const e = getExam(db, id);
    if (!e) return null;
    return ExamSchema.parse({
      ...e,
      cost_usd: examCost(db, id),
      items: listExamItems(db, id),
      summary: examSummary(db, { examId: id }),
    });
  }

  function list(projectId: number): Exam[] {
    return listExams(db, projectId).map((e) => view(e.id)!);
  }

  /** Экзамены, оставшиеся running с прошлого запуска сервиса: вести их некому — остановлены. */
  function resume(): void {
    for (const e of runningExams(db)) {
      if (live.has(e.id)) continue;
      skipPendingItems(db, e.id);
      finishExam(db, e.id, "stopped", nowSecond(), EXAM_RESTART_REASON);
    }
  }

  async function start(projectId: number, req: StartExam): Promise<Exam> {
    const project = getProject(db, projectId);
    if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
    if (project.archived) throw new BoardError("bad_request", `Проект ${project.name} отключён`);
    if (!Object.hasOwn(engines, req.engine)) throw new BoardError("bad_request", `Нет движка ${req.engine}`);
    // место резервируется синхронно до первого await: параллельный POST увидит starting и получит 409
    if (starting || live.size > 0 || runningExams(db).length > 0) {
      throw new BoardError("conflict", "Экзамен уже идёт — дождитесь его или остановите");
    }
    starting = true;
    let exam: ExamRow;
    try {
      const items = await pickExamTasks(db, project, req.size, req.complexity, req.area);
      if (items.length === 0) {
        throw new BoardError(
          "bad_request",
          req.area
            ? `Нет влитых задач вида ${req.area} с коммитом слияния — экзаменовать не на чем`
            : "Нет влитых задач с коммитом слияния — экзаменовать не на чем",
        );
      }
      exam = insertExam(db, {
        project_id: projectId,
        engine: req.engine,
        model: req.model,
        size: req.size,
        complexity: req.complexity ?? null,
        area: req.area ?? null,
        budget_usd: req.budget_usd ?? EXAM_DEFAULT_BUDGET_USD,
        started: nowSecond(),
        items,
      });
    } finally {
      starting = false;
    }
    const ac = new AbortController();
    const done = runExam(exam, ac.signal)
      .catch((e) => {
        skipPendingItems(db, exam.id);
        finishExam(db, exam.id, "failed", nowSecond(), e instanceof Error ? e.message : String(e));
      })
      .finally(() => live.delete(exam.id));
    live.set(exam.id, { ac, done });
    return view(exam.id)!;
  }

  async function stop(id: number): Promise<Exam | null> {
    const e = getExam(db, id);
    if (!e) return null;
    const l = live.get(id);
    if (e.status !== "running" && !l) throw new BoardError("conflict", "Экзамен не идёт — останавливать нечего");
    finishExam(db, id, "stopped", nowSecond(), EXAM_STOP_REASON);
    if (l) {
      l.ac.abort();
      await l.done;
    }
    skipPendingItems(db, id);
    return view(id);
  }

  async function stopAll(): Promise<void> {
    await Promise.all([...live.keys()].map((id) => stop(id).catch(() => null)));
  }

  /** Дождаться конца экзамена (тесты). */
  async function idle(id: number): Promise<void> {
    await live.get(id)?.done;
  }

  async function waitSlot(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && deps.liveRunners() + busy >= EXAM_MACHINE_SLOTS) await sleep(pollMs, signal);
  }

  async function runExam(exam: ExamRow, signal: AbortSignal): Promise<void> {
    const adapter = engines[exam.engine]!;
    let ran = 0;
    for (const item of listExamItems(db, exam.id)) {
      if (signal.aborted || getExam(db, exam.id)?.status !== "running") return;
      const spent = examCost(db, exam.id);
      if (spent >= exam.budget_usd) {
        stopForBudget(exam, spent);
        return;
      }
      await waitSlot(signal);
      if (signal.aborted) return;
      const project = getProject(db, exam.project_id);
      if (!project) throw new Error(`Проект ${exam.project_id} удалён`);
      let res: ExamItemResult;
      busy++;
      try {
        updateExamItem(db, item.id, { status: "running", started: nowSecond() });
        res = await runItem(exam, item.task_id, item.merged, project, adapter, signal);
      } catch (e) {
        res = { status: "error", error: e instanceof Error ? e.message : String(e) };
      } finally {
        busy--;
      }
      updateExamItem(db, item.id, { ...res, finished: nowSecond() });
      ran++;
      log(`экзамен ${exam.id}: ${item.task_id} — ${res.status}${res.passed ? ", прошла" : ""}`);
      if (signal.aborted) return;
      const after = examCost(db, exam.id);
      if (after >= exam.budget_usd) {
        stopForBudget(exam, after);
        return;
      }
    }
    finishExam(db, exam.id, "finished", nowSecond(), `прогнано задач: ${ran}`);
  }

  function stopForBudget(exam: ExamRow, spent: number): void {
    skipPendingItems(db, exam.id);
    finishExam(db, exam.id, "stopped", nowSecond(), `потолок расхода экзамена: $${spent.toFixed(2)} из $${exam.budget_usd.toFixed(2)}`);
  }

  /** Одна задача экзамена: копия, задание, движок, check, сравнение диффов; копия и ветка удаляются всегда. */
  async function runItem(
    exam: ExamRow,
    taskId: string,
    merged: string,
    project: Project,
    adapter: EngineAdapter,
    signal: AbortSignal,
  ): Promise<ExamItemResult> {
    const repo = project.path;
    const detail = getTaskDetail(db, project.id, taskId);
    if (!detail) return { status: "error", error: "задача удалена" };
    const base = await mergeBase(repo, merged);
    if (!base) return { status: "error", error: `${merged} — не коммит слияния` };
    const taskDir = path.join(worktreeBase(repo), ".tasks", `exam-${exam.id}`);
    const taskFile = path.join(taskDir, `${taskId}.md`);
    try {
      const wt = await addExamWorktree(repo, exam.id, taskId, base);
      if (project.setup.trim() !== "") {
        const s = await sh(wt, project.setup, { timeoutMs: SETUP_TIMEOUT_MS, signal });
        if (signal.aborted) return { status: "skipped" };
        if (s.code !== 0 || s.timedOut) {
          // неполная копия: прогон модели в ней ничего не скажет о модели
          log(`экзамен ${exam.id}: ${taskId}: setup завершился с ошибкой`);
          return { status: "error", error: s.timedOut ? "setup: превышено время" : `setup: код ${s.code}` };
        }
      }
      await fs.mkdir(taskDir, { recursive: true });
      await fs.writeFile(taskFile, examTaskFile(detail, detail.body));

      const rec: { outcome: ExamOutcome; text: string } = { outcome: "none", text: "" };
      const job: EngineJob = {
        role: "worker",
        agent: EXAM_AGENT,
        taskId,
        taskFile,
        cwd: wt,
        prompt: "",
        model: exam.model,
        maxTurns: detail.max_turns ?? EXAM_MAX_TURNS,
        mainBranch: project.main_branch,
        allowedCommands: project.commands,
        session: examSession(rec),
        signal,
      };
      const check = detail.check.trim() !== "" ? detail.check : project.check;
      job.prompt = workerPrompt(job, adapter.boardHelp?.(job) ?? examHelp(job), check);

      const t0 = Date.now();
      let usage: Extract<EngineEvent, { type: "usage" }> | null = null;
      let endError = "";
      let exitCode: number | null = 1;
      try {
        for await (const ev of adapter.run(job)) {
          if (ev.type === "usage") usage = ev;
          else if (ev.type === "end") {
            exitCode = ev.exit_code;
            endError = ev.error ?? "";
            break;
          }
        }
      } catch (e) {
        endError = e instanceof Error ? e.message : String(e);
      }
      const seconds = Math.max(0, Math.round((Date.now() - t0) / 1000));
      let cost = 0;
      let tokens = 0;
      if (usage) {
        cost = priceUsage(usage, getModelByKey(db, engineProvider(exam.engine), usage.model)).cost_usd;
        tokens = usage.input + usage.output + usage.cache_read + usage.cache_write;
      }
      const spend = { tokens, cost_usd: Math.round(cost * 10000) / 10000, seconds, outcome: rec.outcome, outcome_text: rec.text };
      if (signal.aborted) return { ...spend, status: "skipped", error: "экзамен остановлен" };

      const checked = await runCheck(wt, check, { signal, limit: () => getCheckSlots(db, "full") });
      if (signal.aborted) return { ...spend, status: "skipped", error: "экзамен остановлен" };
      const check_ok = checked.skipped ? null : checked.ok;
      // правки модели — и закоммиченные, и нет: всё в индекс, сравнение с базой
      const added = await git(wt, ["add", "-A"]);
      if (added.code !== 0) {
        return { ...spend, status: "error", check_ok, error: `git add -A: ${added.stderr.trim().slice(0, 300) || `код ${added.code}`}` };
      }
      const actual = await diffFileLines(wt, ["--cached", base]);
      const expected = await diffFileLines(repo, [`${merged}^1`, merged]);
      const cmp = compareDiffs(expected, actual);
      const passed = rec.outcome === "done" && check_ok !== false && cmp.files_actual > 0;
      return {
        ...spend,
        ...cmp,
        status: "done",
        check_ok,
        check_output: checked.output.slice(-4000),
        passed,
        error: exitCode === 0 ? "" : endError.slice(0, 500) || (exitCode === null ? "" : `код ${exitCode}`),
      };
    } finally {
      await removeExamWorktree(repo, exam.id, taskId).catch(() => undefined);
      await fs.rm(taskDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return { start, stop, stopAll, view, list, resume, idle, busy: () => busy };
}

export type ExamRunner = ReturnType<typeof createExamRunner>;
