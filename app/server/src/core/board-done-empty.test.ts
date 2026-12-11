import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../db/index.ts";
import { insertProject } from "../db/projects.ts";
import { getTask, listEvents } from "../db/tasks.ts";
import { EventBus } from "./bus.ts";
import { createBoard } from "./board.ts";
import { EMPTY_NOTE, TRUSTED_NOTE } from "./board-done.ts";
import { isMerged } from "./rules.ts";

const T0 = "2026-12-11 10:00";

function setup(id: string) {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  board.create(p.id, CreateTaskSchema.parse({ id, title: "Задача", scope: [`src/${id}.ts`], complexity: "normal" }));
  board.take(p.id, id, "dev");
  return { db, pid: p.id, board };
}

const guards = (committed: boolean) => ({
  isClean: async () => true,
  committed: async () => committed,
  check: async () => ({ ok: true, skipped: false, output: "" }),
});

test("done без коммитов сверх main: сразу done и влита, даже при review", async () => {
  const s = setup("SPR-1-A-EMPTY");
  const res = await s.board.done(s.pid, "SPR-1-A-EMPTY", { review: true, lenses: true, guards: guards(false) });
  assert.equal(res.task.status, "done");
  assert.equal(isMerged(getTask(s.db, s.pid, "SPR-1-A-EMPTY")!), true);
  assert.ok(listEvents(s.db, s.pid, "SPR-1-A-EMPTY").some((e) => e.text === EMPTY_NOTE));
});

test("done с коммитами — как раньше: не влита, ждёт слияния", async () => {
  const s = setup("SPR-1-A-FULL");
  const res = await s.board.done(s.pid, "SPR-1-A-FULL", { review: false, guards: guards(true) });
  assert.equal(res.task.status, "done");
  assert.equal(isMerged(getTask(s.db, s.pid, "SPR-1-A-FULL")!), false);
  assert.ok(listEvents(s.db, s.pid, "SPR-1-A-FULL").some((e) => e.text === TRUSTED_NOTE));
});
