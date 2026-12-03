import { test } from "node:test";
import assert from "node:assert/strict";
import { AttentionListSchema, CreateProjectSchema, ESCALATE_AFTER, topicCode } from "@sheberhana/shared";
import type { Notification, NotificationChannels, RoomWaitingKind, Topic } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertNotification, listNotifications, setNotificationSettings } from "../src/db/notifications.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, addSystemMessage, createTopic, ensureProjectRoom, getTopic, moveTopic } from "../src/db/rooms.ts";
import { updateTask } from "../src/db/tasks.ts";
import { createChannelRegistry } from "../src/notify/channels.ts";
import { createNotifier } from "../src/notify/notifier.ts";
import { CAP_MARK } from "../src/rooms/agent-limits.ts";
import { formatVerdictProposal } from "../src/rooms/agent-actions.ts";
import { isOwnerKey, listRoomAttention, roomLink, withRoomAttention } from "../src/rooms/attention.ts";
import { caseTask, onTaskMerged, retestCase, takeCase, triageCase } from "../src/rooms/case.ts";
import { reworkDiscussion } from "../src/rooms/discussion-outcome.ts";

// «Ждёт меня» и уведомления по чату команды (SPR-43-SERVER-ROOM_ATTENTION) на базе в памяти:
// каждый подвид room_waiting появляется в своём случае и пропадает после действия.

const T = (min: number) => `2026-12-01 ${String(10 + Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}:00`;
const NOW = new Date(2026, 11, 1, 12, 0, 0);

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T(0));
  const agentId = insertAgent(db, { name: "Аня", role: "worker", engine: "claude", allowed_commands: [] }).id;
  addMember(db, { room_id: room.id, kind: "agent", agent_id: agentId, role: "analyst" });
  addMember(db, { room_id: room.id, kind: "human", name: "Тимур", role: "tester" });
  const analyst = `agent:${agentId}`;
  const signal = (author = "owner", title = "Не сохраняется профиль") =>
    createTopic(db, { room_id: room.id, kind: "case", title, author, brief: "Жму «Сохранить» — ничего", time: T(1) });
  const deps = { db, board };
  const merge = (id: string, sha: string) => {
    updateTask(db, pid, id, { status: "done" });
    board.markMerged(pid, id, sha, "main");
  };
  const list = () => listRoomAttention(db, { now: NOW });
  const subs = () => list().map((i) => `${i.room_waiting}:${i.topic_num}`);
  const only = (sub: RoomWaitingKind) => list().filter((i) => i.room_waiting === sub);
  return { db, bus, board, pid, room, analyst, signal, deps, merge, list, subs, only };
}

test("isOwnerKey и roomLink", () => {
  assert.ok(isOwnerKey("owner") && isOwnerKey("owner@phone") && isOwnerKey("user:1"));
  assert.ok(!isOwnerKey("user:2") && !isOwnerKey("agent:1") && !isOwnerKey("Тимур"));
  assert.equal(roomLink(3, 7), "/p/3/room/7");
  assert.equal(roomLink(3, null), "/p/3/chat");
});

test("draft_task → «В работу» пропадает; retest обращения владельца → ✓ пропадает", (t) => {
  const s = setup(t);
  const sig = s.signal();
  takeCase(s.db, sig.id, s.analyst, T(2));
  const { task } = triageCase(s.deps, sig.id, s.analyst, { result: "task", title: "Починить сохранение", body: "Кнопка", scope: ["app/web/src/x.ts"], area: "web" }, T(3));
  const drafts = s.only("draft_task");
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.kind, "room_waiting");
  assert.equal(d.task_id, task!.id);
  assert.equal(d.topic_num, sig.num);
  assert.equal(d.room_link, `/p/${s.pid}/room/${sig.num}`);
  assert.match(d.text, /ждёт «В работу»/);
  AttentionListSchema.parse({ items: s.list() });

  // «В работу»: черновик → new
  updateTask(s.db, s.pid, task!.id, { status: "new" });
  assert.deepEqual(s.only("draft_task"), []);

  s.merge(task!.id, "abcdef1234567890");
  onTaskMerged(s.db, s.pid, task!.id, T(10));
  assert.equal(getTopic(s.db, sig.id)!.status, "retest");
  const r = s.only("retest");
  assert.equal(r.length, 1);
  assert.match(r[0]!.text, new RegExp(`${topicCode(sig)}: исправление влито`));

  retestCase(s.deps, sig.id, "owner", { ok: true }, T(11));
  assert.deepEqual(s.subs(), []);
});

