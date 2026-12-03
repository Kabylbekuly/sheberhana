import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, RoomOverviewSchema } from "@sheberhana/shared";
import { formatConclusion } from "../src/rooms/discussion-actions.ts";
import { buildApp } from "../src/api/app.ts";
import { isTopicAuthor, roomActorKeys, topicAuthorUserId } from "../src/api/rooms.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import {
  addMember,
  ensureProjectRoom,
  getTopicByNum,
  listMessages,
  listProposals,
  listTopicStatusLog,
  listTopics,
  listVotes,
  moveTopic,
  updateTopic,
} from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";

// Чат от имени вошедшего человека (SPR-50-SERVER-ROOM_ACTOR): темы, предложения, голоса, ход обращения
// и вывод обсуждения подписаны `user:<id>`; права — по роли в проекте и по авторству темы.

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;
const T0 = "2026-12-02 10:00:00";

type Res = { status: number; body: any };
type Call = (method: "GET" | "POST", url: string, payload?: unknown) => Promise<Res>;

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  t.after(() => app.close());
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/Users/owner/${name}`, check: "npm test", review: false }), "2026-12-02 10:00").id;
  const pa = project("alpha");
  const pb = project("beta");
  const user = (name: string) => createUser(db, { name, time: T0 }).id;
  const anya = user("Аня");
  const gleb = user("Глеб");
  const borya = user("Боря");
  const vera = user("Вера");
  ensureProjectMember(db, { project_id: pa, user_id: anya, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pa, user_id: gleb, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pa, user_id: borya, role: "viewer", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pb, user_id: vera, role: "member", time: T0, added_by: 1 });
  const room = ensureProjectRoom(db, pa, "alpha", T0);
  const roomB = ensureProjectRoom(db, pb, "beta", T0);
  const join = (roomId: number, name: string, role: "dev" | "analyst" | "tester", userId: number) => {
    addMember(db, { room_id: roomId, kind: "human", name, role });
    db.prepare("UPDATE room_members SET user_id = ? WHERE room_id = ? AND name = ?").run(userId, roomId, name);
  };
  // Аня — аналитик (не тестировщик), Глеб — разработчик, Боря — в комнате, но наблюдатель проекта
  join(room.id, "Аня", "analyst", anya);
  join(room.id, "Глеб", "dev", gleb);
  join(room.id, "Боря", "dev", borya);
  join(roomB.id, "Вера", "tester", vera);

  const as = (userId: number | null): Call => {
    const headers: Record<string, string> =
      userId === null ? { authorization: `Bearer ${TOKEN}` } : { host: HOST, origin: SITE, cookie: "" };
    let secret: string | null = null;
    return async (method, url, payload) => {
      if (userId !== null && secret === null) {
        const res = await app.inject({ url: `/login/${issueLoginCode(db, userId, Date.now()).code}`, headers: { host: HOST, "user-agent": "Firefox" } });
        assert.equal(res.statusCode, 302, res.body);
        secret = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(res.headers["set-cookie"]))![1]!;
        headers.cookie = `${USER_COOKIE}=${secret}`;
      }
      const res = await app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });
      return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
    };
  };
  return { db, app, pa, pb, room, anya, gleb, borya, vera, owner: as(null), as };
}

test("участник создаёт тему, предлагает, голосует и даёт перепроверку от себя; ?mine=1 — его темы; в журнале — его имя", async (t) => {
  const s = await setup(t);
  const anya = s.as(s.anya);
  const base = `/api/projects/${s.pa}/room`;

  const created = await anya("POST", `${base}/topics`, { kind: "case", title: "не работает вход" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.topic.author, `user:${s.anya}`);
  const caseNum: number = created.body.topic.num;
  const own = await s.owner("POST", `${base}/topics`, { kind: "discussion", title: "онбординг" });
  assert.equal(own.status, 201);
  assert.equal(own.body.topic.author, "owner");
  const discNum: number = own.body.topic.num;

  // «мои» — у Ани её обращение, у владельца — его обсуждение
  const mineAnya = await anya("GET", `${base}/topics?mine=1`);
  assert.deepEqual(mineAnya.body.map((x: { num: number }) => x.num), [caseNum]);
  const mineOwner = await s.owner("GET", `${base}/topics?mine=1`);
  assert.deepEqual(mineOwner.body.map((x: { num: number }) => x.num), [discNum]);

  // предложение и голос — от Ани
  const prop = await anya("POST", `${base}/topics/${discNum}/proposals`, { title: "три шага" });
  assert.equal(prop.status, 201, JSON.stringify(prop.body));
  assert.equal(prop.body.author, `user:${s.anya}`);
  const v = await anya("POST", `${base}/proposals/${prop.body.id}/vote`, { value: 1 });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.deepEqual(
    listVotes(s.db, prop.body.id).map((x) => [x.voter, x.voter_kind, x.value]),
    [[`user:${s.anya}`, "human", 1]],
  );

  // обращение доходит до перепроверки; ✓ даёт автор — Аня
  const topic = getTopicByNum(s.db, s.room.id, caseNum)!;
  moveTopic(s.db, topic.id, "triage", "owner", T0);
  moveTopic(s.db, topic.id, "fixing", "owner", T0);
  moveTopic(s.db, topic.id, "retest", "owner", T0);
  const ok = await anya("POST", `${base}/topics/${caseNum}/case`, { action: "retest_ok" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.topic.status, "closed");
  assert.equal(listTopicStatusLog(s.db, topic.id).at(-1)!.who, `user:${s.anya}`);

  // журнал действий: каждое изменение Ани — с её подписью и именем
  const audit = await s.owner("GET", `/api/audit?actor=user:${s.anya}`);
  const items = audit.body.items as { actor_name?: string; path?: string; target?: string }[];
  assert.ok(items.length >= 4, JSON.stringify(items));
  assert.ok(items.every((e) => e.actor_name === "Аня"));
});

test("перепроверка: чужой участник без роли tester — 403; тестировщик комнаты и владелец — можно", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;
  const created = await s.as(s.anya)("POST", `${base}/topics`, { kind: "case", title: "сбой" });
  const num: number = created.body.topic.num;
  const id = getTopicByNum(s.db, s.room.id, num)!.id;
  for (const to of ["triage", "fixing", "retest"] as const) moveTopic(s.db, id, to, "owner", T0);

  const gleb = s.as(s.gleb);
  for (const body of [{ action: "retest_ok" }, { action: "retest_fail", what: "всё ещё падает" }]) {
    const r = await gleb("POST", `${base}/topics/${num}/case`, body);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.message, /перепроверку даёт автор обращения/);
  }
  assert.equal(getTopicByNum(s.db, s.room.id, num)!.status, "retest");

  // Глеба назначили тестировщиком — теперь можно
  addMember(s.db, { room_id: s.room.id, kind: "human", name: "Глеб-тест", role: "tester" });
  s.db.prepare("UPDATE room_members SET user_id = ? WHERE room_id = ? AND name = 'Глеб-тест'").run(s.gleb, s.room.id);
  const fail = await gleb("POST", `${base}/topics/${num}/case`, { action: "retest_fail", what: "всё ещё падает" });
  assert.equal(fail.status, 201, JSON.stringify(fail.body));
  assert.equal(fail.body.topic.status, "fixing");
  assert.equal(listTopicStatusLog(s.db, id).at(-1)!.who, `user:${s.gleb}`);

  // владелец по токену — как раньше
  moveTopic(s.db, id, "retest", "owner", T0);
  const ok = await s.owner("POST", `${base}/topics/${num}/case`, { action: "retest_ok" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(listTopicStatusLog(s.db, id).at(-1)!.who, "owner");
});

test("действия обращения участника — от себя: взять, разбор", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;
  const created = await s.as(s.anya)("POST", `${base}/topics`, { kind: "case", title: "сбой" });
  const num: number = created.body.topic.num;
  const gleb = s.as(s.gleb);
  const take = await gleb("POST", `${base}/topics/${num}/case`, { action: "take" });
  assert.equal(take.status, 200, JSON.stringify(take.body));
  assert.equal(take.body.topic.owner, `user:${s.gleb}`);
  const ask = await gleb("POST", `${base}/topics/${num}/case`, { action: "need_info", question: "какой браузер?" });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  const id = getTopicByNum(s.db, s.room.id, num)!.id;
  assert.deepEqual(
    listTopicStatusLog(s.db, id).map((e) => e.who),
    [`user:${s.gleb}`, `user:${s.gleb}`],
  );
  // «мои» у Глеба — тема, которую он ведёт
  const mine = await gleb("GET", `${base}/topics?mine=true`);
  assert.deepEqual(mine.body.map((x: { num: number }) => x.num), [num]);
});

test("«Принять», «Доработать», «Снять» чужого обсуждения участником — 403; автором темы — 200", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;
  const anya = s.as(s.anya);
  const gleb = s.as(s.gleb);
  const open = async () => {
    const r = await anya("POST", `${base}/topics`, { kind: "discussion", title: "онбординг" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = getTopicByNum(s.db, s.room.id, r.body.topic.num)!.id;
    moveTopic(s.db, id, "ideas", "owner", T0);
    moveTopic(s.db, id, "converge", "owner", T0);
    updateTopic(s.db, id, { conclusion: formatConclusion({ decided: "Три шага", rejected: "", open: "", next: "" }) }, T0);
    moveTopic(s.db, id, "conclusion", "owner", T0);
    return { num: r.body.topic.num as number, id };
  };
  const a = await open();
  for (const [path, body] of [
    ["accept", { next: "none" }],
    ["rework", { comment: "ещё подумать" }],
    ["drop", { reason: "не нужно" }],
  ] as const) {
    const r = await gleb("POST", `${base}/topics/${a.num}/${path}`, body);
    assert.equal(r.status, 403, `${path}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.message, /автор темы или владелец/);
  }
  assert.equal(getTopicByNum(s.db, s.room.id, a.num)!.status, "conclusion");

  const acc = await anya("POST", `${base}/topics/${a.num}/accept`, { next: "none" });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.equal(acc.body.status, "accepted");
  assert.equal(listTopicStatusLog(s.db, a.id).at(-1)!.who, `user:${s.anya}`);

  // автор возвращает на доработку и снимает своё
  const b = await open();
  const rw = await anya("POST", `${base}/topics/${b.num}/rework`, { comment: "ещё подумать" });
  assert.equal(rw.status, 200, JSON.stringify(rw.body));
  assert.equal(rw.body.status, "ideas");
  const dr = await anya("POST", `${base}/topics/${b.num}/drop`, { reason: "не нужно" });
  assert.equal(dr.status, 200, JSON.stringify(dr.body));
  assert.equal(dr.body.status, "dropped");
  assert.equal(listTopicStatusLog(s.db, b.id).at(-1)!.who, `user:${s.anya}`);

  // владелец принимает чужое (Анино) обсуждение — как раньше
  const c = await open();
  const own = await s.owner("POST", `${base}/topics/${c.num}/accept`, { next: "none" });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(listTopicStatusLog(s.db, c.id).at(-1)!.who, "owner");
});

