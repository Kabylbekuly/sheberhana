import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, topicCode,CreateProjectSchema, RoomMessagePageSchema, ServerEventSchema, TopicDetailSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { CASE_ACTION_RIGHTS, CaseActionResultSchema, CaseActionSchema, caseActionDenial } from "../src/api/rooms-case.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, ensureProjectRoom, getTopicByNum } from "../src/db/rooms.ts";
import { updateTask } from "../src/db/tasks.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";

// Ход обращения через API (SPR-43-SERVER-CASE_FLOW): POST /api/projects/:pid/room/topics/:num/case.

const TOKEN = "t";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  // очередь слияния в тесте — отдельная доска на той же базе и шине: markMerged шлёт событие merged
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-11-25 10:00").id;
  const req = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const base = `/api/projects/${pid}/room`;
  const signal = async (title: string) => {
    const r = await req("POST", `${base}/topics`, { kind: "case", title, brief: "не работает" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return TopicDetailSchema.parse(r.body).topic;
  };
  const act = async (num: number, body: Record<string, unknown>, status = 200) => {
    const r = await req("POST", `${base}/topics/${num}/case`, body);
    assert.equal(r.status, status, JSON.stringify(r.body));
    return CaseActionResultSchema.parse(r.body);
  };
  const merge = (id: string, sha: string) => {
    updateTask(db, pid, id, { status: "done" });
    board.markMerged(pid, id, sha, "main");
  };
  const feed = async (num: number) => RoomMessagePageSchema.parse((await req("GET", `${base}/messages?topic=${num}&limit=200`)).body).messages;
  return { db, app, events, pid, req, base, signal, act, merge, feed };
}

test("API: сигнал → разбор → задача → влита → retest → ✗ → повтор → ✗ → escalated", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  const sig = await s.signal("Не сохраняется профиль");
  assert.equal((await s.act(sig.num, { action: "take" })).topic.status, "triage");

  const made = await s.act(sig.num, { action: "task", title: "Починить сохранение", body: "кнопка", area: "web", scope: ["app/web/src/pages/Profile*"] }, 201);
  assert.equal(made.topic.status, "fixing");
  assert.ok(made.task);
  assert.equal(made.task.status, "draft");
  // задача видна в карточке темы (tasks.topic_id)
  const detail = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${sig.num}`)).body);
  assert.deepEqual(detail.tasks.map((x) => x.id), [made.task.id]);

  s.merge(made.task.id, "1111111111aaaaaaaaaa");
  const afterMerge = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${sig.num}`)).body).topic;
  assert.equal(afterMerge.status, "retest");
  const ask = (await s.feed(sig.num)).find((m) => m.text.includes("перепроверьте"))!;
  assert.ok(ask.text.startsWith("@owner, перепроверьте"));
  assert.deepEqual(ask.mentions, ["owner"]);
  assert.ok(s.events.some((e) => e.type === "room.message" && e.message.id === ask.id), "сообщение ушло событием");

  const fail1 = await s.act(sig.num, { action: "retest_fail", what: "всё так же" }, 201);
  assert.equal(fail1.topic.status, "fixing");
  assert.equal(fail1.topic.attempts, 1);
  assert.ok(fail1.task?.title.startsWith("Повтор: "));
  s.merge(fail1.task!.id, "2222222222bbbbbbbbbb");
  const fail2 = await s.act(sig.num, { action: "retest_fail", what: "опять" });
  assert.equal(fail2.topic.status, "escalated");
  assert.equal(fail2.task, null);
  const esc = (await s.feed(sig.num)).find((m) => m.text.startsWith("@lead @techlead"))!;
  assert.deepEqual(esc.mentions, ["lead", "techlead"]);
  assert.ok(s.events.some((e) => e.type === "room.topic" && e.topic.status === "escalated"));
});

