/**
 * Hooks Antigravity (agy 1.5.18): матрица, сверенная со строками бинарника (сам agy при сверке не запускался).
 *
 * - hooks читаются только из `hooks.json` в корне кастомизации: глобальный `~/.gemini/config/` или `.agents/` в
 *   рабочей копии. Ключа hooks в `--settings` нет (там ключи settings.json: permissions и т.п.).
 * - события: SessionStart, PreInvocation, PostInvocation, PreToolUse, PostToolUse, Stop; сведений о «разрешении» и
 *   «вопросе» hooks не дают, а stdin hook — JSON с camelCase-полями.
 * - подключить hooks на один запуск, не записав глобальный конфиг и не засорив рабочую копию (git, параллельные
 *   запуски в одной папке), подтверждённого способа нет.
 *
 * Решение владельца (10.12.2026): agy работает без hooks. Состояние агента от agy не приходит, а недоступные
 * состояния не угадываются. Вернуться к вопросу — когда появится способ передать hooks запуску (например,
 * ключ в `--settings` или подтверждённая корневая папка через `--add-dir`).
 */

/** Подтверждённые источники hooks agy; ни один не годится для запуска без побочных эффектов. */
export const AGY_HOOK_MATRIX = {
  version: "1.5.18",
  configFile: "hooks.json",
  roots: ["~/.gemini/config/", ".agents/"],
  settingsFlagCarriesHooks: false,
  events: ["SessionStart", "PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse", "Stop"],
  /** Состояния общего контракта, которые hooks agy передать не могут. */
  unavailableStates: ["permission", "question"],
  perRunInjection: false,
} as const;

export type AgyHooksPlan = { enabled: false; reason: string };

/** План hooks для запуска agy. Сейчас всегда «без hooks»: канал не открывается, файлы не пишутся. */
export function agyHooksPlan(_version?: string): AgyHooksPlan {
  return { enabled: false, reason: "agy читает hooks только из глобального или рабочего hooks.json; на один запуск их не передать" };
}