test("тема из Telegram: права сверяются по привязке telegram_user_id → user_id, а не по имени участника", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;
  // Второй человек с тем же именем «Аня», но без привязки к Telegram
  const namesake = createUser(s.db, { name: "Аня", time: T0 }).id;
  ensureProjectMember(s.db, { project_id: s.pa, user_id: namesake, role: "member", time: T0, added_by: 1 });
  const namesakeMember = addMember(s.db, { room_id: s.room.id, kind: "human", name: "Аня", role: "dev" });
  s.db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(namesake, namesakeMember.id);

  // Обсуждение и обращение из Telegram, подписанные именем «Аня»
  const discRes = await s.owner("POST", `${base}/topics`, { kind: "discussion", title: "из телеграма" });
  const discNum: number = discRes.body.topic.num;
  const discId = getTopicByNum(s.db, s.room.id, discNum)!.id;
  s.db.prepare("UPDATE topics SET author = 'Аня' WHERE id = ?").run(discId);
  for (const to of ["ideas", "converge"] as const) moveTopic(s.db, discId, to, "owner", T0);
  updateTopic(s.db, discId, { conclusion: formatConclusion({ decided: "Да", rejected: "", open: "", next: "" }) }, T0);
  moveTopic(s.db, discId, "conclusion", "owner", T0);

  const caseRes = await s.owner("POST", `${base}/topics`, { kind: "case", title: "баг из телеграма" });
  const caseNum: number = caseRes.body.topic.num;
  const caseId = getTopicByNum(s.db, s.room.id, caseNum)!.id;
  s.db.prepare("UPDATE topics SET author = 'Аня' WHERE id = ?").run(caseId);
  for (const to of ["triage", "fixing", "retest"] as const) moveTopic(s.db, caseId, to, "owner", T0);

  // Без привязки telegram_user_id ни одна «Аня» не получает прав по совпадению имени
  for (const uid of [s.anya, namesake]) {
    const call = s.as(uid);
    for (const [path, body] of [
      [`topics/${discNum}/accept`, { next: "none" }],
      [`topics/${discNum}/rework`, { comment: "ещё" }],
      [`topics/${discNum}/drop`, { reason: "не нужно" }],
    ] as const) {
      const r = await call("POST", `${base}/${path}`, body);
      assert.equal(r.status, 403, `${uid} ${path}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.message, /автор темы или владелец/);
    }
    for (const body of [{ action: "retest_ok" }, { action: "retest_fail", what: "падает" }] as const) {
      const r = await call("POST", `${base}/topics/${caseNum}/case`, body);
      assert.equal(r.status, 403, `${uid} ${body.action}: ${JSON.stringify(r.body)}`);
      assert.match(r.body.message, /перепроверку даёт автор обращения/);
    }
    const mine = await call("GET", `${base}/topics?mine=1`);
    assert.deepEqual(mine.body, []);
  }

  // Привязываем Telegram только к настоящей Ане (users.telegram_user_id + room_members.telegram_user_id)
  s.db.prepare("UPDATE users SET telegram_user_id = 501 WHERE id = ?").run(s.anya);
  s.db.prepare("UPDATE room_members SET telegram_user_id = 501 WHERE room_id = ? AND user_id = ?").run(s.room.id, s.anya);

  // Тёзка без Telegram всё равно получает 403 и не видит чужие темы в ?mine=1
  const fake = s.as(namesake);
  assert.equal((await fake("POST", `${base}/topics/${discNum}/accept`, { next: "none" })).status, 403);
  assert.equal((await fake("POST", `${base}/topics/${discNum}/rework`, { comment: "ещё" })).status, 403);
  assert.equal((await fake("POST", `${base}/topics/${discNum}/drop`, { reason: "не нужно" })).status, 403);
  assert.equal((await fake("POST", `${base}/topics/${caseNum}/case`, { action: "retest_ok" })).status, 403);
  assert.equal((await fake("POST", `${base}/topics/${caseNum}/case`, { action: "retest_fail", what: "падает" })).status, 403);
  assert.deepEqual((await fake("GET", `${base}/topics?mine=1`)).body, []);
  assert.equal((await s.as(s.gleb)("POST", `${base}/topics/${discNum}/accept`, { next: "none" })).status, 403);

  // Настоящая Аня (привязка telegram_user_id → user_id) видит темы в ?mine=1, принимает вывод и даёт ✓
  const real = s.as(s.anya);
  const mine = await real("GET", `${base}/topics?mine=1`);
  assert.deepEqual(mine.body.map((x: { num: number }) => x.num).sort(), [discNum, caseNum].sort());
  const acc = await real("POST", `${base}/topics/${discNum}/accept`, { next: "none" });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  const ok = await real("POST", `${base}/topics/${caseNum}/case`, { action: "retest_ok" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.topic.status, "closed");
});

test("безопасность авторства: подмена имени под user:<id>/owner, два участника Telegram с одним именем и конфликт user_id — отказ", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;

  // Злоумышленник с именами в room_members, совпадающими с «user:<anya>» и «owner» (даже с telegram_user_id)
  const mallory = createUser(s.db, { name: "Мэллори", time: T0 }).id;
  ensureProjectMember(s.db, { project_id: s.pa, user_id: mallory, role: "member", time: T0, added_by: 1 });
  s.db.prepare("UPDATE users SET telegram_user_id = 777 WHERE id = ?").run(mallory);
  const fakeUserKey = addMember(s.db, { room_id: s.room.id, kind: "human", name: `user:${s.anya}`, role: "dev" });
  s.db.prepare("UPDATE room_members SET user_id = ?, telegram_user_id = 777 WHERE id = ?").run(mallory, fakeUserKey.id);
  const fakeOwnerKey = addMember(s.db, { room_id: s.room.id, kind: "human", name: "owner", role: "analyst" });
  s.db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(mallory, fakeOwnerKey.id);

  // Обращение Ани (author = user:<anya>) и обсуждение владельца (author = owner)
  const anyaCase = await s.as(s.anya)("POST", `${base}/topics`, { kind: "case", title: "баг Ани" });
  const anyaCaseNum: number = anyaCase.body.topic.num;
  const anyaCaseId = getTopicByNum(s.db, s.room.id, anyaCaseNum)!.id;
  for (const to of ["triage", "fixing", "retest"] as const) moveTopic(s.db, anyaCaseId, to, "owner", T0);

  const ownDisc = await s.owner("POST", `${base}/topics`, { kind: "discussion", title: "тема владельца" });
  const ownDiscNum: number = ownDisc.body.topic.num;
  const ownDiscId = getTopicByNum(s.db, s.room.id, ownDiscNum)!.id;
  for (const to of ["ideas", "converge"] as const) moveTopic(s.db, ownDiscId, to, "owner", T0);
  updateTopic(s.db, ownDiscId, { conclusion: formatConclusion({ decided: "Да", rejected: "", open: "", next: "" }) }, T0);
  moveTopic(s.db, ownDiscId, "conclusion", "owner", T0);

  const mal = s.as(mallory);
  for (const body of [{ action: "retest_ok" }, { action: "retest_fail", what: "подделка" }] as const) {
    const r = await mal("POST", `${base}/topics/${anyaCaseNum}/case`, body);
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.match(r.body.message, /перепроверку даёт автор обращения/);
  }
  const stealOwner = await mal("POST", `${base}/topics/${ownDiscNum}/accept`, { next: "none" });
  assert.equal(stealOwner.status, 403, JSON.stringify(stealOwner.body));
  assert.match(stealOwner.body.message, /автор темы или владелец/);
  assert.deepEqual([...roomActorKeys(s.db, s.room.id, `user:${mallory}`)], [`user:${mallory}`]);

  // Два разных участника с telegram_user_id и одинаковым именем «Аня» — неоднозначно, никому прав по имени не даём
  const otherAnya = createUser(s.db, { name: "Аня-2", time: T0 }).id;
  ensureProjectMember(s.db, { project_id: s.pa, user_id: otherAnya, role: "member", time: T0, added_by: 1 });
  s.db.prepare("UPDATE users SET telegram_user_id = 501 WHERE id = ?").run(s.anya);
  s.db.prepare("UPDATE room_members SET telegram_user_id = 501 WHERE room_id = ? AND user_id = ?").run(s.room.id, s.anya);
  s.db.prepare("UPDATE users SET telegram_user_id = 502 WHERE id = ?").run(otherAnya);
  const dupMember = addMember(s.db, { room_id: s.room.id, kind: "human", name: "Аня", role: "dev" });
  s.db.prepare("UPDATE room_members SET user_id = ?, telegram_user_id = 502 WHERE id = ?").run(otherAnya, dupMember.id);

  assert.equal(topicAuthorUserId(s.db, s.room.id, "Аня"), null);
  assert.equal(isTopicAuthor(s.db, s.room.id, `user:${s.anya}`, "Аня"), false);
  assert.equal(isTopicAuthor(s.db, s.room.id, `user:${otherAnya}`, "Аня"), false);

  // Расхождение между room_members.user_id и users.telegram_user_id — отказ
  s.db.prepare("DELETE FROM room_members WHERE id = ?").run(dupMember.id);
  s.db.prepare("UPDATE room_members SET user_id = ? WHERE room_id = ? AND telegram_user_id = 501").run(s.gleb, s.room.id);
  assert.equal(topicAuthorUserId(s.db, s.room.id, "Аня"), null);
  assert.equal(isTopicAuthor(s.db, s.room.id, `user:${s.anya}`, "Аня"), false);
  assert.equal(isTopicAuthor(s.db, s.room.id, `user:${s.gleb}`, "Аня"), false);
});

test("GET /api/projects/:pid/room возвращает user_id участника-человека (и null у агента и непривязанного)", async (t) => {
  const s = await setup(t);
  const agent = insertAgent(s.db, { name: "an", role: "worker", engine: "claude", allowed_commands: [] });
  addMember(s.db, { room_id: s.room.id, kind: "agent", agent_id: agent.id, role: "analyst", on_duty: true });
  addMember(s.db, { room_id: s.room.id, kind: "human", name: "Гость", role: "tester" });

  const res = await s.owner("GET", `/api/projects/${s.pa}/room`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const overview = RoomOverviewSchema.parse(res.body);
  const byKey = new Map(overview.members.map((m) => [m.kind === "agent" ? `agent:${m.agent_id}` : m.name, m.user_id]));
  assert.equal(byKey.get("Аня"), s.anya);
  assert.equal(byKey.get("Глеб"), s.gleb);
  assert.equal(byKey.get("Боря"), s.borya);
  assert.equal(byKey.get("Гость"), null);
  assert.equal(byKey.get(`agent:${agent.id}`), null);
});

test("наблюдатель: 403 на каждое изменяющее действие чата, чтение работает", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;
  const disc = await s.owner("POST", `${base}/topics`, { kind: "discussion", title: "онбординг" });
  const prop = await s.owner("POST", `${base}/topics/${disc.body.topic.num}/proposals`, { title: "три шага" });
  assert.equal(prop.status, 201, JSON.stringify(prop.body));
  const kase = await s.owner("POST", `${base}/topics`, { kind: "case", title: "сбой" });
  const d = disc.body.topic.num;
  const c = kase.body.topic.num;
  const discId = getTopicByNum(s.db, s.room.id, d)!.id;
  const borya = s.as(s.borya);
  for (const [url, body] of [
    [`${base}/topics`, { kind: "case", title: "x" }],
    [`${base}/topics/${d}/proposals`, { title: "y" }],
    [`${base}/proposals/${prop.body.id}/vote`, { value: 1 }],
    [`${base}/topics/${c}/case`, { action: "take" }],
    [`${base}/topics/${c}/case`, { action: "retest_ok" }],
    [`${base}/topics/${d}/accept`, { next: "none" }],
    [`${base}/topics/${d}/rework`, { comment: "z" }],
    [`${base}/topics/${d}/drop`, { reason: "z" }],
    [`${base}/topics/${d}/move`, { to: "ideas" }],
    [`${base}/messages`, { text: "привет" }],
  ] as const) {
    const r = await borya("POST", url, body);
    assert.equal(r.status, 403, `${url}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, "forbidden", `${url}: ${JSON.stringify(r.body)}`);
  }
  for (const url of [base, `${base}/topics`, `${base}/topics/${d}`, `${base}/messages`]) {
    assert.equal((await borya("GET", url)).status, 200, url);
  }
  // ничего не изменилось: состав тем, предложений, голосов, сообщений и статусы прежние
  assert.deepEqual(
    listTopics(s.db, s.room.id).map((x) => x.num),
    [c, d],
  );
  assert.equal(listProposals(s.db, discId).length, 1);
  assert.deepEqual(listVotes(s.db, prop.body.id), []);
  assert.deepEqual(listMessages(s.db, s.room.id, { topic_id: null }), []);
  assert.equal(getTopicByNum(s.db, s.room.id, c)!.status, "signal");
  assert.equal(getTopicByNum(s.db, s.room.id, d)!.status, "open");
});

