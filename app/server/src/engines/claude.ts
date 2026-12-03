import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import type { EngineEvent, LimitWindow, SandboxMode } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { sheberhanaHome } from "../home.ts";
import { starsHelp } from "../ratings/stars.ts";
import { boardScript, Channel, installBoardScript, killGroup, startBoard } from "./board-server.ts";
import { type ClaudeLogin, claudeHomeDir, isTokenRejected, prepareClaudeHome, strictLoginEnv, TOKEN_REJECTED_ERROR } from "./claude-login.ts";
import { allowUnsandboxed, CommandNotFound, sandboxed } from "./sandbox.ts";
import { currentSandboxMode, type StrictRun } from "./sandbox-strict.ts";
import { permissionRule } from "../core/permission-request.ts";
import type { EngineAdapter, EngineDenial, EngineJob } from "./types.ts";

export { boardScript };

/**
 * Claude Code через CLI (`claude -p … --output-format stream-json --verbose`) — перенос kit/engines/claude.sh и parse.py.
 *
 * Доска для модели — общая, в board-server.ts: скрипт `sheber` рядом с файлом задачи и одноразовый адрес 127.0.0.1;
 * адрес и токен — только в окружении процесса claude. Линзе (readOnly) доска отказывает во всех командах.
 */

export interface ClaudeAdapterOptions {
  /** Команда claude (в тестах — заглушка). */
  bin?: string;
  /** Окружение сервиса, из которого собирается окружение процесса (без SHEBERHANA_*). */
  env?: NodeJS.ProcessEnv;
  /** sandbox-exec (sandbox.ts; в тестах — несуществующий путь или настоящий). Секреты ищутся в SHEBERHANA_HOME из `env`. */
  sandboxExec?: string;
  /** Режим песочницы, читается при каждом запуске; по умолчанию — настройка sandbox_mode (currentSandboxMode). */
  sandboxMode?: () => SandboxMode;
  /**
   * Как claude входит (claude-login.ts): по подписке (по умолчанию) или по ключу API (адаптер claude-api). Под строгой
   * песочницей по подписке — долгий токен из `<SHEBERHANA_HOME>/claude-oauth-token`, по ключу API — без него; папка
   * состояния в обоих случаях своя (`<SHEBERHANA_HOME>/claude-home`). В legacy и ходе чата не действует.
   */
  login?: ClaudeLogin;
}

/**
 * Строгий профиль для задания (sandbox-strict.ts) или undefined — прежний: режим legacy или ход чата (у него свой
 * профиль в обоих режимах). `claudeHome` — папка состояния claude (CLAUDE_CONFIG_DIR): профиль открывает её без
 * чужих папок проектов.
 */
export function claudeStrictRun(job: EngineJob, mode: SandboxMode, claudeHome?: string): StrictRun | undefined {
  if (mode !== "strict" || job.chatIsolation) return undefined;
  return {
    cwd: job.cwd,
    taskFile: job.taskFile,
    taskId: job.taskId,
    ...(job.outDir ? { outDir: job.outDir } : {}),
    ...(job.kbDir ? { kbDir: job.kbDir } : {}),
    ...(claudeHome !== undefined ? { claudeHome } : {}),
  };
}

/**
 * Строгий запуск claude целиком: окружение входа (strictLoginEnv), своя папка проекта в папке состояния создана,
 * данные профиля (claudeStrictRun с claudeHome). Тем же пользуется живая проба (`app/scripts/sandbox-probe.ts --engine`).
 * Нет токена или папку не создать — отказ с причиной.
 */
export async function claudeStrictLaunch(
  job: EngineJob,
  home: string,
  login: ClaudeLogin,
  configDir: string = claudeHomeDir(home),
): Promise<{ env: Record<string, string>; secret?: string; run: StrictRun } | { error: string }> {
  const l = await strictLoginEnv(home, login, configDir);
  if ("error" in l) return l;
  try {
    await prepareClaudeHome(configDir, job.cwd);
  } catch (e) {
    return { error: `папка состояния claude ${configDir} не создана: ${(e as NodeJS.ErrnoException).code ?? String(e)}` };
  }
  return { ...l, run: claudeStrictRun(job, "strict", configDir)! };
}

type Usage = Extract<EngineEvent, { type: "usage" }>;

const STOPPED = "остановлен";
const KILL_AFTER_MS = 3000;

