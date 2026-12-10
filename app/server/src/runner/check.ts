import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { keepAwake as sharedKeepAwake } from "./keep-awake.ts";
import type { KeepAwake } from "./keep-awake.ts";
import type { SandboxMode } from "@sheberhana/shared";
import { allowUnsandboxed, probeSandbox, SANDBOX_EXEC, sandboxed } from "../engines/sandbox.ts";
import { currentSandboxMode } from "../engines/sandbox-strict.ts";
import { sheberhanaHome } from "../home.ts";
import { registerProcess } from "../memory/runtime.ts";
import { acquireCheckSlot, DEFAULT_CHECK_SLOTS, DEFAULT_FAST_CHECK_SLOTS, type CheckKind } from "./check-slots.ts";

export interface CheckResult {
  ok: boolean;
  skipped: boolean;
  output: string;
  /** Упавшие тесты из всего вывода (не только из хвоста): строки «✖ …», «× …», «FAIL …», «not ok …». */
  failed?: string[];
  /** Файлы, прошедшие единственный отдельный повтор; для журнала закрытия задачи. */
  flaky?: string[];
}

/** Чья проверка: только связь для учёта памяти, без cwd и команды. */
export interface CheckOwner {
  project_id?: number | null;
  task_id?: string | null;
  runner?: string | null;
  run_id?: number | null;
}

export interface RunCheckOptions {
  /** Владелец проверки для учёта памяти (memory/runtime.ts); без него проверка — самостоятельная, с безопасной меткой. */
  owner?: CheckOwner;
  env?: Record<string, string>;
  timeoutMs?: number;
  lines?: number;
  signal?: AbortSignal;
  /** Вид проверки: полная ждёт слот check_slots, быстрая — свой лимит fast_check_slots. По умолчанию полная. */
  kind?: CheckKind;
  /** Текущий лимит одновременных проверок этого вида (читается при каждом освобождении слота). */
  limit?: () => number;
  /** Проверка встала в очередь: сколько проверок впереди. Вызывается один раз, только если пришлось ждать. */
  onQueued?: (ahead: number) => void;
  /** Вызывается один раз при завершении: код возврата (null при ошибке запуска или сигнале) и признак таймаута. */
  onExit?: (info: { code: number | null; timedOut: boolean }) => void;
  /** Удержание от сна на время проверки; по умолчанию — общее на сервис. */
  keepAwake?: KeepAwake;
  /** SHEBERHANA_HOME сервиса: её файлы секретов (anthropic-key, token…) команде проверки недоступны. По умолчанию — из окружения сервиса. */
  home?: string;
  /** Путь sandbox-exec (sandbox.ts; в тестах — несуществующий или настоящий). */
  sandboxExec?: string;
  /** Сервис уже в песочнице sheberhana (sandbox.ts, по умолчанию — маркер SHEBERHANA_SANDBOXED=1); для тестов. */
  sandboxInside?: boolean;
  /** Нет sandbox-exec — запускать без песочницы (sandbox.ts). По умолчанию — SHEBERHANA_ALLOW_UNSANDBOXED=1 у сервиса. */
  allowUnsandboxed?: boolean;
  /** Режим песочницы этой проверки; по умолчанию — настройка sandbox_mode на момент запуска (currentSandboxMode). */
  sandboxMode?: SandboxMode;
}

let checkSeq = 0;

/** Регистрация запущенной группы проверки как check; ключ уникален на каждый запуск (повторы тоже). */
function registerCheck(pid: number, owner: CheckOwner | undefined): () => void {
  const key = `check:${++checkSeq}`;
  const taskId = owner?.task_id ?? null;
  try {
    return registerProcess({
      kind: "check",
      key,
      name: taskId ? `Проверка · ${taskId}`.slice(0, 120) : "Проверка",
      project_id: owner?.project_id ?? null,
      runner: owner?.runner ?? null,
      run_id: owner?.run_id ?? null,
      task_id: taskId,
    }, pid);
  } catch {
    return () => {};
  }
}

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