test("человек без участия в проекте — 404 на маршруты чата этого проекта", async (t) => {
  const s = await setup(t);
  const base = `/api/projects/${s.pa}/room`;
  const disc = await s.owner("POST", `${base}/topics`, { kind: "discussion", title: "онбординг" });
  const prop = await s.owner("POST", `${base}/topics/${disc.body.topic.num}/proposals`, { title: "три шага" });
  assert.equal(prop.status, 201, JSON.stringify(prop.body));
  const d = disc.body.topic.num;
  const vera = s.as(s.vera);
  for (const [method, url, body] of [
    ["GET", base, undefined],
    ["GET", `${base}/topics`, undefined],
    ["GET", `${base}/topics/${d}`, undefined],
    ["POST", `${base}/topics`, { kind: "case", title: "x" }],
    ["POST", `${base}/topics/${d}/proposals`, { title: "y" }],
    ["POST", `${base}/proposals/${prop.body.id}/vote`, { value: 1 }],
    ["POST", `${base}/topics/${d}/case`, { action: "take" }],
    ["POST", `${base}/topics/${d}/accept`, { next: "none" }],
    ["POST", `${base}/topics/${d}/rework`, { comment: "z" }],
    ["POST", `${base}/topics/${d}/drop`, { reason: "z" }],
  ] as const) {
    const r = await vera(method, url, body);
    assert.equal(r.status, 404, `${method} ${url}: ${JSON.stringify(r.body)}`);
  }
  // в своём проекте Вера создаёт тему от себя
  const own = await vera("POST", `/api/projects/${s.pb}/room/topics`, { kind: "case", title: "своё" });
  assert.equal(own.status, 201, JSON.stringify(own.body));
  assert.equal(own.body.topic.author, `user:${s.vera}`);
});

test("участник проекта, которого нет в комнате, тему не создаёт: 403 от комнаты, а не запись от владельца", async (t) => {
  const s = await setup(t);
  s.db.prepare("DELETE FROM room_members WHERE user_id = ?").run(s.gleb);
  const r = await s.as(s.gleb)("POST", `/api/projects/${s.pa}/room/topics`, { kind: "case", title: "x" });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(r.body.message, new RegExp(`user:${s.gleb} не участник комнаты`));
  assert.equal(getTopicByNum(s.db, s.room.id, 1), undefined);
});
