import fs from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { PrioritySchema, isFreeScope } from "@sheberhana/shared";
import type { EngineEvent, Priority, RunStep, Task } from "@sheberhana/shared";
import type { Board, DoneRules } from "../core/board.ts";
import { changedFiles, loadWorkflow, runHook } from "../core/workflow.ts";
import { BoardError } from "../core/errors.ts";
import { scopesOverlap } from "../core/rules.ts";
import { parseTaskFile } from "../core/taskfile.ts";
import { getProject } from "../db/projects.ts";
import { indexStats, searchRunDocs } from "../db/run-search.ts";
import { getTask, listTasks } from "../db/tasks.ts";
import type { DiscoverInput, EngineSession } from "../engines/types.ts";
import { isClean } from "../git/worktree.ts";
import { git } from "../git/exec.ts";
import { runCheck } from "./check.ts";

// Isolated by service database; never persisted or recovered for dead processes.
const steps = new WeakMap<DatabaseSync, Map<number, { projectId: number; taskId: string; step: RunStep }>>();

export function setRunStep(db: DatabaseSync, runId: number, projectId: number, taskId: string, step: RunStep | null): void {
  if (!step) { steps.get(db)?.delete(runId); return; }
  let live = steps.get(db);
  if (!live) { live = new Map(); steps.set(db, live); }
  live.set(runId, { projectId, taskId, step });
}

export function getRunStep(db: DatabaseSync, runId: number): RunStep | undefined {
  return steps.get(db)?.get(runId)?.step;
}

export function taskRunStep(db: DatabaseSync, projectId: number, taskId: string): { last_step?: RunStep } {
  const live = [...(steps.get(db)?.entries() ?? [])]
    .filter(([, s]) => s.projectId === projectId && s.taskId === taskId)
    .sort(([a], [b]) => b - a);
  return live[0] ? { last_step: live[0][1].step } : {};
}

/** Only allow path-shaped metadata; never copy a file body, search query or tool result. */
function stepPath(text: string): string {
  const first = text.split(/[\r\n,]/, 1)[0]!.trim();
  return /^(?:\/?[\w.@-]+\/)*[\w.@-]+$/.test(first) ? first : "";
}

/** Shell arguments can contain arbitrary secrets. Show only known command forms, omit the rest. */
function stepCommand(text: string): string {
  const simple = text.split(/[\r\n;&|<>]/, 1)[0]!.trim();
  const npm = /^(npm|pnpm|yarn) (test|ci|install|run [\w:-]+)(?=\s|$)/.exec(simple);
  if (npm) return npm[0];
  const git = /^git (status|diff|add|commit|log|show|fetch|pull|push|merge|checkout)(?=\s|$)/.exec(simple);
  if (git) return git[0];
  const executable = /^(node|python3?|bash|sh|curl|wget|npx|make|cargo|go|pytest)(?=\s|$)/.exec(simple);
  return executable ? executable[0] : "команду";
}

export function eventRunStep(event: EngineEvent, at: string): RunStep | undefined {
  const make = (kind: RunStep["kind"], text: string): RunStep => ({ kind, text: text.length > 80 ? text.slice(0, 79) + "…" : text, at });
  if (event.type === "text") return make("think", "обдумывает задачу");
  if (event.type !== "step") return undefined;
  const tool = (event.tool ?? "").toLowerCase();
  if (["askuserquestion", "request_user_input", "ask_user"].includes(tool) ||
      (tool === "sheber" && /^ask(?:\s|$)/.test(event.text)) ||
      (["bash", "shell", "run_command", "exec_command"].includes(tool) && /^\S*\bsheber ask\s/.test(event.text))) {
    return make("ask", "ждёт ответа владельца");
  }
  if (["read", "read_file", "view_file", "readfile", "write", "edit", "write_to_file", "replace_file_content", "file_change", "apply_patch"].includes(tool)) {
    const read = ["read", "read_file", "view_file", "readfile"].includes(tool);
    const path = stepPath(tool === "file_change" ? event.text.replace(/^(?:add|update|delete|edit)\s+/, "") : event.text);
    return make(read ? "read" : "edit", `${read ? "читает" : "меняет"} ${path || "файл"}`);
  }
  if (["bash", "shell", "run_command", "exec_command", "git"].includes(tool)) {
    const read = /^(?:cat|head|tail)\s+([^\s;&|<>]+)$/.exec(event.text.trim());
    if (read && stepPath(read[1]!)) return make("read", `читает ${read[1]}`);
    return make("run", `запускает ${stepCommand(event.text)}`);
  }
  return make("other", "выполняет шаг инструмента");
}

