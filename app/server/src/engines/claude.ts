import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { EngineAccountRef, EngineEvent, SandboxMode } from "@sheberhana/shared";
import { sheberhanaHome } from "../home.ts";
import { starsHelp } from "../ratings/stars.ts";
import { boardScript, Channel, installBoardScript, killGroup, startBoard } from "./board-server.ts";
import { type ClaudeAccount, type ClaudeLogin, claudeAccountOf, claudeHomeDir, isTokenRejected, prepareClaudeHome, strictLoginEnv, TOKEN_REJECTED_ERROR } from "./claude-login.ts";
export { type ClaudeAccount, claudeAccountOf };
import { allowUnsandboxed, CommandNotFound, sandboxed } from "./sandbox.ts";
import { currentSandboxMode, type StrictRun } from "./sandbox-strict.ts";
import { permissionRule } from "../core/permission-request.ts";
import type { EngineAdapter, EngineJob } from "./types.ts";
import { agentHooksArgs, agentHooksProfile } from "./agent-hooks/claude.ts";
import { agentHookEnv } from "./agent-hooks/launcher.ts";
import { type AgentHooksChannel, startAgentHooks } from "./agent-hooks/transport.ts";
import { ClaudeLiveStdin, claudeLiveArgs, liveOf } from "./claude-live.ts";
export { claudeLiveArgs, claudeLiveEnv, claudeUserLine } from "./claude-live.ts";
import { type Json, type MessageUsage, parseLine, withMessageUsage } from "./claude-stream.ts";

export { boardScript };
export { parseLimitWindows, parseLine, parseResult } from "./claude-stream.ts";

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
  /** Имя движка в сервисе и в текстах ошибок: обёртки над тем же потоком (qwen.ts) задают своё. */
  name?: string;
  /** Аргументы CLI задания; по умолчанию claudeArgs (qwen.ts переводит их в ключи Qwen Code). */
  argsFor?: (job: EngineJob) => string[];
  /**
   * Живой ввод (`EngineJob.live`): `--input-format stream-json`, запрос и сообщения владельца — строками в stdin, процесс
   * ждёт ответа на вопрос. По умолчанию да; обёртки без такого ввода (qwen.ts) выключают — их продолжают по id сессии.
   */
  liveInput?: boolean;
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
  account?: ClaudeAccount,
): Promise<{ env: Record<string, string>; secret?: string; run: StrictRun } | { error: string }> {
  const l = await strictLoginEnv(home, login, configDir, account?.tokenFile, account?.label);
  if ("error" in l) return l;
  try {
    await prepareClaudeHome(configDir, job.cwd);
  } catch (e) {
    return { error: `папка состояния claude ${configDir} не создана: ${(e as NodeJS.ErrnoException).code ?? String(e)}` };
  }
  return { ...l, run: claudeStrictRun(job, "strict", configDir)! };
}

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
    if (job.openCommands === true) {
      // задача на доверии: в песочнице любые команды (Bash без правила — весь Bash)
      allow = ["Read", "Edit", "Write", "Glob", "Grep", "Bash"];
    } else {
      allow = ["Read", "Edit", "Write", "Glob", "Grep", "Bash(git:*)", `Bash(${sheber}:*)`];
      // звёздочка — только у префиксов из PREFIX_TABLE; остальные команды проекта разрешаются целиком
      for (const c of job.allowedCommands) allow.push(permissionRule(c));
    }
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

