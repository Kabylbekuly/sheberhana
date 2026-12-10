import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentState } from "@sheberhana/shared";
import type { EngineJob } from "../types.ts";
import { type AgentHooksChannel, startAgentHooks } from "./transport.ts";

/**
 * Hooks Claude Code только для одного запуска: настройки передаются ключом `--settings '<json>'` (Claude Code
 * 2.1.325, `claude --help`: «Path to a settings JSON file or a JSON string to load additional settings from»).
 * Ключ ДОБАВЛЯЕТ настройки к остальным источникам (при `--setting-sources project,local` он всё равно действует), а hooks
 * из разных источников складываются, поэтому пользовательские hooks, права и настройки остаются; ~/.claude не
 * переписывается и файлов на диске нет — нечего чистить и нечему гоняться при параллельных запусках. Один и тот же
 * вход всегда даёт один и тот же JSON (идемпотентность).
 *
 * События (документация hooks Claude Code; проверены на 2.1.325 только по справке CLI — платных вызовов не делалось):
 * - UserPromptSubmit, PostToolUse, PreToolUse (кроме AskUserQuestion) → working: начало/продолжение хода и конец инструмента;
 * - PreToolUse с инструментом AskUserQuestion → question;
 * - Notification с notification_type permission_prompt → permission (другая Notification состояния не меняет);
 * - Stop → finished.
 * Состояние определяет событие, а не текст вывода. Если CLI события не шлёт — состояние остаётся неизвестным (null).
 *
 * Qwen Code (1.0.0-preview.2): `--settings` в его справке есть, а вот совместимость имён событий и разрешение hooks в
 * настройках без живого запуска не подтверждены, поэтому профиль Qwen пуст — ключ ему не отправляется (agentHooksProfile).
 * claude-api запускает тот же createClaudeAdapter, так что получает профиль claude без отдельной ветки.
 */

/** Какой профиль hooks у движка: для неподтверждённых — null, аргументы не добавляются. */
export type AgentHooksProfile = "claude";

const PROFILES: Record<string, AgentHooksProfile | null> = {
  claude: "claude",
  "claude-api": "claude",
  qwen: null,
};

/** Профиль по имени движка; неизвестное имя — без hooks. */
export function agentHooksProfile(engine: string): AgentHooksProfile | null {
  return Object.hasOwn(PROFILES, engine) ? PROFILES[engine]! : null;
}

/** Инструмент, вопрос владельцу. */
const QUESTION_TOOL = "AskUserQuestion";

/** Единственное место, где состояние переводится из события: matcher — регулярное выражение по имени инструмента. */
export const CLAUDE_HOOK_EVENTS = [
  { event: "UserPromptSubmit", state: "working" },
  // вопрос исключён из «working»: два hook на один вызов идут параллельно, и порядок был бы случайным
  { event: "PreToolUse", matcher: `^(?!${QUESTION_TOOL}$)`, state: "working" },
  { event: "PreToolUse", matcher: `^${QUESTION_TOOL}$`, state: "question" },
  { event: "PostToolUse", state: "working" },
  { event: "Notification", matcher: "permission_prompt", state: "permission" },
  { event: "Stop", state: "finished" },
] as const satisfies readonly { event: string; matcher?: string; state: AgentState }[];

const SCRIPT = "import(process.argv[1]).then((m)=>m.runAgentHookLauncher([process.argv[2]]))";

function shq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** Команда hook: node запускает launcher.ts; адрес и токен берёт из окружения процесса claude (не из команды). */
export function claudeHookCommand(state: AgentState, node: string = process.execPath): string {
  const launcher = pathToFileURL(fileURLToPath(new URL("./launcher.ts", import.meta.url))).href;
  return `${shq(node)} -e ${shq(SCRIPT)} ${shq(launcher)} ${state}`;
}

/** Содержимое `--settings`: только hooks. */
export function claudeHooksSettings(node?: string): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = {};
  for (const h of CLAUDE_HOOK_EVENTS) {
    const matcher = "matcher" in h ? h.matcher : undefined;
    (hooks[h.event] ??= []).push({
      ...(matcher !== undefined ? { matcher } : {}),
      hooks: [{ type: "command", command: claudeHookCommand(h.state, node) }],
    });
  }
  return { hooks };
}

/** Аргументы CLI для запуска; пусто, если у движка нет подтверждённого профиля. */
export function agentHooksArgs(engine: string, node?: string): string[] {
  return agentHooksProfile(engine) === "claude" ? ["--settings", JSON.stringify(claudeHooksSettings(node))] : [];
}

/** Канал hook-событий до spawn: после close и при closed() старый callback не действует; сбой канала не мешает запуску. */
export async function openClaudeHooks(
  engine: string,
  job: EngineJob,
  closed: () => boolean,
): Promise<{ channel: AgentHooksChannel | null; args: string[]; close: () => void }> {
  let channel: AgentHooksChannel | null = null;
  let open = true;
  const args = job.onAgentState ? agentHooksArgs(engine) : [];
  if (args.length > 0) {
    try {
      channel = await startAgentHooks({
        onState: (u) => {
          if (open && !closed()) job.onAgentState?.(u);
        },
        signal: job.signal,
      });
    } catch (e) {
      console.error(`hook агента ${engine}: канал не открыт: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return {
    channel,
    args: channel ? args : [],
    close: () => {
      open = false;
      channel?.close();
    },
  };
}