test("API: ✓ → closed; открыть заново — новое обращение", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  const sig = await s.signal("Профиль");
  await s.act(sig.num, { action: "take" });
  const made = await s.act(sig.num, { action: "task", title: "Починить" }, 201);
  s.merge(made.task!.id, "abc");
  const ok = await s.act(sig.num, { action: "retest_ok" });
  assert.equal(ok.topic.status, "closed");
  const re = await s.act(sig.num, { action: "reopen" }, 201);
  assert.equal(re.topic.status, "closed");
  assert.ok(re.reopened);
  assert.equal(re.reopened.status, "signal");
  assert.equal(re.reopened.reopened_from, sig.id);
  assert.equal(re.reopened.code, `BUG-${sig.num + 1}`);
});

test("API: duplicate и need_info; ответ автора возвращает в разбор", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  const a = await s.signal("Первый");
  const b = await s.signal("Второй");
  await s.act(b.num, { action: "take" });
  assert.equal((await s.act(b.num, { action: "duplicate", of: a.num })).topic.status, "closed");
  const linked = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${b.num}`)).body);
  assert.deepEqual(linked.links.map((l) => [l.kind, l.direction, l.topic.num]), [["duplicate", "out", a.num]]);

  await s.act(a.num, { action: "take" });
  assert.equal((await s.act(a.num, { action: "need_info", question: "какая версия?" })).topic.status, "waiting");
  // владелец — автор сигнала: его сообщение в теме — ответ
  const r = await s.req("POST", `${s.base}/messages`, { text: "1.2.3", topic: a.num });
  assert.equal(r.status, 201);
  const now = TopicDetailSchema.parse((await s.req("GET", `${s.base}/topics/${a.num}`)).body).topic;
  assert.equal(now.status, "triage");
});

test("API: ошибки — неверное тело 400, не тот статус 409, нет темы 404, не обращение 409", async (t) => {
  const s = setup();
  t.after(() => s.app.close());
  const sig = await s.signal("Профиль");
  const err = async (body: unknown, num = sig.num) => {
    const r = await s.req("POST", `${s.base}/topics/${num}/case`, body);
    return { status: r.status, msg: ApiErrorSchema.parse(r.body).message };
  };
  assert.equal((await err({ action: "fly" })).status, 400);
  assert.equal((await err({ action: "need_info", question: "  " })).status, 400);
  assert.equal((await err({ action: "task", title: "x", area: "веб" })).status, 400);
  assert.equal((await err({ action: "retest_ok" })).status, 409);
  assert.equal((await err({ action: "take" }, 99)).status, 404);
  await s.act(sig.num, { action: "take" });
  assert.equal((await err({ action: "duplicate", of: 99 })).status, 404);
  assert.equal((await err({ action: "duplicate", of: sig.num })).status, 400);
  const d = await s.req("POST", `${s.base}/topics`, { kind: "discussion", title: "Онбординг" });
  const disc = TopicDetailSchema.parse(d.body).topic;
  const notCase = await err({ action: "take" }, disc.num);
  assert.equal(notCase.status, 409);
  assert.match(notCase.msg, /не обращение/);
  assert.equal((await s.req("POST", `/api/projects/999/room/topics/1/case`, { action: "take" })).status, 404);
});

// Права на действия обращения (SPR-50-SERVER-SERVIS_DEYSTVIYA_OBRASCHENIYA_TA): таблица CASE_ACTION_RIGHTS.

const HOST = "mac.tail1234.ts.net";
const T0 = "2026-12-02 10:00:00";

async function people(t: { after: (fn: () => Promise<void>) => void }) {
  const s = setup();
  t.after(() => s.app.close());
  const room = ensureProjectRoom(s.db, s.pid, "demo", T0);
  const person = (name: string, role: "dev" | "analyst" | "tester" | "lead" | "techlead" | "owner") => {
    const id = createUser(s.db, { name, time: T0 }).id;
    ensureProjectMember(s.db, { project_id: s.pid, user_id: id, role: "member", time: T0, added_by: 1 });
    addMember(s.db, { room_id: room.id, kind: "human", name, role });
    s.db.prepare("UPDATE room_members SET user_id = ? WHERE room_id = ? AND name = ?").run(id, room.id, name);
    let cookie = "";
    const post = async (url: string, body: Record<string, unknown>) => {
      if (!cookie) {
        const res = await s.app.inject({ url: `/login/${issueLoginCode(s.db, id, Date.now()).code}`, headers: { host: HOST, "user-agent": "Firefox" } });
        assert.equal(res.statusCode, 302, res.body);
        cookie = `${USER_COOKIE}=${new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(res.headers["set-cookie"]))![1]!}`;
      }
      const res = await s.app.inject({
        method: "POST",
        url,
        headers: { host: HOST, origin: `https://${HOST}`, cookie },
        payload: body,
      });
      return { status: res.statusCode, body: res.json() as { message?: string } };
    };
    const act = (num: number, body: Record<string, unknown>) => post(`${s.base}/topics/${num}/case`, body);
    /** Обращение от имени участника — он его автор. */
    const signal = async (title: string) => {
      const r = await post(`${s.base}/topics`, { kind: "case", title, brief: "не работает" });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return TopicDetailSchema.parse(r.body).topic;
    };
    return Object.assign(act, { signal });
  };
  const topicOf = (num: number) => getTopicByNum(s.db, room.id, num)!;
  return { ...s, room, person, topicOf };
}

