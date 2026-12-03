import { expect, test } from "vitest";
import { orchestraMessage, orchestraRole, task } from "../../../../test/fixtures.ts";
import { assignmentsOf, decisionsOf, isFrontendTask, openQuestionsOf, splitTasks } from "./live.ts";

const roles = [orchestraRole(), orchestraRole({ id: 22, key: "backend", title: "Бэкенд-разработчик", phase: "build" })];

test("decisionsOf: только решения, автор — название роли или «владелец»", () => {
  const msgs = [
    orchestraMessage({ id: 1, kind: "message", text: "привет" }),
    orchestraMessage({ id: 2, kind: "decision", text: "Вход по почте", author: "analyst" }),
    orchestraMessage({ id: 3, kind: "decision", text: "Без SMS", author: "owner" }),
    orchestraMessage({ id: 4, kind: "decision", text: "Пароль от 8", author: "ghost" }),
  ];
  expect(decisionsOf(msgs, roles)).toEqual([
    { id: 2, text: "Вход по почте", who: "Аналитик" },
    { id: 3, text: "Без SMS", who: "владелец" },
    { id: 4, text: "Пароль от 8", who: "ghost" },
  ]);
});

test("assignmentsOf: кому — названия ролей, пусто — «все»", () => {
  const msgs = [
    orchestraMessage({ id: 1, kind: "task", text: "API входа", to: ["backend"], author: "analyst" }),
    orchestraMessage({ id: 2, kind: "task", text: "Обзор", to: [], author: "orchestrator" }),
    orchestraMessage({ id: 3, kind: "decision", text: "не поручение" }),
  ];
  expect(assignmentsOf(msgs, roles)).toEqual([
    { id: 1, to: "Бэкенд-разработчик", text: "API входа", who: "Аналитик" },
    { id: 2, to: "все", text: "Обзор", who: "оркестр" },
  ]);
});

test("openQuestionsOf: блокирующие или владельцу, без ответа владельца", () => {
  const msgs = [
    orchestraMessage({ id: 1, kind: "question", text: "Нужен ли SSO?", to: ["owner"] }),
    orchestraMessage({ id: 2, kind: "question", text: "Какая БД?", to: ["backend"], blocking: true }),
    orchestraMessage({ id: 3, kind: "question", text: "Просто так", to: ["backend"] }),
    orchestraMessage({ id: 4, kind: "question", text: "Отвеченный", to: ["owner"] }),
    orchestraMessage({ id: 5, kind: "message", author: "owner", text: "Да", reply_to: 4 }),
    orchestraMessage({ id: 6, kind: "message", author: "backend", text: "не владелец", reply_to: 2 }),
  ];
  expect(openQuestionsOf(msgs, roles)).toEqual([
    { id: 1, to: "владельцу", text: "Нужен ли SSO?", who: "Аналитик", blocking: false },
    { id: 2, to: "Бэкенд-разработчик", text: "Какая БД?", who: "Аналитик", blocking: true },
  ]);
});

test("isFrontendTask: путь сайта по части пути", () => {
  expect(isFrontendTask({ scope: ["app/web/src/a.ts"] })).toBe(true);
  expect(isFrontendTask({ scope: ["frontend/x.ts"] })).toBe(true);
  expect(isFrontendTask({ scope: ["src/components/ui/**"] })).toBe(true);
  expect(isFrontendTask({ scope: ["client/**"] })).toBe(true);
  expect(isFrontendTask({ scope: ["app/server/src/build.ts", "docs/guide.md"] })).toBe(false);
  expect(isFrontendTask({ scope: [] })).toBe(false);
});

test("splitTasks: главная и сборочная отдельно, остальные — по scope", () => {
  const main = task({ id: "SPR-1-SERVER-ADD_MAIN", scope: ["app/server/**"] });
  const back = task({ id: "SPR-1-SERVER-ADD_API", scope: ["app/server/src/a.ts"], parent_id: main.id });
  const front = task({ id: "SPR-1-WEB-ADD_PAGE", scope: ["app/web/src/p.tsx"], parent_id: main.id });
  const asm = task({ id: "SPR-1-SERVER-ADD_MAIN_ASSEMBLE", scope: ["app/web/**"], parent_id: main.id });
  const s = splitTasks([main, back, front, asm]);
  expect(s.backend.map((t) => t.id)).toEqual([back.id]);
  expect(s.frontend.map((t) => t.id)).toEqual([front.id]);
  expect(s.assemble.map((t) => t.id)).toEqual([main.id, asm.id]);

  // главная по `main_task_id`, даже если подзадач в плане нет
  const alone = splitTasks([task({ id: "SPR-1-WEB-ADD_X", scope: ["app/web/a.ts"] })], "SPR-1-WEB-ADD_X");
  expect(alone.assemble.map((t) => t.id)).toEqual(["SPR-1-WEB-ADD_X"]);
  expect(alone.frontend).toEqual([]);
});
