import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, getProject } from "../src/db/projects.ts";
import { getTask, listTasks } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { countLines, grownFiles, splitGrownFiles, type ReadFile } from "../src/runner/line-growth.ts";

const T0 = "2026-12-11 10:00";
const lines = (n: number) => "x\n".repeat(n);
const FILE = "app/server/src/runner/big.ts";

function setup(files: Record<string, string>) {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/none" }), T0).id;
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  board.create(pid, CreateTaskSchema.parse({ id: "SPR-5-X-SRC", title: "Источник" }));
  const project = getProject(db, pid)!;
  const task = getTask(db, pid, "SPR-5-X-SRC")!;
  const read: ReadFile = async (rel) => files[rel] ?? null;
  return { db, pid, board, project, task, read };
}

test("countLines считает как check-rules", () => {
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines(""), 0);
});

test("рост сверх базы → задача P3 со scope файл + тест", async () => {
  const s = setup({ "app/scripts/line-baseline.json": JSON.stringify({ "server/src/runner/big.ts": 600 }), [FILE]: lines(601) });
  const ids = await splitGrownFiles(s.db, s.board, s.project, s.task, [FILE], s.read);
  assert.equal(ids.length, 1);
  const t = getTask(s.db, s.pid, ids[0]!)!;
  assert.equal(t.priority, "P3");
  assert.equal(t.sprint, 5);
  assert.equal(t.area, "SERVER");
  assert.deepEqual(t.scope, [FILE, "app/server/test/big.test.ts"]);
});

test("файл без базы: порог 500", async () => {
  const s = setup({ [FILE]: lines(501), "app/server/src/a.ts": lines(500) });
  assert.deepEqual(await grownFiles([FILE, "app/server/src/a.ts"], s.read), [FILE]);
});

test("нет роста, чужие расширения и пути вне app → нет задач", async () => {
  const s = setup({
    "app/scripts/line-baseline.json": JSON.stringify({ "server/src/runner/big.ts": 600 }),
    [FILE]: lines(600),
    "app/web/x.md": lines(900),
    "docs/big.ts": lines(900),
    "app/server/src/db/migrations.ts": lines(900),
  });
  const ids = await splitGrownFiles(s.db, s.board, s.project, s.task, [FILE, "app/web/x.md", "docs/big.ts", "app/server/src/db/migrations.ts"], s.read);
  assert.deepEqual(ids, []);
  assert.equal(listTasks(s.db, s.pid).length, 1);
});

test("повтор → без дубля, пока прежняя открыта; после закрытия — новая с другим ID", async () => {
  const s = setup({ [FILE]: lines(700) });
  const first = await splitGrownFiles(s.db, s.board, s.project, s.task, [FILE], s.read);
  assert.equal(first.length, 1);
  assert.deepEqual(await splitGrownFiles(s.db, s.board, s.project, s.task, [FILE], s.read), []);
  assert.equal(listTasks(s.db, s.pid).length, 2);
  s.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(first[0]!);
  const again = await splitGrownFiles(s.db, s.board, s.project, s.task, [FILE], s.read);
  assert.equal(again.length, 1);
  assert.notEqual(again[0], first[0]);
});

test("сбой чтения не бросает: заметка в журнале источника", async () => {
  const s = setup({});
  const boom: ReadFile = async () => { throw new Error("диск"); };
  const notes: string[] = [];
  const spy = { ...s.board, note: (_p: number, _id: string, _who: string, text: string) => { notes.push(text); } } as typeof s.board;
  assert.deepEqual(await splitGrownFiles(s.db, spy, s.project, s.task, [FILE], boom), []);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /не заведены: диск/);
});