test("права: каждое действие — 403 участнику без нужной роли, отказ с причиной и без изменений", async (t) => {
  const s = await people(t);
  const gleb = s.person("Глеб", "dev");
  // роль комнаты owner прав владельца не даёт
  const fake = s.person("Самозванец", "owner");
  const sig = await s.signal("Профиль");
  const code = topicCode(s.topicOf(sig.num));
  const tasksBefore = () => (s.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  // task: в разборе, от участника-разработчика — 403, задача не создана
  await s.act(sig.num, { action: "take" });
  for (const who of [gleb, fake]) {
    const r = await who(sig.num, { action: "task", title: "Починить", body: "любой текст", scope: ["app/x.ts"] });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.message!, new RegExp(`^${code}: задачу заводит аналитик, лид или техлид комнаты либо владелец$`));
  }
  assert.equal(tasksBefore(), 0);
  assert.equal(s.topicOf(sig.num).status, "triage");

  // retest_ok / retest_fail: не автор и не тестировщик — 403
  const made = await s.act(sig.num, { action: "task", title: "Починить" }, 201);
  s.merge(made.task!.id, "abc");
  assert.equal(s.topicOf(sig.num).status, "retest");
  for (const body of [{ action: "retest_ok" }, { action: "retest_fail", what: "падает" }]) {
    const r = await gleb(sig.num, body);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.message!, /перепроверку даёт автор обращения, тестировщик комнаты или владелец$/);
  }
  assert.equal(s.topicOf(sig.num).status, "retest");

  // reopen: закрытое обращение заново открывает только владелец — участнику и «owner» комнаты 403
  await s.act(sig.num, { action: "retest_ok" });
  const tester = s.person("Таня", "tester");
  const lead = s.person("Лена", "lead");
  for (const who of [gleb, fake, tester, lead]) {
    const r = await who(sig.num, { action: "reopen" });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.message, `${code}: открыть обращение заново может только владелец`);
  }
  assert.equal(getTopicByNum(s.db, s.room.id, sig.num + 1), undefined, "нового обращения нет");
  assert.equal(s.topicOf(sig.num).status, "closed");
  assert.equal((await s.act(sig.num, { action: "reopen" }, 201)).reopened?.status, "signal");
});

