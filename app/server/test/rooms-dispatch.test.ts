import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, parseMentions, topicCode } from "@sheberhana/shared";
import type { MemberRole, RoomMessage, ServerEvent, Topic } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom, getTopic, moveTopic } from "../src/db/rooms.ts";
import { callsForMessage, callsForTopic, dutyAgent, startRoomDispatcher } from "../src/rooms/dispatch.ts";
import type { DispatchCall } from "../src/rooms/dispatch.ts";

// Диспетчер чата команды (SPR-43-SERVER-ROOM_AGENTS): кого звать и очередь ходов.

const T0 = "2026-12-01 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true" }), "2026-12-01 10:00");
  const room = ensureProjectRoom(db, project.id, "demo", T0);
  const agents = new Map<MemberRole, number>();
  for (const role of ["analyst", "techlead", "lead"] as const) {
    const a = insertAgent(db, { name: `${role}-a`, role: "lead", engine: "fake", allowed_commands: [] });
    addMember(db, { room_id: room.id, kind: "agent", agent_id: a.id, role, on_duty: true });
    agents.set(role, a.id);
  }
  const say = (author: string, text: string, topic: Topic | null, extra: Partial<Parameters<typeof addMessage>[2]> = {}) =>
    addMessage(db, author, { room_id: room.id, topic_id: topic?.id ?? null, text, time: T0, ...extra });
  const mkCase = (title = "Не работает вход") => createTopic(db, { room_id: room.id, kind: "case", title, author: "owner", time: T0 });
  return { db, room, agents, say, mkCase };
}

const roles = (calls: DispatchCall[]) => calls.map((c) => c.role);

test("упоминание @роль зовёт эту роль; обычное сообщение без упоминания — никого", () => {
  const s = setup();
  const topic = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Онбординг", author: "owner", time: T0 });
  assert.deepEqual(roles(callsForMessage(s.db, s.say("owner", "@аналитик и @techlead, гляньте", topic))), ["analyst", "techlead"]);
  assert.deepEqual(callsForMessage(s.db, s.say("owner", "просто мысль вслух", topic)), []);
  assert.deepEqual(callsForMessage(s.db, s.say("owner", "пишите на a@analyst.ru", null)), []);
  // @владелец агента не зовёт
  assert.deepEqual(callsForMessage(s.db, s.say("owner", "@владелец решит", null)), []);
  const c = callsForMessage(s.db, s.say("owner", "@аналитик тут", null))[0]!;
  assert.equal(c.topic_id, null);
  assert.match(c.reason, /^упоминание @analyst в сообщении №\d+$/);
});

test("сообщения агентов и системы агентов не зовут", () => {
  const s = setup();
  const topic = s.mkCase();
  const byAgent = s.say(`agent:${s.agents.get("analyst")}`, "@техлид посмотри", topic, { author_role: "analyst" });
  assert.deepEqual(callsForMessage(s.db, byAgent), []);
  const moved = moveTopic(s.db, topic.id, "triage", "owner", T0);
  assert.equal(moved.status, "triage");
  const sys: RoomMessage = { ...byAgent, author: "system", kind: "system", text: "@аналитик статус" };
  assert.deepEqual(callsForMessage(s.db, sys), []);
});

test("ответ на сообщение агента в теме зовёт его роль", () => {
  const s = setup();
  const topic = s.mkCase();
  const agentMsg = s.say(`agent:${s.agents.get("techlead")}`, "Где воспроизводится?", topic, { author_role: "techlead" });
  assert.deepEqual(roles(callsForMessage(s.db, s.say("owner", "на проде", topic, { reply_to: agentMsg.id }))), ["techlead"]);
  // ответ на сообщение человека — никого
  const human = s.say("owner", "заметка", topic);
  assert.deepEqual(callsForMessage(s.db, s.say("owner", "ещё", topic, { reply_to: human.id })), []);
});

