import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { PREVIEW_LOG_LINES, PREVIEW_MAX, PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from "@sheberhana/shared";
import type { Preview, PreviewStatus } from "@sheberhana/shared";
import { BoardError } from "../core/errors.ts";
import {
  findFreePort,
  groupLive,
  isAddrInUseLog,
  killAttempt,
  portAnswers,
  portOwnedByGroup,
  previewEnv,
  pushLines,
  reapStray,
  sleep,
  trackPid,
  watchGroup,
} from "./preview-proc.ts";
import type { Attempt } from "./preview-proc.ts";

export { previewEnv } from "./preview-proc.ts";

// Предпросмотр задачи: dev-сервер из команды проекта в рабочей копии задачи, на своём порту из 4400–4499.
// Команда идёт отдельной группой процессов (detached), чтобы остановка гасила и её детей (vite, esbuild…).
// Живут, пока к ним обращаются: GET отмечает обращение, sweep гасит те, к которым не обращались idleMs.

export const PREVIEW_IDLE_MS = 30 * 60_000;
export const PREVIEW_READY_TIMEOUT_MS = 90_000;
export const PREVIEW_PORT_RETRIES = 5;

export interface PreviewManagerOptions {
  /** Часы (мс); подменяются в тестах простоя. */
  now?: () => number;
  idleMs?: number;
  readyTimeoutMs?: number;
  max?: number;
  /** Диапазон портов; `{ min: 0, max: 0 }` — свободный эфемерный порт ОС (для изоляции тестов). */
  ports?: { min: number; max: number };
  /** Сколько раз пробовать следующий свободный порт при EADDRINUSE / занятии порта чужим процессом. */
  portRetries?: number;
  /** Как часто проверять простой, мс; 0 — без таймера (тесты зовут sweep сами). */
  sweepMs?: number;
  /** Как часто стучаться в порт, пока сервер поднимается. */
  pollMs?: number;
  /** Сколько ждать выхода группы после SIGTERM, прежде чем SIGKILL. */
  stopGraceMs?: number;
}

export interface PreviewStart {
  /** Ключ предпросмотра: проект и задача. */
  key: string;
  taskId: string;
  cwd: string;
  /** Команда проекта; `{port}` заменяется выделенным портом. */
  command: string;
  urlPath?: string | undefined;
}

export interface PreviewInfo extends Preview {
  key: string;
  pid: number | undefined;
}

interface Entry {
  key: string;
  taskId: string;
  port: number;
  url: string;
  status: PreviewStatus;
  error?: string;
  startedAt: number;
  startedIso: string;
  lastSeen: number;
  attempt: Attempt;
  lines: string[];
  partial: string;
  ready: Promise<void>;
}

export interface PreviewManager {
  /** Запустить или вернуть уже идущий; ждёт, пока порт ответит (или команда упадёт). */
  start(req: PreviewStart): Promise<PreviewInfo>;
  /** Состояние и отметка обращения; нет предпросмотра — undefined. */
  get(key: string): PreviewInfo | undefined;
  /** Погасить группу процессов; false — предпросмотра не было. */
  stop(key: string): Promise<boolean>;
  /** Погасить тех, к кому не обращались idleMs. */
  sweep(): Promise<string[]>;
  list(): PreviewInfo[];
  stopAll(): Promise<void>;
}

const EMPTY_PORTS: ReadonlySet<number> = new Set();

export function createPreviewManager(opts: PreviewManagerOptions = {}): PreviewManager {
  const now = opts.now ?? Date.now;
  const idleMs = opts.idleMs ?? PREVIEW_IDLE_MS;
  const readyTimeoutMs = opts.readyTimeoutMs ?? PREVIEW_READY_TIMEOUT_MS;
  const max = opts.max ?? PREVIEW_MAX;
  const ports = opts.ports ?? { min: PREVIEW_PORT_MIN, max: PREVIEW_PORT_MAX };
  const portRetries = Math.max(0, opts.portRetries ?? PREVIEW_PORT_RETRIES);
  const pollMs = opts.pollMs ?? 200;
  const stopGraceMs = opts.stopGraceMs ?? 3000;
  const entries = new Map<string, Entry>();
  const stray = new Set<Attempt>();
  // выбор порта и запуск — по одному, чтобы два одновременных запроса не взяли один порт и не запустили два сервера
  let chain: Promise<unknown> = Promise.resolve();
  // после stopAll новые запуски не принимаются
  let closed = false;
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const sweepMs = opts.sweepMs ?? 60_000;
  const timer = sweepMs > 0 ? setInterval(() => void manager.sweep(), sweepMs) : undefined;
  timer?.unref();

  function info(e: Entry): PreviewInfo {
    const log = e.partial !== "" ? [...e.lines, e.partial].slice(-PREVIEW_LOG_LINES) : [...e.lines];
    return {
      key: e.key,
      pid: e.attempt.child.pid,
      task_id: e.taskId,
      status: e.status,
      url: e.url,
      port: e.port,
      started: e.startedIso,
      log,
      ...(e.error !== undefined ? { error: e.error } : {}),
    };
  }

  function note(e: Entry, message: string): void {
    if (e.partial !== "") pushLines(e, "\n");
    pushLines(e, `[preview] ${message}\n`);
  }

  function freePort(exclude: ReadonlySet<number>): Promise<number> {
    const taken = new Set([...entries.values()].map((e) => e.port));
    return findFreePort(ports, taken, exclude);
  }

  const kill = (a: Attempt): Promise<void> => killAttempt(a, stopGraceMs, stray);

  function spawnAttempt(e: Entry, req: PreviewStart, port: number): Attempt {
    const command = req.command.replaceAll("{port}", String(port));
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: req.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: previewEnv({ PORT: String(port) }),
    });
    let markExit: () => void = () => {};
    const a: Attempt = {
      port,
      child,
      alive: true,
      groupGone: false,
      exited: new Promise<void>((r) => (markExit = r)),
      lines: [],
      partial: "",
    };
    if (child.pid !== undefined) trackPid(child.pid);
    // декодер на поток: многобайтовый символ, разрезанный между кусками, не портится
    for (const stream of [child.stdout, child.stderr]) {
      const dec = new StringDecoder("utf8");
      stream?.on("data", (c: Buffer) => {
        const text = dec.write(c);
        pushLines(a, text);
        pushLines(e, text);
      });
      stream?.on("end", () => {
        const text = dec.end();
        pushLines(a, text);
        pushLines(e, text);
      });
    }
    // выход отмечаем после того, как дочитан вывод ('close'), но не ждём дольше 500 мс: потомки могут держать трубы
    const closed = new Promise<void>((r) => child.once("close", () => r()));
    let exiting = false;
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exiting) return;
      exiting = true;
      // лидер вышел: с этого момента следим за группой непрерывно, чтобы не слать сигнал по переиспользованному pid;
      // потомки могли остаться — тогда группа остаётся под выходным хуком, пока не исчезнет
      watchGroup(a);
      void Promise.race([closed, sleep(500)]).then(() => {
        a.alive = false;
        a.exitError = signal ? `команда остановлена сигналом ${signal}` : `команда завершилась с кодом ${code ?? "?"}`;
        // если сервер уже поднялся (ready) и упал позже — помечаем failed;
        // во время запуска (starting) решение о повторе при EADDRINUSE или failed принимает waitReady
        if (e.attempt === a && e.status === "ready" && entries.get(e.key) === e) {
          e.status = "failed";
          e.error = a.exitError;
        }
        markExit();
      });
    };
    child.once("exit", onExit);
    child.once("error", (err) => {
      const text = String(err) + "\n";
      pushLines(a, text);
      pushLines(e, text);
      onExit(127, null);
    });
    return a;
  }

  function createEntry(req: PreviewStart, port: number): Entry {
    const t = now();
    const e: Entry = {
      key: req.key,
      taskId: req.taskId,
      port,
      url: `http://127.0.0.1:${port}${req.urlPath ?? ""}`,
      status: "starting",
      startedAt: t,
      startedIso: new Date(t).toISOString(),
      lastSeen: t,
      attempt: undefined as unknown as Attempt,
      lines: [],
      partial: "",
      ready: Promise.resolve(),
    };
    e.attempt = spawnAttempt(e, req, port);
    return e;
  }

  type AttemptOutcome = "ready" | "busy" | "failed" | "timeout" | "cancelled";

  async function waitAttempt(
    e: Entry,
    a: Attempt,
    deadline: number,
    started: number,
  ): Promise<AttemptOutcome> {
    while (a.alive && entries.get(e.key) === e && !closed) {
      if (await portAnswers(a.port)) {
        if (entries.get(e.key) !== e || closed) return "cancelled";
        if (!a.alive) break;
        const pid = a.child.pid;
        const owned = pid !== undefined ? await portOwnedByGroup(a.port, pid) : undefined;
        if (entries.get(e.key) !== e || closed) return "cancelled";
        if (!a.alive) break;
        if (owned === false) {
          // наша группа могла уже умереть за время lsof — тогда ждём exit, чтобы отличить EADDRINUSE от обычного падения
          if (!groupLive(a)) {
            await a.exited;
            break;
          }
          // если порт уже закрылся (наш процесс коротко открыл и закрыл), чужого процесса там нет
          if (!(await portAnswers(a.port))) continue;
          // порт продолжает слушать посторонний процесс (гонка между freePort и listen)
          return "busy";
        }
        return "ready";
      }
      // таймаут считаем и по подменённым, и по настоящим часам: подменённые в тестах могут стоять
      if (now() >= deadline || Date.now() - started >= readyTimeoutMs) {
        return "timeout";
      }
      await Promise.race([sleep(pollMs), a.exited]);
    }
    if (entries.get(e.key) !== e || closed) return "cancelled";
    return isAddrInUseLog(a.lines, a.partial) ? "busy" : "failed";
  }

  async function waitReady(e: Entry, req: PreviewStart): Promise<void> {
    const deadline = now() + readyTimeoutMs;
    const started = Date.now();
    const tried = new Set<number>([e.port]);
    const maxAttempts = 1 + portRetries;

    for (let attemptNo = 1; ; attemptNo++) {
      const a = e.attempt;
      const outcome = await waitAttempt(e, a, deadline, started);
      if (outcome === "cancelled") return;
      if (outcome === "ready") {
        if (entries.get(e.key) === e && e.status === "starting") e.status = "ready";
        return;
      }
      if (outcome === "timeout") {
        e.status = "failed";
        e.error = `порт ${a.port} не ответил за ${Math.round(readyTimeoutMs / 1000)} с`;
        await kill(a);
        return;
      }
      if (outcome === "failed") {
        e.status = "failed";
        e.error = a.exitError ?? "команда завершилась с ошибкой";
        return;
      }
      // outcome === "busy": порт оказался занят другим процессом / EADDRINUSE — догашиваем попытку и берём следующий порт
      await kill(a);
      if (entries.get(e.key) !== e || closed) return;
      if (attemptNo >= maxAttempts) {
        note(e, `порт ${a.port} занят (EADDRINUSE), попытки исчерпаны (${maxAttempts})`);
        e.status = "failed";
        e.error = `порт ${a.port} занят (EADDRINUSE) после ${maxAttempts} попыток`;
        return;
      }
      note(e, `порт ${a.port} занят (EADDRINUSE), пробую другой порт`);
      const next = await serial(async (): Promise<{ attempt?: Attempt; error?: string }> => {
        if (closed || entries.get(e.key) !== e) return {};
        let nextPort: number;
        try {
          nextPort = await freePort(tried);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
        if (closed || entries.get(e.key) !== e) return {};
        tried.add(nextPort);
        const created = spawnAttempt(e, req, nextPort);
        e.port = nextPort;
        e.url = `http://127.0.0.1:${nextPort}${req.urlPath ?? ""}`;
        e.attempt = created;
        return { attempt: created };
      });
      if (next.error !== undefined) {
        note(e, next.error);
        e.status = "failed";
        e.error = next.error;
        return;
      }
      if (!next.attempt) return;
    }
  }

  // в предел идут и записи, чья команда вышла, но потомки в группе ещё живы, а также стартующие/повторяющие порт
  const live = () =>
    [...entries.values()].filter((e) => e.status === "starting" || e.attempt.alive || groupLive(e.attempt));

  const manager: PreviewManager = {
    async start(req) {
      if (closed) throw new BoardError("conflict", "Сервис останавливается — предпросмотр не запускается");
      const e = await serial(async () => {
        // запуск, ждавший в очереди, пока шла остановка, не стартует
        if (closed) throw new BoardError("conflict", "Сервис останавливается — предпросмотр не запускается");
        const cur = entries.get(req.key);
        if (cur && cur.status !== "failed") {
          cur.lastSeen = now();
          return cur;
        }
        // упавшая запись могла оставить живую группу (идёт kill по таймауту, потомки) — догасить до замены
        if (cur) {
          await kill(cur.attempt);
          entries.delete(req.key);
        }
        // предел: новый сверх предела гасит самый старый
        const running = live().sort((a, b) => a.startedAt - b.startedAt);
        while (running.length >= max) {
          const oldest = running.shift()!;
          entries.delete(oldest.key);
          await kill(oldest.attempt);
        }
        const port = await freePort(EMPTY_PORTS);
        if (closed) throw new BoardError("conflict", "Сервис останавливается — предпросмотр не запускается");
        const created = createEntry(req, port);
        entries.set(req.key, created);
        // ожидание — после записи: цикл ждёт, пока запись в entries именно эта
        created.ready = waitReady(created, req);
        return created;
      });
      await e.ready;
      return info(e);
    },
    get(key) {
      const e = entries.get(key);
      if (!e) return undefined;
      e.lastSeen = now();
      return info(e);
    },
    async stop(key) {
      const e = entries.get(key);
      if (!e) return false;
      entries.delete(key);
      await kill(e.attempt);
      return true;
    },
    async sweep() {
      reapStray(stray);
      const t = now();
      const idle = [...entries.values()].filter((e) => t - e.lastSeen >= idleMs).map((e) => e.key);
      for (const key of idle) await manager.stop(key);
      return idle;
    },
    list() {
      return [...entries.values()].map(info);
    },
    async stopAll() {
      closed = true;
      if (timer) clearInterval(timer);
      // дождаться очереди: идущий запуск допишет запись и попадёт под остановку, ждущие откажутся по closed
      await chain;
      await Promise.all([...entries.keys()].map((k) => manager.stop(k)));
      reapStray(stray);
    },
  };
  return manager;
}