// Действия модели над доской (`sheber note/hold/done/approve/reject` в kit/) — прямо в board.
// Отказ доски (BoardError) — ответ {ok: false, message}, а не исключение: модель читает его и решает сама.

/** Жёсткий потолок проверки при done: страховка поверх бюджета check:related. */
export const DONE_CHECK_TIMEOUT_MS = 5 * 60_000;

/** Потолок проверки при done: undefined — DONE_CHECK_TIMEOUT_MS, null — без потолка (прежний таймаут check.ts). */
export function doneCheckTimeoutMs(o: { doneTimeoutMs?: number | null }): number | undefined {
  return o.doneTimeoutMs === null ? undefined : (o.doneTimeoutMs ?? DONE_CHECK_TIMEOUT_MS);
}

export interface SessionOptions {
  /** База сервиса: нужна для expand-scope (проверка пересечений) и discover (создание задачи). */
  db?: DatabaseSync;
  board: Board;
  projectId: number;
  taskId: string;
  agent: string;
  /** Файл задачи, который правит модель: из него при закрытии забирается body. */
  taskFile: string;
  worktree: string;
  /** Команда проверки задачи (поле check). */
  check: string;
  /** Быстрая проверка проекта (check_fast): задана — на закрытии идёт она вместо check. */
  checkFast?: string;
  /** Основная ветка проекта: подставляется в {main} шаблона check_fast. */
  mainBranch?: string;
  /** Потолок проверки при done: undefined — DONE_CHECK_TIMEOUT_MS, null — без потолка (сборочная подзадача роя). */
  doneTimeoutMs?: number | null;
  /** Закрывать на проверку по умолчанию. */
  review: boolean;
  /** Текущий лимит одновременных проверок по виду (настройки check_slots / fast_check_slots). */
  checkLimit?: (kind: "full" | "fast") => number;
  /** Исполнитель сам запустит линзы после запуска: сложная задача закрывается с флагом lenses_pending. */
  lenses?: boolean;
}

type Answer = { ok: boolean; message: string };

async function answer(fn: () => Answer | Promise<Answer>): Promise<Answer> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof BoardError) return { ok: false, message: e.message };
    throw e;
  }
}

/** body из файла задачи; файла нет или раздела «Цель» нет — null. */
export async function readTaskBody(file: string): Promise<string | null> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
  const { body } = parseTaskFile(text);
  return body.trim() === "" ? null : body;
}

/** Команда закрытия задачи: check_fast (с подстановкой {main}), если задан, иначе check. */
export function doneCheck(o: { check: string; checkFast?: string; mainBranch?: string }): { kind: "fast" | "full"; command: string } {
  const fast = (o.checkFast ?? "").trim();
  if (fast === "") return { kind: "full", command: o.check };
  return { kind: "fast", command: fast.replaceAll("{main}", o.mainBranch || "main") };
}

/**
 * Правила закрытия из WORKFLOW.md главной ветки: читаются через git из рабочей копии (refs общие с репозиторием),
 * поэтому правка файла в ветке задачи не действует. Файла нет — null, закрытие как раньше.
 */
/**
 * В ветке рабочей копии есть коммиты сверх главной ветки (done задачи на доверии). git не ответил (нет главной ветки,
 * не репозиторий) или папка стоит на самой главной ветке (рабочей копии задачи нет — ручной done через API) — true:
 * не отказывать в закрытии из-за того, что сравнить не с чем.
 */
export async function hasBranchCommits(worktree: string, mainBranch: string): Promise<boolean> {
  const head = await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (head.code !== 0 || head.stdout.trim() === mainBranch) return true;
  const r = await git(worktree, ["rev-list", "--count", `${mainBranch}..HEAD`]);
  if (r.code !== 0) return true;
  return r.stdout.trim() !== "0";
}

