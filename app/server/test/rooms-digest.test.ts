import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Notification, NotificationChannels } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { listNotifications, setNotificationSettings } from "../src/db/notifications.ts";
import { insertProject } from "../src/db/projects.ts";
import { linkRoomTelegram } from "../src/db/rooms-telegram.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom, moveTopic, updateTopic } from "../src/db/rooms.ts";
import { createDigests } from "../src/rooms/digest.ts";
import { lastSlot, listDigestRuns, parsedCron, setDigestSettings } from "../src/rooms/digest-settings.ts";
import { spanWords } from "../src/rooms/digest-text.ts";
import { setTopicTelegram } from "../src/rooms/telegram-bridge-db.ts";
import { createTelegramOutbox } from "../src/rooms/telegram-outbox.ts";

// Сводки чата по расписанию (SPR-47-SERVER-ROOM_DIGEST): подставное время и поддельный API Telegram.
// Утро — владельцу (лента «Уведомления» и его чат с ботом), неделя — в группу (General), без долларов;
// перезапуск в минуту отправки не дублирует; опоздание больше часа — пропуск с записью в журнал.

const at = (d: number, h: number, m: number, s = 0) => new Date(2026, 10, d, h, m, s); // ноябрь 2026; 30-е — понедельник
const CHAT = -100777;
const SITE = "https://sheberhana.example";

function setup(t: { after: (fn: () => void) => void }, opts: { group?: boolean } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-11-20 09:00").id;
  const room = ensureProjectRoom(db, pid, "demo", "2026-11-20 09:00:00");
  if (opts.group !== false) linkRoomTelegram(db, { room_id: room.id, chat_id: CHAT, title: "demo", is_forum: true, time: "2026-11-20 09:00:00" });

  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const api = {
    callApi: async <T,>(method: string, body: Record<string, unknown>): Promise<T> => {
      calls.push({ method, body });
      return { message_id: calls.length } as T;
    },
  };
  const outbox = createTelegramOutbox({ api });
  const owner: { n: Notification; ch: NotificationChannels }[] = [];
  const logs: string[] = [];
  const make = () =>
    createDigests({
      db,
      bus,
      owner: { send: (n, ch) => void owner.push({ n, ch }) },
      outbox,
      siteUrl: SITE,
      log: (m) => logs.push(m),
    });
  t.after(() => {
    outbox.dispose();
    db.close();
  });
  return { db, bus, pid, room, calls, outbox, owner, logs, make };
}

/** Неделя с жизнью: обращение закрыто с перепроверкой (разбор и перепроверка Айгерим), принятое обсуждение, расход агента. */
function fillWeek(s: ReturnType<typeof setup>) {
  const { db, room, pid } = s;
  addMember(db, { room_id: room.id, kind: "human", name: "Айгерим", role: "tester" });
  const c = createTopic(db, { room_id: room.id, kind: "case", title: "Не грузится отчёт", author: "Айгерим", time: "2026-11-27 10:00:00" });
  moveTopic(db, c.id, "triage", "Айгерим", "2026-11-27 11:00:00");
  moveTopic(db, c.id, "fixing", "Айгерим", "2026-11-27 12:00:00");
  moveTopic(db, c.id, "retest", "owner", "2026-11-27 14:00:00");
  moveTopic(db, c.id, "closed", "Айгерим", "2026-11-27 16:00:00");

  const d = createTopic(db, { room_id: room.id, kind: "discussion", title: "Переходим на PostgreSQL?", author: "owner", time: "2026-11-28 10:00:00" });
  db.prepare("UPDATE topics SET conclusion = ? WHERE id = ?").run("**Решили:** остаёмся на SQLite до 10k проектов\n**Отбросили:** —", d.id);
  db.prepare("UPDATE topics SET status = 'accepted', updated = ?, closed = ? WHERE id = ?").run("2026-11-28 15:00:00", "2026-11-28 15:00:00", d.id);
  db.prepare("INSERT INTO topic_status_log (topic_id, from_status, to_status, at, who) VALUES (?, 'conclusion', 'accepted', ?, 'owner')").run(d.id, "2026-11-28 15:00:00");

  // свежий сигнал за сутки до утра понедельника и расход агента в чате
  const fresh = createTopic(db, { room_id: room.id, kind: "case", title: "Падает вход", author: "Айгерим", time: "2026-11-30 08:00:00" });
  const r = db.prepare("INSERT INTO runs (project_id, agent, role, engine, started, status) VALUES (?, 'a', 'worker', 'claude', ?, 'ok')").run(pid, "2026-11-30 08:10:00");
  db.prepare("INSERT INTO usage (run_id, status, cost_usd, model) VALUES (?, 'ok', 1.25, 'm')").run(Number(r.lastInsertRowid));
  addMessage(db, "owner", { room_id: room.id, topic_id: fresh.id, text: "смотрю", run_id: Number(r.lastInsertRowid), time: "2026-11-30 08:10:00" });
  updateTopic(db, fresh.id, { owner: "owner" }, "2026-11-30 08:00:00");
  setTopicTelegram(db, fresh.id, CHAT, 42);
  return { c, d, fresh };
}

