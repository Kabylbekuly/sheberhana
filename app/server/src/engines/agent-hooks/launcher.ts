import { AgentStateSchema, type AgentStateUpdate } from "@sheberhana/shared";

/**
 * Отправка hook-события из команды hook CLI. Адрес и токен — только из окружения (не из аргументов команды,
 * они видны в списке процессов). Из аргумента берётся лишь имя состояния. Stdin CLI (prompt, tool input,
 * вопрос) не читается и не пересылается.
 *
 * Сбой доставки (нет сервера, таймаут, отказ) никогда не бросает и не меняет код выхода: CLI не блокируется,
 * пользовательские hooks идут дальше. В stdout hook-команды не пишется ничего — решение о разрешении
 * действия этот канал не принимает.
 */

export const AGENT_HOOK_URL_ENV = "SHEBERHANA_AGENT_HOOK_URL";
export const AGENT_HOOK_TOKEN_ENV = "SHEBERHANA_AGENT_HOOK_TOKEN";

/** Предел ожидания запроса: hook не должен задерживать CLI. */
export const AGENT_HOOK_TIMEOUT_MS = 1500;

/** Окружение дочернего процесса для канала. */
export function agentHookEnv(ch: { url: string; token: string }): Record<string, string> {
  return { [AGENT_HOOK_URL_ENV]: ch.url, [AGENT_HOOK_TOKEN_ENV]: ch.token };
}

/** Только loopback по http: токен не уйдёт на чужой адрес даже при подменённом окружении. */
function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" && u.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

/** Доставка одного события; true — сервис принял (2xx). Не бросает. */
export async function sendAgentHook(
  update: AgentStateUpdate,
  env: Record<string, string | undefined> = process.env,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const url = env[AGENT_HOOK_URL_ENV];
  const token = env[AGENT_HOOK_TOKEN_ENV];
  if (!url || !token || !isLoopbackUrl(url)) return false;
  try {
    const res = await (opts.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ state: update.state, source: update.source }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? AGENT_HOOK_TIMEOUT_MS),
      redirect: "error",
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Точка входа hook-команды: argv[0] — состояние. Возвращает {code, stdout}: код всегда 0, stdout всегда пуст,
 * в том числе при неизвестном состоянии и сбое доставки.
 */
export async function runAgentHookLauncher(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ code: 0; stdout: "" }> {
  const state = AgentStateSchema.safeParse(argv[0]);
  if (state.success) await sendAgentHook({ state: state.data, source: "hook" }, env, opts);
  return { code: 0, stdout: "" };
}
