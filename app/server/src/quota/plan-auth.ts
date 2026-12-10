import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseQwenModels } from "./plan-qwen.ts";

/**
 * Дешёвые проверки «CLI установлен? вход выполнен?» для claude, codex, qwen, agy: без запуска модели, без расхода лимита
 * и без отправки токенов наружу. В результат попадают только факты и фиксированные тексты: вывод команд, содержимое
 * файлов учётных данных и их пути дальше разбора не уходят.
 */

export type AuthEngine = "claude" | "codex" | "qwen" | "antigravity";

export interface EngineAuth {
  installed: boolean;
  /** null — проверить нечем или проверка не удалась. */
  signedIn: boolean | null;
  detail?: string;
}

/** Результат запуска: код выхода (null — убит) и объединённый вывод. Нет бинаря — отказ с code ENOENT. */
export interface RunOutcome {
  code: number | null;
  output: string;
}

export interface AuthDeps {
  run: (bin: string, args: string[]) => Promise<RunOutcome>;
  /** Текст файла или null, если файла нет/не читается. */
  readText: (path: string) => Promise<string | null>;
  homeDir: string;
  timeoutMs: number;
}

export const AUTH_TIMEOUT_MS = 20_000;

// ---------- чистые разборщики ----------

/** `claude auth status`: JSON с loggedIn. Не JSON — null (не удалось понять). */
export function parseClaudeAuthStatus(text: string): boolean | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const j = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)) as { loggedIn?: unknown };
    return typeof j.loggedIn === "boolean" ? j.loggedIn : null;
  } catch {
    return null;
  }
}

/** `codex login status`: «Logged in using …» — вошёл, «Not logged in» — нет, иное — null. */
export function parseCodexLoginStatus(text: string): boolean | null {
  if (/not logged in|logged out/i.test(text)) return false;
  if (/logged in/i.test(text)) return true;
  return null;
}

/** ~/.codex/auth.json: смотрим только наличие токенов или ключа, значения не сохраняем. */
export function parseCodexAuthFile(text: string): boolean | null {
  try {
    const j = JSON.parse(text) as { tokens?: unknown; OPENAI_API_KEY?: unknown };
    const hasTokens = typeof j.tokens === "object" && j.tokens !== null && Object.keys(j.tokens).length > 0;
    const hasKey = typeof j.OPENAI_API_KEY === "string" && j.OPENAI_API_KEY !== "";
    return hasTokens || hasKey;
  } catch {
    return null;
  }
}

/** `agy --help`: справка есть — CLI жив. Вход так не проверить. */
export function parseAgyHelp(text: string, code: number | null): boolean {
  return code === 0 && text.trim() !== "";
}

// ---------- запуск ----------

export function defaultAuthDeps(): AuthDeps {
  return {
    homeDir: homedir(),
    timeoutMs: AUTH_TIMEOUT_MS,
    run: (bin, args) =>
      new Promise((resolve, reject) => {
        execFile(bin, args, { timeout: AUTH_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
          const output = `${String(stdout)}\n${String(stderr)}`;
          if (!err) return resolve({ code: 0, output });
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          if (e.code === "ENOENT") return reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
          if (e.killed) return reject(new Error("timeout"));
          resolve({ code: typeof e.code === "number" ? e.code : null, output });
        });
      }),
    readText: async (p) => {
      try {
        return await readFile(p, "utf8");
      } catch {
        return null;
      }
    },
  };
}

type Probe = { kind: "missing" } | { kind: "failed" } | { kind: "ok"; out: RunOutcome };

async function probeRun(deps: AuthDeps, bin: string, args: string[]): Promise<Probe> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error("timeout")), deps.timeoutMs);
  });
  try {
    return { kind: "ok", out: await Promise.race([deps.run(bin, args), timeout]) };
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? { kind: "missing" } : { kind: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

const NOT_INSTALLED: EngineAuth = { installed: false, signedIn: false, detail: "CLI не установлен" };
const UNKNOWN = (bin: string): EngineAuth => ({ installed: true, signedIn: null, detail: `${bin}: не удалось проверить вход` });

function fromBool(v: boolean | null, bin: string): EngineAuth {
  if (v === null) return UNKNOWN(bin);
  return v ? { installed: true, signedIn: true } : { installed: true, signedIn: false, detail: "вход не выполнен" };
}

export async function probeEngineAuth(engine: AuthEngine, deps: AuthDeps = defaultAuthDeps()): Promise<EngineAuth> {
  switch (engine) {
    case "claude": {
      const p = await probeRun(deps, "claude", ["auth", "status"]);
      if (p.kind === "missing") return NOT_INSTALLED;
      if (p.kind === "failed") return UNKNOWN("claude");
      return fromBool(parseClaudeAuthStatus(p.out.output), "claude");
    }
    case "codex": {
      const p = await probeRun(deps, "codex", ["login", "status"]);
      if (p.kind === "missing") return NOT_INSTALLED;
      const viaCmd = p.kind === "ok" ? parseCodexLoginStatus(p.out.output) : null;
      if (viaCmd !== null) return fromBool(viaCmd, "codex");
      // статус-команда не ответила — смотрим только факт наличия токенов в файле
      const file = await deps.readText(join(deps.homeDir, ".codex", "auth.json"));
      return fromBool(file === null ? null : parseCodexAuthFile(file), "codex");
    }
    case "qwen": {
      const p = await probeRun(deps, "qwen", ["--list-models"]);
      if (p.kind === "missing") return NOT_INSTALLED;
      if (p.kind === "failed" || p.out.code === null) return UNKNOWN("qwen");
      return fromBool(parseQwenModels(p.out.output).signedIn, "qwen");
    }
    case "antigravity": {
      const p = await probeRun(deps, "agy", ["--help"]);
      if (p.kind === "missing") return NOT_INSTALLED;
      if (p.kind === "failed" || !parseAgyHelp(p.out.output, p.out.code)) return UNKNOWN("agy");
      return { installed: true, signedIn: null, detail: "agy: вход проверить нечем" };
    }
  }
}
