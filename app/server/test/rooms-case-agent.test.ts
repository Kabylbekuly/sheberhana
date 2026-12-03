import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, createTopic, ensureProjectRoom, getTopic, listMessages } from "../src/db/rooms.ts";
import { getTask } from "../src/db/tasks.ts";
import { caseActionsFor } from "../src/rooms/case-agent.ts";

// Переходник действий агента к ходу обращения (сборка SPR-43-SERVER-ROOM_AGENTS + CASE_FLOW).

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const board = createBoard({ db, bus: new EventBus() });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", "2026-12-01 10:00:00");
  const agentId = insertAgent(db, { name: "Аня", role: "worker", engine: "claude", allowed_commands: [] }).id;
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agentId, role: "analyst" });
  const actor = `agent:${agentId}`;
  const topic = createTopic(db, { room_id: room.id, kind: "case", title: "Не сохраняется профиль", author: "owner", brief: "Жму — ничего", time: "2026-12-01 10:01:00" });
  const cases = caseActionsFor({ db, board, now: () => "2026-12-01 10:05:00" });
  return { db, pid, room, actor, topic, cases };
}

test("агент берёт в разбор и заводит задачу черновиком: тема → fixing, задача с topic_id", (t) => {
  const { db, pid, actor, topic, cases } = setup(t);
  cases.takeTriage(topic, actor);
  assert.equal(getTopic(db, topic.id)!.status, "triage");
  cases.createTask(getTopic(db, topic.id)!, actor, { title: "Починить сохранение профиля", body: "" });
  const after = getTopic(db, topic.id)!;
  assert.equal(after.status, "fixing");
  const row = db.prepare("SELECT id FROM tasks WHERE topic_id = ?").get(topic.id) as { id: string } | undefined;
  assert.ok(row);
  const task = getTask(db, pid, row.id)!;
  assert.equal(task.status, "draft");
});

test("агент просит уточнение: тема → waiting", (t) => {
  const { db, actor, topic, cases } = setup(t);
  cases.takeTriage(topic, actor);
  cases.needInfo(getTopic(db, topic.id)!, actor, "Какой браузер?");
  assert.equal(getTopic(db, topic.id)!.status, "waiting");
});

test("эскалация агента из fixing: тема → escalated и системное сообщение лиду и техлиду", (t) => {
  const { db, room, actor, topic, cases } = setup(t);
  cases.takeTriage(topic, actor);
  cases.createTask(getTopic(db, topic.id)!, actor, { title: "Починить", body: "" });
  cases.escalate(getTopic(db, topic.id)!, actor, "непонятно, чей модуль");
  assert.equal(getTopic(db, topic.id)!.status, "escalated");
  const sys = listMessages(db, room.id, { topic_id: topic.id, limit: 50 }).filter((m) => m.kind === "system");
  assert.ok(sys.some((m) => m.text.includes("@lead @techlead") && m.text.includes("непонятно, чей модуль")));
});

test("эскалация на разборе: статус не меняется (переход запрещён), но лид и техлид позваны", (t) => {
  const { db, room, actor, topic, cases } = setup(t);
  cases.takeTriage(topic, actor);
  cases.escalate(getTopic(db, topic.id)!, actor, "нужен владелец модуля");
  assert.equal(getTopic(db, topic.id)!.status, "triage");
  const sys = listMessages(db, room.id, { topic_id: topic.id, limit: 50 }).filter((m) => m.kind === "system");
  assert.ok(sys.some((m) => m.text.includes("@lead @techlead") && m.text.includes("нужен владелец модуля")));
});
