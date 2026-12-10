import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentState } from "@sheberhana/shared";
import { runAgentHookLauncher } from "./launcher.ts";

/**
 * Hooks Codex только на время одного запуска `codex exec --json`: всё передаётся аргументами `-c`, файлы
 * (config.toml, hooks.json) не создаются и не правятся, поэтому параллельные запуски не делят конфигурацию, а
 * чистить при выходе нечего (канал закрывает вызывающий код).
 *
 * Матрица (проверено на codex-cli 0.173.0, 10.12.2026, по `codex features list` — `hooks` stable — и по
 * строкам бинарника; реального запуска модели не было). Событие → состояние общего канала:
 *   UserPromptSubmit → working   (старт хода)
 *   PostToolUse      → working   (инструмент отработал; после разрешения снова «работает»)
 *   PermissionRequest→ permission
 *   Stop             → finished
 * «question» Codex через hooks не сообщает (отдельного события нет) — состояние остаётся неизвестным, из stdout
 * оно не угадывается. Старый `notify` (только «ход завершён») не используется: он не даёт вопросов и разрешений.
 * Формат одного обработчика: {matcher?, hooks:[{type:"command", command, timeout}]} (ConfiguredHookMatcherGroup).
 * Версии ниже CODEX_HOOKS_MIN_VERSION не проверялись: запуск идёт без hooks и без флагов, которых они не знают.
 *
 * Доверие: hooks, не записанные в состояние доверия, Codex не выполняет. Постоянное доверие — глобальная настройка,
 * её не меняем, поэтому на запуск ставится `--dangerously-bypass-hook-trust` (документирован для автоматизации,
 * которая сама проверяет источник hooks). Источник здесь один — наши аргументы `-c`; CODEX_HOME у исполнителя свой.
 */

export const CODEX_HOOKS_MIN_VERSION = [0, 173, 0] as const;

/** Состояние по событию; события вне таблицы состояний не задают. */
export const CODEX_HOOK_EVENTS: Record<string, AgentState> = {
  UserPromptSubmit: "working",
  PostToolUse: "working",
  PermissionRequest: "permission",
  Stop: "finished",
};

/** Предел выполнения одной hook-команды, секунды (сама команда укладывается в 1,5 с). */
const HOOK_TIMEOUT_SEC = 5;

/** Версия из вывода `codex --version` («codex-cli 0.173.0»); непонятный вывод — null. */
export function parseCodexVersion(out: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Поддерживаются ли hooks этой версией: не ниже проверенной. Неизвестная версия — нет. */
export function codexHooksSupported(versionOut: string): boolean {
  const v = parseCodexVersion(versionOut);
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== CODEX_HOOKS_MIN_VERSION[i]) return v[i]! > CODEX_HOOKS_MIN_VERSION[i]!;
  }
  return true;
}

/** Строка TOML в двойных кавычках (форма JSON — допустимая базовая строка TOML). */
const tomlString = (s: string) => JSON.stringify(s);
/** Аргумент оболочки в одинарных кавычках. */
const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Файл, который запускает hook-команда: этот же модуль (см. конец файла). */
export const CODEX_HOOK_ENTRY = fileURLToPath(import.meta.url);

/** Команда hook: адрес и токен канала берёт из окружения процесса codex, в аргументах только состояние. */
export function codexHookCommand(state: AgentState, node = process.execPath, entry = CODEX_HOOK_ENTRY): string {
  return `${shellQuote(node)} ${shellQuote(entry)} ${state}`;
}

/** Аргументы `-c` для всех событий матрицы и флаг доверия; порядок событий фиксирован. */
export function codexHookArgs(node = process.execPath, entry = CODEX_HOOK_ENTRY): string[] {
  const args: string[] = [];
  for (const [event, state] of Object.entries(CODEX_HOOK_EVENTS)) {
    const handler = `{type = "command", command = ${tomlString(codexHookCommand(state, node, entry))}, timeout = ${HOOK_TIMEOUT_SEC}}`;
    args.push("-c", `hooks.${event}=[{hooks = [${handler}]}]`);
  }
  args.push("--dangerously-bypass-hook-trust");
  return args;
}

/** Имена окружения канала не должны попасть в окружение команд модели. */
export const CODEX_HOOK_ENV_EXCLUDE = "SHEBERHANA_AGENT_HOOK_*";

// Запуск как hook-команды: `node codex.ts <state>`; код выхода всегда 0, stdout пуст.
if (process.argv[1] && path.resolve(process.argv[1]) === CODEX_HOOK_ENTRY) {
  await runAgentHookLauncher(process.argv.slice(2));
}