test("ответ автора на «нужны уточнения» зовёт аналитика", () => {
  const s = setup();
  const topic = s.mkCase();
  moveTopic(s.db, topic.id, "triage", "owner", T0);
  // в разборе без вопроса — обычное сообщение автора никого не зовёт
  assert.deepEqual(callsForMessage(s.db, s.say("owner", "добавлю скрин", topic)), []);
  s.say(`agent:${s.agents.get("analyst")}`, "Какой браузер?", topic, { author_role: "analyst", kind: "question" });
  assert.deepEqual(roles(callsForMessage(s.db, s.say("owner", "Safari", topic))), ["analyst"]);
  moveTopic(s.db, topic.id, "waiting", "owner", T0);
  assert.deepEqual(roles(callsForMessage(s.db, s.say("owner", "Safari 18", topic))), ["analyst"]);
});

test("новое обращение зовёт аналитика, эскалация — техлида; обсуждение и прочие статусы — никого", () => {
  const s = setup();
  const topic = s.mkCase();
  const c = callsForTopic(s.db, topic, undefined);
  assert.deepEqual(roles(c), ["analyst"]);
  assert.equal(c[0]!.reason, `новое обращение ${topicCode(topic)}`);
  // правка уже известной темы в signal — повторно не зовёт
  assert.deepEqual(callsForTopic(s.db, topic, "signal"), []);
  // агент уже отвечал — после перезапуска не зовём заново
  s.say(`agent:${s.agents.get("analyst")}`, "Принял", topic, { author_role: "analyst" });
  assert.deepEqual(callsForTopic(s.db, topic, undefined), []);

  const esc: Topic = { ...topic, status: "escalated" };
  assert.deepEqual(roles(callsForTopic(s.db, esc, "retest")), ["techlead"]);
  assert.deepEqual(callsForTopic(s.db, esc, "escalated"), []);
  assert.deepEqual(callsForTopic(s.db, { ...topic, status: "fixing" }, "triage"), []);
  const disc = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Идеи", author: "owner", time: T0 });
  assert.deepEqual(callsForTopic(s.db, disc, undefined), []);
});

test("дежурный агент: только on_duty; нет дежурного — зов не ставится", () => {
  const s = setup();
  assert.equal(dutyAgent(s.db, s.room.id, "analyst")?.agent_id, s.agents.get("analyst"));
  assert.equal(dutyAgent(s.db, s.room.id, "tester"), undefined);
  const a = insertAgent(s.db, { name: "dev-a", role: "worker", engine: "fake", allowed_commands: [] });
  addMember(s.db, { room_id: s.room.id, kind: "agent", agent_id: a.id, role: "dev", on_duty: false });
  assert.equal(dutyAgent(s.db, s.room.id, "dev"), undefined);
});

interface Pending {
  call: DispatchCall & { agent_id: number };
  done: () => void;
}

function dispatcher(s: ReturnType<typeof setup>) {
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const pending: Pending[] = [];
  const d = startRoomDispatcher({
    db: s.db,
    bus,
    run: (call) => new Promise<void>((resolve) => pending.push({ call, done: resolve })),
  });
  const emitMessage = (m: RoomMessage) => {
    const t = m.topic_id === null ? null : getTopic(s.db, m.topic_id)!;
    bus.emit({ type: "room.message", project_id: s.room.project_id, room_id: s.room.id, topic_num: t?.num ?? null, message: { ...m, mentions: parseMentions(m.text) } });
  };
  const emitTopic = (t: Topic) => bus.emit({ type: "room.topic", project_id: s.room.project_id, room_id: s.room.id, topic: { ...t, code: topicCode(t) } });
  return { d, bus, events, pending, emitMessage, emitTopic };
}

const tick = () => new Promise((r) => setImmediate(r));

