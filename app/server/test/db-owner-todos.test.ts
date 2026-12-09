import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { addOwnerTodo, doneOwnerTodo, getOwnerTodo, listOwnerTodos, removeOwnerTodo } from "../src/db/owner-todos.ts";
import { insertProject } from "../src/db/projects.ts";

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/db-owner-todos-${name}`, check: "" }), "2026-12-09 09:00").id;
  return { db, pid: mk("demo"), other: mk("other") };
}

test("addOwnerTodo → listOwnerTodos(open) отдаёт пункт; doneOwnerTodo убирает из открытых; removeOwnerTodo удаляет", (t) => {
  const s = setup(t);
  const todo = addOwnerTodo(s.db, { project_id: s.pid, task_id: "SPR-72-SHARED-HOLD_EXITS_STORE", text: "  Подтвердить доступ  ", created: "2026-12-09 10:00:00" });
  assert.equal(todo.text, "Подтвердить доступ", "текст обрезается по краям");
  assert.equal(todo.task_id, "SPR-72-SHARED-HOLD_EXITS_STORE");
  assert.equal(todo.done_at, null);
  assert.equal(todo.done_by, null);

  assert.deepEqual(listOwnerTodos(s.db, s.pid, { open: true }), [todo]);
  assert.deepEqual(listOwnerTodos(s.db, s.pid), [todo]);

  const done = doneOwnerTodo(s.db, todo.id, "owner", "2026-12-09 12:30:00")!;
  assert.equal(done.done_at, "2026-12-09 12:30:00");
  assert.equal(done.done_by, "owner");
  assert.deepEqual(listOwnerTodos(s.db, s.pid, { open: true }), []);
  assert.deepEqual(listOwnerTodos(s.db, s.pid), [done]);

  // повторная отметка не меняет первую
  const again = doneOwnerTodo(s.db, todo.id, "user:2", "2026-12-09 13:00:00")!;
  assert.equal(again.done_at, "2026-12-09 12:30:00");
  assert.equal(again.done_by, "owner");

  assert.equal(removeOwnerTodo(s.db, todo.id), true);
  assert.equal(getOwnerTodo(s.db, todo.id), undefined);
  assert.deepEqual(listOwnerTodos(s.db, s.pid), []);
  assert.equal(removeOwnerTodo(s.db, todo.id), false);
  assert.equal(doneOwnerTodo(s.db, 9999, "owner"), undefined);
});

test("список: новые сверху (при равном времени — больший id), фильтр проекта, без фильтра — все проекты", (t) => {
  const s = setup(t);
  const old = addOwnerTodo(s.db, { project_id: s.pid, text: "старое", created: "2026-12-09 10:00:00" });
  const mid = addOwnerTodo(s.db, { project_id: s.pid, text: "среднее", created: "2026-12-09 11:00:00" });
  const sameTime = addOwnerTodo(s.db, { project_id: s.pid, text: "то же время", created: "2026-12-09 11:00:00" });
  const foreign = addOwnerTodo(s.db, { project_id: s.other, text: "чужое", created: "2026-12-09 12:00:00" });
  doneOwnerTodo(s.db, mid.id, "owner", "2026-12-09 12:00:00");

  assert.deepEqual(listOwnerTodos(s.db, s.pid).map((x) => x.id), [sameTime.id, mid.id, old.id]);
  assert.deepEqual(listOwnerTodos(s.db, s.pid, { open: true }).map((x) => x.id), [sameTime.id, old.id]);
  assert.deepEqual(listOwnerTodos(s.db, s.other).map((x) => x.id), [foreign.id]);
  assert.deepEqual(listOwnerTodos(s.db).map((x) => x.id), [foreign.id, sameTime.id, mid.id, old.id]);
  assert.deepEqual(listOwnerTodos(s.db, undefined, { open: true }).map((x) => x.id), [foreign.id, sameTime.id, old.id]);
});

test("неверные поля отвергаются схемой; удаление проекта каскадно убирает дела", (t) => {
  const s = setup(t);
  assert.throws(() => addOwnerTodo(s.db, { project_id: s.pid, text: "   " }));
  assert.throws(() => addOwnerTodo(s.db, { project_id: s.pid, text: "дело", task_id: "не id" }));
  assert.throws(() => addOwnerTodo(s.db, { project_id: s.pid, text: "дело", created: "2026-12-09 10:00" }));
  assert.throws(() => addOwnerTodo(s.db, { project_id: 9999, text: "дело" }), "чужой проект — нарушение внешнего ключа");
  assert.deepEqual(listOwnerTodos(s.db), []);

  const todo = addOwnerTodo(s.db, { project_id: s.pid, text: "дело" });
  assert.equal(todo.task_id, null);
  s.db.prepare("DELETE FROM projects WHERE id = ?").run(s.pid);
  assert.equal(getOwnerTodo(s.db, todo.id), undefined);
});