test("расписание: последняя минута cron не позже сейчас и позже отмеченной; длительности словами", () => {
  const cron = parsedCron("30 9 * * 1")!;
  assert.equal(lastSlot(cron, at(30, 9, 45), null), "2026-11-30 09:30:00");
  assert.equal(lastSlot(cron, at(30, 9, 29), null), "2026-11-23 09:30:00");
  assert.equal(lastSlot(cron, at(30, 9, 45), "2026-11-30 09:30:00"), null);
  assert.equal(parsedCron(""), null);
  assert.equal(parsedCron("кривой"), null);
  assert.equal(spanWords(45 * 60), "45 мин");
  assert.equal(spanWords(6 * 3600), "6 ч");
  assert.equal(spanWords(3 * 86400), "3 дн");
});

test("утро уходит владельцу (сайт и его чат), неделя — в группу без долларов; ссылки на сайт и тему форума", async (t) => {
  const s = setup(t);
  fillWeek(s);
  const d = s.make();

  // утро понедельника: утренняя — владельцу; недельная за прошлый понедельник — пропуск (опоздание больше часа)
  const morning = d.tick(at(30, 9, 0, 5));
  assert.deepEqual(
    morning.map((r) => [r.kind, r.slot, r.status, r.channels]),
    [
      ["owner", "2026-11-30 09:00:00", "sent", ["site", "telegram"]],
      ["group", "2026-11-23 09:30:00", "skipped", []],
    ],
  );
  assert.equal(s.owner.length, 1);
  const text = s.owner[0]!.n.text;
  assert.deepEqual(s.owner[0]!.ch, { app: true, browser: false, telegram: true });
  assert.match(text, /^\*\*Утро · demo\*\* — 30 ноября/);
  assert.match(text, /\[BUG-3 · Падает вход\]\(https:\/\/sheberhana\.example\/p\/\d+\/room\/3\)/);
  assert.match(text, /Расход чата за сутки: \$1\.25/);
  assert.match(text, /Дольше всего ждут:/);
  // в ленте «Уведомления»
  const feed = listNotifications(s.db).items;
  assert.equal(feed.length, 1);
  assert.equal(feed[0]!.title, "Сводка чата: утро · demo");
  assert.equal(feed[0]!.kind, "room_digest", "свой вид, не «Готово к приёмке»");
  assert.deepEqual(feed[0]!.channels, ["app", "telegram"]);
  assert.equal(s.owner[0]!.n.kind, "room_digest");
  assert.equal(s.calls.length, 0, "в группу утренняя не уходит");

  // 9:30 понедельника — недельная в группу
  const week = d.tick(at(30, 9, 30, 2));
  assert.deepEqual(week.map((r) => [r.kind, r.status, r.channels]), [["group", "sent", ["group"]]]);
  await s.outbox.idle();
  assert.equal(s.calls.length, 1);
  const call = s.calls[0]!;
  assert.equal(call.method, "sendMessage");
  assert.equal(call.body.chat_id, CHAT);
  assert.equal(call.body.message_thread_id, undefined, "General — без темы форума");
  assert.equal(call.body.parse_mode, "HTML");
  const html = String(call.body.text);
  assert.match(html, /<b>Неделя в чате · demo<\/b>/);
  assert.match(html, /Обращения: открыто 2, закрыто 1/);
  assert.match(html, /Сигнал → закрыто: медиана 6 ч \(на прошлой неделе закрытых не было\)/);
  assert.match(html, /<a href="https:\/\/sheberhana\.example\/p\/\d+\/room\/2">T-2 · Переходим на PostgreSQL\?<\/a> — решили: остаёмся на SQLite до 10k проектов/);
  assert.match(html, /люди: Айгерим \(разборов 1, перепроверок 1\)/);
  assert.ok(!html.includes("$"), `в группе нет долларов: ${html}`);
  assert.ok(!/расход/i.test(html));

  // ссылка на тему форума Telegram — у обращения, связанного с темой
  assert.match(d.preview(s.room.id, "owner", at(30, 12, 0)), /\[в Telegram\]\(https:\/\/t\.me\/c\/777\/42\)/);
  assert.equal(s.owner.length, 1);
  assert.equal(listDigestRuns(s.db, s.room.id).length, 3);
});