/** Хвост вывода проверки: \r → перевод строки, без пустых строк и строк прогресса, последние N строк по 300 символов. */
export function trimOutput(raw: string, lines = 30): string {
  const kept = raw
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim() !== "" && !/^[0-9]+:[0-9]+ \+[0-9]+/.test(l));
  return (lines > 0 ? kept.slice(-lines) : [])
    .map((l) => l.slice(0, 300))
    .join("\n");
}

const FAILED_MAX = 10;

/**
 * Упавшие тесты по всему выводу проверки: node:test (`✖ имя`, `not ok N - имя`), vitest (`× имя`, `FAIL файл > имя`).
 * Хвост вывода — обычно итоговая сводка без имён, поэтому имена ищутся во всём выводе. Не больше 10, без повторов.
 */
export function failedTests(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n").split("\n")) {
    const m = /^\s*(?:✖|×|FAIL\s|not ok \d+ - )\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    // «✖ failing tests:» — заголовок итогового списка node:test, не тест
    const name = (m[1] as string).replace(/\s*\(\d+(?:\.\d+)?m?s\)$/, "").slice(0, 200);
    if (/^failing tests:?$/i.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= FAILED_MAX) break;
  }
  return out;
}

/** Отказ вложенной песочницы в выводе проверки: sandboxed() (engines/sandbox.ts) печатает его и выходит кодом 71. */
export const NESTED_SANDBOX_MARK = "sandbox-exec не применяется — процесс уже в песочнице";

const testName = (line: string): string | null => {
  const m = /^\s*(?:✖|×|FAIL\s|not ok \d+ - )\s*(.+?)\s*$/.exec(line);
  if (!m) return null;
  return (m[1] as string).replace(/\s*\(\d+(?:\.\d+)?m?s\)$/, "").slice(0, 200);
};

/**
 * Класс «вложенная песочница»: каждый упавший тест упал из-за отказа вложенного sandbox-exec — в блоке его
 * падения (строки до следующего результата теста) есть маркер отказа. Возвращает упавшие тесты класса;
 * null — не класс: имён упавших тестов нет, маркера в выводе нет или хотя бы одно падение без маркера.
 */
export function nestedSandboxFailures(output: string, failed: string[]): string[] | null {
  if (failed.length === 0 || !output.includes(NESTED_SANDBOX_MARK)) return null;
  const lines = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n").split("\n");
  const isResult = (line: string): boolean => testName(line) !== null || /^\s*(?:✔|✓|ok \d+\b|PASS\b)/.test(line);
  const nested = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const name = testName(lines[i]!);
    if (name === null || !failed.includes(name)) continue;
    for (let j = i + 1; j < lines.length && !isResult(lines[j]!); j++) {
      if (lines[j]!.includes(NESTED_SANDBOX_MARK)) {
        nested.add(name);
        break;
      }
    }
  }
  return failed.every((f) => nested.has(f)) ? failed : null;
}

function cleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("SHEBERHANA_") || k.startsWith("SHEBER_")) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

