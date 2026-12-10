import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { EngineEvent } from "@sheberhana/shared";
import { boardScript, Channel, installBoardScript, killGroup, startBoard } from "./board-server.ts";
import { sheberhanaHome } from "../home.ts";
import { starsHelp } from "../ratings/stars.ts";
import { DEFAULT_ACCOUNT_ID } from "@sheberhana/shared";
import type { EngineAccountRef } from "@sheberhana/shared";
import { AccountConfigError, resolveAccountPaths } from "./accounts.ts";
import { accountSecretPaths, linkTargets, secretPaths, toolSecretPaths } from "./sandbox.ts";
import { unwrapShell } from "./tool-text.ts";
import type { EngineAdapter, EngineJob } from "./types.ts";
import { codexResumeArgs, codexResumeOf } from "./codex-resume.ts";

/**
 * Codex CLI (`codex exec --json`, проверено на 0.172.0, 26.11.2026). Формат — по одному JSON-объекту на строку:
 *   {"type":"thread.started","thread_id":"…"}
 *   {"type":"turn.started"}
 *   {"type":"item.started"|"item.updated"|"item.completed","item":{"id":"…","type":…}}
 *     agent_message / reasoning — `text`;
 *     command_execution — `command`, `aggregated_output`, `exit_code`, `status`; file_change — `changes`;
 *     mcp_tool_call — `server`, `tool`, `arguments`; web_search — `query`; todo_list — `items`;
 *     error — `message`: НЕ фатальная (предупреждения из ~/.codex/config.toml приходят до turn.started).
 *   {"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","cache_write_input_tokens","output_tokens","reasoning_output_tokens"}}
 *   {"type":"turn.failed","error":{"message"}}
 *   {"type":"error","message":"…"}                — фатальная ошибка верхнего уровня
 * Конец с ошибкой — только turn.failed, `error` верхнего уровня или ненулевой код выхода.
 * Цену CLI не сообщает — сервис считает по каталогу.
 *
 * Запрос передаём через stdin (последний аргумент `-`) и сразу закрываем поток: иначе CLI ждёт ввод.
 *
 * Права — именованные профили codex вместо `--sandbox`: `sheberhana_worker` (как workspace-write: рабочая копия, папка
 * задачи и git-dir через `--add-dir`, сеть ради доски) и `sheberhana_reader` (как read-only: проверяющий и lead).
 * Профиль закрывает командам агента секреты сервиса (SECRET_FILES в sandbox.ts) и auth.json codex — `"<путь>" = "none"`.
 * Песочницу sandbox.ts не ставим: внутри неё Seatbelt codex падает, а отключать его нельзя (решение владельца 02.12.2026).
 * Профиль задаётся только аргументами `-c`: config.toml сервис не трогает, параллельные запуски не делят файл.
 *
 * Доска — общая, в board-server.ts: скрипт `sheber` рядом с файлом задачи и одноразовый адрес 127.0.0.1; адрес и токен —
 * только в окружении процесса codex. Умолчание codex (вычищать KEY/SECRET/TOKEN) выключено: исключаются имена с KEY,
 * SECRET и PASSWORD, прочие *TOKEN* убираются из окружения процесса (кроме SHEBER_BOARD_TOKEN).
 */

export interface CodexAdapterOptions {
  /** Команда codex (в тестах — заглушка). */
  bin?: string;
  /** Окружение сервиса, из которого собирается окружение процесса (без SHEBERHANA_*). */
  env?: NodeJS.ProcessEnv;
  /** Домашняя папка владельца (в тестах — временная); по умолчанию os.homedir(). */
  home?: string;
}

type Usage = Extract<EngineEvent, { type: "usage" }>;

const STOPPED = "остановлен";
const KILL_AFTER_MS = 3000;
export const CODEX_REINSTALL = "Codex CLI не запускается: переустановите npm i -g @openai/codex";

/** Папка настроек codex исполнителя: своя, а не ~/.codex, где лежат личные MCP владельца. */
export function codexHomeDir(home: string): string {
  return path.join(home, ".sheberhana", "codex-home");
}

