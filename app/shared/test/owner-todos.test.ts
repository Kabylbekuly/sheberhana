import { test } from "node:test";
import assert from "node:assert/strict";
import { OwnerTodoListSchema, OwnerTodoSchema } from "../src/index.ts";
import type { OwnerTodo, OwnerTodoList } from "../src/index.ts";

const open: OwnerTodo = {
  id: 1,
  project_id: 2,
  task_id: "SPR-72-SHARED-HOLD_EXITS_STORE",
  text: "Подтвердить доступ к платёжному шлюзу",
  created: "2026-12-09 10:00:00",
  done_at: null,
  done_by: null,
};

test("OwnerTodoSchema: открытый пункт и закрытый с отметкой владельца", () => {
  assert.deepEqual(OwnerTodoSchema.parse(open), open);
  const done: OwnerTodo = { ...open, done_at: "2026-12-09 12:30:00", done_by: "owner" };
  assert.deepEqual(OwnerTodoSchema.parse(done), done);
  const noTask: OwnerTodo = { ...open, task_id: null };
  assert.deepEqual(OwnerTodoSchema.parse(noTask), noTask);
});

test("OwnerTodoSchema: обязательные поля и границы", () => {
  assert.equal(OwnerTodoSchema.safeParse({ ...open, id: 0 }).success, false);
  assert.equal(OwnerTodoSchema.safeParse({ ...open, id: 1.5 }).success, false);
  assert.equal(OwnerTodoSchema.safeParse({ ...open, project_id: -1 }).success, false);
  assert.equal(OwnerTodoSchema.safeParse({ ...open, text: "" }).success, false);
  assert.equal(OwnerTodoSchema.safeParse({ ...open, task_id: "не id" }).success, false);
  // время с секундами, не до минут
  assert.equal(OwnerTodoSchema.safeParse({ ...open, created: "2026-12-09 10:00" }).success, false);
  assert.equal(OwnerTodoSchema.safeParse({ ...open, done_at: "2026-12-09 12:30" }).success, false);
  const { text: _text, ...noText } = open;
  assert.equal(OwnerTodoSchema.safeParse(noText).success, false);
  // done_at и done_by обязательны как поля (null — не закрыто)
  const { done_at: _doneAt, ...noDoneAt } = open;
  assert.equal(OwnerTodoSchema.safeParse(noDoneAt).success, false);
});

test("OwnerTodoListSchema: список пунктов, пустой список допустим", () => {
  const list: OwnerTodoList = OwnerTodoListSchema.parse([open, { ...open, id: 2, done_at: "2026-12-09 11:00:00", done_by: "owner" }]);
  assert.equal(list.length, 2);
  assert.deepEqual(OwnerTodoListSchema.parse([]), []);
  assert.equal(OwnerTodoListSchema.safeParse([{}]).success, false);
  assert.equal(OwnerTodoListSchema.safeParse(open).success, false);
});
