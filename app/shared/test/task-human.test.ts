import { test } from "node:test";
import assert from "node:assert/strict";
import { AssignTaskSchema, DoneHumanSchema, TaskSchema, isHumanTask } from "../src/index.ts";

// Задачи для человека (SPR-46): поля kind, assignee_user_id, closed_by и тела запросов.

const base = {
  id: "SPR-1-OPS-PHONE",
  project_id: 1,
  title: "Проверить на телефоне",
  sprint: 1,
  area: "OPS",
  priority: "P2",
  status: "new",
  branch: "task/SPR-1-OPS-PHONE",
  scope: ["-"],
  depends_on: [],
  check: "",
  cost: 0,
  tokens: 0,
  returns: 0,
  created: "2026-12-02 10:00",
  updated: "2026-12-02 10:00",
};

test("TaskSchema: без kind — задача агента, human — задача для человека", () => {
  const ai = TaskSchema.parse(base);
  assert.equal(ai.kind, undefined);
  assert.equal(isHumanTask(ai), false);
  const h = TaskSchema.parse({ ...base, kind: "human", assignee_user_id: 2, closed_by: 2 });
  assert.equal(isHumanTask(h), true);
  assert.equal(h.assignee_user_id, 2);
  assert.equal(TaskSchema.safeParse({ ...base, kind: "robot" }).success, false);
  assert.equal(TaskSchema.safeParse({ ...base, assignee_user_id: 0 }).success, false);
});

test("DoneHumanSchema и AssignTaskSchema", () => {
  assert.equal(DoneHumanSchema.parse({ comment: "  готово " }).comment, "готово");
  assert.equal(DoneHumanSchema.safeParse({ comment: "  " }).success, false);
  assert.equal(DoneHumanSchema.safeParse({}).success, false);
  assert.equal(AssignTaskSchema.parse({ user_id: null }).user_id, null);
  assert.equal(AssignTaskSchema.parse({ user_id: 3 }).user_id, 3);
  assert.equal(AssignTaskSchema.safeParse({ user_id: "3" }).success, false);
});