/** id сессии для `--resume`: буквы, цифры, «-», «_», не с «-» (иначе CLI прочтёт его флагом). */
export function isClaudeSessionId(id: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(id);
}

/** Продолжение — только при обоих полях и подходящем id; неподходящий id — как отсутствие сессии. */
function resumeOf(job: EngineJob): { id: string; prompt: string } | null {
  const id = job.resumeSessionId;
  const prompt = job.resumePrompt;
  return id !== undefined && prompt !== undefined && isClaudeSessionId(id) ? { id, prompt } : null;
}

/**
 * Разрешение инструментов MCP-сервера `sheberhana` хода чата: короткая форма (все инструменты сервера) — проба показала, что
 * она работает; что ключу чата можно, решает сам сервис (mcp/chat-scope.ts), а не этот список.
 */
export const CLAUDE_MCP_ALLOW = "mcp__sheberhana";

/** Аргументы claude — как в kit/engines/claude.sh, но вывод потоковый. */
export function claudeArgs(job: EngineJob): string[] {
  if (job.textOnly) {
    // ход без инструментов (⌘K): только текст, без --allowedTools и --add-dir
    return [
      "-p", job.prompt,
      "--model", job.model ?? "sonnet",
      "--permission-mode", "plan",
      "--output-format", "stream-json", "--verbose",
      "--max-turns", String(job.maxTurns),
      "--strict-mcp-config", "--setting-sources", "project,local",
      "--tools", "",
    ];
  }
  const sheber = boardScript(job);
  let mode = "acceptEdits";
  let allow: string[];
  if (job.readOnly) {
    // линза: режим plan (без правок), без Edit/Write и без скрипта доски; из Bash — только чтение истории git
    // ход чата на чтение тоже продолжает сессию и читает свою папку (тред, база знаний) — без права записи
    const ro = resumeOf(job);
    // руки хода чата (вариант B пробы SPR-59-SERVER-CHAT_MCP_PROBE): в plan инструменты MCP без readOnlyHint не
    // вызываются, поэтому режим default — явно, чтобы defaultMode из настроек проекта его не подменил. Писать всё
    // равно нечем: --tools только Read/Glob/Grep (MCP — сверх них), Edit/Write/NotebookEdit/Bash запрещены
    const hands = job.mcpConfig !== undefined && job.mcpConfig !== "";
    const args = ["-p", ro ? ro.prompt : job.prompt, "--model", job.model ?? "sonnet", "--permission-mode", hands ? "default" : "plan"];
    if (ro) args.push("--resume", ro.id);
    if (job.outDir) args.push("--add-dir", job.outDir);
    if (job.kbDir && !(job.outDir && job.kbDir.startsWith(job.outDir + path.sep))) args.push("--add-dir", job.kbDir);
    // ход чата (noShell) и ход с руками — без Bash вовсе: git diff --output=<файл> пишет на диск, а в задании чужой текст
    const noShell = job.noShell === true || hands;
    const tools = noShell ? ["Read", "Glob", "Grep"] : ["Read", "Glob", "Grep", "Bash"];
    const allowRo = noShell
      ? ["Read", "Glob", "Grep", ...(hands ? [CLAUDE_MCP_ALLOW] : [])]
      : ["Read", "Glob", "Grep", "Bash(git diff:*)", "Bash(git show:*)", "Bash(git log:*)"];
    const denyRo = noShell ? ["Edit", "Write", "NotebookEdit", "Bash"] : ["Edit", "Write", "NotebookEdit"];
    args.push(
      "--output-format", "stream-json", "--verbose",
      "--max-turns", String(job.maxTurns),
      "--strict-mcp-config", ...(hands ? ["--mcp-config", job.mcpConfig!] : []), "--setting-sources", "project,local",
      "--tools", ...tools,
      "--allowedTools", ...allowRo,
      "--disallowedTools", ...denyRo,
    );
    return args;
  }
  if (job.role === "lead") {
    // lead только читает проект и пишет файлы задач: код ему менять нельзя
    mode = "default";
    allow = ["Read", "Glob", "Grep", `Bash(${sheber}:*)`, "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)"];
    // путь в правиле Edit/Write абсолютный, только если начинается с `//` (одна `/` — от корня проекта)
    if (job.taskFile) {
      const dir = path.dirname(job.taskFile);
      allow.push(`Edit(/${dir}/**)`, `Write(/${dir}/**)`);
    }
    if (job.outDir) allow.push(`Edit(/${job.outDir}/**)`, `Write(/${job.outDir}/**)`);
  } else if (job.role === "reviewer") {
    // проверяющий читает код и diff и выносит решение командой sheber: править файлы ему не нужно
    mode = "default";
    allow = ["Read", "Glob", "Grep", `Bash(${sheber}:*)`, "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)"];
  } else {
    allow = ["Read", "Edit", "Write", "Glob", "Grep", "Bash(git:*)", `Bash(${sheber}:*)`];
    // звёздочка — только у префиксов из PREFIX_TABLE; остальные команды проекта разрешаются целиком
    for (const c of job.allowedCommands) allow.push(permissionRule(c));
  }
  const resuming = resumeOf(job);
  const args = ["-p", resuming ? resuming.prompt : job.prompt, "--model", job.model ?? "sonnet", "--permission-mode", mode];
  if (resuming) args.push("--resume", resuming.id);
  args.push("--add-dir", path.dirname(sheber));
  // папка плана lead — вторая пара --add-dir сразу после папки доски
  if (job.role === "lead" && job.outDir) args.push("--add-dir", job.outDir);
  args.push(
    "--output-format", "stream-json", "--verbose",
    "--max-turns", String(job.maxTurns),
    "--strict-mcp-config", "--setting-sources", "project,local",
    "--tools", "Read", "Edit", "Write", "Glob", "Grep", "Bash",
    "--allowedTools", ...allow,
  );
  // база знаний — только чтение: запрет сильнее любого разрешения записи
  if (job.kbDir) args.push("--disallowedTools", `Edit(/${job.kbDir}/**)`, `Write(/${job.kbDir}/**)`);
  return args;
}

