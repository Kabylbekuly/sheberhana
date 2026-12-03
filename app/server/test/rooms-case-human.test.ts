import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createTopic, ensureProjectRoom, getTopic, listMessages } from "../src/db/rooms.ts";
import { getTask, updateTask } from "../src/db/tasks.ts";
import { createUser } from "../src/db/users.ts";
import { caseTask, onTaskMerged, takeCase } from "../src/rooms/case.ts";
import { watchCases } from "../src/rooms/case-watch.ts";

// Обращение с задачей для человека (SPR-46-SERVER-HUMAN_TASKS): она выполнена при done (без слияния);
// перепроверка — когда ИИ-задачи влиты, а человеческие закрыты.

const T = (min: number) => `2026-12-02 10:${String(min).padStart(2, "0")}:00`;

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-02 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T(0));
  const anya = createUser(db, { name: "Аня", time: T(0) }).id;
  const watch = watchCases({ db, bus, now: () => T(30), intervalMs: 0 });
  t.after(() => watch.dispose());
  const sig = createTopic(db, { room_id: room.id, kind: "case", title: "Не работает вход", author: "owner", brief: "", time: T(1) });
  takeCase(db, sig.id, "owner", T(2));
  const deps = { db, board };
  const texts = () => listMessages(db, room.id, { topic_id: sig.id, limit: 500 }).map((m) => m.text);
  return { db, board, pid, anya, sig, deps, texts };
}

test("ИИ-задача влита + человеческая закрыта → retest; пока человеческая открыта — нет", (t) => {
  const s = setup(t);
  const { task: ai } = caseTask(s.deps, s.sig.id, "owner", { title: "Починить вход", scope: ["app/x.ts"] }, T(3));
  const { topic, task: human } = caseTask(s.deps, s.sig.id, "owner", { title: "Проверить на телефоне", assignee_user_id: s.anya }, T(4));
  assert.equal(topic.status, "fixing");
  assert.equal(human.kind, "human");
  assert.equal(human.status, "new"); // человеку — сразу новая, не черновик
  assert.equal(human.assignee_user_id, s.anya);
  assert.equal(ai.status, "draft");

  // ИИ-задача влита, человеческая ещё открыта — перепроверки нет
  updateTask(s.db, s.pid, ai.id, { status: "done" });
  s.board.markMerged(s.pid, ai.id, "abcdef1234567", "main");
  assert.equal(getTopic(s.db, s.sig.id)!.status, "fixing");
  s.board.takeHuman(s.pid, human.id, s.anya);
  assert.equal(onTaskMerged(s.db, s.pid, human.id, T(5)), undefined);
  assert.equal(getTopic(s.db, s.sig.id)!.status, "fixing");

  // человек закрыл — через шину (наблюдатель case-watch) тема уходит на перепроверку
  s.board.doneHuman(s.pid, human.id, s.anya, "проверила на iPhone");
  assert.equal(getTask(s.db, s.pid, human.id)!.status, "done");
  assert.equal(getTopic(s.db, s.sig.id)!.status, "retest");
  const last = s.texts().at(-1)!;
  assert.match(last, /^@owner, перепроверьте: сделано — /);
  assert.match(last, /коммит abcdef1234/);
  assert.match(last, /закрыл\(а\) Аня/);
});

test("человеческая закрыта, ИИ-задача не влита — перепроверки нет", (t) => {
  const s = setup(t);
  const { task: ai } = caseTask(s.deps, s.sig.id, "owner", { title: "Починить вход", scope: ["app/x.ts"] }, T(3));
  const { task: human } = caseTask(s.deps, s.sig.id, "owner", { title: "Проверить", assignee_user_id: s.anya }, T(4));
  s.board.takeHuman(s.pid, human.id, s.anya);
  s.board.doneHuman(s.pid, human.id, s.anya, "готово");
  assert.equal(getTopic(s.db, s.sig.id)!.status, "fixing");
  updateTask(s.db, s.pid, ai.id, { status: "done" });
  assert.equal(onTaskMerged(s.db, s.pid, ai.id, T(6)), undefined);
  s.board.markMerged(s.pid, ai.id, "abc123", "main");
  assert.equal(getTopic(s.db, s.sig.id)!.status, "retest");
});

test("обращение только с задачей для человека: закрыта → retest", (t) => {
  const s = setup(t);
  const { task } = caseTask(s.deps, s.sig.id, "owner", { title: "Поговорить с клиентом", assignee_user_id: s.anya }, T(3));
  s.board.takeHuman(s.pid, task.id, s.anya);
  s.board.doneHuman(s.pid, task.id, s.anya, "поговорила");
  assert.equal(getTopic(s.db, s.sig.id)!.status, "retest");
  assert.match(s.texts().at(-2)!, /все задачи выполнены/);
});
