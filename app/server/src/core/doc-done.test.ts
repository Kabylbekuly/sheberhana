import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { insertProject } from "../db/projects.ts";
import { getTask, listEvents, listTasks } from "../db/tasks.ts";
import { EventBus } from "./bus.ts";
import { createBoard } from "./board.ts";
import { pickReview } from "./review.ts";

// Документные области (TEXT, MARKETING): check не гоняется, закрытие ждёт владельца в review.

const T0 = "2026-12-11 10:00";

function setup(id: string) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  board.create(p.id, CreateTaskSchema.parse({ id, title: "Задача", scope: ["docs/a.md"], complexity: "normal", strict_tests: true }));
  board.take(p.id, id, "dev");
  const calls: string[] = [];
  const guards = {
    isClean: async () => true,
    committed: async () => true,
    check: async () => (calls.push("check"), { ok: false, skipped: false, output: "FAIL" }),
  };
  return { db, pid: p.id, board, calls, guards };
}

test("MARKETING со strict_tests и падающим check закрывается без check и встаёт в review", async () => {
  const id = "SPR-1-MARKETING-DOC";
  const s = setup(id);
  const res = await s.board.done(s.pid, id, { review: false, guards: s.guards });
  assert.equal(res.task.status, "review");
  assert.deepEqual(s.calls, []);
  assert.ok(listEvents(s.db, s.pid, id).some((e) => e.text.includes("документ ждёт владельца")));
  assert.equal(pickReview(listTasks(s.db, s.pid), "checker"), null);
  const t = s.board.approve(s.pid, id, "owner");
  assert.equal(t.status, "done");
  assert.equal(getTask(s.db, s.pid, id)?.status, "done");
});

test("документная задача без коммитов тоже уходит в review, а не влита сразу", async () => {
  const id = "SPR-1-TEXT-DOC";
  const s = setup(id);
  const res = await s.board.done(s.pid, id, { review: false, guards: { ...s.guards, committed: async () => false } });
  assert.equal(res.task.status, "review");
});

test("SERVER ведёт себя как раньше: check идёт и падает, pickReview отдаёт review", async () => {
  const id = "SPR-1-SERVER-CODE";
  const s = setup(id);
  s.board.update(s.pid, id, { body: "## Итог\nготово\n" });
  await assert.rejects(s.board.done(s.pid, id, { review: true, guards: s.guards }));
  assert.deepEqual(s.calls, ["check"]);
  const ok = await s.board.done(s.pid, id, { review: true, guards: { ...s.guards, check: async () => ({ ok: true, skipped: false, output: "" }) } });
  assert.equal(ok.task.status, "review");
  assert.equal(pickReview(listTasks(s.db, s.pid), "checker")?.id, id);
});