async function lstatOrNull(p: string) {
  return fs.lstat(p).catch(() => null);
}

/** Профиль прав исполнителя (запись в рабочую копию и `--add-dir`, сеть) и проверяющего/lead (только чтение). */
export const CODEX_WORKER_PROFILE = "sheberhana_worker";
export const CODEX_READER_PROFILE = "sheberhana_reader";

/** Строка TOML в двойных кавычках (форма JSON — допустимая базовая строка TOML). */
const tomlString = (s: string) => JSON.stringify(s);

/**
 * Значение `-c permissions.<профиль>=…`: встроенная таблица TOML.
 * Исполнитель — `:workspace` с сетью (доска), проверяющий — `:read-only` без сети, lead — `:read-only` с сетью и записью
 * только в `writable` (папка плана и файлов задач): без неё lead не клал файлы плана (10.12.2026).
 * Пути `denied` — `"none"`: ни чтения, ни записи для команд, которые запускает codex.
 */
export function codexPermissionsValue(role: EngineJob["role"], denied: string[], writable: string[] = []): string {
  const entries = [
    ...denied.map((p) => `${tomlString(p)} = "none"`),
    ...(role === "lead" ? writable.map((p) => `${tomlString(p)} = "write"`) : []),
  ];
  const fsTable = `{${entries.join(", ")}}`;
  if (role === "worker") return `{extends = ":workspace", filesystem = ${fsTable}, network = {enabled = true}}`;
  if (role === "lead") return `{extends = ":read-only", filesystem = ${fsTable}, network = {enabled = true}}`;
  return `{extends = ":read-only", filesystem = ${fsTable}}`;
}

/** Куда lead пишет: папка плана и папка файлов задач (как у claude-lead: Edit/Write только туда). */
export function codexLeadWritable(job: EngineJob): string[] {
  const dirs: string[] = [];
  if (job.outDir) dirs.push(job.outDir);
  if (job.taskFile) dirs.push(path.dirname(job.taskFile));
  return [...new Set(dirs)];
}

/**
 * Вход codex в CODEX_HOME и его настоящий путь: командам агента недоступны. Ссылка висит — закрыта и её цель;
 * ссылки ещё нет — хватит пути в CODEX_HOME.
 */
export function codexAuthPaths(codexHome: string): string[] {
  const link = path.join(codexHome, "auth.json");
  return [...new Set([link, ...linkTargets(link)])];
}

/**
 * Готовит папку настроек исполнителя: auth.json — символьная ссылка на вход владельца (`~/.codex/auth.json`):
 * копия разошлась бы при обновлении токена. Обычный файл на месте ссылки не трогаем (могут быть свежие токены).
 */
export async function prepareCodexHome(home: string, account?: { sheberHome: string; accountId?: string | undefined }): Promise<string> {
  const id = account?.accountId ?? DEFAULT_ACCOUNT_ID;
  if (account && id !== DEFAULT_ACCOUNT_ID) return prepareAccountHome(account.sheberHome, home, id);
  const src = path.join(home, ".codex", "auth.json");
  if (!(await fs.stat(src).catch(() => null))) throw new Error("войдите в Codex: codex login");
  const dir = codexHomeDir(home);
  await fs.mkdir(dir, { recursive: true });
  const link = path.join(dir, "auth.json");
  const st = await lstatOrNull(link);
  if (st && !st.isSymbolicLink()) {
    throw new Error(`${link} — обычный файл вместо ссылки на ${src}: удалите его, сервис сделает ссылку`);
  }
  if (st) {
    if ((await fs.readlink(link)) === src) return dir;
    await fs.unlink(link);
  }
  await fs.symlink(src, link);
  return dir;
}

/**
 * Дополнительный аккаунт: CODEX_HOME — его state, вход выполнил владелец вручную. Ссылок и копий входа не создаём,
 * login не запускаем; ссылка на вход основного аккаунта отказывается. Ошибки без путей и содержимого входа.
 */
