import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { setNotificationSettings } from "../src/db/notifications.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertTask } from "../src/db/tasks.ts";
import { linkRoomTelegram } from "../src/db/rooms-telegram.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom, listMessages } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { createReminders, listWaits } from "../src/rooms/reminders.ts";
import { addWorkHours, DEFAULT_REMINDER_SETTINGS, dueTime, setReminderSettings, spanText } from "../src/rooms/reminders-time.ts";
import { createDmSender, dmChatId } from "../src/rooms/telegram-dm.ts";
import { startRemindersSchedule } from "../src/api/my-waiting.ts";

// Напоминания по срокам (SPR-46-SERVER-REMINDERS): ступени 1 → 2 (с лидом) → 3 (владельцу), рабочие часы комнаты,
// тихие часы уведомлений, без повторов и без дублей после перезапуска. Telegram — подставной.

const T0 = "2026-11-30 10:00:00"; // понедельник
const S = DEFAULT_REMINDER_SETTINGS;

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-30 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T0);
  const person = (name: string, role: "tester" | "lead" | "analyst", tg?: number) => {
    const u = createUser(db, { name, time: T0 });
    ensureProjectMember(db, { project_id: pid, user_id: u.id, role: "member", time: T0, added_by: 1 });
    const m = addMember(db, { room_id: room.id, kind: "human", name, role });
    db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(u.id, m.id);
    if (tg !== undefined) db.prepare("UPDATE users SET telegram_user_id = ? WHERE id = ?").run(tg, u.id);
    return u.id;
  };
  const aig = person("Айгерим", "tester", 5001);
  const lida = person("Лида", "lead");
  // Айгерим писала боту (/login в личке) — ей можно в личку
  issueLoginCode(db, aig, Date.parse("2026-11-29T10:00:00"));
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const api = {
    callApi: async <T,>(method: string, body: Record<string, unknown>): Promise<T> => {
      calls.push({ method, body });
      return { message_id: calls.length } as T;
    },
    status: () => ({ configured: true }),
  };
  const dm = createDmSender({ db, api });
  const make = () => createReminders({ db, bus, dm });
  t.after(() => {
    dm.dispose();
    db.close();
  });
  return { db, bus, pid, room, aig, lida, calls, dm, make };
}

const retestTopic = (s: ReturnType<typeof setup>, author = "Айгерим", time = T0) => {
  const topic = createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Не грузится отчёт", author, time });
  s.db.prepare("UPDATE topics SET status = 'retest', updated = ? WHERE id = ?").run(time, topic.id);
  return topic;
};

test("рабочие часы комнаты: ночь и выходные не считаются; свои часы и дни; срок темы", () => {
  assert.equal(addWorkHours(S, "2026-11-30 10:00:00", 4), "2026-11-30 14:00:00");
  assert.equal(addWorkHours(S, "2026-11-30 10:00:00", 10), "2026-12-01 10:00:00"); // день = 10 рабочих часов
  assert.equal(addWorkHours(S, "2026-12-04 18:00:00", 4), "2026-12-07 12:00:00"); // пятница → понедельник
  assert.equal(addWorkHours(S, "2026-12-05 12:00:00", 1), "2026-12-07 10:00:00"); // суббота
  assert.equal(addWorkHours(S, "2026-11-30 07:30:00", 1), "2026-11-30 10:00:00");
  // шестидневка 10–16
  const six = { ...S, work_start: 10, work_end: 16, work_days: "123456" };
  assert.equal(addWorkHours(six, "2026-12-04 15:00:00", 2), "2026-12-05 11:00:00");
  assert.equal(dueTime(S, "2026-12-03"), "2026-12-03 19:00:00");
  assert.equal(dueTime(S, "2026-12-03 12:30"), "2026-12-03 12:30:00");
  assert.equal(dueTime(S, "к пятнице"), null);
  assert.equal(spanText(20, S), "2 дня");
  assert.equal(spanText(10, S), "1 день");
  assert.equal(spanText(4, S), "4 ч");
});

