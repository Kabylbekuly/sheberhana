import { test } from "node:test";
import assert from "node:assert/strict";
import type { TaskEventKind } from "@sheberhana/shared";
import { AUTO_HOLD_MARKS, eventKind, exitKind } from "../src/core/event-kind.ts";

// Настоящие строки журнала из core/board.ts, runner/worker.ts, runner/merge-queue.ts и kit.
const CASES: [who: string, text: string, kind: TaskEventKind][] = [
  ["kit-import", "создана", "import"],
  ["lead", "импорт из kit: 12 задач", "import"],
  ["lead", "создана", "created"],
  ["lead", "черновик снят, задача доступна исполнителям", "ready"],
  ["dev-1", "взял в работу", "take"],
  ["rev-1", "взял на проверку", "review_take"],
  ["sheber", "возвращена в new: исполнитель dev-1 остановлен", "release"],
  ["sheber", "возвращена в new: процесс dev-1 мёртв (ветка task/SPR-1-A-X сохранена)", "release"],
  ["sheber", "проверка освобождена: процесс rev-1 мёртв", "review_release"],
  ["dev-1", "HOLD: нужен доступ к базе", "hold"],
  ["lead", "HOLD: подождём решения по дизайну", "hold_owner"],
  ["lead", "HOLD: не удалось создать worktree /tmp/demo-wt/SPR-1-A-X", "hold_auto"],
  ["dev-1", "HOLD: dev-1 завершился, не закрыв задачу", "hold_auto"],
  ["dev-1", "HOLD: проверить нельзя: ветки task/SPR-1-A-X нет", "hold_auto"],
  ["dev-1", "HOLD: проверяющий rev-1 завершился, не вынеся решения", "hold_auto"],
  ["sheber", "HOLD: проверка вернула 3 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека", "hold_auto"],
  ["sheber", "HOLD: что угодно от sheber", "hold_auto"],
  ["lead", "снята с hold, вернулась в new", "resume"],
  ["sheber", "закрытие отклонено: проверка из поля check не прошла", "check_failed"],
  ["owner", "закрыта без выполнения: дубль SPR-13-SERVER-ADD_DOCS_API", "archived"],
  ["dev-1", "готово, ждёт проверки, проверка check прошла", "to_review"],
  ["sheber", "переведена на проверку: закрыта без проверки, а исполнители работают с проверкой", "to_review"],
  ["dev-1", "готово, проверка check прошла", "done"],
  ["dev-1", "готово (закрыто без проверки, FORCE)", "done"],
  ["dev-1", "готово (поля check нет, автоматически не проверялось)", "done"],
  ["rev-1", "ОДОБРЕНО: без замечаний", "approve"],
  ["rev-1", "ВОЗВРАЩЕНА С ПРОВЕРКИ: нет теста", "reject"],
  ["sheber", "влита в main (коммит abc1234), ветка и рабочая копия удалены", "merged"],
  ["sheber", "СЛИЯНИЕ НЕ ПРОШЛО: конфликт. Задача возвращена в new. Исполнителю: …", "bounced"],
  ["dev-1", "расход запуска: claude · 12 ходов · $0.42", "usage"],
  ["rev-1", "расход проверки: расход неизвестен: движок fake его не сообщил", "usage"],
  ["sheber", "проверена, но основную ветку продвинуть не удалось: main ушла вперёд", "note"],
  ["dev-1", "сделал шаг", "note"],
  ["dev-1", "hold: строчными — это заметка", "note"],
];

test("eventKind: каждая настоящая строка журнала даёт свой вид", () => {
  for (const [who, text, kind] of CASES) assert.equal(eventKind(text, who), kind, `${who} · ${text}`);
});

test("AUTO_HOLD_MARKS: каждая фраза делает паузу технической", () => {
  assert.ok(AUTO_HOLD_MARKS.length > 0);
  assert.equal(new Set(AUTO_HOLD_MARKS).size, AUTO_HOLD_MARKS.length);
  for (const m of AUTO_HOLD_MARKS) assert.equal(eventKind(`HOLD: x ${m} y`, "dev-1"), "hold_auto", m);
});

test("exitKind: остановлен, потолки, ошибка запуска, остальное", () => {
  assert.equal(exitKind("остановлен"), "stopped");
  assert.equal(exitKind("потолок расхода: $5 из $5. Новых задач не беру"), "budget");
  assert.equal(exitKind("потолок агента: $2 из $2. Новых задач не беру"), "budget");
  assert.equal(exitKind("ОШИБКА ЗАПУСКА: нет движка foo. SPR-1-A-X возвращена в new. Останавливаюсь."), "error");
  assert.equal(exitKind("задач больше нет, выхожу"), "finished");
  assert.equal(exitKind("проверять нечего, выхожу"), "finished");
});