async function prepareAccountHome(sheberHome: string, userHome: string, id: string): Promise<string> {
  const paths = resolveAccountPaths(sheberHome, { engine: "codex", account_id: id }, userHome);
  const auth = paths.authFile ?? path.join(paths.state, "auth.json");
  const label = `codex/${id}`;
  if (!(await fs.stat(paths.state).catch(() => null))?.isDirectory()) {
    throw new AccountConfigError(`аккаунт ${label}: нет папки состояния; выполните вход вручную (docs/ENGINE_ACCOUNTS.md)`);
  }
  if (!(await fs.stat(auth).catch(() => null))?.isFile()) {
    throw new AccountConfigError(`аккаунт ${label}: нет входа; выполните вход вручную (docs/ENGINE_ACCOUNTS.md)`);
  }
  if ((await lstatOrNull(auth))?.isSymbolicLink()) {
    const real = await fs.realpath(auth);
    const main = [path.join(userHome, ".codex", "auth.json"), path.join(codexHomeDir(userHome), "auth.json")];
    for (const m of main) {
      if (real === (await fs.realpath(m).catch(() => m))) {
        throw new AccountConfigError(`аккаунт ${label}: вход — ссылка на вход основного аккаунта; выполните отдельный вход`);
      }
    }
  }
  return paths.state;
}

/** Запреты командам агента: секреты сервиса, вход выбранного и всех остальных аккаунтов (с целями ссылок), вход владельца. */
export function codexDeniedPaths(sheberHome: string, userHome: string, codexHome: string, ref: EngineAccountRef): string[] {
  return [
    ...new Set([
      ...secretPaths(sheberHome),
      ...accountSecretPaths(sheberHome, ref),
      ...codexAuthPaths(codexHome),
      ...codexAuthPaths(path.join(codexHomeDir(userHome))),
      ...toolSecretPaths(userHome),
    ]),
  ];
}

/**
 * Служебные папки git рабочей копии: свой git-dir и общий (у worktree лежат в главном репозитории, вне `-C`).
 * Без них под workspace-write commit и merge падают на `index.lock`. Не git-репозиторий — пустой список.
 */
