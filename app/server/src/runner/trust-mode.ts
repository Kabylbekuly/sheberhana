import type { Task } from "@sheberhana/shared";
import type { EngineJob, EngineRole } from "../engines/types.ts";
import { targetedTestsRule } from "./worker-test-rule.ts";

// Доверять агенту по умолчанию (решение владельца 09.12.2026): задание и права исполнителя по галочкам строгости задачи.

/**
 * Права задания по галочкам задачи: «Безопасность» — строгий профиль песочницы и прежний список команд; без неё
 * исполнитель запускает любые команды. Без «Тестов» done требует только коммит (задание говорит так).
 */
export function applyTrust(job: EngineJob, task: Pick<Task, "strict_tests" | "strict_security">, role: EngineRole): void {
  if (task.strict_security === true) job.strictSandbox = true;
  else if (role === "worker") job.openCommands = true;
  if (role === "worker" && task.strict_tests !== true) job.trustedDone = true;
}

/**
 * Можно ли модели запустить команду check самой: она начинается с разрешённого префикса (или git)
 * и это одна простая команда — движок проверяет каждую часть склейки и подстановки отдельно.
 */
export function checkRunnable(check: string, commands: string[]): boolean {
  const c = check.trim();
  if (c === "" || /[;&|`$<>()\n]/.test(c)) return false;
  return ["git", ...commands].some((p) => c === p || c.startsWith(`${p} `));
}

/** Строки задания исполнителя о разрешённых командах и проверке check: на доверии — любые команды. */
export function commandLines(job: EngineJob, check: string): string[] {
  const cmds = job.allowedCommands;
  const own = check.trim() !== "";
  if (job.openCommands === true) {
    const out = [`- в песочнице тебе разрешены любые команды (задача на доверии) — каждую вызывай отдельно;`];
    if (own) out.push(`- проверяй себя командой из поля check задачи: ${check}`, targetedTestsRule(check));
    return out;
  }
  const out = [
    cmds.length > 0
      ? `- кроме git и доски, разрешены только команды проекта: ${cmds.join(", ")} — каждую вызывай отдельно;`
      : `- кроме git и доски, команд проекта тебе не разрешено;`,
  ];
  if (own) {
    out.push(
      checkRunnable(check, cmds)
        ? `- проверяй себя командой из поля check задачи: ${check}`
        : `- команды из поля check задачи (${check}) нет среди разрешённых: не запускай её вручную — её запустит done. Критерий о том, что проверка или тесты проходят, отметь [x] вместе с остальными: done прогонит проверку и не закроет задачу, если она не проходит, — тогда исправь по её выводу и снова done;`,
      targetedTestsRule(check),
    );
  }
  return out;
}

/** Последний абзац задания для done без проверок (trustedDone); иначе null. */
export function trustedDoneLine(job: EngineJob): string | null {
  return job.trustedDone === true
    ? `Когда готово: сделай git commit в этой ветке и закрой задачу (done). done проверит только, что всё закоммичено; раздел «Итог» в файле задачи заполни коротко — его прочтёт владелец.`
    : null;
}