test("перепроверка: 1 — в личку, 2 — ему и лиду, 3 — владельцу; повторов нет", async (t) => {
  const s = setup(t);
  retestTopic(s);
  const r = s.make();
  assert.deepEqual(r.tick("2026-11-30 18:59:00"), []);
  assert.deepEqual(r.tick("2026-12-01 09:59:00"), []); // 1 рабочий день = 10 ч: срок вторник 10:00

  const one = r.tick("2026-12-01 10:00:00");
  assert.deepEqual(one.map((x) => [x.stage, x.user_id, x.channel]), [[1, s.aig, "dm"]]);
  assert.match(one[0]!.text, /^Напоминание: BUG-1 «Не грузится отчёт» ждёт перепроверки у Айгерим 1 день$/);
  await s.dm.idle();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.method, "sendMessage");
  assert.equal(s.calls[0]!.body.chat_id, 5001);
  assert.match(String(s.calls[0]!.body.text), /\/p\/\d+\/room\/1/);

  assert.deepEqual(r.tick("2026-12-01 15:00:00"), []); // тот же срок ещё не прошёл
  const two = r.tick("2026-12-02 10:00:00");
  assert.deepEqual(two.map((x) => [x.stage, x.user_id, x.channel]), [
    [2, s.aig, "dm"],
    [2, s.lida, "site"], // лид не писал боту и группы нет — только на сайте
  ]);
  assert.match(two[1]!.text, /ждёт перепроверки у Айгерим 2 дня$/);

  assert.deepEqual(r.tick("2026-12-02 18:00:00"), []);
  const three = r.tick("2026-12-03 10:00:00");
  assert.deepEqual(three.map((x) => [x.stage, x.user_id, x.channel]), [[3, 1, "site"]]);
  assert.match(three[0]!.text, /^Без ответа после двух напоминаний/);

  // дальше — тишина, пока тема не изменится
  assert.deepEqual(r.tick("2026-12-10 12:00:00"), []);
  await s.dm.idle();
  assert.equal(s.calls.length, 2);
  const rows = s.db.prepare("SELECT stage, user_id FROM room_reminders ORDER BY id").all();
  assert.equal(rows.length, 4);
});

test("тихие часы: напоминание ждёт их конца; выходные сдвигают срок", (t) => {
  const s = setup(t);
  // сигнал в пятницу 17:00, 4 рабочих часа (2 в пятницу, 2 в понедельник) → понедельник 11:00
  createTopic(s.db, { room_id: s.room.id, kind: "case", title: "Падает вход", author: "owner", time: "2026-12-04 17:00:00" });
  const w = listWaits(s.db, "2026-12-04 17:00:00");
  assert.equal(w.length, 1);
  assert.equal(w[0]!.kind, "signal");
  assert.equal(w[0]!.first, "2026-12-07 11:00:00");
  assert.deepEqual(w[0]!.targets, [s.lida]); // людей-дежурных аналитиков нет — лид комнаты
  setNotificationSettings(s.db, { quiet_hours: { from: "10:30", to: "12:00" } });
  const r = s.make();
  assert.deepEqual(r.tick("2026-12-05 12:00:00"), []); // суббота — срок ещё не наступил
  assert.deepEqual(r.tick("2026-12-07 11:00:00"), []); // срок наступил, но тихие часы
  assert.deepEqual(r.tick("2026-12-07 11:59:00"), []);
  const sent = r.tick("2026-12-07 12:00:00");
  assert.deepEqual(sent.map((x) => [x.stage, x.user_id]), [[1, s.lida]]);
  assert.match(sent[0]!.text, /сигнал без разбора 4 ч$/);
});

test("перезапуск не дублирует отправленное: отметка в базе", async (t) => {
  const s = setup(t);
  retestTopic(s);
  const first = s.make();
  assert.equal(first.tick("2026-12-01 10:00:00").length, 1);
  await s.dm.idle();
  // «перезапуск»: новый экземпляр на той же базе, та же и более поздняя проверка
  const again = s.make();
  assert.deepEqual(again.tick("2026-12-01 10:00:00"), []);
  assert.deepEqual(again.tick("2026-12-01 10:10:00"), []);
  await s.dm.idle();
  assert.equal(s.calls.length, 1);
  assert.equal(Number((s.db.prepare("SELECT COUNT(*) AS n FROM room_reminders").get() as { n: number }).n), 1);
  // вторая ступень по-прежнему от отметки первой
  assert.equal(again.tick("2026-12-02 10:00:00").length, 2);
});

