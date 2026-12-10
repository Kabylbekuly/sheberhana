import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { EngineEvent } from "@sheberhana/shared";
import { boardScript, Channel, installBoardScript, killGroup, startBoard } from "./board-server.ts";
import { allowUnsandboxed, CommandNotFound, sandboxed } from "./sandbox.ts";
import { toolKey, toolText } from "./tool-text.ts";
import { sheberhanaHome } from "../home.ts";
import { starsHelp } from "../ratings/stars.ts";
import type { EngineAdapter, EngineJob } from "./types.ts";

/**
 * Antigravity CLI (`agy -p … --output-format stream-json`), agy 1.5.18 (26.11.2026). Живьём снят запуск, зависший
 * на разрешении (init → step_update user_input → result ERROR print_timeout, stderr `AGY_ERROR: {…}`, код 3) — он
 * дословно в test/engine-antigravity.test.ts (LIVE_TIMEOUT). agy отдаёт `num_turns: 1` на весь запуск.
 *
 * ДОПУЩЕНИЯ (живьём не сняты; взяты из строк и списка изменений внутри бинарника agy):
 * - у `step_update` есть ещё `tool_name` и `tool_info`; `state` — без префикса CORTEX_STEP_STATUS_ (PENDING, RUNNING,
 *   WAITING, DONE, ERROR…). Шаг с `tool_name` показываем один раз: когда `tool_info` впервые дал команду/путь
 *   (первые обновления приходят без него) или шаг закончился без них. Неизвестные события и поля пропускаем.
 * - WAITING у шага — CLI ждёт решения человека (разрешение). Без диалога ответить некому: если за `waitMs` после
 *   WAITING поток не сдвинулся, процесс останавливается с ошибкой «модель ждала разрешения на …».
 * - текст ответа: строковые `text`/`content`/`delta`/`response` у событий `message`/`text`/`response` и у
 *   `step_update`; если текста не было — `result.response` в конце.
 * - `usage`: вход и кэш — по сумме с `total_tokens` (см. parseAgyUsage); `thinking_tokens` — к выходу.
 * - `--print-timeout` не передаём (без него `-p` ждёт без предела): длинный запуск останавливает AbortSignal.
 *
 * Права (без `--dangerously-skip-permissions`), `--settings` `{"permissions":{"allow":[…]}}` (ключ во множественном
 * числе, `permission` agy отвергает); правила `command(<префикс>)`, `write_file(<путь>)`, `read_file(<путь>)`:
 * - исполнитель: `--mode accept-edits`, git, доска, разрешённые команды, запись в папку задачи; прочее CLI спросит →
 *   ожидание → остановка с понятной ошибкой.
 * - проверяющий и lead: режим по умолчанию, только чтение, `git log/diff/show/status` и доска; lead ещё пишет в папку
 *   плана и файл задачи. `--mode plan` нельзя: в нём CLI сам отдаёт план «модели исполнения», которая правит файлы.
 *
 * Hooks: agy запускается без них (matrix и причина — agent-hooks/antigravity.ts): канал состояния не открывается,
 * `job.onAgentState` не вызывается, в `--settings` только permissions, в рабочую копию и глобальный конфиг ничего не пишется.
 *
 * Доска — общая, board-server.ts: скрипт `sheber` рядом с файлом задачи, адрес и токен только в окружении agy.
 */

export interface AntigravityAdapterOptions {
  /** Команда agy (в тестах — заглушка). По умолчанию agy из PATH или ~/.local/bin/agy. */
  bin?: string;
  /** Окружение сервиса, из которого собирается окружение процесса (без SHEBERHANA_*). */
  env?: NodeJS.ProcessEnv;
  /** Сколько ждать после шага в состоянии WAITING, прежде чем остановить запуск (мс). */
  waitMs?: number;
  /** sandbox-exec (sandbox.ts; в тестах — несуществующий путь или настоящий). Секреты ищутся в SHEBERHANA_HOME из `env`. */
  sandboxExec?: string;
}

type Usage = Extract<EngineEvent, { type: "usage" }>;
type End = Extract<EngineEvent, { type: "end" }>;

const STOPPED = "остановлен";
const KILL_AFTER_MS = 3000;
const WAIT_MS = 3 * 60_000;
export const AGY_MISSING = "Antigravity CLI (agy) не запускается: установите его и проверьте `agy --version`";