test("диспетчер на шине: новое обращение → аналитик, room.typing пока пишет; эскалация → техлид", async () => {
  const s = setup();
  const x = dispatcher(s);
  const topic = s.mkCase();
  x.emitTopic(topic);
  assert.equal(x.pending.length, 1);
  assert.equal(x.pending[0]!.call.role, "analyst");
  assert.equal(x.pending[0]!.call.agent_id, s.agents.get("analyst"));
  const typing = x.events.filter((e) => e.type === "room.typing");
  assert.deepEqual(typing.at(-1), {
    type: "room.typing",
    project_id: s.room.project_id,
    room_id: s.room.id,
    topic_num: topic.num,
    writing: [`agent:${s.agents.get("analyst")}`],
  });
  // та же тема ещё раз (правка) — не зовёт
  x.emitTopic(topic);
  assert.equal(x.pending.length, 1);

  x.pending[0]!.done();
  await x.d.idle();
  const last = x.events.filter((e) => e.type === "room.typing").at(-1);
  assert.ok(last && last.type === "room.typing" && last.writing.length === 0);

  x.emitTopic({ ...topic, status: "escalated" });
  // в базе статус signal — диспетчер берёт тему из базы; переведём по-настоящему
  moveTopic(s.db, topic.id, "triage", "owner", T0);
  moveTopic(s.db, topic.id, "fixing", "owner", T0);
  const esc = moveTopic(s.db, topic.id, "escalated", "owner", T0);
  x.emitTopic(esc);
  await tick();
  assert.deepEqual(
    x.pending.slice(1).map((p) => p.call.role),
    ["techlead"],
  );
  x.pending[1]!.done();
  await x.d.idle();
  x.d.stop();
});

test("очередь: в теме не больше одного хода сразу, в комнате не больше двух", async () => {
  const s = setup();
  const x = dispatcher(s);
  const a = createTopic(s.db, { room_id: s.room.id, kind: "question", title: "A", author: "owner", time: T0 });
  const b = createTopic(s.db, { room_id: s.room.id, kind: "question", title: "B", author: "owner", time: T0 });
  const c = createTopic(s.db, { room_id: s.room.id, kind: "question", title: "C", author: "owner", time: T0 });

  x.emitMessage(s.say("owner", "@аналитик @техлид", a)); // два зова в одну тему
  x.emitMessage(s.say("owner", "@лид", b));
  x.emitMessage(s.say("owner", "@аналитик", c));
  // в A идёт один ход, B — второй; C и второй зов в A ждут
  assert.deepEqual(x.pending.map((p) => [p.call.topic_id, p.call.role]), [
    [a.id, "analyst"],
    [b.id, "lead"],
  ]);
  assert.equal(x.d.running(s.room.id), 2);
  // повтор того же зова, пока он ждёт, — не дублируется
  assert.equal(x.d.enqueue({ room_id: s.room.id, topic_id: c.id, role: "analyst", reason: "r" }), false);

  x.pending[0]!.done(); // A свободна — следующий по очереди: второй зов в A
  await tick();
  assert.deepEqual(x.pending.slice(2).map((p) => [p.call.topic_id, p.call.role]), [[a.id, "techlead"]]);
  assert.equal(x.d.running(s.room.id), 2);

  x.pending[1]!.done();
  await tick();
  assert.deepEqual(x.pending.slice(3).map((p) => [p.call.topic_id, p.call.role]), [[c.id, "analyst"]]);

  x.pending[2]!.done();
  x.pending[3]!.done();
  await x.d.idle();
  assert.equal(x.d.running(s.room.id), 0);
  // обычное сообщение без упоминания — никого
  x.emitMessage(s.say("owner", "спасибо всем", a));
  assert.equal(x.pending.length, 4);
  x.d.stop();
});

test("сбой хода не останавливает очередь; после stop зовы не принимаются", async () => {
  const s = setup();
  const bus = new EventBus();
  let n = 0;
  const d = startRoomDispatcher({
    db: s.db,
    bus,
    run: async () => {
      n += 1;
      throw new Error("движок упал");
    },
  });
  const t = s.mkCase();
  assert.equal(d.enqueue({ room_id: s.room.id, topic_id: t.id, role: "analyst", reason: "r" }), true);
  await d.idle();
  assert.equal(d.enqueue({ room_id: s.room.id, topic_id: t.id, role: "analyst", reason: "r" }), true);
  await d.idle();
  assert.equal(n, 2);
  d.stop();
  assert.equal(d.enqueue({ room_id: s.room.id, topic_id: t.id, role: "analyst", reason: "r" }), false);
  // зов роли без дежурного — false
  const d2 = startRoomDispatcher({ db: s.db, bus, run: async () => {} });
  assert.equal(d2.enqueue({ room_id: s.room.id, topic_id: null, role: "tester", reason: "r" }), false);
  d2.stop();
});