export function gitWriteDirs(cwd: string): string[] {
  try {
    const out = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return [...new Set(out.split("\n").map((x) => x.trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

/**
 * Аргументы codex по роли; запрос — через stdin (`-`). `denied` — пути, недоступные командам агента
 * (секреты SHEBERHANA_HOME и вход codex): профиль прав описывается и выбирается аргументами `-c`, файлы настроек
 * не правятся; `--sandbox` заменил бы профиль, поэтому его нет. Список обязателен: без значения по умолчанию
 * новый вызов не соберёт молча профиль без запретов.
 */
export function codexArgs(job: EngineJob, denied: string[]): string[] {
  const sheber = boardScript(job);
  const args = ["exec", "--json", "--skip-git-repo-check", "-C", job.cwd];
  if (job.model) args.push("-m", job.model);
  // личные MCP владельца не подхватываются: процесс читает CODEX_HOME из prepareCodexHome, а не ~/.codex
  const profile = job.role === "worker" ? CODEX_WORKER_PROFILE : CODEX_READER_PROFILE;
  const writable = job.role === "lead" ? codexLeadWritable(job) : [];
  args.push("-c", `permissions.${profile}=${codexPermissionsValue(job.role, denied, writable)}`);
  args.push("-c", `default_permissions=${tomlString(profile)}`);
  if (job.role === "worker") {
    args.push("--add-dir", path.dirname(sheber));
    for (const dir of gitWriteDirs(job.cwd)) args.push("--add-dir", dir);
  }
  // значение `-c` — литерал TOML; голое `all` codex принял бы строкой лишь как запасной разбор
  args.push("-c", 'shell_environment_policy.inherit="all"');
  args.push("-c", "shell_environment_policy.ignore_default_excludes=true");
  args.push("-c", 'shell_environment_policy.exclude=["*KEY*","*SECRET*","*PASSWORD*"]');
  // продолжение той же сессии (живая сессия задачи, ответ владельца) — codex-resume.ts
  args.push(...codexResumeArgs(job), "-");
  return args;
}

/** Абзац задания о доске: полный путь скрипта и команды по роли. */
export function codexBoardHelp(job: EngineJob): string {
  const sheber = boardScript(job);
  const id = job.taskId ?? "";
  if (job.role === "reviewer") {
    return [
      `Решение выносится ровно одной командой доски ${sheber} (в оболочке):`,
      `   одобрить: ${sheber} approve ${id} ${job.agent} "коротко почему"`,
      `   вернуть автору: ${sheber} reject ${id} ${job.agent} "что и где исправить" — конкретно: файл, место, что не так.`,
      ...starsHelp(sheber, id, job.agent),
    ].join("\n");
  }
  return [
    "Читай файлы командами оболочки (`cat`, `sed -n`, `rg`); MCP и инструменты, требующие одобрения, недоступны.",
    `Доска: команда ${sheber} (note, hold, done, expand-scope, discover).`,
    `По ходу работы пиши ${sheber} note ${id} ${job.agent} "что сделано".`,
    `Нужен свободный соседний файл вне scope без паузы: ${sheber} expand-scope <путь> --reason "зачем". Если файл занят другой задачей — доска откажет с причиной.`,
    `Нашёл побочный баг или доработку вне scope: ${sheber} discover "<заголовок>" --scope <пути> --body "описание" — создаст новую задачу в текущем спринте, не прерывая текущую.`,
    `Закрыть задачу: ${sheber} done ${id}. Поставить на паузу: ${sheber} hold ${id} "конкретная причина".`,
    `Каждую команду доски вызывай отдельной командой оболочки ровно так, полным путём ${sheber}: без переменных, без cd и без склейки через && или ; с git, проверкой или другими командами.`,
    `Если доска отказала — не сдавайся, вызови нужное отдельно. ${sheber} hold доступен всегда.`,
  ].join("\n");
}

// ---------- разбор потока ----------

function num(x: unknown): number {
  const n = Math.trunc(Number(x ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json => (x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {});
const str = (x: unknown): string => (typeof x === "string" ? x : "");

/**
 * `usage` из turn.completed → расход. Цены нет — 0, сервис считает по каталогу.
 * Допущения (живой вывод не говорит, что во что входит, — как у API OpenAI):
 * - `input_tokens` — весь вход вместе с кэшем, поэтому вход = input_tokens − cached_input_tokens;
 * - `cache_write_input_tokens` тоже часть `input_tokens`: отдельно в cache_write не пишем (иначе посчитаем дважды);
 * - `reasoning_output_tokens` уже входит в `output_tokens`: выход = output_tokens.
 */
export function parseCodexUsage(u: Json, extra: { status?: string; turns?: number; model?: string } = {}): Usage {
  const cached = num(u.cached_input_tokens);
  return {
    type: "usage",
    status: extra.status ?? "ok",
    turns: extra.turns ?? 0,
    input: Math.max(0, num(u.input_tokens) - cached),
    output: num(u.output_tokens),
    cache_read: cached,
    cache_write: 0,
    cost_usd: 0,
    model: extra.model ?? "",
  };
}

export { unwrapShell };

const short = (s: string) => s.slice(0, 200);

/** Описание инструмента для `step`; null — не шаг. */
function itemStep(item: Json): { tool: string; text: string } | null {
  switch (item.type) {
    case "command_execution": {
      const c = item.command;
      const cmd = Array.isArray(c) ? c.map(String).join(" ") : str(c);
      return { tool: "shell", text: short(unwrapShell(cmd)) };
    }
    case "file_change": {
      const changes = Array.isArray(item.changes) ? item.changes.map(obj) : [];
      const text = changes.map((ch) => `${str(ch.kind) || "edit"} ${str(ch.path)}`.trim()).join(", ");
      return { tool: "file_change", text: short(text) };
    }
    case "mcp_tool_call":
      return { tool: "mcp", text: short([str(item.server), str(item.tool)].filter(Boolean).join(".")) };
    case "web_search":
      return { tool: "web_search", text: short(str(item.query)) };
    default:
      return null;
  }
}

/** Разбор потока построчно. Мусорная строка уходит как `text`, неизвестный тип пропускается. */
export class CodexStream {
  /** Был ли после ответа модели результат инструмента — тогда следующий ответ считается новым ходом. */
  private fresh = true;
  private started = new Set<string>();
  turns = 0;
  usage: Json | null = null;
  /** Идентификатор сессии из thread.started. */
  threadId = "";
  /** Фатальная ошибка: turn.failed или error верхнего уровня. */
  failure = "";
  /** Последнее предупреждение (item error) — для сообщения при ненулевом коде. */
  lastWarning = "";

  private turn(): void {
    if (this.fresh) this.turns++;
    this.fresh = false;
  }

  line(line: string): EngineEvent[] {
    const out: EngineEvent[] = [];
    if (line.trim() === "") return out;
    let d: unknown;
    try {
      d = JSON.parse(line);
    } catch {
      out.push({ type: "text", text: line });
      return out;
    }
    const o = obj(d);
    switch (o.type) {
      case "item.started":
      case "item.completed": {
        const item = obj(o.item);
        const id = str(item.id);
        if (item.type === "agent_message") {
          if (o.type !== "item.completed") break;
          this.turn();
          const text = str(item.text);
          if (text.trim() !== "") out.push({ type: "text", text });
          break;
        }
        if (item.type === "error") {
          if (o.type !== "item.completed") break;
          const msg = str(item.message);
          if (msg) {
            this.lastWarning = msg;
            out.push({ type: "step", tool: "предупреждение", text: short(msg) });
          }
          break;
        }
        const step = itemStep(item);
        if (!step) break;
        if (o.type === "item.started") {
          this.turn();
          if (id) this.started.add(id);
          out.push({ type: "step", ...step });
        } else {
          // шаг без item.started (например, file_change) показываем по завершении
          if (!id || !this.started.has(id)) {
            this.turn();
            out.push({ type: "step", ...step });
          }
          this.fresh = true;
        }
        break;
      }
      case "thread.started":
        this.threadId = str(o.thread_id);
        break;
      case "turn.completed":
        this.usage = obj(o.usage);
        break;
      case "turn.failed": {
        const msg = str(obj(o.error).message) || "turn.failed";
        this.failure = msg;
        out.push({ type: "text", text: `[codex] ошибка: ${msg}` });
        break;
      }
      case "error": {
        const msg = str(o.message) || "ошибка codex";
        this.failure = msg;
        out.push({ type: "text", text: `[codex] ошибка: ${msg}` });
        break;
      }
      default:
        break;
    }
    return out;
  }
}

/** Строка внутреннего журнала codex: `2026-11-30T11:51:58.531404Z ERROR codex_core::session: …`. */
const CODEX_LOG_LINE = /^\d{4}-\d\d-\d\dT[\d:.]+Z\s+(ERROR|WARN|INFO|DEBUG)\s+codex_/;

/** Последние 5 строк stderr без строк журнала codex (к причине сбоя они не относятся); нечего показать — "". */
export function codexErrorTail(stderr: string): string {
  return stderr
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "" && !CODEX_LOG_LINE.test(l))
    .slice(-5)
    .join("\n");
}

// ---------- запуск ----------

/**
 * Окружение процесса codex: без SHEBERHANA_* и без чужих *TOKEN* (их codex с выключенным умолчанием
 * передал бы командам модели), плюс адрес и токен доски.
 */
export function codexProcessEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith("SHEBERHANA_") || /TOKEN/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

export function createCodexAdapter({ bin = "codex", env = process.env, home = os.homedir() }: CodexAdapterOptions = {}): EngineAdapter {
  return {
    name: "codex",
    // `codex exec resume <thread_id>`: живая сессия задачи продолжает тот же поток после вопроса владельцу
    resume: true,
    boardHelp: codexBoardHelp,
    probe() {
      return new Promise((resolve) => {
        execFile(bin, ["--version"], { env: codexProcessEnv(env, {}), timeout: 10_000 }, (err, stdout) => {
          const version = String(stdout).trim().split("\n")[0] ?? "";
          if (err || !version) {
            resolve({ installed: false, message: CODEX_REINSTALL });
            return;
          }
          resolve({ installed: true, version });
        });
      });
    },
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (job.signal.aborted) {
        yield { type: "end", exit_code: null, error: STOPPED };
        return;
      }
      let codexHome: string;
      try {
        codexHome = await prepareCodexHome(home, { sheberHome: sheberhanaHome(env), accountId: job.accountId });
      } catch (e) {
        yield { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
        return;
      }
      const token = crypto.randomBytes(24).toString("hex");
      const scrub = (s: string) => (s.includes(token) ? s.replaceAll(token, "***") : s);
      let board: { url: string; close(): void };
      try {
        await installBoardScript(boardScript(job));
        board = await startBoard(job, token);
      } catch (e) {
        yield { type: "end", exit_code: 1, error: `доска для codex не готова: ${e instanceof Error ? e.message : String(e)}` };
        return;
      }

      const ch = new Channel();
      const send = (e: EngineEvent) => {
        if (e.type === "text" || e.type === "step") e.text = scrub(e.text);
        ch.push(e);
      };
      const ref: EngineAccountRef = { engine: "codex", account_id: job.accountId ?? DEFAULT_ACCOUNT_ID };
      const denied = codexDeniedPaths(sheberhanaHome(env), home, codexHome, ref);
      const child = spawn(bin, codexArgs(job, denied), {
        cwd: job.cwd,
        env: codexProcessEnv(env, { SHEBER_BOARD_URL: board.url, SHEBER_BOARD_TOKEN: token, CODEX_HOME: codexHome }),
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (child.pid !== undefined) job.onStart?.(child.pid);
      // запрос — через stdin, после него поток закрыт: CLI не ждёт ввода
      child.stdin.on("error", () => {
        /* процесс не запустился или уже вышел */
      });
      child.stdin.end(codexResumeOf(job)?.prompt ?? job.prompt);

      let killTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        killGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_AFTER_MS);
        killTimer.unref();
        send({ type: "end", exit_code: null, error: STOPPED });
      };
      job.signal.addEventListener("abort", onAbort, { once: true });

      const stream = new CodexStream();
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (s: string) => {
        stderr = (stderr + s).slice(-2000);
      });
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const before = stream.threadId;
        for (const e of stream.line(line)) send(e);
        if (stream.threadId !== "" && stream.threadId !== before) job.onSession?.(stream.threadId);
      });
      const linesDone = new Promise<void>((r) => rl.once("close", () => r()));

      child.once("error", (e) => {
        send({ type: "end", exit_code: 127, error: `codex не запустился: ${e.message}` });
      });
      child.once("close", (code, sig) => {
        clearTimeout(killTimer);
        void linesDone.then(() => {
          if (ch.closed) return;
          const failed = stream.failure !== "" || code !== 0 || sig !== null;
          if (stream.usage) {
            send(parseCodexUsage(stream.usage, { status: failed ? "error" : "ok", turns: stream.turns, model: job.model ?? "" }));
          }
          const end: Extract<EngineEvent, { type: "end" }> = { type: "end", exit_code: code ?? 1 };
          if (sig) end.error = `codex убит сигналом ${sig}`;
          else {
            const msg = scrub(stream.failure || (code !== 0 ? stream.lastWarning : "")).slice(0, 500);
            const own = new Set(msg.split("\n").map((l) => l.trim()));
            const tail = code !== 0 ? scrub(codexErrorTail(stderr)).split("\n").filter((l) => !own.has(l.trim())).join("\n") : "";
            if (msg) end.error = tail ? `${msg}\n${tail}` : msg;
            else if (code !== 0) end.error = tail || `codex завершился с кодом ${code}`;
            else if (!stream.usage) end.error = "codex не вернул turn.completed";
          }
          // turn.failed при коде 0 — тоже неудача: запуск не считается успешным
          if (stream.failure && end.exit_code === 0) end.exit_code = 1;
          send(end);
        });
      });

      try {
        yield* ch.drain();
      } finally {
        job.signal.removeEventListener("abort", onAbort);
        // потребитель ушёл раньше времени: процесс не оставляем (при отмене SIGKILL уже запланирован)
        if (!killTimer && child.exitCode === null && child.signalCode === null) killGroup(child.pid, "SIGTERM");
        board.close();
      }
    },
  };
}