test("права: задачу заводят аналитик, лид и техлид комнаты; разбор — любой участник", async (t) => {
  const s = await people(t);
  const gleb = s.person("Глеб", "dev");
  for (const [name, role] of [["Аня", "analyst"], ["Лена", "lead"], ["Тимур", "techlead"]] as const) {
    const who = s.person(name, role);
    const sig = await s.signal(`от ${name}`);
    const take = await gleb(sig.num, { action: "take" });
    assert.equal(take.status, 200, JSON.stringify(take.body));
    const r = await who(sig.num, { action: "task", title: "Починить" });
    assert.equal(r.status, 201, `${role}: ${JSON.stringify(r.body)}`);
    assert.equal(s.topicOf(sig.num).status, "fixing");
  }
  // разбор участником-разработчиком: need_info, not_a_bug, duplicate
  const a = await s.signal("А");
  const b = await s.signal("Б");
  const c = await s.signal("В");
  await gleb(a.num, { action: "take" });
  assert.equal((await gleb(a.num, { action: "need_info", question: "версия?" })).status, 200);
  await gleb(b.num, { action: "take" });
  assert.equal((await gleb(b.num, { action: "not_a_bug", reason: "так задумано" })).status, 200);
  await gleb(c.num, { action: "take" });
  assert.equal((await gleb(c.num, { action: "duplicate", of: a.num })).status, 200);
});

test("права: перепроверку ✓/✗ даёт тестировщик комнаты (не автор, не владелец)", async (t) => {
  const s = await people(t);
  const tester = s.person("Таня", "tester");
  const sig = await s.signal("Профиль"); // автор — владелец
  await s.act(sig.num, { action: "take" });
  const made = await s.act(sig.num, { action: "task", title: "Починить" }, 201);
  s.merge(made.task!.id, "abc");
  const fail = await tester(sig.num, { action: "retest_fail", what: "падает" });
  assert.equal(fail.status, 201, JSON.stringify(fail.body));
  assert.equal(s.topicOf(sig.num).status, "fixing");
  assert.equal(s.topicOf(sig.num).attempts, 1);
  const again = (s.db.prepare("SELECT id FROM tasks WHERE title LIKE 'Повтор: %'").get() as { id: string }).id;
  s.merge(again, "def");
  const ok = await tester(sig.num, { action: "retest_ok" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(s.topicOf(sig.num).status, "closed");
});

test("права: перепроверку ✓/✗ даёт автор обращения без роли тестировщика; чужому разработчику — 403", async (t) => {
  const s = await people(t);
  const gleb = s.person("Глеб", "dev");
  const petya = s.person("Петя", "dev");
  const sig = await gleb.signal("Профиль");
  const code = topicCode(s.topicOf(sig.num));
  await s.act(sig.num, { action: "take" });
  const made = await s.act(sig.num, { action: "task", title: "Починить" }, 201);
  s.merge(made.task!.id, "abc");
  // не автор с той же ролью — отказ: проходит только условие «автор»
  for (const body of [{ action: "retest_ok" }, { action: "retest_fail", what: "падает" }]) {
    const r = await petya(sig.num, body);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.message, `${code}: перепроверку даёт автор обращения, тестировщик комнаты или владелец`);
  }
  const fail = await gleb(sig.num, { action: "retest_fail", what: "падает" });
  assert.equal(fail.status, 201, JSON.stringify(fail.body));
  assert.equal(s.topicOf(sig.num).status, "fixing");
  const again = (s.db.prepare("SELECT id FROM tasks WHERE title LIKE 'Повтор: %'").get() as { id: string }).id;
  s.merge(again, "def");
  const ok = await gleb(sig.num, { action: "retest_ok" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(s.topicOf(sig.num).status, "closed");
});

test("права: действие без строки в таблице — отказ всем, включая владельца", async (t) => {
  const s = await people(t);
  const sig = await s.signal("Профиль");
  const topic = s.topicOf(sig.num);
  const { reopen: _drop, ...rest } = CASE_ACTION_RIGHTS;
  assert.equal(caseActionDenial(s.db, s.room.id, "owner", topic, "reopen", rest), `${topicCode(topic)}: действие reopen не разрешено никому`);
  assert.equal(caseActionDenial(s.db, s.room.id, "owner", topic, "reopen"), null);
  // имя из прототипа объекта не считается строкой таблицы
  assert.match(caseActionDenial(s.db, s.room.id, "owner", topic, "toString")!, /не разрешено никому/);
  // в полной таблице есть строка на каждое действие схемы
  const actions = CaseActionSchema.options.map((o) => o.shape.action.value).sort();
  assert.deepEqual(Object.keys(CASE_ACTION_RIGHTS).sort(), actions);
});
