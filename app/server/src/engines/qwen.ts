import type { SandboxMode } from "@sheberhana/shared";
import { execFile } from "node:child_process";
import { claudeArgs, claudeProcessEnv as processEnv, createClaudeAdapter } from "./claude.ts";
import type { EngineAdapter, EngineJob } from "./types.ts";

/**
 * Qwen Code через CLI (`qwen -p … --output-format stream-json`), вход — по подписке Qwen (`~/.qwen`).
 * Поток, отказы в правах (`permission_denials` строки result) и продолжение сессии (`--resume`) у него те же, что у
 * Claude Code, поэтому запуск — адаптер claude с другим бинарём и переводом ключей. Проба 04.12.2026 на qwen
 * 1.0.0-preview.2:
 * - ключа `--verbose` нет (поток и без него полный);
 * - разрешения — `--allowed-tools` / `--disallowed-tools` (`--allowedTools` CLI отвергает как неизвестный ключ), и ключ
 *   берёт ОДНО значение: `--allowed-tools Read Bash(git:*)` разрешает только Read, а остальное уходит в текст задания.
 *   Повторы ключа копятся, поэтому список claude разворачивается в повторы. Запись правил та же (`Bash(git:*)`);
 * - режима `plan` нет — CLI берёт `default`. Чтение у линз держат `--tools` без Edit/Write и запреты, как у claude:
 *   запись через Bash в пробе отклонена;
 * - расход в строке result — нули, токены — в сообщениях (claude-stream.ts, withMessageUsage).
 *
 * Песочница — прежний профиль (legacy) и при sandbox_mode = strict: строгий профиль и вход (claude-login.ts)
 * рассчитаны на папку состояния Claude, у Qwen своя. Так же остаётся на прежнем профиле antigravity (sandbox-strict.ts).
 * Ход чата и руки MCP на qwen не запускаются: профиль чата закрывает чужие папки `~/.claude/projects`, а сессии qwen
 * лежат в `~/.qwen/projects`, и разделения между проектами там не было бы.
 */

/** Модель, если у задания её нет (claudeArgs подставил бы «sonnet», которой у Qwen нет). */
export const QWEN_DEFAULT_MODEL = "qwen3.8-max";

const RENAMED = new Map([
  ["--allowedTools", "--allowed-tools"],
  ["--disallowedTools", "--disallowed-tools"],
]);

/**
 * Аргументы claude → аргументы Qwen Code: без `--verbose`, списки разрешений — повторами ключа
 * (`--allowedTools a b` → `--allowed-tools a --allowed-tools b`). Текст задания (второй аргумент, после `-p`) не
 * трогается; правило не начинается с `--`, так что конец списка — следующий ключ.
 */
export function qwenArgs(job: EngineJob): string[] {
  const args = claudeArgs(job.model ? job : { ...job, model: QWEN_DEFAULT_MODEL });
  const out: string[] = [];
  let list: string | null = null; // ключ Qwen, под который идут значения текущего списка разрешений
  args.forEach((a, i) => {
    if (i === 1) {
      out.push(a);
      return;
    }
    const renamed = RENAMED.get(a);
    if (renamed !== undefined) {
      list = renamed;
      return;
    }
    if (a.startsWith("--")) list = null;
    if (a === "--verbose") return;
    if (list !== null) out.push(list, a);
    else out.push(a);
  });
  return out;
}

export interface QwenAdapterOptions {
  /** Команда qwen (в тестах — заглушка). */
  bin?: string;
  env?: NodeJS.ProcessEnv;
  /** sandbox-exec (sandbox.ts): секреты сервиса закрыты процессу qwen так же, как процессу claude. */
  sandboxExec?: string;
}

const LEGACY = (): SandboxMode => "legacy";

export function createQwenAdapter({ bin = "qwen", env = process.env, sandboxExec }: QwenAdapterOptions = {}): EngineAdapter {
  // живого ввода stream-json у Qwen Code не проверяли: вопрос владельцу — продолжением сессии по id (live-session.ts)
  const base = createClaudeAdapter({ bin, env, sandboxExec, sandboxMode: LEGACY, name: "qwen", argsFor: qwenArgs, liveInput: false });
  return {
    ...base,
    chatIsolation: false,
    mcp: false,
    probe() {
      return new Promise((resolve) => {
        execFile(bin, ["--version"], { env: processEnv(env, {}), timeout: 10_000 }, (err, stdout) => {
          if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
            resolve({ installed: false, message: "команда qwen не установлена" });
            return;
          }
          const version = String(stdout).trim().split("\n")[0] ?? "";
          resolve(version ? { installed: true, version } : { installed: true });
        });
      });
    },
  };
}