/** agy из PATH, иначе ~/.local/bin/agy (так ставит установщик), иначе просто «agy». */
export function defaultAgyBin(env: NodeJS.ProcessEnv = process.env): string {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, "agy");
    if (fsSync.existsSync(f)) return f;
  }
  const local = path.join(env.HOME || os.homedir(), ".local", "bin", "agy");
  return fsSync.existsSync(local) ? local : "agy";
}

const READ_ONLY_GIT = ["git log", "git diff", "git show", "git status"];
const command = (prefix: string) => `command(${prefix})`;

/** Разрешения для `--settings` по роли. */
export function agyPermissions(job: EngineJob): { allow: string[] } {
  const sheber = boardScript(job);
  const taskDir = path.dirname(sheber);
  const allow: string[] = [];
  if (job.role === "worker") {
    allow.push(command("git"), command(sheber));
    // задача на доверии: любые команды — command(*) (допущение, живьём не снято; все агенты сейчас на claude)
    if (job.openCommands === true) allow.push(command("*"));
    else for (const c of job.allowedCommands) if (c.trim()) allow.push(command(c.trim()));
    allow.push(`write_file(${taskDir})`);
  } else {
    allow.push(command(sheber), ...READ_ONLY_GIT.map(command));
    if (job.role === "lead") {
      if (job.outDir) allow.push(`write_file(${job.outDir})`);
      if (job.taskFile) allow.push(`write_file(${job.taskFile})`);
    }
  }
  allow.push(`read_file(${taskDir})`);
  if (job.kbDir) allow.push(`read_file(${job.kbDir})`);
  return { allow: [...new Set(allow)] };
}

/** Аргументы agy по роли. Запрос — в `-p`, stdin закрыт. */
export function agyArgs(job: EngineJob): string[] {
  const sheber = boardScript(job);
  const args = ["-p", job.prompt, "--output-format", "stream-json"];
  if (job.model) args.push("--model", job.model);
  if (job.role === "worker") args.push("--mode", "accept-edits");
  args.push("--add-dir", path.dirname(sheber));
  if (job.role === "lead" && job.outDir) args.push("--add-dir", job.outDir);
  if (job.kbDir) args.push("--add-dir", job.kbDir);
  args.push("--settings", JSON.stringify({ permissions: agyPermissions(job) }));
  return args;
}