/** Абзац задания о доске: полный путь скрипта и команды по роли. */
export function claudeBoardHelp(job: EngineJob): string {
  const sheber = boardScript(job);
  const id = job.taskId ?? "";
  if (job.role === "reviewer") {
    return [
      `Решение выносится ровно одной командой доски ${sheber}:`,
      `   одобрить: ${sheber} approve ${id} ${job.agent} "коротко почему"`,
      `   вернуть автору: ${sheber} reject ${id} ${job.agent} "что и где исправить" — конкретно: файл, место, что не так.`,
      ...starsHelp(sheber, id, job.agent),
    ].join("\n");
  }
  return [
    `Доска: команда ${sheber} (note, hold, done, expand-scope, discover).`,
    `По ходу работы пиши ${sheber} note ${id} ${job.agent} "что сделано".`,
    `Нужен свободный соседний файл вне scope без паузы: ${sheber} expand-scope <путь> --reason "зачем". Если файл занят другой задачей — доска откажет с причиной.`,
    `Нашёл побочный баг или доработку вне scope: ${sheber} discover "<заголовок>" --scope <пути> --body "описание" — создаст новую задачу в текущем спринте, не прерывая текущую.`,
    `Закрыть задачу: ${sheber} done ${id}. Поставить на паузу: ${sheber} hold ${id} "конкретная причина".`,
    `Каждую команду доски вызывай отдельным вызовом Bash ровно так, полным путём ${sheber}: без переменных, без cd и без склейки через && или ; с git, проверкой или другими командами — иначе движок откажет во всей команде.`,
    `Если движок отказал — не сдавайся, вызови нужное отдельно. ${sheber} hold доступен всегда.`,
  ].join("\n");
}

// ---------- разбор потока ----------

