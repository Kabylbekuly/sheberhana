import type { DatabaseSync } from "node:sqlite";
import { engineProvider } from "@sheberhana/shared";
import type { EngineEvent, Project, Task } from "@sheberhana/shared";
import type { Board } from "../core/board.ts";
import type { EventBus } from "../core/bus.ts";
import { priceUsage, usageLine } from "../core/budget.ts";
import { nowSecond } from "../core/time.ts";
import { getModelByKey } from "../db/agents.ts";
import { getLimitHit } from "../db/quota.ts";
import { finishRun, insertRun, insertUsage, listRuns } from "../db/runs.ts";
import { getCheckSlots } from "../db/settings.ts";
import { getTask, updateTask } from "../db/tasks.ts";
import type { EngineAdapter, EngineJob, EngineSession } from "../engines/types.ts";
import { git } from "../git/exec.ts";
import { branchExists, ensureTaskWorktree, isClean, taskFilePath } from "../git/worktree.ts";
import { runCheck } from "./check.ts";
import { doneCheck } from "./session.ts";

// Конфликт в очереди слияния: вместо полного возврата — короткий запуск того же движка и модели
// в рабочей копии задачи. Сервис сам вливает основную ветку, агент разрешает конфликты и коммитит слияние.

/** Потолок ходов запуска разрешения. */
export const RESOLVE_MAX_TURNS = 15;
/** Потолок времени запуска разрешения. */
export const RESOLVE_TIMEOUT_MS = 10 * 60_000;
/** Имя агента в запусках и журнале. */
export const RESOLVE_AGENT = "merge-resolve";

export type ResolveResult =
  | { ok: true; note: string }
  | { ok: false; reason: string };

export type ConflictResolver = (o: { projectId: number; project: Project; task: Task }) => Promise<ResolveResult>;

export interface ResolverDeps {
  db: DatabaseSync;
  board: Board;
  bus: EventBus;
  engines: Record<string, EngineAdapter>;
  /** Сигнал остановки сервиса (пул); нет — запуск останавливает только потолок времени. */
  signal?: () => AbortSignal;
  /** Потолок времени (тесты); по умолчанию 10 мин. */
  timeoutMs?: number;
  /** Движок по умолчанию, если у задачи нет запусков исполнителя. */
  fallbackEngine?: string;
}

/** Задание агенту разрешения конфликта. */
export function resolvePrompt(o: { taskId: string; cwd: string; mainBranch: string; files: string[]; check: string; taskFile: string }): string {
  const lines = [
    `Ты разрешаешь конфликт слияния в системе SHEBERHANA. Задача ${o.taskId} уже закрыта, но при слиянии в ${o.mainBranch} возник конфликт.`,
    `Ты в рабочей копии задачи ${o.cwd} (ветка task/${o.taskId}). Цель задачи — в файле ${o.taskFile} (только читай его).`,
    `В ветку уже влита ${o.mainBranch} (git merge ${o.mainBranch}), есть конфликты в файлах:`,
    ...o.files.map((f) => `- ${f}`),
    `Что сделать:`,
    `1. Разреши конфликты в этих файлах, сохранив смысл обеих сторон: и изменения задачи, и то, что пришло из ${o.mainBranch}. Маркеров <<<<<<< ======= >>>>>>> не должно остаться.`,
    `2. Другие файлы без нужды не меняй, новую работу не начинай.`,
  ];
  if (o.check.trim() !== "") lines.push(`3. Запусти быструю проверку: ${o.check} — если она разрешена; иначе её запустит сервис после тебя.`);
  else lines.push(`3. Отдельной проверки нет — просто будь внимателен.`);
  lines.push(
    `4. git add разрешённые файлы и закоммить слияние: git commit --no-edit (отдельными вызовами Bash).`,
    `Команды доски done, hold, approve, reject тебе не нужны — после коммита просто заверши работу. Не можешь разрешить — заверши работу без коммита.`,
  );
  return lines.join("\n");
}