test("изменение в теме начинает счёт заново; без лички — упоминание в теме группы", async (t) => {
  const s = setup(t);
  const topic = retestTopic(s, "Лида");
  linkRoomTelegram(s.db, { room_id: s.room.id, chat_id: -100777, title: "demo", is_forum: true, time: T0 });
  const r = s.make();
  const one = r.tick("2026-12-01 10:00:00");
  assert.deepEqual(one.map((x) => [x.stage, x.user_id, x.channel]), [[1, s.lida, "group"]]);
  const msgs = listMessages(s.db, s.room.id, { topic_id: topic.id }).filter((m) => m.kind === "system" && m.text.includes("Напоминание"));
  assert.equal(msgs.length, 1);
  assert.match(msgs[0]!.text, /^Лида — Напоминание: BUG-1/);
  // системное сообщение-напоминание само счёт не сбрасывает
  assert.deepEqual(r.tick("2026-12-01 12:00:00"), []);
  // человек ответил в теме — ожидание новое, первое напоминание снова через срок
  addMessage(s.db, "owner", { room_id: s.room.id, topic_id: topic.id, text: "проверь, пожалуйста", time: "2026-12-01 12:00:00" });
  assert.deepEqual(r.tick("2026-12-01 13:00:00"), []);
  assert.equal(r.tick("2026-12-02 12:00:00")[0]?.stage, 1);
});

test("задача человека и личка: кому можно писать", (t) => {
  const s = setup(t);
  assert.equal(dmChatId(s.db, s.aig), 5001);
  assert.equal(dmChatId(s.db, s.lida), null); // нет Telegram
  s.db.prepare("UPDATE users SET telegram_user_id = 5002 WHERE id = ?").run(s.lida);
  assert.equal(dmChatId(s.db, s.lida), null); // Telegram есть, но боту не писала
  s.db.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(s.aig);
  assert.equal(dmChatId(s.db, s.aig), null);

  insertTask(s.db, { id: "SPR-1-OPS-PHONE", project_id: s.pid, title: "Проверить на телефоне", sprint: 1, area: "OPS", priority: "P1", status: "new", branch: "-", scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: "2026-11-30 10:00", updated: "2026-11-30 10:00" }, "");
  s.db.prepare("UPDATE tasks SET kind = 'human', assignee_user_id = ? WHERE id = 'SPR-1-OPS-PHONE'").run(s.lida);
  const w = listWaits(s.db, T0).find((x) => x.kind === "task");
  assert.ok(w);
  assert.equal(w.first, "2026-12-03 10:00:00"); // 3 рабочих дня
  setReminderSettings(s.db, s.room.id, { ...S, task_days: 1 }, T0);
  assert.equal(listWaits(s.db, T0).find((x) => x.kind === "task")?.first, "2026-12-01 10:00:00");
});

test("расписание: тик планировщика раз в минуту, проверка сроков — раз в 10 минут, не сразу после старта", async () => {
  let clock = new Date(2026, 11, 1, 10, 0, 0);
  const ticks: string[] = [];
  const sch = startRemindersSchedule((now) => ticks.push(now), { now: () => clock });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(ticks, []); // первая проверка при старте пропущена
  clock = new Date(2026, 11, 1, 10, 5, 0);
  sch.runNow();
  assert.deepEqual(ticks, []);
  clock = new Date(2026, 11, 1, 10, 10, 1);
  sch.runNow();
  assert.deepEqual(ticks, ["2026-12-01 10:10:01"]);
  clock = new Date(2026, 11, 1, 10, 11, 0);
  sch.runNow();
  assert.equal(ticks.length, 1);
  sch.stop();
});