function num(x: unknown): number {
  const n = Math.trunc(Number(x ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json => (x && typeof x === "object" && !Array.isArray(x) ? (x as Json) : {});

/** Строка `result` → расход по правилам parse.py, текст об отказах в правах (если были) и сами отказы структурно. */
export function parseResult(d: Json): { usage: Usage; denials: string | null; denied: EngineDenial[] } {
  const us = obj(d.usage);
  const cost = Number(d.total_cost_usd ?? 0);
  const usage: Usage = {
    type: "usage",
    status: d.subtype === "success" && !d.is_error ? "ok" : String(d.subtype || "error"),
    turns: num(d.num_turns),
    input: num(us.input_tokens),
    output: num(us.output_tokens),
    cache_read: num(us.cache_read_input_tokens),
    cache_write: num(us.cache_creation_input_tokens),
    cost_usd: Number.isFinite(cost) && cost > 0 ? cost : 0,
    model: Object.keys(obj(d.modelUsage)).join(","),
  };
  const raw = Array.isArray(d.permission_denials) ? d.permission_denials : [];
  const denied: EngineDenial[] = raw.map((x) => {
    const o = obj(x);
    const command = obj(o.tool_input).command;
    const tool = typeof o.tool_name === "string" ? o.tool_name : "";
    return typeof command === "string" && command.trim() !== "" ? { tool, command } : { tool };
  });
  let denials: string | null = null;
  if (denied.length > 0) {
    const names = denied.map((x) => String(x.command || x.tool).slice(0, 120));
    denials = `[sheberhana] движок отказал модели в ${denied.length} действиях: ${names.slice(0, 8).join("; ")}`;
  }
  return { usage, denials, denied };
}

/**
 * Событие `rate_limit_event` → окна из `unifiedWindows` (utilization 0..1, resetsAt — unix-секунды → местное время).
 * Битые окна пропускаются молча; годных нет — пустой список.
 */
export function parseLimitWindows(d: Json): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const [name, v] of Object.entries(obj(obj(d.rate_limit_info).unifiedWindows))) {
    const w = obj(v);
    const utilization = w.utilization;
    const resets = w.resetsAt;
    if (typeof utilization !== "number" || !Number.isFinite(utilization) || utilization < 0) continue;
    if (typeof resets !== "number" || !Number.isFinite(resets) || resets <= 0) continue;
    windows.push({ window: name, utilization, resets_at: nowSecond(new Date(resets * 1000)) });
  }
  return windows;
}

function extraField(name: string, val: unknown): string | null {
  if (typeof val === "number" && Number.isFinite(val)) return `${name}=${val}`;
  if (typeof val === "string" && val !== "") return `${name}=${val.slice(0, 120)}`;
  return null;
}

/** Подпись вызова инструмента для сравнения повторов (Read с offset/limit, Grep/Glob с областью поиска). */
function stepKey(tool: string, input: Json, text: string): string | undefined {
  const extras: string[] = [];
  let base = text;
  if (tool === "Read") {
    if (typeof input.file_path === "string" && input.file_path !== "") base = input.file_path.slice(0, 400);
    for (const k of ["offset", "limit", "pages"] as const) {
      const f = extraField(k, input[k]);
      if (f) extras.push(f);
    }
  } else if (tool === "Grep") {
    for (const k of ["path", "glob", "type", "output_mode", "offset", "head_limit"] as const) {
      const f = extraField(k, input[k]);
      if (f) extras.push(f);
    }
  } else if (tool === "Glob") {
    const f = extraField("path", input.path);
    if (f) extras.push(f);
  }
  const key = [base, ...extras].filter(Boolean).join(" ");
  return key !== text ? key : undefined;
}

/** Одна строка потока → события (кроме result, окон лимита и session_id: их разбирает вызывающий). */
export function parseLine(line: string): { events: EngineEvent[]; result?: Json; limits?: LimitWindow[]; sessionId?: string } {
  if (line.trim() === "") return { events: [] };
  let d: unknown;
  try {
    d = JSON.parse(line);
  } catch {
    return { events: [{ type: "text", text: line }] };
  }
  const o = obj(d);
  if (o.type === "result") return { events: [], result: o, ...(typeof o.session_id === "string" && o.session_id !== "" ? { sessionId: o.session_id } : {}) };
  if (o.type === "system" && typeof o.session_id === "string" && o.session_id !== "") return { events: [], sessionId: o.session_id };
  if (o.type === "rate_limit_event") {
    const limits = parseLimitWindows(o);
    return limits.length > 0 ? { events: [], limits } : { events: [] };
  }
  if (o.type !== "assistant") return { events: [] };
  const content = obj(o.message).content;
  const events: EngineEvent[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    const c = obj(item);
    if (c.type === "text" && typeof c.text === "string" && c.text !== "") {
      events.push({ type: "text", text: c.text });
    } else if (c.type === "tool_use") {
      const tool = String(c.name ?? "");
      const input = obj(c.input);
      const text = String(input.command ?? input.file_path ?? input.pattern ?? "").slice(0, 200);
      const key = stepKey(tool, input, text);
      events.push(key !== undefined ? { type: "step", tool, text, key } : { type: "step", tool, text });
    }
  }
  return { events };
}

// ---------- запуск ----------

/** Ключи MCP (qjk_<hex>) в тексте заменяются на qjk_***: секрет хода чата не уходит в ленту и ошибки. */
export function scrubMcpKeys(s: string): string {
  return s.includes("qjk_") ? s.replace(/qjk_[0-9a-f]+/g, "qjk_***") : s;
}

/** Окружение процесса claude: окружение сервиса без SHEBERHANA_* и SHEBER_BOARD_* плюс `extra` (доска, вход строгого запуска). */
export function claudeProcessEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (!k.startsWith("SHEBERHANA_") && !k.startsWith("SHEBER_BOARD_") && v !== undefined) env[k] = v;
  }
  return { ...env, ...extra };
}
const processEnv = claudeProcessEnv;