test("retest не ждёт владельца, если обращение открыл не он", (t) => {
  const s = setup(t);
  const sig = s.signal("Тимур");
  takeCase(s.db, sig.id, s.analyst, T(2));
  const { task } = triageCase(s.deps, sig.id, s.analyst, { result: "task", title: "Починить", body: "x" }, T(3));
  updateTask(s.db, s.pid, task!.id, { status: "new" });
  s.merge(task!.id, "abcdef1234567890");
  onTaskMerged(s.db, s.pid, task!.id, T(10));
  assert.equal(getTopic(s.db, sig.id)!.status, "retest");
  assert.deepEqual(s.only("retest"), []);
});

test("escalated: после ESCALATE_AFTER ✗ — пункт; лид создал задачу (→ fixing) — пропадает", (t) => {
  const s = setup(t);
  const sig = s.signal();
  takeCase(s.db, sig.id, s.analyst, T(2));
  let { task } = triageCase(s.deps, sig.id, s.analyst, { result: "task", title: "Починить", body: "x" }, T(3));
  for (let i = 1; i <= ESCALATE_AFTER; i++) {
    updateTask(s.db, s.pid, task!.id, { status: "new" });
    s.merge(task!.id, `abcdef12345${i}7890`);
    onTaskMerged(s.db, s.pid, task!.id, T(10 + i * 5));
    const r = retestCase(s.deps, sig.id, "owner", { ok: false, what: "всё так же" }, T(11 + i * 5));
    if (r.task) task = r.task;
  }
  assert.equal(getTopic(s.db, sig.id)!.status, "escalated");
  const e = s.only("escalated");
  assert.equal(e.length, 1);
  assert.match(e[0]!.text, /эскалировано/);

  caseTask(s.deps, sig.id, "owner", { title: "Поделить работу" }, T(60));
  assert.equal(getTopic(s.db, sig.id)!.status, "fixing");
  assert.deepEqual(s.only("escalated"), []);
  // новый черновик ждёт «В работу»
  assert.equal(s.only("draft_task").length, 1);
});

test("agent_proposal: предложение агента → пункт; «Нет» владельца — пропадает; новое и «Согласен» (duplicate) — пропадает", (t) => {
  const s = setup(t);
  const first = s.signal("owner", "Падает вход");
  const sig = s.signal("Тимур", "Падает вход опять");
  takeCase(s.db, sig.id, s.analyst, T(2));
  const propose = (min: number) =>
    addMessage(s.db, s.analyst, {
      room_id: s.room.id,
      topic_id: sig.id,
      author_role: "analyst",
      kind: "action",
      text: formatVerdictProposal({ verdict: "duplicate", of: first.num, reason: "то же самое" }, first),
      time: T(min),
    });
  propose(3);
  const p = s.only("agent_proposal");
  assert.equal(p.length, 1);
  assert.equal(p[0]!.who, s.analyst);
  assert.match(p[0]!.text, /как дубликат/);

  addMessage(s.db, "owner", { room_id: s.room.id, topic_id: sig.id, text: "Нет, это другое", time: T(4) });
  assert.deepEqual(s.only("agent_proposal"), []);

  propose(5);
  // ответ агента после предложения его не снимает
  addMessage(s.db, s.analyst, { room_id: s.room.id, topic_id: sig.id, author_role: "analyst", text: "жду решения", time: T(6) });
  assert.equal(s.only("agent_proposal").length, 1);
  triageCase(s.deps, sig.id, "owner", { result: "duplicate", of: first.id }, T(7));
  assert.equal(getTopic(s.db, sig.id)!.status, "closed");
  assert.deepEqual(s.only("agent_proposal"), []);
});

test("conclusion: вывод обсуждения → пункт; «Доработать» — пропадает", (t) => {
  const s = setup(t);
  const d = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Как делить роли", author: "owner", brief: "", time: T(1) });
  for (const to of ["ideas", "converge", "conclusion"] as const) moveTopic(s.db, d.id, to, "owner", T(2));
  const c = s.only("conclusion");
  assert.equal(c.length, 1);
  assert.equal(c[0]!.room_link, `/p/${s.pid}/room/${d.num}`);
  reworkDiscussion(s.db, d.id, { comment: "мало вариантов", actor: "owner", time: T(3) });
  assert.deepEqual(s.only("conclusion"), []);
});