test("перезапуск в минуту отправки не дублирует; опоздание больше часа — пропуск с записью в журнал", async (t) => {
  const s = setup(t);
  const first = s.make().tick(at(30, 9, 0, 3));
  assert.equal(first.filter((r) => r.status === "sent").length, 1);
  // сервис перезапустился в ту же минуту — новый объект, та же база
  assert.deepEqual(s.make().tick(at(30, 9, 0, 40)), []);
  assert.deepEqual(s.make().tick(at(30, 9, 5)), []);
  assert.equal(s.owner.length, 1);

  // недельная: сервис лежал с 9:20 до 10:45 понедельника — за прошлое не шлём
  const late = s.make().tick(at(30, 10, 45));
  assert.deepEqual(late.map((r) => [r.kind, r.slot, r.status]), [["group", "2026-11-30 09:30:00", "skipped"]]);
  assert.match(late[0]!.note, /опоздание 75 мин/);
  assert.ok(s.logs.some((l) => /сводки чата: неделя demo за 2026-11-30 09:30: опоздание 75 мин — пропущена/.test(l)), s.logs.join("\n"));
  await s.outbox.idle();
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.make().tick(at(30, 10, 46)), [], "пропуск отмечен — повторно не пишется");

  // утро вторника: сервис встал в 9:59 — опоздание 59 минут, ещё отправляем
  const tue = s.make().tick(at(1 + 30, 9, 59)); // 1 декабря
  assert.deepEqual(tue.map((r) => [r.kind, r.slot, r.status]), [["owner", "2026-12-01 09:00:00", "sent"]]);
  assert.equal(s.owner.length, 2);
});

test("пустая неделя — короткая строка; выключенное расписание не шлёт; тихие часы — утро только на сайт", async (t) => {
  const s = setup(t);
  const d = s.make();
  assert.match(d.preview(s.room.id, "group", at(30, 9, 30)), /^\*\*Неделя в чате · demo\*\* — 23 ноября – 30 ноября\nЗа неделю тем не было\.$/);
  assert.match(d.preview(s.room.id, "owner", at(30, 9, 0)), /За сутки в чате тихо/);

  setDigestSettings(s.db, s.room.id, { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "" }, "2026-11-30 08:00:00");
  setNotificationSettings(s.db, { quiet_hours: { from: "08:00", to: "10:00" } });
  const r = d.tick(at(30, 9, 30));
  assert.deepEqual(r.map((x) => [x.kind, x.status, x.channels]), [["owner", "sent", ["site"]]]);
  assert.equal(s.owner.length, 0, "в тихие часы — не в личку");
  assert.equal(listNotifications(s.db).items.length, 1);
  await s.outbox.idle();
  assert.equal(s.calls.length, 0);
});

test("правило «Сводка чата» без Telegram — утро только на сайт; правило ready_to_accept сводку не касается", (t) => {
  const s = setup(t);
  setDigestSettings(s.db, s.room.id, { owner_cron: "0 9 * * 1,2,3,4,5", group_cron: "" }, "2026-11-30 08:00:00");
  // Telegram у приёмки включён, у сводки выключен — сводка следует своему правилу
  setNotificationSettings(s.db, {
    rules: {
      room_digest: { app: true, browser: false, telegram: false },
      ready_to_accept: { app: true, browser: true, telegram: true },
    },
  });
  const r = s.make().tick(at(30, 9, 0, 1));
  assert.deepEqual(r.map((x) => [x.kind, x.status, x.channels]), [["owner", "sent", ["site"]]]);
  assert.equal(s.owner.length, 0, "правило сводки выключило Telegram");
  const feed = listNotifications(s.db).items;
  assert.deepEqual(feed.map((n) => [n.kind, n.channels]), [["room_digest", ["app"]]]);

  // включили обратно — на следующее утро снова в личку
  setNotificationSettings(s.db, { rules: { room_digest: { app: true, browser: false, telegram: true } } });
  const tue = s.make().tick(at(31, 9, 0, 1));
  assert.deepEqual(tue.map((x) => [x.kind, x.channels]), [["owner", ["site", "telegram"]]]);
  assert.equal(s.owner.length, 1);
  assert.equal(s.owner[0]!.n.kind, "room_digest");
});

test("группа не связана — недельная не уходит, отметка с причиной", (t) => {
  const s = setup(t, { group: false });
  fillWeek(s);
  const r = s.make().tick(at(30, 9, 30, 1));
  const g = r.find((x) => x.kind === "group")!;
  assert.deepEqual([g.status, g.channels, g.note], ["sent", [], "группа Telegram не связана"]);
  assert.equal(listDigestRuns(s.db, s.room.id).find((x) => x.kind === "group")?.note, "группа Telegram не связана");
});
