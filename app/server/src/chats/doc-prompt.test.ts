import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { insertProject } from "../db/projects.ts";
import { getTask } from "../db/tasks.ts";
import { EventBus } from "../core/bus.ts";
import { createBoard } from "../core/board.ts";
import { buildChatPrompt } from "./prompt.ts";

const T0 = "2026-12-11 10:00";

function setupBoard() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  return { db, pid: p.id, board };
}

const MSG = [
  {
    id: 3,
    chat_id: 1,
    author: "owner",
    role_key: null,
    model: null,
    kind: "message" as const,
    text: "напиши пост про запуск",
    run_id: null,
    created: "2026-12-11 10:00:03",
  },
];

const HANDS = buildChatPrompt({ projectName: "demo", dir: "/tmp/turn-1", messages: MSG, hands: { projectId: 7, sprint: 12 } });

test("правила чата: документные области TEXT и MARKETING и папка docs/", () => {
  assert.match(HANDS, /область TEXT/);
  assert.match(HANDS, /область MARKETING/);
  assert.match(HANDS, /docs\/<имя>\.md/);
  assert.match(HANDS, /check не задавай/);
  assert.match(HANDS, /ОБЛАСТЬ — SERVER, WEB, SHARED, DOCS… для кода, TEXT или MARKETING для документов/);
});

test("правила чата: прежние правила кода не пропали", () => {
  assert.match(HANDS, /scope — точные пути файлов/);
  assert.match(HANDS, /«Заведи и запусти»: create_task, затем сразу start_task/);
  assert.match(HANDS, /id — SPR-12-<ОБЛАСТЬ>-<ИМЯ>/);
});

test("create_task для MARKETING: check пустой, даже если проект с проверкой", () => {
  const s = setupBoard();
  s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-MARKETING-PLAN", title: "План", scope: ["docs/plan.md"] }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-MARKETING-PLAN")!.check, "");
});

test("create_task для TEXT: строгие тесты не включаются, scope в docs/", () => {
  const s = setupBoard();
  const t = s.board.create(
    s.pid,
    CreateTaskSchema.parse({ id: "SPR-1-TEXT-POST", title: "Пост", scope: ["docs/post.md"], strict_tests: true }),
  );
  assert.equal(t.check, "");
  assert.equal(t.strict_tests, false);
  assert.deepEqual(t.scope, ["docs/post.md"]);
});

test("create_task для кода по-прежнему берёт check проекта", () => {
  const s = setupBoard();
  const t = s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-ADD", title: "Код", scope: ["src/a.ts"] }));
  assert.equal(t.check, "npm test");
});