/** Сессия доски агента разрешения: только заметки. */
function noteOnly(board: Board, projectId: number, taskId: string): EngineSession {
  const no = async () => ({ ok: false, message: "при разрешении конфликта команды доски не нужны: закоммить слияние и заверши работу" });
  return {
    note: async (text) => {
      try {
        board.note(projectId, taskId, RESOLVE_AGENT, text);
        return { ok: true, message: `${taskId}: записано в журнал` };
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    },
    hold: no,
    done: no,
    approve: no,
    reject: no,
  };
}

/** Движок и модель последнего запуска исполнителя по задаче; запусков нет — модель задачи и движок по умолчанию. */
export function lastWorkerEngine(db: DatabaseSync, projectId: number, task: Task, fallback: string): { engine: string; model?: string } {
  const runs = listRuns(db, { projectId, taskId: task.id }).filter((r) => r.role === "worker" && r.agent !== RESOLVE_AGENT);
  const last = runs.at(-1);
  if (last) return last.model ? { engine: last.engine, model: last.model } : { engine: last.engine };
  const engine = task.engine ?? fallback;
  return task.model ? { engine, model: task.model } : { engine };
}

/** Файлы с маркерами конфликта в коммите HEAD (среди files). */
async function markerFiles(cwd: string, files: string[]): Promise<string[]> {
  if (files.length === 0) return [];
  const r = await git(cwd, ["grep", "-l", "-E", "^(<{7}|>{7})( |$)", "HEAD", "--", ...files]);
  if (r.code !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim().replace(/^HEAD:/, ""))
    .filter((l) => l !== "");
}

function minutes(ms: number): string {
  const m = ms / 60_000;
  return m < 1 ? "<1" : String(Math.round(m));
}

function filesWord(n: number): string {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return "файле";
  return "файлах";
}

export function createConflictResolver(deps: ResolverDeps): ConflictResolver {
  const { db, board, bus, engines } = deps;
  const timeoutMs = deps.timeoutMs ?? RESOLVE_TIMEOUT_MS;

  return async ({ projectId: pid, project, task }) => {
    const id = task.id;
    const repo = project.path;
    const main = project.main_branch;
    const br = "task/" + id;
    const t0 = Date.now();

    const te = lastWorkerEngine(db, pid, task, deps.fallbackEngine ?? (Object.hasOwn(engines, "claude") ? "claude" : (Object.keys(engines)[0] ?? "claude")));
    const adapter = engines[te.engine];
    if (!adapter) return { ok: false, reason: `нет движка ${te.engine}` };
    const hit = getLimitHit(db, te.engine);
    if (hit && hit.until > nowSecond()) return { ok: false, reason: `лимит движка ${te.engine} до ${hit.until.slice(0, 16)}` };
    if (!(await branchExists(repo, br))) return { ok: false, reason: `нет ветки ${br}` };

    // рабочая копия: удалена — создаём заново от ветки (без вливания main: его делаем ниже сами)
    let wt: string;
    try {
      const r = await ensureTaskWorktree(repo, id, { setup: project.setup, clone_paths: project.clone_paths ?? [] });
      if (r.stopped) return { ok: false, reason: "подготовка рабочей копии остановлена" };
      if (r.setupError) {
        await git(repo, ["worktree", "remove", "--force", r.path]);
        return { ok: false, reason: `не удалось подготовить рабочую копию: ${r.setupError.slice(0, 500)}. Исправь setup в настройках проекта` };
      }
      wt = r.path;
      if (r.created) board.note(pid, id, "sheber", `рабочая копия задачи создана заново от ветки ${br}`);
    } catch (e) {
      return { ok: false, reason: `нет рабочей копии: ${e instanceof Error ? e.message : String(e)}` };
    }

    await git(wt, ["merge", "--abort"]);
    if (!(await isClean(wt))) return { ok: false, reason: "в рабочей копии задачи незакоммиченные изменения" };
    const head = await git(wt, ["rev-parse", "HEAD"]);
    const mainSha = await git(repo, ["rev-parse", "refs/heads/" + main]);
    if (head.code !== 0 || mainSha.code !== 0) return { ok: false, reason: "не удалось прочитать коммиты ветки и основной ветки" };
    const orig = head.stdout.trim();
    const theirs = mainSha.stdout.trim();

    // откат: ветка — к исходному коммиту, слияние в процессе снимаем
    const rollback = async () => {
      await git(wt, ["merge", "--abort"]);
      await git(wt, ["reset", "--hard", "-q", orig]);
    };
    const fail = async (reason: string): Promise<ResolveResult> => {
      await rollback();
      return { ok: false, reason };
    };

    const m = await git(wt, ["merge", "--no-edit", "-m", `Merge ${main} into ${br}`, "refs/heads/" + main]);
    let files: string[] = [];
    let cost = 0;
    if (m.code !== 0) {
      const u = await git(wt, ["diff", "--name-only", "--diff-filter=U"]);
      files = u.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
      if (files.length === 0) return fail(`git merge ${main} не удался: ${(m.stderr || m.stdout).trim().slice(0, 200)}`);

      const fast = doneCheck({ check: task.check, checkFast: project.check_fast ?? "", mainBranch: main });
      const taskFile = taskFilePath(repo, id);
      const ac = new AbortController();
      const outer = deps.signal?.();
      const signal = outer ? AbortSignal.any([ac.signal, outer]) : ac.signal;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, timeoutMs);
      const job: EngineJob = {
        role: "worker",
        agent: RESOLVE_AGENT,
        taskId: id,
        taskFile,
        cwd: wt,
        prompt: resolvePrompt({ taskId: id, cwd: wt, mainBranch: main, files, check: fast.command, taskFile }),
        maxTurns: RESOLVE_MAX_TURNS,
        mainBranch: main,
        allowedCommands: project.commands ?? [],
        session: noteOnly(board, pid, id),
        signal,
      };
      if (te.model) job.model = te.model;
      const run = insertRun(db, {
        project_id: pid,
        task_id: id,
        agent: RESOLVE_AGENT,
        role: "worker",
        engine: te.engine,
        ...(te.model ? { model: te.model } : {}),
        started: nowSecond(),
        model_source: "task",
        model_reason: "разрешение конфликта: движок и модель последнего запуска задачи",
      });
      bus.emit({ type: "run.started", run });
      board.note(pid, id, "sheber", `конфликт с ${main} в ${files.length} ${filesWord(files.length)} — разрешает агент (${te.engine}${te.model ? ` ${te.model}` : ""}, до ${RESOLVE_MAX_TURNS} ходов и ${minutes(timeoutMs)} мин)`);
      let usage: Extract<EngineEvent, { type: "usage" }> | null = null;
      let exit: number | null = null;
      let endError = "";
      try {
        for await (const ev of adapter.run(job)) {
          bus.emit({ type: "run.event", run_id: run.id, project_id: pid, task_id: id, event: ev });
          if (ev.type === "usage") usage = ev;
          else if (ev.type === "end") {
            exit = ev.exit_code;
            endError = ev.error ?? "";
            break;
          }
        }
      } catch (e) {
        exit = 1;
        endError = e instanceof Error ? e.message : String(e);
      } finally {
        clearTimeout(timer);
      }
      const seconds = Math.max(0, Math.round((Date.now() - t0) / 1000));
      let saved = null;
      if (usage) {
        const priced = priceUsage(usage, getModelByKey(db, engineProvider(te.engine), usage.model));
        cost = priced.cost_usd;
        const { type: _t, ...fields } = usage;
        saved = { run_id: run.id, ...fields, cost_usd: priced.cost_usd, cost_source: priced.cost_source };
        insertUsage(db, saved);
        const t = getTask(db, pid, id);
        if (t) {
          const total = Math.round((t.cost + priced.cost_usd) * 100) / 100;
          const tokens = t.tokens + usage.input + usage.output + usage.cache_read + usage.cache_write;
          bus.emit({ type: "task.changed", project_id: pid, task: updateTask(db, pid, id, { cost: total, tokens }) });
          const shown = { ...saved, cost_usd: Math.round(saved.cost_usd * 10000) / 10000 };
          board.note(pid, id, RESOLVE_AGENT, `расход разрешения конфликта: ${usageLine(te.engine, shown, seconds)}`, "usage");
        }
      }
      const status = signal.aborted ? "stopped" : usage ? usage.status : "error";
      const done = finishRun(db, run.id, { finished: nowSecond(), status, exit_code: exit, seconds });
      bus.emit({ type: "run.finished", run: done, usage: saved });

      if (timedOut) return fail(`агент не уложился в ${minutes(timeoutMs)} мин`);
      if (outer?.aborted) return fail("сервис остановлен");
      if (exit !== 0 && !usage) return fail(`движок ${te.engine} завершился с кодом ${exit ?? "—"}${endError ? `: ${endError.slice(0, 200)}` : ""}`);

      if ((await git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0) return fail("слияние не закоммичено");
      const now = (await git(wt, ["rev-parse", "HEAD"])).stdout.trim();
      if (now === orig || (await git(wt, ["merge-base", "--is-ancestor", theirs, "HEAD"])).code !== 0) {
        return fail(`коммита слияния с ${main} нет`);
      }
      const left = await markerFiles(wt, files);
      if (left.length > 0) return fail(`маркеры конфликта остались: ${left.join(", ")}`);
      if (!(await isClean(wt))) return fail("после агента в рабочей копии незакоммиченные изменения");

      const c = await runCheck(wt, fast.command, { kind: fast.kind, limit: () => getCheckSlots(db, fast.kind) });
      if (!c.ok) return fail(`быстрая проверка после разрешения не прошла${c.failed?.length ? `: ${c.failed.slice(0, 3).join("; ")}` : ""}`);
    } else {
      // конфликт был только в копии слияния (основная ветка ушла вперёд): влили чисто — проверяем быстро
      const fast = doneCheck({ check: task.check, checkFast: project.check_fast ?? "", mainBranch: main });
      const c = await runCheck(wt, fast.command, { kind: fast.kind, limit: () => getCheckSlots(db, fast.kind) });
      if (!c.ok) return fail("быстрая проверка после вливания основной ветки не прошла");
      return { ok: true, note: `${main} влита в ветку без конфликтов` };
    }

    const n = files.length;
    const usd = Math.round(cost * 100) / 100;
    return { ok: true, note: `конфликт в ${n} ${filesWord(n)} — решён агентом за ${minutes(Date.now() - t0)} мин, $${usd}` };
  };
}