test("spend_cap: сообщение о потолке сегодня и потолок достигнут → пункт; потолок поднят — пропадает", (t) => {
  const s = setup(t);
  const sig = s.signal();
  s.db.prepare("UPDATE rooms SET spend_cap_topic = 0 WHERE id = ?").run(s.room.id);
  addSystemMessage(s.db, { room_id: s.room.id, topic_id: sig.id, text: `${CAP_MARK} темы: $0.00 из $0.00 — агенты молчат`, time: T(5) });
  // вчерашнее сообщение о потолке в общем чате не считается
  addSystemMessage(s.db, { room_id: s.room.id, topic_id: null, text: `${CAP_MARK} дня`, time: "2026-11-30 23:00:00" });
  const c = s.only("spend_cap");
  assert.equal(c.length, 1);
  assert.equal(c[0]!.topic_num, sig.num);
  assert.match(c[0]!.text, /потолок темы/);

  s.db.prepare("UPDATE rooms SET spend_cap_topic = 5 WHERE id = ?").run(s.room.id);
  assert.deepEqual(s.only("spend_cap"), []);

  // общий чат: дневной потолок 0
  s.db.prepare("UPDATE rooms SET spend_cap_day = 0 WHERE id = ?").run(s.room.id);
  addSystemMessage(s.db, { room_id: s.room.id, topic_id: null, text: `${CAP_MARK} дня`, time: T(6) });
  const g = s.only("spend_cap").find((i) => i.topic_num === null);
  assert.ok(g);
  assert.equal(g.room_link, `/p/${s.pid}/chat`);
});

test("архивный проект и фильтр по проекту: пунктов нет", (t) => {
  const s = setup(t);
  const d = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Тема", author: "owner", brief: "", time: T(1) });
  for (const to of ["ideas", "converge", "conclusion"] as const) moveTopic(s.db, d.id, to, "owner", T(2));
  assert.equal(listRoomAttention(s.db, { project: s.pid, now: NOW }).length, 1);
  assert.equal(listRoomAttention(s.db, { project: s.pid + 100, now: NOW }).length, 0);
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  assert.deepEqual(s.list(), []);
});

test("withRoomAttention: пункты чата встают по важности вида, порядок остальных сохраняется", () => {
  const item = (kind: "question" | "idea_waiting" | "room_waiting" | "bounced", time: string) => ({
    kind,
    project_id: 1,
    project_name: "p",
    task_id: null,
    title: null,
    text: kind,
    time,
    who: null,
  });
  const base = { items: [item("question", "2026-12-01 10:00:00"), item("idea_waiting", "2026-12-01 09:00:00"), item("bounced", "2026-12-01 11:00:00")] };
  const out = withRoomAttention(base, [item("room_waiting", "2026-12-01 12:00:00")]);
  assert.deepEqual(out.items.map((i) => i.kind), ["question", "idea_waiting", "room_waiting", "bounced"]);
  assert.equal(withRoomAttention(base, []), base);
});

// ── уведомления

function withNotifier(s: ReturnType<typeof setup>, telegram = true) {
  const channels = createChannelRegistry();
  const received: { notification: Notification; channels: NotificationChannels }[] = [];
  channels.register({ name: "test-sink", send: (notification, ch) => void received.push({ notification, channels: ch }) });
  setNotificationSettings(s.db, {
    rules: {
      ready_to_accept: { app: true, browser: false, telegram },
      failed: { app: true, browser: false, telegram },
    },
  });
  const notifier = createNotifier({ db: s.db, bus: s.bus, channels, now: () => NOW });
  const topicEvent = (topic: Topic) => s.bus.emit({ type: "room.topic", project_id: s.pid, room_id: s.room.id, topic: { ...topic, code: topicCode(topic) } });
  return { received, notifier, topicEvent };
}