export function createClaudeAdapter({
  bin = "claude", env = process.env, sandboxExec, sandboxMode = currentSandboxMode, login = "subscription", name = "claude", argsFor = claudeArgs,
  liveInput = true,
}: ClaudeAdapterOptions = {}): EngineAdapter {
  return {
    name,
    resume: true,
    liveInput,
    // профиль песочницы хода чата и noShell (--tools без Bash) применяются ниже
    chatIsolation: true,
    // руки хода чата: --mcp-config из job.mcpConfig (claudeArgs, ветка readOnly)
    mcp: true,
    boardHelp: claudeBoardHelp,
    probe() {
      return new Promise((resolve) => {
        execFile(bin, ["--version"], { env: processEnv(env, {}), timeout: 10_000 }, (err, stdout) => {
          if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
            resolve({ installed: false, message: `команда ${name} не установлена` });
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
      let own: EngineAccountRef | undefined;
      try {
        const home = sheberhanaHome(env);
        const acc = claudeAccountOf(job, home, name === "claude" && login === "subscription");
        if (acc !== null && "error" in acc) {
          yield { type: "end", exit_code: 1, error: acc.error };
          return;
        }
        if (acc !== null && job.chatIsolation) {
          // профиль хода чата закрывает SHEBERHANA_HOME целиком, состояние аккаунта в нём не открыть
          yield { type: "end", exit_code: 1, error: `ход чата на аккаунте ${acc.label} не поддержан: используйте аккаунт default` };
          return;
        }
        // галочка «Безопасность» у задачи (job.strictSandbox) — строгий профиль и при sandbox_mode = legacy
        if (claudeStrictRun(job, job.strictSandbox === true ? "strict" : sandboxMode()) !== undefined) {
          // строгий запуск: вход по долгому токену (по подписке) и своя папка состояния; к связке ключей не возвращаемся
          const l = await claudeStrictLaunch(job, home, login, acc?.state ?? claudeHomeDir(home), acc ?? undefined);
          if ("error" in l) {
            yield { type: "end", exit_code: 1, error: l.error };
            return;
          }
          strict = l.run;
          loginEnv = l.env;
          oauth = l.secret ?? "";
          if (acc) own = acc.ref;
        } else if (acc) {
          // не строгий режим, аккаунт не default: свой токен и своя папка состояния, вход default не наследуется
          const l = await strictLoginEnv(home, login, acc.state, acc.tokenFile, acc.label);
          if ("error" in l) {
            yield { type: "end", exit_code: 1, error: l.error };
            return;
          }
          try {
            await fs.mkdir(acc.state, { recursive: true, mode: 0o700 });
          } catch (e) {
            yield { type: "end", exit_code: 1, error: `папка состояния ${acc.label} не создана: ${(e as NodeJS.ErrnoException).code ?? String(e)}` };
            return;
          }
          loginEnv = l.env;
          oauth = l.secret ?? "";
          own = acc.ref;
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
          yield { type: "end", exit_code: 1, error: `доска для ${name} не готова: ${e instanceof Error ? e.message : String(e)}` };
          return;
        }
      }

      const ch = new Channel();
      const send = (e: EngineEvent) => {
        if (e.type === "text" || e.type === "step") e.text = scrub(e.text);
        if (e.type === "step" && e.key !== undefined) e.key = scrub(e.key);
        ch.push(e);
      };
      // канал hook-событий — до spawn и только у движка с подтверждённым профилем (agent-hooks/claude.ts); сбой канала
      // не мешает запуску: состояние остаётся неизвестным
      let hooks: AgentHooksChannel | null = null;
      let hooksOpen = true;
      const hookArgs = job.onAgentState && agentHooksProfile(name) !== null ? agentHooksArgs(name) : [];
      if (hookArgs.length > 0) {
        try {
          hooks = await startAgentHooks({
            // после end и закрытия канала (выход, abort, ошибка) старый callback не действует
            onState: (u) => {
              if (hooksOpen && !ch.closed) job.onAgentState?.(u);
            },
            signal: job.signal,
          });
        } catch (e) {
          console.error(`hook агента ${name}: канал не открыт: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const closeHooks = () => {
        hooksOpen = false;
        hooks?.close();
      };
      const childEnv = processEnv(env, {
        ...(board ? { SHEBER_BOARD_URL: board.url, SHEBER_BOARD_TOKEN: token } : {}),
        ...loginEnv,
        ...(hooks ? agentHookEnv(hooks) : {}),
      });
      // живая сессия: запрос — первым сообщением stdin, процесс ждёт следующих (claudeLiveArgs)
      const live = liveOf(job, liveInput);
      const plain = [...argsFor(job), ...(hooks ? hookArgs : [])];
      const liveArgs = live ? claudeLiveArgs(plain) : null;
      // ключ claude-api и токен владельца процессу агента не читаются (sandbox.ts)
      let cmd: ReturnType<typeof sandboxed>;
      try {
        cmd = sandboxed(bin, liveArgs ? liveArgs.args : plain, {
          home: sheberhanaHome(env),
          env: childEnv,
          cwd: job.cwd,
          sandboxExec,
          allowUnsandboxed: allowUnsandboxed(env),
          // ход чата проекта: свой профиль — без базы доски, логов, чужих чатов и проектов
          ...(job.chatIsolation ? { chat: job.chatIsolation } : {}),
          // sandbox_mode = strict: запись только по списку, ключи и база закрыты (режим — на каждый запуск)
          strict,
          account: own,
        });
        // строгий режим без профиля (нет sandbox-exec при SHEBERHANA_ALLOW_UNSANDBOXED, вложенный запуск) — отказ: токен входа
        // в процесс без профиля не передаём. Исход с error (отказ «вложенный») запускается как есть — он сам завершается ошибкой.
        if (strict !== undefined && !cmd.sandboxed && cmd.error === undefined) {
          throw new Error("строгая песочница не применена (нет sandbox-exec или он вложенный): claude не запущен — строгий режим без профиля не работает");
        }
      } catch (e) {
        // нет sandbox-exec (без SHEBERHANA_ALLOW_UNSANDBOXED=1) или команда не нашлась: агента без песочницы не запускаем
        board?.close();
        closeHooks();
        if (e instanceof CommandNotFound) yield { type: "end", exit_code: 127, error: `${name} не запустился: ${e.message}` };
        else yield { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
        return;
      }
      const child = spawn(cmd.bin, cmd.args, {
        cwd: job.cwd,
        env: childEnv,
        detached: true,
        stdio: [live ? "pipe" : "ignore", "pipe", "pipe"],
      });

      // живой ввод (claude-live.ts): без него — пустые вызовы
      const input = new ClaudeLiveStdin(live, child, liveArgs?.prompt ?? "", () => ch.closed);

      let killTimer: NodeJS.Timeout | undefined;
      const onAbort = () => {
        killGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_AFTER_MS);
        killTimer.unref();
        input.close();
        send({ type: "end", exit_code: null, error: STOPPED });
      };
      job.signal.addEventListener("abort", onAbort, { once: true });

      let result: Json | null = null;
      // расход по сообщениям: нужен, когда строка result пришла с нулями (qwen.ts)
      const messages = new Map<string, MessageUsage>();
      let sessionId = "";
      let stderr = "";
      // строгий запуск по долгому токену: CLI ответил 401 «OAuth access token is invalid» — токен не принят
      let rejected = false;
      // stdin зависит от режима, поэтому тип потоков — общий: stdout и stderr всегда "pipe"
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (s: string) => {
        stderr = (stderr + s).slice(-2000);
        if (oauth !== "" && isTokenRejected(stderr)) rejected = true;
      });
      const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
      // вызовы инструментов по id: ответ (tool_result) уходит детектору зацикливания с подписью своего шага
      const calls = new Map<string, { tool: string; sig: string }>();
      rl.on("line", (line) => {
        input.activity();
        if (oauth !== "" && isTokenRejected(line)) rejected = true;
        const r = parseLine(line);
        for (const e of r.events) send(e);
        for (const c of r.calls ?? []) if (job.onToolResult) calls.set(c.id, { tool: c.tool, sig: scrub(c.sig) });
        for (const a of r.answers ?? []) {
          const c = calls.get(a.id);
          if (!c || !job.onToolResult) continue;
          calls.delete(a.id);
          const answer = { tool: c.tool, key: c.sig, error: a.error, text: a.text };
          ch.defer(() => job.onToolResult?.(answer));
        }
        if (r.limits) job.onLimit?.(r.limits);
        if (r.sessionId && r.sessionId !== sessionId) {
          sessionId = r.sessionId;
          job.onSession?.(sessionId);
        }
        if (r.message) messages.set(r.message.id, r.message.usage);
        if (r.result) {
          result = r.result;
          input.result(r.result);
        }
      });
      const linesDone = new Promise<void>((r) => rl.once("close", () => r()));

      child.once("error", (e) => {
        send({ type: "end", exit_code: 127, error: `${name} не запустился: ${e.message}` });
      });
      child.once("close", (code, sig) => {
        clearTimeout(killTimer);
        input.close();
        void linesDone.then(() => {
          if (ch.closed) return;
          if (result) {
            const { usage, denials, denied } = input.outcome(result);
            if (denials) send({ type: "text", text: denials });
            if (denied.length > 0) {
              try {
                job.onDenials?.(denied);
              } catch (e) {
                // сбой получателя отказов — не повод терять итог запуска, но след в логе запуска остаётся
                send({ type: "text", text: `[sheberhana] отказы движка не переданы исполнителю: ${e instanceof Error ? e.message : String(e)}` });
              }
            }
            send(withMessageUsage(usage, messages));
          }
          const end: Extract<EngineEvent, { type: "end" }> = { type: "end", exit_code: code ?? 1 };
          if (sig) end.error = `${name} убит сигналом ${sig}`;
          else {
            const r = result as Json | null;
            // qwen кладёт текст ошибки не в result, а в errors: ["You've used up your weekly credits…"]
            const errs = r && Array.isArray(r.errors) ? r.errors.filter((x): x is string => typeof x === "string" && x.trim() !== "").join("\n") : "";
            const text = r && typeof r.result === "string" && r.result.trim() !== "" ? r.result : errs;
            const msg = r && r.is_error === true && text !== "" ? scrub(text).slice(0, 500) : "";
            const tail = code !== 0 ? scrub(stderr.trim().split("\n").slice(-5).join("\n")) : "";
            if (msg) end.error = tail ? `${msg}\n${tail}` : msg;
            else if (code !== 0) end.error = tail || `${name} завершился с кодом ${code}`;
            else if (!result) end.error = `${name} не вернул строку result`;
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
        closeHooks();
      }
    },
  };
}
