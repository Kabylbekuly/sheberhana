import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { listMyWaiting, markRemindersRead } from "../src/rooms/my-waiting.ts";
import { createReminders } from "../src/rooms/reminders.ts";

// Личное «Ждёт меня» (SPR-46-SERVER-REMINDERS): свои пункты человека, упоминания, зовы дежурного;
// владельцу — свои и всё чужое просроченное; напоминания на сайте и отметка прочитанного.

const T0 = "2026-11-30 10:00:00"; // понедельник

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-30 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T0);
  const person = (name: string, role: "tester" | "lead" | "analyst") => {
    const u = createUser(db, { name, time: T0 });
    ensureProjectMember(db, { project_id: pid, user_id: u.id, role: "member", time: T0, added_by: 1 });
    const m = addMember(db, { room_id: room.id, kind: "human", name, role });
    db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(u.id, m.id);
    return { id: u.id, member: m.id };
  };
  const anya = person("Аня", "tester");
  const bob = person("Боб", "analyst");
  return { db, pid, room, anya, bob };
}

test("человек видит свои ожидания, упоминания и зовы; чужое — нет", (t) => {
  const s = setup(t);
  const mine = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Мой баг", author: "Аня", time: T0 });
  s.db.prepare("UPDATE topics SET status = 'waiting' WHERE id = ?").run(mine.id);
  const bobs = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Баг Боба", author: "Боб", time: T0 });
  s.db.prepare("UPDATE topics SET status = 'retest' WHERE id = ?").run(bobs.id);
  // упоминание Ани по имени и по роли; Боб ответил на своё — снято
  addMessage(s.db, "owner", { room_id: s.room.id, topic_id: bobs.id, text: "@Аня посмотри тоже", time: "2026-11-30 11:00:00" });
  const disc = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Как делим релиз", author: "owner", time: T0 });
  addMessage(s.db, "owner", { room_id: s.room.id, topic_id: disc.id, text: "@аналитик нужен разбор", time: "2026-11-30 11:00:00" });
  // зов дежурного Бобу
  s.db
    .prepare("INSERT INTO room_duty_calls (room_id, topic_id, role, member_id, since, deadline) VALUES (?, ?, 'analyst', ?, ?, ?)")
    .run(s.room.id, disc.id, s.bob.member, T0, "2026-11-30 18:00:00");

  const anya = listMyWaiting(s.db, s.anya.id, { now: "2026-11-30 12:00:00" });
  assert.equal(anya.user.name, "Аня");
  assert.equal(anya.user.owner, false);
  assert.equal(anya.attention, undefined);
  assert.deepEqual(anya.items.map((i) => [i.kind, i.topic_num]).sort(), [["author", 1], ["mention", 2]]);
  assert.ok(anya.items.every((i) => i.mine));
  assert.equal(anya.items.find((i) => i.kind === "author")?.deadline, "2026-12-02 10:00:00"); // 2 рабочих дня

  const bob = listMyWaiting(s.db, s.bob.id, { now: "2026-11-30 12:00:00" });
  assert.deepEqual(bob.items.map((i) => [i.kind, i.topic_num]).sort(), [["duty", 3], ["mention", 3], ["retest", 2]]);

  // Аня ответила в теме Боба — упоминание снято
  addMessage(s.db, "Аня", { room_id: s.room.id, topic_id: bobs.id, text: "смотрю", time: "2026-11-30 12:30:00" });
  assert.deepEqual(listMyWaiting(s.db, s.anya.id, { now: "2026-11-30 13:00:00" }).items.map((i) => i.kind), ["author"]);
});

test("владелец: свои пункты, чужое — только просроченное; напоминания на сайте и прочитано", (t) => {
  const s = setup(t);
  const a = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Баг Ани", author: "Аня", time: T0 });
  s.db.prepare("UPDATE topics SET status = 'retest' WHERE id = ?").run(a.id);
  const o = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Баг владельца", author: "owner", time: T0 });
  s.db.prepare("UPDATE topics SET status = 'retest' WHERE id = ?").run(o.id);

  const early = listMyWaiting(s.db, 1, { now: "2026-11-30 12:00:00", attention: [] });
  assert.equal(early.user.owner, true);
  assert.deepEqual(early.attention, []);
  assert.deepEqual(early.items.map((i) => [i.topic_num, i.mine]), [[2, true]]); // чужое ещё не просрочено

  const late = listMyWaiting(s.db, 1, { now: "2026-12-01 10:00:00" });
  assert.deepEqual(late.items.map((i) => [i.topic_num, i.mine, i.overdue]).sort(), [[1, false, true], [2, true, true]]);
  assert.match(late.items.find((i) => !i.mine)!.text, /^просрочено: BUG-1 «Баг Ани» ждёт перепроверки у Аня/);

  // напоминания: Ане первое (на сайте — нет ни лички, ни группы)
  const r = createReminders({ db: s.db, bus: new EventBus() });
  r.tick("2026-12-01 10:00:00");
  const anya = listMyWaiting(s.db, s.anya.id, { now: "2026-12-01 10:05:00" });
  assert.equal(anya.unread, 1);
  assert.equal(anya.reminders[0]?.channel, "site");
  assert.equal(anya.items[0]?.stage, 1);
  assert.equal(markRemindersRead(s.db, s.anya.id), 1);
  assert.equal(listMyWaiting(s.db, s.anya.id, { now: "2026-12-01 10:05:00" }).unread, 0);
});