test("уведомление: вывод обсуждения → владельцу (ready_to_accept, ссылка на тему, Telegram по правилу), без повтора", (t) => {
  const s = setup(t);
  const n = withNotifier(s);
  t.after(() => n.notifier.dispose());
  const d = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Как делить роли", author: "owner", brief: "", time: T(1) });
  n.topicEvent(d);
  n.topicEvent(moveTopic(s.db, d.id, "ideas", "owner", T(2)));
  n.topicEvent(moveTopic(s.db, d.id, "converge", "owner", T(3)));
  assert.equal(n.received.length, 0);
  const c = moveTopic(s.db, d.id, "conclusion", "owner", T(4));
  n.topicEvent(c);
  n.topicEvent(c); // новое сообщение в теме — тот же статус
  assert.equal(n.received.length, 1);
  const got = n.received[0]!;
  assert.equal(got.notification.kind, "ready_to_accept");
  assert.equal(got.notification.url, `/p/${s.pid}/room/${d.num}`);
  assert.match(got.notification.title, new RegExp(`вывод ${topicCode(d)}`));
  assert.equal(got.channels.telegram, true);
  assert.equal(listNotifications(s.db).items.length, 1);
});

test("уведомление: эскалация обращения → владельцу (failed); тихие часы — только лента; после перезапуска не повторяется", (t) => {
  const s = setup(t);
  const n = withNotifier(s);
  t.after(() => n.notifier.dispose());
  const sig = s.signal();
  takeCase(s.db, sig.id, s.analyst, T(2));
  let { task } = triageCase(s.deps, sig.id, s.analyst, { result: "task", title: "Починить", body: "x" }, T(3));
  for (let i = 1; i <= ESCALATE_AFTER; i++) {
    updateTask(s.db, s.pid, task!.id, { status: "new" });
    s.merge(task!.id, `abcdef12345${i}7890`);
    n.topicEvent(onTaskMerged(s.db, s.pid, task!.id, T(10 + i * 5))!);
    const r = retestCase(s.deps, sig.id, "owner", { ok: false, what: "всё так же" }, T(11 + i * 5));
    n.topicEvent(r.topic);
    if (r.task) task = r.task;
  }
  const failed = n.received.filter((x) => x.notification.kind === "failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.notification.url, `/p/${s.pid}/room/${sig.num}`);
  assert.match(failed[0]!.notification.title, /эскалировано/);

  // тихие часы: внешние каналы молчат, запись в ленте есть
  const s2 = setup(t);
  const quiet = withNotifier(s2);
  t.after(() => quiet.notifier.dispose());
  setNotificationSettings(s2.db, {
    rules: { ready_to_accept: { app: true, browser: false, telegram: true } },
    quiet_hours: { from: "00:00", to: "23:59" },
  });
  const d = createTopic(s2.db, { room_id: s2.room.id, kind: "discussion", title: "Тема", author: "owner", brief: "", time: T(1) });
  for (const to of ["ideas", "converge"] as const) quiet.topicEvent(moveTopic(s2.db, d.id, to, "owner", T(2)));
  quiet.topicEvent(moveTopic(s2.db, d.id, "conclusion", "owner", T(3)));
  assert.equal(quiet.received.length, 1);
  assert.equal(quiet.received[0]!.channels.telegram, false);
  assert.deepEqual(listNotifications(s2.db).items[0]!.channels, ["app"]);

  // после перезапуска (подписчик тему не видел) уже записанное уведомление не повторяется
  const again = withNotifier(s2);
  t.after(() => again.notifier.dispose());
  again.topicEvent(getTopic(s2.db, d.id)!);
  assert.equal(listNotifications(s2.db).items.length, 1);
});

test("уведомление: запись rooms/discussion.ts без notifyOwner (та же ссылка, с момента перехода) не дублируется", (t) => {
  const s = setup(t);
  const n = withNotifier(s);
  t.after(() => n.notifier.dispose());
  const d = createTopic(s.db, { room_id: s.room.id, kind: "discussion", title: "Тема", author: "owner", brief: "", time: T(1) });
  for (const to of ["ideas", "converge"] as const) n.topicEvent(moveTopic(s.db, d.id, to, "owner", T(2)));
  const c = moveTopic(s.db, d.id, "conclusion", "owner", T(3));
  insertNotification(s.db, { kind: "ready_to_accept", project_id: s.pid, title: "вывод", text: "вывод", url: `/p/${s.pid}/room/${d.num}`, time: T(3), channels: ["app"] });
  n.topicEvent(c);
  assert.equal(n.received.length, 0);
  assert.equal(listNotifications(s.db).items.length, 1);
});