export async function doneRules(worktree: string, mainBranch: string): Promise<DoneRules | null> {
  const parsed = await loadWorkflow(worktree, mainBranch);
  if (!parsed) return null;
  return {
    workflow: parsed.workflow,
    errors: parsed.errors,
    changed: () => changedFiles(worktree, mainBranch),
    hook: (command) => runHook(worktree, command),
  };
}

const CYRILLIC_MAP: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z",
  и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r",
  с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch",
  ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

/** Заголовок задачи → короткий ASCII-суффикс для ID (`SPR-<sprint>-<AREA>-<SLUG>`). */
export function titleToSlug(title: string): string {
  let ascii = "";
  for (const ch of title.toLowerCase()) ascii += CYRILLIC_MAP[ch] ?? ch;
  const slug = ascii
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
    .replace(/_+$/g, "");
  return slug || "DISCOVERED";
}

/** Относительный путь для scope: убирает ведущее `./`, запрещает пустое, `-`, абсолютные пути и `..`. */
export function normalizeScopePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "-" || /[\r\n\0]/.test(trimmed)) {
    throw new BoardError("bad_request", `неверный путь scope «${raw}»`);
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new BoardError("bad_request", `путь scope должен быть относительным: «${trimmed}»`);
  }
  const normalized = trimmed.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (normalized === "" || normalized === "." || normalized === "-" || /(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
    throw new BoardError("bad_request", `неверный путь scope «${raw}»`);
  }
  return normalized;
}

function looseNormalize(p: string): string {
  return p.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}

export interface TaskActionDeps {
  db: DatabaseSync;
  board: Board;
  projectId: number;
  taskId: string;
  who?: string;
}

/**
 * Расширение scope активной задачи свободным путём без паузы.
 * Если путь пересекается со scope другой задачи в `work` или `review` (кроме append_only) — конфликт с причиной.
 */
export function expandTaskScope(
  deps: TaskActionDeps,
  input: { path: string; reason: string },
): { ok: true; path: string; task: Task; message: string } {
  const { db, board, projectId, taskId } = deps;
  const project = getProject(db, projectId);
  if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  const task = getTask(db, projectId, taskId);
  if (!task) throw new BoardError("not_found", `${taskId} не найдена`);
  if (task.status !== "work") {
    throw new BoardError("conflict", `${taskId} не в work/ — расширить scope можно только у задачи в работе`);
  }
  const cleanPath = normalizeScopePath(input.path);
  const cleanReason = input.reason.trim();
  if (cleanReason === "") throw new BoardError("bad_request", 'expand-scope: нужна причина (--reason "…")');

  if (task.scope.some((p) => looseNormalize(p) === cleanPath)) {
    return { ok: true, path: cleanPath, task, message: `${taskId}: путь ${cleanPath} уже в scope` };
  }

  const appendOnly = (project.append_only ?? []).map((p) => looseNormalize(p)).filter(Boolean);
  const mine = appendOnly.includes(cleanPath) ? [] : [cleanPath];
  if (mine.length > 0) {
    const all = listTasks(db, projectId);
    for (const status of ["work", "review"] as const) {
      for (const other of all) {
        if (other.id === task.id || other.status !== status) continue;
        if (isFreeScope(other.scope)) continue;
        const otherScope = appendOnly.length === 0
          ? other.scope
          : other.scope.filter((p) => !appendOnly.includes(looseNormalize(p)));
        if (scopesOverlap(mine, otherScope)) {
          throw new BoardError(
            "conflict",
            `путь ${cleanPath} занят задачей ${other.id} (${other.status}) — расширить scope нельзя`,
          );
        }
      }
    }
  }

  const nextScope = isFreeScope(task.scope) ? [cleanPath] : [...task.scope, cleanPath];
  board.update(projectId, taskId, { scope: nextScope });
  const actor = (deps.who ?? "").trim() || task.owner || "owner";
  board.note(projectId, taskId, actor, `расширен scope: +${cleanPath} — ${cleanReason}`);
  const updated = getTask(db, projectId, taskId)!;
  return { ok: true, path: cleanPath, task: updated, message: `${taskId}: scope расширен (+${cleanPath})` };
}

