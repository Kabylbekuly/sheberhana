import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, topicCode } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom, getTopic, listMessages, moveTopic } from "../src/db/rooms.ts";
import {
  addShift,
  addWorkingHours,
  answerDuty,
  callDuty,
  checkDutyTimeouts,
  dutyChain,
  listDutyCalls,
  membersOnDuty,
  scheduledMember,
} from "../src/rooms/duty.ts";
import { startDutyWatch } from "../src/rooms/duty-watch.ts";

// Дежурства (SPR-46-SERVER-LEAD_ASSIGN): график по неделям, правило «кого звать», передача молчащего следующему.

const T0 = "2026-11-30 09:00:00"; // понедельник

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-30 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T0);
  const anya = addMember(db, { room_id: room.id, kind: "human", name: "Аня", role: "analyst" });
  const bob = addMember(db, { room_id: room.id, kind: "human", name: "Боб", role: "analyst" });
  const vera = addMember(db, { room_id: room.id, kind: "human", name: "Вера", role: "analyst" });
  const agentId = insertAgent(db, { name: "an-sonnet", role: "lead", engine: "fake", allowed_commands: [] }).id;
  const agent = addMember(db, { room_id: room.id, kind: "agent", agent_id: agentId, role: "analyst", on_duty: true });
  const topic = createTopic(db, { room_id: room.id, kind: "case", title: "Не грузится отчёт", author: "owner", brief: "", time: T0 });
  return { db, room, anya, bob, vera, agent, agentId, topic };
}

test("рабочие часы: ночь и выходные не считаются", () => {
  assert.equal(addWorkingHours("2026-12-02 11:00:00", 4), "2026-12-02 15:00:00");
  assert.equal(addWorkingHours("2026-12-02 11:00:00", 8), "2026-12-02 19:00:00");
  assert.equal(addWorkingHours("2026-12-02 11:00:00", 9), "2026-12-03 10:00:00");
  assert.equal(addWorkingHours("2026-12-04 16:00:00", 4), "2026-12-07 10:00:00"); // пятница → понедельник
  assert.equal(addWorkingHours("2026-12-05 12:00:00", 1), "2026-12-07 10:00:00"); // суббота
  assert.equal(addWorkingHours("2026-12-02 07:30:00", 1), "2026-12-02 10:00:00");
});

test("график по неделям выбирает дежурного недели; разовая смена важнее очереди", (t) => {
  const s = setup(t);
  for (const m of [s.anya, s.bob, s.vera]) addShift(s.db, { room_id: s.room.id, role: "analyst", member_id: m.id, from: "2026-11-30 00:00:00", weekly: true, time: T0 });
  const who = (now: string) => scheduledMember(s.db, s.room.id, "analyst", now)?.name;
  assert.equal(who("2026-12-02 12:00:00"), "Аня");
  assert.equal(who("2026-12-06 23:59:59"), "Аня");
  assert.equal(who("2026-12-07 00:00:00"), "Боб");
  assert.equal(who("2026-12-16 12:00:00"), "Вера");
  assert.equal(who("2026-12-23 12:00:00"), "Аня");
  assert.equal(who("2026-11-29 12:00:00"), undefined); // до начала графика

  addShift(s.db, { room_id: s.room.id, role: "analyst", member_id: s.vera.id, from: "2026-12-08 00:00:00", to: "2026-12-09 00:00:00", time: T0 });
  assert.equal(who("2026-12-08 12:00:00"), "Вера");
  assert.equal(who("2026-12-09 12:00:00"), "Боб");

  // on_duty участника — по графику или постоянный
  const duty = membersOnDuty(s.db, s.room.id, "2026-12-09 12:00:00").filter((m) => m.on_duty).map((m) => m.name || "agent");
  assert.deepEqual(duty.sort(), ["agent", "Боб"].sort());

  // кого звать: по графику → постоянный дежурный → агент роли → владелец
  const chain = dutyChain(s.db, s.room.id, "analyst", "2026-12-09 12:00:00");
  assert.deepEqual(
    chain.map((c) => (c.kind === "owner" ? "owner" : `${c.member.name || "agent"}:${c.why}`)),
    ["Боб:schedule", "agent:duty", "owner"],
  );
  // смена — только тому, кто держит роль
  const lead = addMember(s.db, { room_id: s.room.id, kind: "human", name: "Лида", role: "lead" });
  assert.throws(() => addShift(s.db, { room_id: s.room.id, role: "analyst", member_id: lead.id, from: T0, time: T0 }), /не в роли analyst/);
});