/** Абзац задания о доске: полный путь скрипта и команды по роли. */
export function agyBoardHelp(job: EngineJob): string {
  const sheber = boardScript(job);
  const id = job.taskId ?? "";
  if (job.role === "reviewer") {
    return [
      `Решение выносится ровно одной командой доски ${sheber} (в терминале):`,
      `   одобрить: ${sheber} approve ${id} ${job.agent} "коротко почему"`,
      `   вернуть автору: ${sheber} reject ${id} ${job.agent} "что и где исправить" — конкретно: файл, место, что не так.`,
      ...starsHelp(sheber, id, job.agent),
    ].join("\n");
  }
  return [
    `Доска: команда ${sheber} (note, hold, done, expand-scope, discover, search). Перед сложной задачей поищи похожее: ${sheber} search "слова из задачи".`,
    `По ходу работы пиши ${sheber} note ${id} ${job.agent} "что сделано".`,
    `Нужен свободный соседний файл вне scope без паузы: ${sheber} expand-scope <путь> --reason "зачем". Если файл занят другой задачей — доска откажет с причиной.`,
    `Нашёл побочный баг или доработку вне scope: ${sheber} discover "<заголовок>" --scope <пути> --body "описание" — создаст новую задачу в текущем спринте, не прерывая текущую.`,
    `Закрыть задачу: ${sheber} done ${id}. Поставить на паузу: ${sheber} hold ${id} "конкретная причина".`,
    `Каждую команду доски вызывай отдельной командой терминала ровно так, полным путём ${sheber}: без переменных, без cd и без склейки через && или ; с git, проверкой или другими командами — иначе движок попросит разрешения, а спросить некого.`,
    `Разрешены только git, доска и команды проекта; другие команды не запускай — запуск остановится. ${sheber} hold доступен всегда.`,
    `В этом режиме ответ без вызова инструмента завершает запуск: не заканчивай ход словами „дальше я…“ — делай следующий шаг сразу; закончил — вызови ${sheber} done ${id}, не можешь — ${sheber} hold ${id} "причина".`,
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
const short = (s: string) => s.slice(0, 200);

/**
 * `result.usage` → расход. Цены нет — 0, сервис считает по каталогу.
 * Входит ли кэш во вход и размышления в выход — по сумме с `total_tokens`:
 * - total = in + out + think + cache → кэш отдельно: вход = in;
 * - total = in + out + think          → кэш внутри входа: вход = in − cache;
 * - total = in + out + cache          → размышления внутри out: выход = out;
 * - total = in + out                  → и то и другое внутри;
 * - иначе (нет total или не сошлось) — как у Gemini API: кэш внутри входа, размышления отдельно.
 * Размышления всегда считаются выходом.
 */
export function parseAgyUsage(u: Json, extra: { status?: string; turns?: number; model?: string } = {}): Usage {
  const i = num(u.input_tokens);
  const o = num(u.output_tokens);
  const th = num(u.thinking_tokens);
  const c = num(u.cache_read_tokens);
  const total = num(u.total_tokens);
  let input = Math.max(0, i - c);
  let output = o + th;
  if (total > 0) {
    if (total === i + o + th + c) input = i;
    else if (total === i + o + th) input = Math.max(0, i - c);
    else if (total === i + o + c) {
      input = i;
      output = o;
    } else if (total === i + o) output = o;
  }
  return {
    type: "usage",
    status: extra.status ?? "ok",
    turns: extra.turns ?? 0,
    input,
    output,
    cache_read: c,
    cache_write: 0,
    cost_usd: 0,
    model: extra.model ?? "",
  };
}

/** Состояние шага без префикса: `CORTEX_STEP_STATUS_WAITING` → `WAITING`. */
function stepState(x: unknown): string {
  return str(x).toUpperCase().replace(/^(?:CORTEX_)?STEP_STATUS_/, "").replace(/^STATE_/, "");
}

export { toolText };

/** Сетевой сбой agy (проверка доступа, обрыв соединения) — по нему запуск до первого шага повторяется на другом движке. */
const NETWORK_ERROR = /eligibility check failed|\bEOF\b|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|connection (?:reset|refused)/i;

/** Запуск упал на сети до первого шага и без ответа модели: расход не отдаём — сервис сочтёт это сбоем запуска движка. */
export function agyNetworkFailure(stream: AgyStream, end: End, stderr: string): boolean {
  if (end.exit_code === 0 || stream.steps > 0 || stream.hadText) return false;
  return NETWORK_ERROR.test(`${end.error ?? ""}\n${stderr}`);
}

const STEP_END = new Set(["DONE", "ERROR", "CANCELED", "CLEARED", "INVALID"]);
const TEXT_EVENTS = new Set(["message", "text", "response", "assistant", "agent_message"]);

/** Разбор потока построчно. Мусорная строка уходит как `text`, неизвестные события пропускаются. */
export class AgyStream {
  private shown = new Set<string>();
  /** Сколько шагов с инструментом показано — число ходов, если agy занизил num_turns. */
  steps = 0;
  model = "";
  result: Json | null = null;
  /** Был ли текст ответа в потоке (иначе в конце покажем result.response). */
  hadText = false;
  /** Что сейчас ждёт разрешения (инструмент или вид шага); пусто — ничего. */
  waiting = "";
  /** Что последним ждало разрешения — для сообщения об ошибке. */
  lastWaiting = "";

  private textOf(o: Json): string {
    for (const k of ["text", "content", "delta", "response"]) if (str(o[k]) !== "") return str(o[k]);
    return "";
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
    const ev = str(o.event);
    switch (ev) {
      case "init": {
        const init = obj(o.init);
        this.model = str(init.model);
        if (this.model) out.push({ type: "step", tool: "init", text: `модель ${this.model}` });
        break;
      }
      case "step_update": {
        const s = obj(o.step_update);
        const state = stepState(s.state);
        const type = str(s.step_type);
        const tool = str(s.tool_name);
        // step_index приходит числом (0, 1, …) или строкой: без String() все шаги одного инструмента склеились бы
        const idx = typeof s.step_index === "number" ? String(s.step_index) : str(s.step_index);
        const key = `${idx}:${tool || type}`;
        this.waiting = state === "WAITING" ? tool || type || "действие" : "";
        const info = toolText(s.tool_info);
        if (this.waiting) this.lastWaiting = info ? `${this.waiting} «${info}»` : this.waiting;
        // первое обновление шага бывает без tool_info — ждём текста или конца шага
        if (tool && !this.shown.has(key) && (info !== "" || STEP_END.has(state))) {
          this.shown.add(key);
          this.steps++;
          const sig = toolKey(s.tool_info, info);
          out.push(sig !== undefined ? { type: "step", tool, text: info, key: sig } : { type: "step", tool, text: info });
        }
        if (!tool && type !== "user_input" && state === "DONE") this.say(out, this.textOf(s));
        break;
      }
      case "result":
        this.waiting = "";
        this.result = obj(o.result);
        break;
      default:
        if (TEXT_EVENTS.has(ev)) this.say(out, this.textOf(obj(o[ev])) || this.textOf(o));
        break;
    }
    return out;
  }

  private say(out: EngineEvent[], t: string): void {
    if (t.trim() === "") return;
    this.hadText = true;
    out.push({ type: "text", text: t });
  }

  /** Ответ из result, если в потоке его не было. */
  end(): EngineEvent[] {
    const r = this.result;
    if (!r || this.hadText) return [];
    const t = str(r.response);
    return t.trim() !== "" ? [{ type: "text", text: t }] : [];
  }
}

/** Последняя строка `AGY_ERROR: {...}` из stderr. */
export function parseAgyError(stderr: string): { short_error?: string; status?: string; reason?: string } | null {
  const lines = stderr.split("\n").filter((l) => l.includes("AGY_ERROR:"));
  const last = lines.at(-1);
  if (!last) return null;
  try {
    const o = obj(JSON.parse(last.slice(last.indexOf("AGY_ERROR:") + "AGY_ERROR:".length).trim()));
    return { short_error: str(o.short_error) || undefined, status: str(o.status) || undefined, reason: str(o.reason) || undefined };
  } catch {
    return null;
  }
}

/** Сообщение об ожидании разрешения. */
export function waitMessage(what: string, detail = ""): string {
  const w = what || "действие";
  const base = `модель ждала разрешения на ${w}: без диалога его некому дать — добавьте команду в разрешённые команды агента или проекта`;
  return detail ? `${base} (${detail})` : base;
}

// ---------- запуск ----------

function processEnv(base: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("SHEBERHANA_") && v !== undefined) env[k] = v;
  return { ...env, ...extra };
}

/** Итог запуска по результату, коду, stderr и ожиданию разрешения. */
export function agyEnd(
  stream: AgyStream,
  code: number | null,
  sig: NodeJS.Signals | null,
  stderr: string,
  stalled: string | null,
): End {
  const r = stream.result;
  if (stalled !== null) return { type: "end", exit_code: 1, error: waitMessage(stalled) };
  const end: End = { type: "end", exit_code: code ?? 1 };
  if (sig) {
    end.error = `agy убит сигналом ${sig}`;
    return end;
  }
  const failed = (r !== null && str(r.status).toUpperCase() === "ERROR") || code !== 0;
  if (!failed) {
    if (!r) end.error = "agy не вернул событие result";
    return end;
  }
  const agyErr = parseAgyError(stderr);
  const rerr = r ? str(r.error) : "";
  const timeout = (r && str(r.finished_reason) === "print_timeout") || agyErr?.status === "DEADLINE_EXCEEDED" ||
    agyErr?.reason === "print_timeout";
  const empty = !r || str(r.response).trim() === "";
  let msg: string;
  if (timeout && empty) msg = waitMessage(stream.lastWaiting, rerr || agyErr?.short_error || "");
  else msg = rerr || agyErr?.short_error || "";
  const tail = stderr.trim().split("\n").filter((l) => !l.includes("AGY_ERROR:")).slice(-5).join("\n");
  if (msg) end.error = msg.slice(0, 500);
  else end.error = tail || `agy завершился с кодом ${code}`;
  if (end.exit_code === 0) end.exit_code = 1;
  return end;
}

export function createAntigravityAdapter(
  { bin, env = process.env, waitMs = WAIT_MS, sandboxExec }: AntigravityAdapterOptions = {},
): EngineAdapter {
  const exe = bin ?? defaultAgyBin(env);
  return {
    name: "antigravity",
    boardHelp: agyBoardHelp,
    probe() {
      return new Promise((resolve) => {
        execFile(exe, ["--version"], { env: processEnv(env, {}), timeout: 10_000 }, (err, stdout) => {
          const first = String(stdout).trim().split("\n")[0] ?? "";
          const version = /\d+\.\d+\.\d+\S*/.exec(first)?.[0] ?? first;
          if (err || !version) {
            resolve({ installed: false, message: AGY_MISSING });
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
      const token = crypto.randomBytes(24).toString("hex");
      const scrub = (s: string) => (s.includes(token) ? s.replaceAll(token, "***") : s);
      let board: { url: string; close(): void };
      try {
        await installBoardScript(boardScript(job));
        board = await startBoard(job, token);
      } catch (e) {
        yield { type: "end", exit_code: 1, error: `доска для agy не готова: ${e instanceof Error ? e.message : String(e)}` };
        return;
      }

      const ch = new Channel();
      const send = (e: EngineEvent) => {
        if (e.type === "text" || e.type === "step") e.text = scrub(e.text);
        if (e.type === "step" && e.key !== undefined) e.key = scrub(e.key);
        if (e.type === "end" && e.error) e.error = scrub(e.error);
        ch.push(e);
      };
      const childEnv = processEnv(env, { SHEBER_BOARD_URL: board.url, SHEBER_BOARD_TOKEN: token });
      // ключ claude-api и токен владельца процессу агента не читаются (sandbox.ts)
      let cmd: ReturnType<typeof sandboxed>;
      try {
        cmd = sandboxed(exe, agyArgs(job), {
          home: sheberhanaHome(env),
          env: childEnv,
          cwd: job.cwd,
          sandboxExec,
          allowUnsandboxed: allowUnsandboxed(env),
        });
      } catch (e) {
        // нет sandbox-exec (без SHEBERHANA_ALLOW_UNSANDBOXED=1) или команда не нашлась: агента без песочницы не запускаем
        board.close();
        if (e instanceof CommandNotFound) yield { type: "end", exit_code: 127, error: `agy не запустился: ${e.message}` };
        else yield { type: "end", exit_code: 1, error: e instanceof Error ? e.message : String(e) };
        return;
      }
      const child = spawn(cmd.bin, cmd.args, {
        cwd: job.cwd,
        env: childEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (child.pid !== undefined) job.onStart?.(child.pid);

      let killTimer: NodeJS.Timeout | undefined;
      let waitTimer: NodeJS.Timeout | undefined;
      const stop = () => {
        killGroup(child.pid, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_AFTER_MS);
        killTimer.unref();
      };
      const onAbort = () => {
        clearTimeout(waitTimer);
        stop();
        send({ type: "end", exit_code: null, error: STOPPED });
      };
      job.signal.addEventListener("abort", onAbort, { once: true });

      const stream = new AgyStream();
      // ожидание разрешения: шаг в WAITING и тишина waitMs — останавливаем сами
      let stalled: string | null = null;
      const watch = () => {
        clearTimeout(waitTimer);
        waitTimer = undefined;
        if (!stream.waiting) return;
        waitTimer = setTimeout(() => {
          if (!stream.waiting || killTimer) return;
          stalled = stream.lastWaiting;
          stop();
        }, waitMs);
        waitTimer.unref();
      };

      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (s: string) => {
        stderr = (stderr + s).slice(-4000);
      });
      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        for (const e of stream.line(line)) send(e);
        watch();
      });
      const linesDone = new Promise<void>((r) => rl.once("close", () => r()));

      child.once("error", (e) => {
        clearTimeout(waitTimer);
        send({ type: "end", exit_code: 127, error: `agy не запустился: ${e.message}` });
      });
      child.once("close", (code, sig) => {
        clearTimeout(killTimer);
        clearTimeout(waitTimer);
        void linesDone.then(() => {
          if (ch.closed) return;
          for (const e of stream.end()) send(e);
          const r = stream.result;
          const end = agyEnd(stream, code, sig, stderr, stalled);
          if (r && r.usage !== undefined && !agyNetworkFailure(stream, end, stderr)) {
            send(parseAgyUsage(obj(r.usage), {
              status: end.exit_code === 0 ? "ok" : "error",
              turns: Math.max(num(r.num_turns), stream.steps),
              model: stream.model || job.model || "",
            }));
          }
          send(end);
        });
      });

      try {
        yield* ch.drain();
      } finally {
        job.signal.removeEventListener("abort", onAbort);
        clearTimeout(waitTimer);
        // потребитель ушёл раньше времени: процесс не оставляем (при отмене SIGKILL уже запланирован)
        if (!killTimer && child.exitCode === null && child.signalCode === null) killGroup(child.pid, "SIGTERM");
        board.close();
      }
    },
  };
}
