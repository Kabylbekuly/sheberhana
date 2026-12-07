// Тесты внутри песочницы проверки сервиса (sheber done, check_fast, полный прогон по частям).
//
// Проверку сервис запускает через sandbox-exec, и тестовый процесс наследует маркер SHEBERHANA_SANDBOXED=1. Настоящий
// sandbox-exec внутри уже не применяется (проба — «nested»), и sandboxed() без явного разрешения отказывает: проверка
// задачи в тесте (runCheck) и заглушка движка падают кодом 71, задачи уходят в hold вместо done.
//
// Этот модуль подключается побочным импортом в файлах тестов, которые запускают настоящую проверку или движок:
// только в тестовом процессе, только при маркере и ответе пробы «nested» он ставит SHEBERHANA_ALLOW_UNSANDBOXED=1 —
// тогда sandboxed() запускает команду без вложенной обёртки, и она остаётся во внешней песочнице проверки. Вне
// песочницы (npm test в терминале, GitHub CI) модуль ничего не меняет, и тесты проверяют прежнее поведение. Рабочий
// сервис его не импортирует: там разрешение без песочницы — по-прежнему только явное SHEBERHANA_ALLOW_UNSANDBOXED=1.
import { ALLOW_UNSANDBOXED_VAR, probeSandbox, SANDBOX_EXEC, SANDBOX_MARKER } from "../../src/engines/sandbox.ts";

/** Процесс в песочнице проверки sheberhana: маркер ровно "1" и вложенный sandbox-exec не применяется. */
export function inCheckSandbox(env: NodeJS.ProcessEnv, probe: string): boolean {
  return env[SANDBOX_MARKER] === "1" && probe === "nested";
}

export const CHECK_SANDBOX_REASON =
  "внутри песочницы проверки (SHEBERHANA_SANDBOXED=1, вложенный sandbox-exec не применяется) — прогон npm test вне песочницы";

/**
 * Внутри песочницы проверки (inCheckSandbox) ставит env[SHEBERHANA_ALLOW_UNSANDBOXED] = "1" и отдаёт причину; иначе env не
 * трогает и отдаёт false.
 */
export function allowInCheckSandbox(env: NodeJS.ProcessEnv, probe: string): string | false {
  if (!inCheckSandbox(env, probe)) return false;
  env[ALLOW_UNSANDBOXED_VAR] = "1";
  return CHECK_SANDBOX_REASON;
}

/** Причина пропуска тестов самой песочницы внутри песочницы проверки; false — тест идёт. */
export const CHECK_SANDBOX_SKIP: string | false = allowInCheckSandbox(
  process.env,
  await probeSandbox(SANDBOX_EXEC).catch(() => "failed"),
);