/** Только явные места отказа, не произвольные пути из стека или названий тестов. */
function retryFiles(dir: string, raw: string): { file: string; cwd: string; command: string }[] {
  const names = new Map<string, boolean>();
  const clean = raw.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  if (/\berror TS\d+:|\bTSError\b/.test(clean)) return [];
  // Typecheck мог завершиться без диагностики TS (например, процесс убит).
  const lastFailure = Math.max(clean.lastIndexOf("test at "), clean.lastIndexOf("FAIL "), clean.lastIndexOf("not ok "));
  if (/^(?:> .*\btypecheck\b|> tsc\b|\$ .*\btypecheck\b)/m.test(clean.slice(lastFailure))) return [];
  for (const line of clean.split(/\r?\n/)) {
    const node = /^\s*test at (.+\.(?:test|spec)\.[cm]?[jt]sx?):\d+(?::\d+)?\s*$/.exec(line);
    const vitest = /^\s*FAIL\s+(.+?\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s|$)/.exec(line);
    const tap = /^\s*location: ['"](.+\.(?:test|spec)\.[cm]?[jt]sx?):\d+(?::\d+)?['"]/.exec(line);
    const name = (node ?? vitest ?? tap)?.[1];
    if (name) names.set(name, Boolean(vitest));
  }
  const root = fs.realpathSync(dir);
  const result = new Map<string, { file: string; cwd: string; command: string }>();
  for (const [name, vitest] of names) {
    const candidates = new Set<string>();
    const bases = [dir, path.join(dir, "app")].flatMap((base) => [base, ...["server", "shared", "web"].map((p) => path.join(base, p))]);
    for (const base of bases) {
      try {
        const file = fs.realpathSync(path.resolve(base, name));
        if (file.startsWith(root + path.sep) && fs.statSync(file).isFile()) candidates.add(file);
      } catch { /* несуществующий или недоступный путь — не угадываем */ }
    }
    if (candidates.size !== 1) return [];
    const file = [...candidates][0]!;
    let cwd = path.dirname(file);
    while (cwd !== root && !fs.existsSync(path.join(cwd, "package.json"))) cwd = path.dirname(cwd);
    const command = vitest
      ? `npm exec --no -- vitest run ${quote(file)} --maxWorkers=1`
      : `node --test --test-concurrency=1 ${quote(file)}`;
    result.set(file, { file, cwd, command });
  }
  return [...result.values()];
}

async function checkWithRetry(dir: string, command: string, opts: RunCheckOptions): Promise<CheckResult> {
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let exit = { code: null as number | null, timedOut: false };
  let raw = "";
  const run = (cwd: string, cmd: string) => execCheck(cwd, cmd, {
    ...opts, timeoutMs: Math.max(1, deadline - Date.now()), onExit: (info) => { exit = info; },
  }, (text) => { raw = text; });
  try {
    const first = await run(dir, command);
    if (first.ok || exit.code === null || exit.timedOut || opts.signal?.aborted || Date.now() >= deadline) return first;
    // Усечённый вывод не доказывает отсутствие других отказов; typecheck не повторяем.
    if (raw.length >= 1_000_000 || /(?:^|\s)(?:tsc|typecheck)(?:\s|$)/.test(command) && !/npm test|--test|check:/.test(command)) return first;
    const files = retryFiles(dir, raw);
    if (!files.length) return first;
    for (const f of files) {
      if (opts.signal?.aborted || Date.now() >= deadline) return first;
      const retry = await run(f.cwd, f.command);
      if (!retry.ok) return { ...first, output: `${first.output}\nповтор ${f.file}:\n${retry.output}` };
    }
    // Проверка из нескольких шагов (check:related, «npm test && …») останавливается на первом упавшем, и шаги после него
    // не запускались: отдельный повтор доказывает только нестабильность файлов, поэтому проверка целиком идёт ещё раз.
    if (opts.signal?.aborted || Date.now() >= deadline) return first;
    const again = await run(dir, command);
    if (!again.ok) return { ...again, output: `упавшие файлы прошли при отдельном повторе, но повтор всей проверки не прошёл:\n${again.output}` };
    const flaky = files.map((f) => path.relative(fs.realpathSync(dir), f.file));
    return { ok: true, skipped: false, output: `нестабильные тесты: ${flaky.join("; ")} — прошли при отдельном повторе, повтор всей проверки прошёл`, flaky };
  } finally {
    opts.onExit?.(exit);
  }
}

export async function runCheck(dir: string, command: string, opts: RunCheckOptions = {}): Promise<CheckResult> {
  if (!command || command.trim() === "") return { ok: true, skipped: true, output: "" };
  const kind = opts.kind ?? "full";
  const limit = opts.limit ?? (() => (kind === "fast" ? DEFAULT_FAST_CHECK_SLOTS : DEFAULT_CHECK_SLOTS));
  let ticket;
  try {
    ticket = await acquireCheckSlot(kind, limit, { onQueued: opts.onQueued, signal: opts.signal });
  } catch {
    return { ok: false, skipped: false, output: "проверка прервана" };
  }
  try {
    // таймаут считается отсюда — с начала самой проверки, а не с постановки в очередь
    return await (opts.keepAwake ?? sharedKeepAwake).during(() => checkWithRetry(dir, command, opts));
  } finally {
    ticket.release();
  }
}

async function execCheck(dir: string, command: string, opts: RunCheckOptions, collected: (raw: string) => void): Promise<CheckResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const lines = opts.lines ?? 30;
  // проба асинхронная и одна на процесс: дождавшись её, sandboxed() откажет в чужой песочнице понятной ошибкой
  // отказ пробы (сбой spawn) не роняет проверку: sandboxed() обернёт команду, проба повторится при следующей проверке
  await probeSandbox(opts.sandboxExec ?? SANDBOX_EXEC).catch(() => "failed");

  return new Promise((resolve) => {
    // Код тестов пишет агент, а запускает сервис: в той же песочнице, что и агент, иначе тест прочитает
    // <SHEBERHANA_HOME>/anthropic-key или token и выведет их в отчёт проверки. home — из окружения сервиса, до очистки SHEBERHANA_*.
    const env = cleanEnv(opts.env);
    let cmd: ReturnType<typeof sandboxed>;
    try {
      cmd = sandboxed("bash", ["-c", command], {
        home: opts.home ?? sheberhanaHome(process.env),
        env,
        cwd: dir,
        allowUnsandboxed: opts.allowUnsandboxed ?? allowUnsandboxed(process.env),
        ...(opts.sandboxExec !== undefined ? { sandboxExec: opts.sandboxExec } : {}),
        ...(opts.sandboxInside !== undefined ? { inside: opts.sandboxInside } : {}),
        // sandbox_mode = strict: запись только в рабочую копию (и список sandbox-strict.ts), база и ключи закрыты
        ...((opts.sandboxMode ?? currentSandboxMode()) === "strict" ? { strict: { cwd: dir } } : {}),
      });
    } catch (e) {
      // нет sandbox-exec (без SHEBERHANA_ALLOW_UNSANDBOXED=1) или bash не нашёлся: проверку без песочницы не запускаем
      opts.onExit?.({ code: null, timedOut: false });
      resolve({ ok: false, skipped: false, output: e instanceof Error ? e.message : String(e) });
      return;
    }
    const child = spawn(cmd.bin, cmd.args, {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    // сбой spawn (нет pid) — не процесс; очищается в finish на error/exit/abort/timeout
    const unregister = child.pid !== undefined ? registerCheck(child.pid, opts.owner) : () => {};
    let raw = "";
    let abortNote = "";
    let timedOut = false;
    let settled = false;
    const collect = (b: Buffer) => {
      raw += b.toString("utf8");
      // не держим в памяти бесконечный вывод: хвоста в 1 МБ с запасом хватит
      if (raw.length > 2_000_000) raw = raw.slice(-1_000_000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* уже завершён */
        }
      }
    };

    const finish = (ok: boolean, code: number | null = null) => {
      if (settled) return;
      settled = true;
      unregister();
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      // потомки могли пережить основной процесс — добиваем группу
      killGroup();
      let output = trimOutput(raw, lines);
      if (abortNote) output = output ? `${output}\n${abortNote}` : abortNote;
      opts.onExit?.({ code, timedOut });
      const passed = ok && !abortNote;
      const failed = passed ? [] : failedTests(raw);
      collected(raw);
      resolve({ ok: passed, skipped: false, output, ...(failed.length ? { failed } : {}) });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      const min = timeoutMs / 60000;
      abortNote = `проверка прервана: дольше ${Number.isInteger(min) ? min : Number(min.toFixed(2))} мин`;
      killGroup();
    }, timeoutMs);

    const onAbort = () => {
      abortNote = "проверка прервана";
      killGroup();
    };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (e) => {
      raw += `\n${e.message}`;
      finish(false);
    });
    child.on("close", (code) => finish(code === 0, code));
  });
}
