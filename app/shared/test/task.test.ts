import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArchiveResultSchema,
  ArchiveSchema,
  CreateTaskSchema,
  cardIncomplete,
  TaskEventKindSchema,
  TaskEventSchema,
  TaskSchema,
  UpdateTaskSchema,
} from "../src/index.ts";

const task = {
  id: "SPR-1-A-X",
  project_id: 1,
  title: "t",
  sprint: 1,
  area: "A",
  priority: "P2",
  status: "old",
  branch: "task/SPR-1-A-X",
  scope: [],
  depends_on: [],
  check: "",
  cost: 0,
  tokens: 0,
  returns: 0,
  created: "2026-11-26 10:00",
  updated: "2026-11-26 10:00",
};

test("вид журнала archived — закрыта без выполнения", () => {
  assert.ok(TaskEventKindSchema.options.includes("archived"));
  const ev = { id: 1, task_id: "SPR-1-A-X", time: "2026-11-26 10:00", who: "owner", text: "закрыта без выполнения: дубль", kind: "archived" };
  assert.equal(TaskEventSchema.safeParse(ev).success, true);
});

test("ArchiveSchema: причина обязательна", () => {
  assert.equal(ArchiveSchema.safeParse({ reason: "дубль" }).success, true);
  assert.equal(ArchiveSchema.safeParse({ reason: "" }).success, false);
  assert.equal(ArchiveSchema.safeParse({}).success, false);
});

test("ArchiveResultSchema: задача и left_worktree", () => {
  assert.equal(ArchiveResultSchema.safeParse({ ...task, left_worktree: true }).success, true);
  assert.equal(ArchiveResultSchema.safeParse(task).success, false);
});

test("parent_id и children в TaskSchema необязательны", () => {
  assert.equal(TaskSchema.safeParse(task).success, true);
  assert.equal(TaskSchema.safeParse({ ...task, parent_id: "SPR-1-A-P", children: { total: 3, done: 1 } }).success, true);
  assert.equal(TaskSchema.safeParse({ ...task, parent_id: "bad" }).success, false);
});

test("UpdateTaskSchema: parent_id null отвязывает, CreateTaskSchema принимает id родителя", () => {
  assert.equal(UpdateTaskSchema.parse({ parent_id: null }).parent_id, null);
  assert.equal(UpdateTaskSchema.safeParse({ parent_id: "bad" }).success, false);
  assert.equal(CreateTaskSchema.parse({ id: "SPR-1-A-X", title: "t", parent_id: "SPR-1-A-P" }).parent_id, "SPR-1-A-P");
});

test("cardIncomplete: пустой scope, шаблон «Цель», пустой «Что сделать»", () => {
  const full = "## Цель\nСделать X\n\n## Что сделать\n- [ ] пункт\n";
  assert.equal(cardIncomplete(["a/"], full), null);
  assert.equal(cardIncomplete([], full), "пустой scope");
  assert.equal(cardIncomplete(["-"], full), "пустой scope");
  assert.match(cardIncomplete(["a/"], "## Цель\n<!-- напишите цель -->\n\n## Что сделать\n- [ ] пункт")!, /«Цель»/);
  assert.match(cardIncomplete(["a/"], "## Цель\nX\n\n## Что сделать\n- [ ] \n")!, /«Что сделать»/);
  assert.equal(cardIncomplete(["a/"], "свободный текст"), null);
});
