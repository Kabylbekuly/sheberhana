import { execFile } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import net from "node:net";
import { PREVIEW_LOG_LINES } from "@sheberhana/shared";

// Низкоуровневая часть предпросмотра (runner/preview.ts): группы процессов, очистка окружения,
// выбор и проверка портов, буфер вывода и распознавание EADDRINUSE.

export interface PortRange {
  min: number;
  max: number;
}

export interface LogBuffer {
  lines: string[];
  partial: string;
}

export interface Attempt extends LogBuffer {
  port: number;
  child: ChildProcess;
  alive: boolean;
  /** Группу видели исчезнувшей: её pid мог быть переиспользован — сигналов больше не шлём. */
  groupGone: boolean;
  exited: Promise<void>;
  exitError?: string;
}

export const sleep = (ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms));

// при аварийном выходе сервиса (process.exit) гасим живые группы синхронно
const livePids = new Set<number>();
let exitHookSet = false;
export function trackPid(pid: number): void {
  livePids.add(pid);
  if (exitHookSet) return;
  exitHookSet = true;
  process.once("exit", () => {
    for (const p of livePids) killGroup(p, "SIGKILL");
  });
}

/** Жива ли группа процессов (команда или её потомки). */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// окружение команды — только белый список: секреты сервиса (SHEBERHANA_*, *_TOKEN, *_KEY, AWS_*…) не передаются,
// а вывод команды отдаётся через GET
const ENV_ALLOW = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "TERM", "TZ"]);
export function previewEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (ENV_ALLOW.has(k) || k.startsWith("LC_")) env[k] = v;
  }
  return { ...env, ...extra };
}

// сигнал только группе: одиночный kill(pid) после исчезновения группы мог бы попасть в чужой процесс
function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    /* группы уже нет */
  }
}

/**
 * Жива ли группа попытки. Пока группа существует, её номер (pid лидера) не переиспользуется;
 * как только увидели её исчезнувшей — запоминаем и больше в этот pid не стучимся.
 */
export function groupLive(a: Attempt): boolean {
  const pid = a.child.pid;
  if (a.groupGone || pid === undefined) return false;
  if (groupAlive(pid)) return true;
  a.groupGone = true;
  livePids.delete(pid);
  return false;
}

/** Сигнал группе попытки — только пока её существование наблюдается. */
function signalGroup(a: Attempt, signal: NodeJS.Signals): void {
  if (groupLive(a)) killGroup(a.child.pid!, signal);
}

/** Опрос живости группы после выхода лидера, пока она не исчезнет: окно переиспользования pid — не больше периода. */
const GROUP_WATCH_MS = 250;
export function watchGroup(a: Attempt): void {
  if (!groupLive(a)) return;
  const t = setInterval(() => {
    if (!groupLive(a)) clearInterval(t);
  }, GROUP_WATCH_MS);
  t.unref();
}

// гасим по живости группы, а не самой команды: команда могла выйти, оставив потомков (dev-сервер фоном)
async function waitGroupGone(a: Attempt, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (groupLive(a)) {
    if (Date.now() >= until) return false;
    await sleep(50);
  }
  return true;
}

// группы, пережившие SIGKILL: запись уже убрана, но управление не теряем — sweep и stopAll догашивают,
// выходной хук держит pid, пока группа жива. Живость наблюдается непрерывно (watchGroup), поэтому
// исчезнувшая группа сюда не попадёт и сигнал по переиспользованному pid не уйдёт.
export function reapStray(stray: Set<Attempt>): void {
  for (const a of stray) {
    signalGroup(a, "SIGKILL");
    if (!groupLive(a)) stray.delete(a);
  }
}

export async function killAttempt(a: Attempt, stopGraceMs: number, stray: Set<Attempt>): Promise<void> {
  if (a.child.pid === undefined) return;
  let gone = true;
  if (groupLive(a)) {
    signalGroup(a, "SIGTERM");
    if (!(await waitGroupGone(a, stopGraceMs))) {
      signalGroup(a, "SIGKILL");
      gone = await waitGroupGone(a, stopGraceMs);
    }
  }
  if (a.alive) await a.exited;
  if (!gone && groupLive(a)) {
    stray.add(a);
    watchGroup(a);
  }
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") resolve(false);
      else reject(err);
    });
    srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

function pickEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("не удалось выделить свободный порт"))));
    });
  });
}

export async function findFreePort(
  ports: PortRange,
  taken: ReadonlySet<number>,
  exclude: ReadonlySet<number>,
): Promise<number> {
  if (ports.min === 0 && ports.max === 0) {
    for (let i = 0; i < 20; i++) {
      const p = await pickEphemeralPort();
      if (!taken.has(p) && !exclude.has(p)) return p;
    }
    throw new Error("нет свободного эфемерного порта");
  }
  for (let p = ports.min; p <= ports.max; p++) {
    if (taken.has(p) || exclude.has(p)) continue;
    if (await isPortFree(p)) return p;
  }
  throw new Error(`нет свободного порта в ${ports.min}–${ports.max}`);
}

export function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(1000, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/**
 * Слушает ли порт процесс из нашей группы (pgid).
 * true — наш процесс; false — порт держит чужой процесс; undefined — проверить нельзя (нет lsof и т.п.).
 */
export function portOwnedByGroup(port: number, pgid: number): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-nP", "-g", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpg"],
      { timeout: 2000, maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          const lines = stdout.split(/\r?\n/);
          if (lines.includes("g" + pgid)) {
            resolve(true);
            return;
          }
          const hasG = lines.some((l) => /^g\d+$/.test(l));
          const hasP = lines.some((l) => /^p\d+$/.test(l));
          if (hasG) {
            resolve(false);
            return;
          }
          if (hasP) {
            resolve(undefined);
            return;
          }
          resolve(false);
          return;
        }
        // у execFile код выхода — число (ENOENT и т.п. — строка)
        const code = (err as { code?: unknown }).code;
        // lsof выходит с кодом 1 и пустым выводом, когда слушателя среди процессов нашего пользователя нет
        if (code === 1 && stdout.trim() === "" && stderr.trim() === "") {
          resolve(false);
          return;
        }
        resolve(undefined);
      },
    );
  });
}

const ADDR_IN_USE_RE = /\bEADDRINUSE\b|address already in use|\bport\s+\d+\s+is\s+already\s+in\s+use\b/i;

export function isAddrInUseLog(lines: readonly string[], partial: string): boolean {
  for (const l of lines) {
    if (ADDR_IN_USE_RE.test(l)) return true;
  }
  return partial !== "" && ADDR_IN_USE_RE.test(partial);
}

export function pushLines(buf: LogBuffer, text: string): void {
  const parts = (buf.partial + text).split(/\r?\n/);
  buf.partial = parts.pop() ?? "";
  buf.lines.push(...parts);
  if (buf.lines.length > PREVIEW_LOG_LINES) buf.lines.splice(0, buf.lines.length - PREVIEW_LOG_LINES);
}