test("дежурный-человек молчит дольше срока роли — передано следующему; ответил — нет", (t) => {
  const s = setup(t);
  addShift(s.db, { room_id: s.room.id, role: "analyst", member_id: s.anya.id, from: "2026-11-30 00:00:00", weekly: true, time: T0 });
  addShift(s.db, { room_id: s.room.id, role: "analyst", member_id: s.bob.id, from: "2026-11-30 00:00:00", weekly: true, time: T0 });
  // постоянный дежурный-человек Вера стоит до агента
  s.db.prepare("UPDATE room_members SET on_duty = 1 WHERE id = ?").run(s.vera.id);

  const call = callDuty(s.db, { room_id: s.room.id, topic_id: s.topic.id, role: "analyst", reason: "новое обращение" }, "2026-12-02 11:00:00");
  assert.equal(call.messages.length, 1);
  assert.match(call.messages[0]!.text, /^@Аня, вас зовут как дежурного @analyst/);
  // повторный зов той же роли в теме — не дублируется
  assert.equal(callDuty(s.db, { room_id: s.room.id, topic_id: s.topic.id, role: "analyst", reason: "ещё" }, "2026-12-02 11:30:00").messages.length, 0);

  assert.equal(checkDutyTimeouts(s.db, "2026-12-02 14:59:59").messages.length, 0);
  const handed = checkDutyTimeouts(s.db, "2026-12-02 15:00:00");
  assert.equal(handed.messages.length, 1);
  assert.match(handed.messages[0]!.text, /^передано: Аня не ответил\(а\) за 4 раб\. ч \(@analyst\) → @Вера; ответьте до 2026-12-02 19:00/);
  assert.deepEqual(handed.agents, []);

  // Вера тоже молчит → агент роли (постоянный дежурный): его ход
  const toAgent = checkDutyTimeouts(s.db, "2026-12-02 19:00:00");
  assert.match(toAgent.messages[0]!.text, /передано: Вера .* → агент agent:/);
  assert.deepEqual(toAgent.agents.map((a) => a.agent_id), [s.agentId]);
  assert.deepEqual(listDutyCalls(s.db, s.room.id, s.topic.id).map((c) => c.state), ["handed", "handed"]);

  // ответ в теме снимает ожидание: новое обращение, Аня отвечает
  const t2 = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Второе", author: "owner", brief: "", time: T0 });
  callDuty(s.db, { room_id: s.room.id, topic_id: t2.id, role: "analyst", reason: "новое" }, "2026-12-02 11:00:00");
  const m = addMessage(s.db, "Аня", { room_id: s.room.id, topic_id: t2.id, text: "Смотрю", time: "2026-12-02 12:00:00" });
  assert.equal(answerDuty(s.db, m, "2026-12-02 12:00:00"), 1);
  assert.equal(checkDutyTimeouts(s.db, "2026-12-04 12:00:00").messages.length, 0);
  assert.equal(listDutyCalls(s.db, s.room.id, t2.id)[0]!.state, "answered");
});

test("наблюдатель: эскалация зовёт дежурного лида, молчание по таймеру передаёт владельцу", (t) => {
  const s = setup(t);
  addMember(s.db, { room_id: s.room.id, kind: "human", name: "Лида", role: "lead", on_duty: true });
  const bus = new EventBus();
  let now = "2026-12-02 11:00:00";
  const watch = startDutyWatch({ db: s.db, bus, now: () => now, intervalMs: 0 });
  t.after(() => watch.dispose());
  moveTopic(s.db, s.topic.id, "triage", "owner", now);
  moveTopic(s.db, s.topic.id, "fixing", "owner", now);
  const esc = moveTopic(s.db, s.topic.id, "escalated", "owner", now);
  bus.emit({ type: "room.topic", project_id: s.room.project_id, room_id: s.room.id, topic: { ...esc, code: topicCode(esc) } });
  const sys = () => listMessages(s.db, s.room.id, { topic_id: s.topic.id }).filter((m) => m.kind === "system" && m.author === "system").map((m) => m.text);
  assert.ok(sys().some((x) => x.startsWith("@Лида, вас зовут как дежурного @lead")));
  now = "2026-12-03 11:00:00";
  watch.tick();
  assert.ok(sys().some((x) => /передано: Лида .* 8 раб\. ч .* → владелец @owner/.test(x)));
  assert.equal(getTopic(s.db, s.topic.id)!.status, "escalated");
});