export function createClaudeAdapter({ bin = "claude", env = process.env, sandboxExec, sandboxMode = currentSandboxMode, login = "subscription" }: ClaudeAdapterOptions = {}): EngineAdapter {
  return {
    name: "claude",
    resume: true,
    // профиль песочницы хода чата и noShell (--tools без Bash) применяются ниже
    chatIsolation: true,
    // руки хода чата: --mcp-config из job.mcpConfig (claudeArgs, ветка readOnly)
    mcp: true,
    boardHelp: claudeBoardHelp,
    probe() {
      return new Promise((resolve) => {
        execFile(bin, ["--version"], { env: processEnv(env, {}), timeout: 10_000 }, (err, stdout) => {
          if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
            resolve({ installed: false, message: "команда claude не установлена" });
            return;
          }
          const version = String(stdout).trim().split("\n")[0] ?? "";
          resolve(version ? { installed: true, version } : { installed: true });
        });
      });
    },
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (job.signal.aborted) {
        yield { type: "end", exit_code: null, error: STOPPED };
        return;
      }
      // режим — на каждый запуск, до доски; не прочитан (SandboxModeError) — отказ запуска с этим текстом
      let strict: StrictRun | undefined;
      let loginEnv: Record<string, string> = {};
      let oauth = "";
      try {
        if (claudeStrictRun(job, sandboxMode()) !== undefined) {
          // строгий запуск: вход по долгому токену (по подписке) и своя папка состояния; к связке ключей не возвращаемся
          const l = await claudeStrictLaunch(job, sheberhanaHome(env), login);
          if ("error" in l) {
            yield { type: "end", exit_code: 1, error: l.error };
            return;
          }
          strict = l.run;
          loginEnv = l.env;
          oauth = l.secret ?? "";
        }
      } catch (e) {
        yield { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
        return;
      }
      const token = job.textOnly ? "" : crypto.randomBytes(24).toString("hex");
      // ключ MCP хода чата (в аргументе --mcp-config) и долгий токен Claude тоже не попадают ни в ленту, ни в ошибку
      const scrub = (s: string) => {
        let out = token !== "" && s.includes(token) ? s.replaceAll(token, "***") : s;
        if (oauth !== "" && out.includes(oauth)) out = out.replaceAll(oauth, "***");
        return scrubMcpKeys(out);
      };
      let board: { url: string; close(): void } | null = null;
      if (!job.textOnly) {
        try {
          await installBoardScript(boardScript(job));
          board = await startBoard(job, token);
        } catch (e) {
          yield { type: "end", exit_code: 1, error: `доска для claude не готова: ${e instanceof Error ? e.message : String(e)}` };
          return;
        }
      }

      const ch = new Channel();
      const send = (e: EngineEvent) => {
        if (e.type === "text" || e.type === "step") e.text = scrub(e.text);
        if (e.type === "step" && e.key !== undefined) e.key = scrub(e.key);
        ch.push(e);
      };
      const childEnv = processEnv(env, { ...(board ? { SHEBER_BOARD_URL: board.url, SHEBER_BOARD_TOKEN: token } : {}), ...loginEnv });
      // ключ claude-api и токен владельца процессу агента не читаются (sandbox.ts)
      let cmd: ReturnType<typeof sandboxed>;
      try {
        cmd = sandboxed(bin, claudeArgs(job), {
          home: sheberhanaHome(env),
          env: childEnv,
          cwd: job.cwd,
          sandboxExec,
          allowUnsandboxed: allowUnsandboxed(env),
          // ход чата проекта: свой профиль — без базы доски, логов, чужих чатов и проектов
          ...(job.chatIsolation ? { chat: job.chatIsolation } : {}),
          // sandbox_mode = strict: запись только по списку, ключи и база закрыты (режим — на каждый запуск)
          strict,
        });
        // строгий режим без профиля (нет sandbox-exec при SHEBERHANA_ALLOW_UNSANDBOXED, вложенный запуск) — отказ: токен входа
        // в процесс без профиля не передаём. Исход с error (отказ «вложенный») запускается как есть — он сам завершается ошибкой.
        if (strict !== undefined && !cmd.sandboxed && cmd.error === undefined) {
          throw new Error("строгая песочница не применена (нет sandbox-exec или он вложенный): claude не запущен — строгий режим без профиля не работает");
        }
      } catch (e) {
        // нет sandbox-exec (без SHEBERHANA_ALLOW_UNSANDBOXED=1) или команда не нашлась: агента без песочницы не запускаем
        board?.close();
        if (e instanceof CommandNotFound) yield { type: "end", exit_code: 127, error: `claude не запустился: ${e.message}` };
        else yield { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
        return;
      }
      const child = spawn(cmd.bin, cmd.args, {
        cwd: job.cwd,
        env: childEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let killTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        killGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_AFTER_MS);
        killTimer.unref();
        send({ type: "end", exit_code: null, error: STOPPED });
      };
      job.signal.addEventListener("abort", onAbort, { once: true });

      let result: Json | null = null;
      let sessionId = "";
      let stderr = "";
      // строгий запуск по долгому токену: CLI ответил 401 «OAuth access token is invalid» — токен не принят
      let rejected = false;
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (s: string) => {
        stderr = (stderr + s).slice(-2000);
        if (oauth !== "" && isTokenRejected(stderr)) rejected = true;
      });
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (oauth !== "" && isTokenRejected(line)) rejected = true;
        const r = parseLine(line);
        for (const e of r.events) send(e);
        if (r.limits) job.onLimit?.(r.limits);
        if (r.sessionId && r.sessionId !== sessionId) {
          sessionId = r.sessionId;
          job.onSession?.(sessionId);
        }
        if (r.result) result = r.result;
      });
      const linesDone = new Promise<void>((r) => rl.once("close", () => r()));

      child.once("error", (e) => {
        send({ type: "end", exit_code: 127, error: `claude не запустился: ${e.message}` });
      });
      child.once("close", (code, sig) => {
        clearTimeout(killTimer);
        void linesDone.then(() => {
          if (ch.closed) return;
          if (result) {
            const { usage, denials, denied } = parseResult(result);
            if (denials) send({ type: "text", text: denials });
            if (denied.length > 0) {
              try {
                job.onDenials?.(denied);
              } catch (e) {
                // сбой получателя отказов — не повод терять итог запуска, но след в логе запуска остаётся
                send({ type: "text", text: `[sheberhana] отказы движка не переданы исполнителю: ${e instanceof Error ? e.message : String(e)}` });
              }
            }
            send(usage);
          }
          const end: Extract<EngineEvent, { type: "end" }> = { type: "end", exit_code: code ?? 1 };
          if (sig) end.error = `claude убит сигналом ${sig}`;
          else {
            const r = result as Json | null;
            const msg = r && r.is_error === true && typeof r.result === "string" && r.result.trim() !== "" ? scrub(r.result).slice(0, 500) : "";
            const tail = code !== 0 ? scrub(stderr.trim().split("\n").slice(-5).join("\n")) : "";
            if (msg) end.error = tail ? `${msg}\n${tail}` : msg;
            else if (code !== 0) end.error = tail || `claude завершился с кодом ${code}`;
            else if (!result) end.error = "claude не вернул строку result";
            if (rejected) end.error = end.error ? `${TOKEN_REJECTED_ERROR}\n${end.error}` : TOKEN_REJECTED_ERROR;
          }
          send(end);
        });
      });

      try {
        if (child.pid !== undefined) job.onStart?.(child.pid);
        yield* ch.drain();
      } finally {
        job.signal.removeEventListener("abort", onAbort);
        // потребитель ушёл раньше времени: процесс не оставляем (при отмене SIGKILL уже запланирован)
        if (!killTimer && child.exitCode === null && child.signalCode === null) killGroup(child.pid, "SIGTERM");
        board?.close();
      }
    },
  };
}