function formatDiscoveredBody(title: string, rawBody: string | undefined): string {
  const text = (rawBody ?? "").trim();
  if (text !== "" && /^##\s+Цель\b/m.test(text)) return text;
  const goal = text !== "" ? text : title;
  return [
    "## Цель",
    goal,
    "",
    "## Критерии готовности",
    "- [ ] Проблема исправлена и проверена тестом",
    "",
    "## Итог",
    "<!-- Заполняет исполнитель при закрытии -->",
  ].join("\n");
}

/**
 * Создание новой задачи в текущем спринте со ссылкой в журнале `обнаружена из <task_id>`,
 * не прерывая текущую задачу.
 */
export function discoverTask(
  deps: TaskActionDeps,
  input: DiscoverInput,
): { ok: true; task: Task; source_task_id: string; message: string } {
  const { db, board, projectId, taskId } = deps;
  const project = getProject(db, projectId);
  if (!project) throw new BoardError("not_found", `Проект ${projectId} не найден`);
  const source = getTask(db, projectId, taskId);
  if (!source) throw new BoardError("not_found", `${taskId} не найдена`);

  const title = input.title.trim().replace(/\s+/g, " ");
  if (title === "") throw new BoardError("bad_request", "discover: нужен заголовок задачи");

  const scope: string[] = [];
  for (const raw of input.scope ?? []) {
    if (raw.trim() === "") continue;
    const p = normalizeScopePath(raw);
    if (!scope.includes(p)) scope.push(p);
  }

  let priority: Priority = "P2";
  if (input.priority !== undefined && input.priority.trim() !== "") {
    const parsed = PrioritySchema.safeParse(input.priority.trim().toUpperCase());
    if (!parsed.success) throw new BoardError("bad_request", `discover: неверный приоритет «${input.priority}» (нужен P0..P3)`);
    priority = parsed.data;
  }

  let area = /^[A-Z]+$/.test(source.area) ? source.area : "ALL";
  if (input.area !== undefined && input.area.trim() !== "") {
    const a = input.area.trim().toUpperCase();
    if (!/^[A-Z]+$/.test(a)) throw new BoardError("bad_request", `discover: неверная область «${input.area}» (нужна латиница A-Z)`);
    area = a;
  }

  const sprint = Number.isInteger(source.sprint) && source.sprint >= 0 ? source.sprint : 1;
  const slug = titleToSlug(title);
  let id = `SPR-${sprint}-${area}-${slug}`;
  for (let n = 2; getTask(db, projectId, id); n++) {
    id = `SPR-${sprint}-${area}-${slug}_${n}`;
  }

  const created = board.create(projectId, {
    id,
    title,
    priority,
    scope,
    body: formatDiscoveredBody(title, input.body),
  });
  const actor = (deps.who ?? "").trim() || source.owner || "owner";
  board.note(projectId, created.id, actor, `обнаружена из ${source.id}`);
  board.note(projectId, source.id, actor, `обнаружена задача ${created.id}: ${created.title}`);
  const fresh = getTask(db, projectId, created.id)!;
  return {
    ok: true,
    task: fresh,
    source_task_id: source.id,
    message: `создана задача ${fresh.id} (обнаружена из ${source.id})`,
  };
}

/** Предел строк ответа sheber search. */
export const SEARCH_MAX_LINES = 10;

/** Текст для модели: «ID · статус · заголовок · файлы · итог», не больше 10 строк; пустой индекс и «ничего» — прямо так. */
export function searchRuns(db: DatabaseSync, projectId: number, query: string, limit?: number): { ok: boolean; message: string } {
  const q = query.trim();
  if (q === "") return { ok: false, message: 'search: нужен запрос, например: sheber search "слова из задачи"' };
  if (indexStats(db, projectId).indexed === 0) return { ok: true, message: "индекс прошлых запусков пока пуст — искать нечего" };
  const n = Math.min(Math.max(limit ?? SEARCH_MAX_LINES, 1), SEARCH_MAX_LINES);
  const { hits } = searchRunDocs(db, projectId, { q, limit: n });
  if (hits.length === 0) return { ok: true, message: `по запросу «${q}» ничего не найдено` };
  const one = (s: string) => s.replace(/\s+/g, " ").trim();
  const lines = hits.map((h) => {
    const id = h.taskId ?? (h.runId !== null ? `запуск ${h.runId}` : "—");
    const files = h.files.length > 0 ? h.files.slice(0, 5).join(", ") : "—";
    const outcome = one(h.outcome || h.snippet).slice(0, 200) || "—";
    return [id, h.status, one(h.title), files, outcome].join(" · ");
  });
  return { ok: true, message: lines.join("\n") };
}

export function createSession(opts: SessionOptions): EngineSession {
  const { db, board, projectId, taskId, agent, taskFile, worktree } = opts;

  // проверка на закрытии; в журнал — какая шла и сколько секунд
  const check = async () => {
    const { kind, command } = doneCheck(opts);
    const timeoutMs = doneCheckTimeoutMs(opts);
    let timedOut = false;
    const t0 = Date.now();
    const res = await runCheck(worktree, command, {
      owner: { project_id: projectId, task_id: taskId, runner: agent },
      kind,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      limit: opts.checkLimit ? () => opts.checkLimit!(kind) : undefined,
      onQueued: (ahead) => board.note(projectId, taskId, "sheber", `проверка в очереди (${ahead} впереди)`),
      onExit: (info) => { timedOut = info.timedOut; },
    });
    if (!res.skipped) {
      const sec = Math.round((Date.now() - t0) / 1000);
      const what = kind === "fast" ? "быстрая (check_fast)" : "полная (check)";
      board.note(projectId, taskId, "sheber", `проверка ${what} ${res.ok ? "прошла" : "не прошла"} за ${sec} с`);
      if (!res.ok && timedOut && timeoutMs !== undefined) {
        const min = timeoutMs / 60000;
        board.note(
          projectId, taskId, "sheber",
          `проверка ${what} прервана потолком ${Number.isInteger(min) ? min : Number(min.toFixed(2))} мин — сузь проверку или раздели задачу; полный набор — CI`,
        );
      }
    }
    return res;
  };
  return {
    note: (text) =>
      answer(() => {
        board.note(projectId, taskId, agent, text);
        return { ok: true, message: `${taskId}: записано в журнал` };
      }),

    hold: (reason) =>
      answer(() => {
        board.hold(projectId, taskId, reason, "agent");
        return { ok: true, message: `${taskId} → hold: ${reason}` };
      }),

    done: (o) =>
      answer(async () => {
        const body = await readTaskBody(taskFile);
        if (body !== null) board.update(projectId, taskId, { body });
        const res = await board.done(projectId, taskId, {
          review: o?.review ?? opts.review,
          guards: {
            isClean: () => isClean(worktree),
            check,
            rules: () => doneRules(worktree, opts.mainBranch ?? "main"),
            committed: () => hasBranchCommits(worktree, opts.mainBranch ?? "main"),
          },
          ...(opts.lenses ? { lenses: true } : {}),
        });
        let where = res.task.status === "review" ? "закрыта и ждёт проверки" : "закрыта";
        if (res.task.lenses_pending) where += "; после твоего запуска её посмотрят линзы — при замечаниях она вернётся к тебе";
        return { ok: true, message: res.check ? `${taskId} ${where}\n${res.check}` : `${taskId} ${where}` };
      }),

    approve: (text) =>
      answer(() => {
        board.approve(projectId, taskId, agent, text);
        return { ok: true, message: `${taskId} одобрена` };
      }),

    reject: (text) =>
      answer(() => {
        const t = board.reject(projectId, taskId, agent, text);
        return { ok: true, message: `${taskId} возвращена: ${t.status}` };
      }),

    expandScope: (scopePath, reason) =>
      answer(() => {
        if (!db) return { ok: false, message: "expand-scope: база данных недоступна в этой сессии" };
        const res = expandTaskScope({ db, board, projectId, taskId, who: agent }, { path: scopePath, reason });
        return { ok: true, message: res.message };
      }),

    discover: (input) =>
      answer(() => {
        if (!db) return { ok: false, message: "discover: база данных недоступна в этой сессии" };
        const res = discoverTask({ db, board, projectId, taskId, who: agent }, input);
        return { ok: true, message: res.message };
      }),

    search: (query, limit) =>
      answer(() => {
        if (!db) return { ok: false, message: "search: база данных недоступна в этой сессии" };
        return searchRuns(db, projectId, query, limit);
      }),
  };
}
