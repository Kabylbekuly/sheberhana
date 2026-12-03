import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  CreateProjectSchema,
  ProposalViewSchema,
  RoomMessagePageSchema,
  RoomMessageViewSchema,
  RoomOverviewSchema,
  RoomTopicSchema,
  ServerEventSchema,
  TopicDetailSchema,
  TopicLinkViewSchema,
} from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent, setAgentArchived } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";

// Чат команды через API (SPR-43-SERVER-ROOM_API): маршруты /api/projects/:pid/room… на базе в памяти.

const TOKEN = "t";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-25 10:00").id;
  const pid = mk("demo");
  const otherPid = mk("other");
  const req = async (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const base = `/api/projects/${pid}/room`;
  const topic = async (kind: string, title: string, extra: Record<string, unknown> = {}) => {
    const r = await req("POST", `${base}/topics`, { kind, title, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return TopicDetailSchema.parse(r.body).topic;
  };
  const say = async (text: string, extra: Record<string, unknown> = {}) => {
    const r = await req("POST", `${base}/messages`, { text, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return RoomMessageViewSchema.parse(r.body);
  };
  const agent = (name: string) => insertAgent(db, { name, role: "worker", engine: "claude", allowed_commands: [] });
  return { db, app, events, pid, otherPid, req, base, topic, say, agent };
}

const errOf = (body: unknown) => ApiErrorSchema.parse(body);

test("комната: создаётся при первом GET, одна на проект; нет проекта — 404", async () => {
  const s = setup();
  const a = RoomOverviewSchema.parse((await s.req("GET", s.base)).body);
  assert.equal(a.room.project_id, s.pid);
  assert.equal(a.room.title, "demo");
  assert.deepEqual(a.members, []);
  assert.deepEqual(a.counts, []);
  const b = RoomOverviewSchema.parse((await s.req("GET", s.base)).body);
  assert.equal(b.room.id, a.room.id);
  const other = RoomOverviewSchema.parse((await s.req("GET", `/api/projects/${s.otherPid}/room`)).body);
  assert.notEqual(other.room.id, a.room.id);
  assert.equal((await s.req("GET", "/api/projects/999/room")).status, 404);
  assert.equal((await s.req("GET", "/api/projects/abc/room")).status, 404);
  // все маршруты чата на чужой (несуществующий) проект — 404
  for (const [m, url, body] of [
    ["GET", "/api/projects/999/room/topics", undefined],
    ["GET", "/api/projects/999/room/topics/1", undefined],
    ["POST", "/api/projects/999/room/topics", { kind: "case", title: "x" }],
    ["GET", "/api/projects/999/room/messages", undefined],
    ["POST", "/api/projects/999/room/messages", { text: "x" }],
    ["PUT", "/api/projects/999/room/members", { members: [] }],
    ["POST", "/api/projects/999/room/topics/1/move", { to: "triage" }],
    ["POST", "/api/projects/999/room/topics/1/proposals", { title: "x" }],
    ["POST", "/api/projects/999/room/proposals/1/vote", { value: 1 }],
    ["POST", "/api/projects/999/room/topics/1/link", { to: 2, kind: "spawned" }],
  ] as const) {
    assert.equal((await s.req(m, url, body)).status, 404, `${m} ${url}`);
  }
  await s.app.close();
});

test("участники: PUT задаёт агентов, роли и дежурства целиком; люди не трогаются; плохой агент — 400", async () => {
  const s = setup();
  const an = s.agent("analyst-sonnet");
  const tl = s.agent("techlead-opus");
  let r = await s.req("PUT", `${s.base}/members`, {
    members: [
      { agent_id: an.id, role: "analyst", on_duty: true },
      { agent_id: tl.id, role: "techlead" },
      { agent_id: tl.id, role: "moderator", on_duty: true },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let o = RoomOverviewSchema.parse(r.body);
  assert.deepEqual(
    o.members.map((m) => [m.agent_name, m.role, m.on_duty]),
    [
      ["analyst-sonnet", "analyst", true],
      ["techlead-opus", "techlead", false],
      ["techlead-opus", "moderator", true],
    ],
  );
  // человек, добавленный слоем базы, остаётся
  s.db.prepare("INSERT INTO room_members (room_id, kind, name, role) VALUES (?, 'human', 'Аня', 'tester')").run(o.room.id);
  r = await s.req("PUT", `${s.base}/members`, { members: [{ agent_id: an.id, role: "analyst", on_duty: false }] });
  o = RoomOverviewSchema.parse(r.body);
  assert.deepEqual(
    o.members.map((m) => [m.kind, m.agent_name ?? m.name, m.role, m.on_duty]),
    [
      ["agent", "analyst-sonnet", "analyst", false],
      ["human", "Аня", "tester", false],
    ],
  );
  // ошибки — 400, состав не меняется
  const bad = [
    { members: [{ agent_id: 999, role: "analyst" }] },
    { members: [{ agent_id: an.id, role: "owner" }] },
    { members: [{ agent_id: an.id, role: "boss" }] },
    { members: [{ agent_id: an.id, role: "dev" }, { agent_id: an.id, role: "dev" }] },
    { members: "all" },
  ];
  for (const b of bad) assert.equal((await s.req("PUT", `${s.base}/members`, b)).status, 400, JSON.stringify(b));
  setAgentArchived(s.db, tl.id, "2026-12-01 10:00:00");
  assert.equal((await s.req("PUT", `${s.base}/members`, { members: [{ agent_id: tl.id, role: "dev" }] })).status, 400);
  // отказ в середине списка откатывает всё
  assert.equal(
    (await s.req("PUT", `${s.base}/members`, { members: [{ agent_id: an.id, role: "dev" }, { agent_id: tl.id, role: "dev" }] })).status,
    400,
  );
  o = RoomOverviewSchema.parse((await s.req("GET", s.base)).body);
  assert.deepEqual(
    o.members.map((m) => m.role),
    ["analyst", "tester"],
  );
  await s.app.close();
});

test("темы: создание, сквозные номера и коды, список с фильтрами kind/status/mine, счётчики, деталь", async () => {
  const s = setup();
  const bug = await s.topic("case", "  Не работает вход  ", { brief: "ошибка 500", severity: "high", env: "прод" });
  assert.equal(bug.num, 1);
  assert.equal(bug.code, "BUG-1");
  assert.equal(bug.title, "Не работает вход");
  assert.equal(bug.status, "signal");
  assert.equal(bug.author, "owner");
  assert.equal(bug.severity, "high");
  const disc = await s.topic("discussion", "Онбординг");
  assert.equal(disc.code, "T-2");
  await s.topic("question", "Какую базу брать?");
  // чужой проект — свой счёт
  const other = await s.req("POST", `/api/projects/${s.otherPid}/room/topics`, { kind: "case", title: "Другой" });
  assert.equal(TopicDetailSchema.parse(other.body).topic.num, 1);

  const list = async (q: string) => RoomTopicSchema.array().parse((await s.req("GET", `${s.base}/topics${q}`)).body);
  assert.deepEqual(
    (await list("")).map((t) => t.code),
    ["T-3", "T-2", "BUG-1"],
  );
  assert.deepEqual(
    (await list("?kind=case")).map((t) => t.code),
    ["BUG-1"],
  );
  assert.deepEqual(
    (await list("?status=open")).map((t) => t.code),
    ["T-3", "T-2"],
  );
  assert.deepEqual(
    (await list("?status=signal,open&kind=discussion")).map((t) => t.code),
    ["T-2"],
  );
  // «мои»: тема, которую открыл не владелец и не ведёт он, не попадает
  const room = RoomOverviewSchema.parse((await s.req("GET", s.base)).body).room;
  const ag = s.agent("analyst");
  s.db.prepare("INSERT INTO room_members (room_id, kind, agent_id, role) VALUES (?, 'agent', ?, 'analyst')").run(room.id, ag.id);
  s.db
    .prepare("INSERT INTO topics (room_id, num, kind, title, status, author, created, updated) VALUES (?, 4, 'question', 'от агента', 'open', ?, ?, ?)")
    .run(room.id, `agent:${ag.id}`, "2026-12-01 10:00:00", "2026-12-01 10:00:00");
  assert.equal((await list("")).length, 4);
  assert.deepEqual(
    (await list("?mine=1")).map((t) => t.code),
    ["T-3", "T-2", "BUG-1"],
  );
  assert.equal((await s.req("GET", `${s.base}/topics?kind=bug`)).status, 400);
  assert.equal((await s.req("GET", `${s.base}/topics?status=nope`)).status, 400);

  const o = RoomOverviewSchema.parse((await s.req("GET", s.base)).body);
  assert.deepEqual(o.counts, [
    { kind: "case", status: "signal", count: 1 },
    { kind: "discussion", status: "open", count: 1 },
    { kind: "question", status: "open", count: 2 },
  ]);

  const d = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/1`)).body);
  assert.equal(d.topic.brief, "ошибка 500");
  assert.deepEqual(d.proposals, []);
  assert.deepEqual(d.tasks, []);
  assert.deepEqual(d.links, []);
  assert.equal((await s.req("GET", `${s.base}/topics/99`)).status, 404);
  assert.equal((await s.req("GET", `${s.base}/topics/abc`)).status, 404);
  await s.app.close();
});

test("темы: неверное тело — 400; событие room.topic при создании", async () => {
  const s = setup();
  for (const b of [
    {},
    { kind: "case" },
    { kind: "case", title: "   " },
    { kind: "bug", title: "x" },
    { kind: "case", title: "x".repeat(301) },
    { kind: "case", title: "x", from_message: 0 },
  ]) {
    assert.equal((await s.req("POST", `${s.base}/topics`, b)).status, 400, JSON.stringify(b));
  }
  s.events.length = 0;
  const t = await s.topic("case", "Баг");
  assert.deepEqual(
    s.events.map((e) => e.type),
    ["room.topic"],
  );
  const ev = s.events[0]!;
  assert.ok(ev.type === "room.topic");
  assert.equal(ev.project_id, s.pid);
  assert.equal(ev.topic.code, "BUG-1");
  assert.equal(ev.topic.id, t.id);
  await s.app.close();
});

test("тема из сообщения общего чата: копия первым сообщением темы со ссылкой; чужое или тематическое — 400", async () => {
  const s = setup();
  const m = await s.say("Не работает авторизация @тестировщик", { attachments: [{ name: "shot.png", url: "/files/shot.png" }] });
  s.events.length = 0;
  const r = await s.req("POST", `${s.base}/topics`, { kind: "case", title: "Авторизация", from_message: m.id });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const t = TopicDetailSchema.parse(r.body).topic;
  assert.deepEqual(
    s.events.map((e) => e.type),
    ["room.topic", "room.message"],
  );
  const page = RoomMessagePageSchema.parse((await s.req("GET", `${s.base}/messages?topic=${t.num}`)).body);
  assert.equal(page.messages.length, 1);
  const copy = page.messages[0]!;
  assert.equal(copy.text, m.text);
  assert.equal(copy.reply_to, m.id);
  assert.equal(copy.topic_id, t.id);
  assert.deepEqual(copy.attachments, m.attachments);
  assert.deepEqual(copy.mentions, ["tester"]);
  const ev = s.events[1]!;
  assert.ok(ev.type === "room.message");
  assert.equal(ev.topic_num, t.num);
  // общий чат не изменился
  const general = RoomMessagePageSchema.parse((await s.req("GET", `${s.base}/messages`)).body);
  assert.deepEqual(
    general.messages.map((x) => x.id),
    [m.id],
  );
  // сообщение темы, чужого проекта или несуществующее — 400 и без новой темы
  const otherMsg = await s.req("POST", `/api/projects/${s.otherPid}/room/messages`, { text: "чужое" });
  const otherId = RoomMessageViewSchema.parse(otherMsg.body).id;
  for (const id of [copy.id, otherId, 999]) {
    assert.equal((await s.req("POST", `${s.base}/topics`, { kind: "case", title: "x", from_message: id })).status, 400, String(id));
  }
  assert.equal(RoomTopicSchema.array().parse((await s.req("GET", `${s.base}/topics`)).body).length, 1);
  await s.app.close();
});

test("сообщения: общий чат и тема, упоминания ролей, ответ, событие room.message, ошибки", async () => {
  const s = setup();
  const t = await s.topic("discussion", "Онбординг");
  s.events.length = 0;
  const a = await s.say("@аналитик и @Analyst, гляньте; @ТЕХЛИД тоже. @кто-то, mail@lead.ru, @ведущий");
  assert.deepEqual(a.mentions, ["analyst", "techlead", "moderator"]);
  assert.equal(a.author, "owner");
  assert.equal(a.author_role, "owner");
  assert.equal(a.topic_id, null);
  const plain = await s.say("@неизвестный просто текст");
  assert.deepEqual(plain.mentions, []);
  assert.equal(plain.text, "@неизвестный просто текст");
  const b = await s.say("в теме", { topic: t.num, reply_to: a.id });
  assert.equal(b.topic_id, t.id);
  assert.equal(b.reply_to, a.id);

  assert.deepEqual(
    s.events.map((e) => e.type),
    ["room.message", "room.message", "room.message"],
  );
  const ev = s.events[2]!;
  assert.ok(ev.type === "room.message");
  assert.equal(ev.project_id, s.pid);
  assert.equal(ev.topic_num, t.num);
  assert.equal(ev.message.id, b.id);
  const ev0 = s.events[0]!;
  assert.ok(ev0.type === "room.message");
  assert.equal(ev0.topic_num, null);
  assert.deepEqual(ev0.message.mentions, ["analyst", "techlead", "moderator"]);

  // упоминания отдаются и при чтении ленты
  const page = RoomMessagePageSchema.parse((await s.req("GET", `${s.base}/messages?topic=general`)).body);
  assert.deepEqual(
    page.messages.map((m) => m.mentions),
    [["analyst", "techlead", "moderator"], []],
  );

  const otherMsg = RoomMessageViewSchema.parse((await s.req("POST", `/api/projects/${s.otherPid}/room/messages`, { text: "x" })).body);
  for (const [body, code] of [
    [{ text: "" }, 400],
    [{ text: "   " }, 400],
    [{ text: "x".repeat(8001) }, 400],
    [{ text: "x", reply_to: otherMsg.id }, 400],
    [{ text: "x", reply_to: 999 }, 400],
    [{ text: "x", attachments: [{ name: "a", url: "javascript:alert(1)" }] }, 400],
    [{ text: "x", topic: 99 }, 404],
    [{ text: "x", author: "system", kind: "system" }, 201],
  ] as const) {
    const r = await s.req("POST", `${s.base}/messages`, body);
    assert.equal(r.status, code, JSON.stringify(body));
    // автор и вид из тела игнорируются
    if (code === 201) {
      const m = RoomMessageViewSchema.parse(r.body);
      assert.equal(m.author, "owner");
      assert.equal(m.kind, "message");
    }
  }
  await s.app.close();
});

test("лента листается курсором before без пропусков и повторов", async () => {
  const s = setup();
  const t = await s.topic("case", "Баг");
  const ids: number[] = [];
  for (let i = 1; i <= 23; i++) {
    ids.push((await s.say(`общий ${i}`)).id);
    // сообщения темы вперемешку не попадают в общий чат
    if (i % 5 === 0) await s.say(`в теме ${i}`, { topic: t.num });
  }
  const seen: number[] = [];
  let before: number | null = null;
  let pages = 0;
  do {
    const q: string = `?limit=5${before !== null ? `&before=${before}` : ""}`;
    const page = RoomMessagePageSchema.parse((await s.req("GET", `${s.base}/messages${q}`)).body);
    assert.ok(page.messages.length <= 5);
    // внутри страницы — от старых к новым
    assert.deepEqual(
      page.messages.map((m) => m.id),
      [...page.messages.map((m) => m.id)].sort((x, y) => x - y),
    );
    seen.unshift(...page.messages.map((m) => m.id));
    before = page.next_before;
    pages++;
  } while (before !== null && pages < 20);
  assert.deepEqual(seen, ids);
  assert.equal(pages, 5);
  // ровно limit сообщений — следующей страницы нет
  const exact = RoomMessagePageSchema.parse((await s.req("GET", `${s.base}/messages?topic=${t.num}&limit=4`)).body);
  assert.equal(exact.messages.length, 4);
  assert.equal(exact.next_before, null);
  const more = RoomMessagePageSchema.parse((await s.req("GET", `${s.base}/messages?topic=${t.num}&limit=3`)).body);
  assert.equal(more.messages.length, 3);
  assert.equal(more.next_before, more.messages[0]!.id);
  for (const q of ["?limit=0", "?limit=201", "?limit=x", "?before=-1", "?before=0"]) {
    assert.equal((await s.req("GET", `${s.base}/messages${q}`)).status, 400, q);
  }
  assert.equal((await s.req("GET", `${s.base}/messages?topic=9`)).status, 404);
  await s.app.close();
});

test("переход статуса: разрешённый пишет системное сообщение и события; запрещённый — 409 с понятным текстом", async () => {
  const s = setup();
  const t = await s.topic("case", "Баг");
  s.events.length = 0;
  let r = await s.req("POST", `${s.base}/topics/${t.num}/move`, { to: "triage", reason: "разбираю" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(RoomTopicSchema.parse(r.body).status, "triage");
  assert.deepEqual(
    s.events.map((e) => e.type),
    ["room.topic", "room.message"],
  );
  const ev = s.events[0]!;
  assert.ok(ev.type === "room.topic");
  assert.equal(ev.topic.status, "triage");
  const msg = s.events[1]!;
  assert.ok(msg.type === "room.message");
  assert.equal(msg.message.kind, "system");
  assert.equal(msg.message.text, "статус: signal → triage (разбираю)");
  assert.equal(msg.topic_num, t.num);

  s.events.length = 0;
  r = await s.req("POST", `${s.base}/topics/${t.num}/move`, { to: "closed" });
  assert.equal(r.status, 200);
  r = await s.req("POST", `${s.base}/topics/${t.num}/move`, { to: "triage" });
  assert.equal(r.status, 409);
  assert.match(errOf(r.body).message, /BUG-1: из «closed» в «triage» перейти нельзя — тема закрыта/);

  const d = await s.topic("discussion", "Онбординг");
  r = await s.req("POST", `${s.base}/topics/${d.num}/move`, { to: "accepted" });
  assert.equal(r.status, 409);
  assert.match(errOf(r.body).message, /T-2: из «open» в «accepted» перейти нельзя — можно: ideas, dropped/);
  // статус чужого вида — тоже 409; не статус — 400; статус не изменился
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/move`, { to: "fixing" })).status, 409);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/move`, { to: "nope" })).status, 400);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/move`, { to: "ideas", reason: "x".repeat(1001) })).status, 400);
  assert.equal(TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${d.num}`)).body).topic.status, "open");
  // запрещённые переходы событий не дают (только closed выше)
  assert.deepEqual(
    s.events.filter((e) => e.type === "room.topic").map((e) => (e.type === "room.topic" ? e.topic.status : "")),
    ["closed", "open"],
  );
  assert.equal((await s.req("POST", `${s.base}/topics/99/move`, { to: "triage" })).status, 404);
  await s.app.close();
});

test("предложения и голоса владельца: счёт, повтор заменяет, −1 без причины — 400, ограничения статусов", async () => {
  const s = setup();
  const d = await s.topic("discussion", "Онбординг");
  s.events.length = 0;
  let r = await s.req("POST", `${s.base}/topics/${d.num}/proposals`, { title: "Тур по продукту", pros: "наглядно" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const p = ProposalViewSchema.parse(r.body);
  assert.equal(p.num, 1);
  assert.equal(p.author, "owner");
  assert.equal(p.pros, "наглядно");
  assert.deepEqual(p.score, { for: 0, against: 0 });
  assert.deepEqual(
    s.events.map((e) => e.type),
    ["room.topic"],
  );

  r = await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(ProposalViewSchema.parse(r.body).score, { for: 1, against: 0 });
  assert.equal((await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: -1 })).status, 400);
  assert.equal((await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: -1, reason: "   " })).status, 400);
  assert.equal((await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: 2 })).status, 400);
  r = await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: -1, reason: "долго" });
  const v = ProposalViewSchema.parse(r.body);
  assert.deepEqual(v.score, { for: 0, against: 1 });
  assert.deepEqual(
    v.votes.map((x) => [x.voter, x.value, x.reason, x.voter_kind]),
    [["owner", -1, "долго", "human"]],
  );
  const det = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${d.num}`)).body);
  assert.deepEqual(
    det.proposals.map((x) => [x.num, x.title, x.score.against]),
    [[1, "Тур по продукту", 1]],
  );
  assert.equal(s.events.filter((e) => e.type === "room.topic").length, 3);

  // чужой проект и несуществующее предложение — 404
  assert.equal((await s.req("POST", `/api/projects/${s.otherPid}/room/proposals/${p.id}/vote`, { value: 1 })).status, 404);
  assert.equal((await s.req("POST", `${s.base}/proposals/999/vote`, { value: 1 })).status, 404);
  // предложение не в обсуждении — 409; пустое название — 400
  const bug = await s.topic("case", "Баг");
  assert.equal((await s.req("POST", `${s.base}/topics/${bug.num}/proposals`, { title: "x" })).status, 409);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/proposals`, { title: " " })).status, 400);
  // закрытое предложение и снятое обсуждение — 409
  s.db.prepare("UPDATE proposals SET status = 'chosen' WHERE id = ?").run(p.id);
  assert.equal((await s.req("POST", `${s.base}/proposals/${p.id}/vote`, { value: 1 })).status, 409);
  const p2 = ProposalViewSchema.parse((await s.req("POST", `${s.base}/topics/${d.num}/proposals`, { title: "Видео" })).body);
  assert.equal(p2.num, 2);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/move`, { to: "dropped" })).status, 200);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/proposals`, { title: "Ещё" })).status, 409);
  assert.equal((await s.req("POST", `${s.base}/proposals/${p2.id}/vote`, { value: 1 })).status, 409);
  await s.app.close();
});

test("связи тем: в обе стороны, повтор не дублирует, ошибки", async () => {
  const s = setup();
  const d = await s.topic("discussion", "Онбординг");
  const b = await s.topic("case", "Баг онбординга");
  s.events.length = 0;
  let r = await s.req("POST", `${s.base}/topics/${d.num}/link`, { to: b.num, kind: "spawned" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(TopicLinkViewSchema.array().parse(r.body), [
    { kind: "spawned", direction: "out", topic: { id: b.id, num: 2, code: "BUG-2", kind: "case", title: "Баг онбординга", status: "signal" } },
  ]);
  assert.deepEqual(
    s.events.map((e) => (e.type === "room.topic" ? e.topic.code : e.type)),
    ["T-1", "BUG-2"],
  );
  r = await s.req("POST", `${s.base}/topics/${d.num}/link`, { to: b.num, kind: "spawned" });
  assert.equal(TopicLinkViewSchema.array().parse(r.body).length, 1);
  const det = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${b.num}`)).body);
  assert.deepEqual(
    det.links.map((l) => [l.kind, l.direction, l.topic.code]),
    [["spawned", "in", "T-1"]],
  );
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/link`, { to: d.num, kind: "spawned" })).status, 400);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/link`, { to: 99, kind: "spawned" })).status, 404);
  assert.equal((await s.req("POST", `${s.base}/topics/${d.num}/link`, { to: b.num, kind: "child" })).status, 400);
  // тема другого проекта с тем же номером не связывается: номер ищется в своей комнате
  await s.req("POST", `/api/projects/${s.otherPid}/room/topics`, { kind: "case", title: "чужой" });
  assert.equal((await s.req("POST", `/api/projects/${s.otherPid}/room/topics/1/link`, { to: 2, kind: "duplicate" })).status, 404);
  await s.app.close();
});

test("деталь темы: связанные задачи только своего проекта", async () => {
  const s = setup();
  const t = await s.topic("case", "Баг");
  const ins = s.db.prepare(
    "INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated, topic_id) VALUES (?, ?, ?, 43, 'SERVER', 'P1', 'new', 'b', '2026-12-01 10:00', '2026-12-01 10:00', ?)",
  );
  ins.run(s.pid, "SPR-43-SERVER-FIX", "Починить вход", t.id);
  ins.run(s.otherPid, "SPR-43-SERVER-ALIEN", "Чужая", t.id);
  const d = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${t.num}`)).body);
  assert.deepEqual(d.tasks, [{ id: "SPR-43-SERVER-FIX", title: "Починить вход", status: "new" }]);
  await s.app.close();
});

test("без токена — 401", async () => {
  const s = setup();
  const res = await s.app.inject({ method: "GET", url: s.base });
  assert.equal(res.statusCode, 401);
  await s.app.close();
});
