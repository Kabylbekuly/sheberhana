import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { chooseFor, ensureComplexity } from "../src/runner/worker-claim.ts";
import type { EngineSource } from "../src/runner/worker-claim.ts";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-estimate" }), "2026-12-11 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const notes: string[] = [];
  const src: EngineSource = { db, pid: p.id, runnerEngine: "claude", note: (_id, text) => notes.push(text) };
  return { db, board, pid: p.id, src, notes };
}

test("без сложности: оценка, запись и заметка", () => {
  const { db, board, pid, src, notes } = setup();
  const t = board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "Переименовать мусор", scope: ["src/a.ts"] }));
  db.prepare("UPDATE tasks SET complexity = NULL, complexity_auto = 0 WHERE id = ?").run(t.id);
  assert.equal(getTask(db, pid, t.id)?.complexity, undefined);
  const out = ensureComplexity(src, getTask(db, pid, t.id)!);
  assert.equal(out.complexity, "easy");
  const saved = getTask(db, pid, t.id)!;
  assert.equal(saved.complexity, "easy");
  assert.equal(saved.complexity_auto, true);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /^сложность оценена автоматически: /);
  ensureComplexity(src, saved);
  assert.equal(notes.length, 1, "повторно не оценивает");
});

test("выбор модели оценивает сложность до выбора", () => {
  const { db, board, pid, src } = setup();
  const t = board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-B", title: "Схема и миграции", scope: ["src/db/migrations/1.sql", "src/db/schema.ts"] }));
  db.prepare("UPDATE tasks SET complexity = NULL WHERE id = ?").run(t.id);
  const { esc } = chooseFor(src, getTask(db, pid, t.id)!);
  const saved = getTask(db, pid, t.id)!;
  assert.ok(saved.complexity);
  assert.equal(esc.level, saved.complexity);
});

test("заданная сложность не меняется", () => {
  const { db, board, pid, src, notes } = setup();
  const t = board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-C", title: "Переименовать мусор", scope: ["src/a.ts"], complexity: "hard" }));
  const out = ensureComplexity(src, t);
  assert.equal(out.complexity, "hard");
  assert.equal(getTask(db, pid, t.id)?.complexity, "hard");
  assert.equal(notes.length, 0);
});
