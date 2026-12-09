import type { EngineEvent } from "@sheberhana/shared";
import { claudeBoardHelp, createClaudeAdapter } from "./claude.ts";
import { createClaudeApiProxy, type ClaudeApiProxy } from "./claude-api-proxy.ts";
import { readSecretFile } from "./claude-login.ts";
import type { EngineAdapter, EngineJob } from "./types.ts";

/**
 * Claude Code по ключу API Anthropic: тот же Claude CLI, что у движка `claude`, но запросы идут через
 * локальный прокси сервиса (`claude-api-proxy.ts`). Настоящий ключ из `<SHEBERHANA_HOME>/anthropic-key` (права
 * строго 0600) знает только сервис: процесс claude получает `ANTHROPIC_BASE_URL` на прокси и одноразовый
 * токен запуска в `ANTHROPIC_API_KEY`. Ключ читается при каждом запуске, проверке и запросе — владелец
 * меняет файл без перезапуска. Ни ключ, ни токен не попадают в события потока, ошибки и базу.
 * Сам файл ключа процесс claude прочитать не может: его запускает адаптер `claude` в песочнице (sandbox.ts).
 * Под строгой песочницей (sandbox_mode = strict) адаптер `claude` с `login: "api"` даёт процессу свою папку состояния
 * (CLAUDE_CONFIG_DIR = `<SHEBERHANA_HOME>/claude-home`) и не передаёт долгий токен Claude (claude-login.ts).
 * Расход идёт с `cost_usd: 0` от движка — цена считается по каталогу моделей (`priceUsage`).
 */

export interface ClaudeApiAdapterOptions {
  /** Команда claude (в тестах — заглушка). */
  bin?: string;
  /** Окружение сервиса, из которого собирается окружение процесса. */
  env?: NodeJS.ProcessEnv;
  /** Файл ключа API (`<SHEBERHANA_HOME>/anthropic-key`). */
  keyFile: string;
  /** Прокси к Anthropic (в тестах — с поддельным upstream); по умолчанию свой, поднимается при первом запуске. */
  proxy?: ClaudeApiProxy;
  /** sandbox-exec для процесса claude (в тестах — несуществующий путь или настоящий). */
  sandboxExec?: string;
}

const STOPPED = "остановлен";
/** Переменные, которые не наследуются процессом claude: подписка владельца и чужие ключ/адрес API. */
const DROP_VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"];

function codeOf(e: unknown): string {
  return (e as NodeJS.ErrnoException).code ?? "ошибка";
}

/**
 * Ключ из файла: обычный файл (не симлинк, не FIFO), права не шире 0600, содержимое не пустое. Иначе — причина для
 * владельца. Разбор общий с файлом долгого токена Claude (readSecretFile, claude-login.ts).
 */
export async function readApiKey(keyFile: string): Promise<{ key: string } | { error: string }> {
  const r = await readSecretFile(keyFile, { file: "файл ключа", item: "ключ", what: "ключ API Anthropic" });
  return "error" in r ? r : { key: r.value };
}

/** Окружение CLI: без подписки и без настоящего ключа; `extra` — адрес прокси и токен запуска. */
function apiEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of DROP_VARS) delete env[k];
  return { ...env, ...extra };
}

/** Событие внутреннего движка → то же событие без секретов; расход — без цены движка. */
function clean(e: EngineEvent, secrets: string[]): EngineEvent {
  const scrub = (s: string) => secrets.reduce((acc, x) => (acc.includes(x) ? acc.replaceAll(x, "***") : acc), s);
  switch (e.type) {
    case "text":
      return { ...e, text: scrub(e.text) };
    case "step": {
      const out = { ...e, text: scrub(e.text) };
      if (out.key !== undefined) out.key = scrub(out.key);
      return out;
    }
    case "usage":
      return { ...e, cost_usd: 0 };
    case "end":
      return e.error !== undefined ? { ...e, error: scrub(e.error) } : e;
  }
}

export function createClaudeApiAdapter({ bin = "claude", env = process.env, keyFile, proxy, sandboxExec }: ClaudeApiAdapterOptions): EngineAdapter {
  const px = proxy ?? createClaudeApiProxy({ keyFile });
  return {
    name: "claude-api",
    resume: true,
    // живой ввод (stdin) — тот же адаптер claude внутри
    liveInput: true,
    paid: true,
    // задание целиком уходит адаптеру claude: профиль песочницы хода чата и noShell применяет он
    chatIsolation: true,
    boardHelp: claudeBoardHelp,
    async probe() {
      const r = await readApiKey(keyFile);
      if ("error" in r) return { installed: false, message: r.error };
      return createClaudeAdapter({ bin, env: apiEnv(env) }).probe!();
    },
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (job.signal.aborted) {
        yield { type: "end", exit_code: null, error: STOPPED };
        return;
      }
      const r = await readApiKey(keyFile);
      if ("error" in r) {
        yield { type: "end", exit_code: 1, error: r.error };
        return;
      }
      let url: string;
      try {
        url = await px.url();
      } catch (e) {
        yield { type: "end", exit_code: 1, error: `прокси claude-api не запустился: ${codeOf(e)}` };
        return;
      }
      const token = px.issue();
      try {
        // вход по ключу API — явно: под строгой песочницей своя папка состояния, файл долгого токена не нужен
        const inner = createClaudeAdapter({ bin, env: apiEnv(env, { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: token }), sandboxExec, login: "api" });
        for await (const e of inner.run(job)) yield clean(e, [r.key, token]);
      } finally {
        px.revoke(token);
      }
    },
  };
}
