import type { TaskEventKind } from "@sheberhana/shared";

// Вид события журнала по его тексту — для старых строк и событий без явного вида (импорт из kit).
// Те же правила, в том же порядке, повторяет SQL миграции 6 (db/migrations.ts).

// Фразы технических пауз сервиса (runner/worker.ts, core/board.ts reject).
export const AUTO_HOLD_MARKS = [
  "не удалось создать worktree",
  "завершился, не закрыв задачу",
  "проверить нельзя",
  "завершился, не вынеся решения",
  "проверка вернула",
] as const;

export type ExitKind = "finished" | "stopped" | "budget" | "error";

export function eventKind(text: string, who: string): TaskEventKind {
  const starts = (prefix: string) => text.startsWith(prefix);
  if (who === "kit-import" || starts("импорт из kit")) return "import";
  if (starts("создана")) return "created";
  if (starts("черновик снят")) return "ready";
  if (starts("взял в работу")) return "take";
  if (starts("взял на проверку")) return "review_take";
  if (starts("возвращена в new")) return "release";
  if (starts("проверка освобождена")) return "review_release";
  if (starts("HOLD: ")) {
    if (who === "sheber" || AUTO_HOLD_MARKS.some((m) => text.includes(m))) return "hold_auto";
    return who === "lead" ? "hold_owner" : "hold";
  }
  if (starts("снята с hold")) return "resume";
  if (starts("закрытие отклонено")) return "check_failed";
  if (starts("готово, ждёт проверки") || starts("переведена на проверку")) return "to_review";
  if (starts("готово")) return "done";
  if (starts("ОДОБРЕНО")) return "approve";
  if (starts("ВОЗВРАЩЕНА С ПРОВЕРКИ")) return "reject";
  if (starts("влита в ")) return "merged";
  if (starts("СЛИЯНИЕ НЕ ПРОШЛО")) return "bounced";
  if (starts("закрыта без выполнения")) return "archived";
  if (starts("расход запуска: ") || starts("расход проверки: ")) return "usage";
  return "note";
}

// Как закончил работу исполнитель — по строке причины из runWorker.
export function exitKind(reason: string): ExitKind {
  if (reason === "остановлен") return "stopped";
  if (reason.startsWith("потолок расхода:") || reason.startsWith("потолок агента:")) return "budget";
  if (reason.startsWith("ОШИБКА ЗАПУСКА")) return "error";
  return "finished";
}
