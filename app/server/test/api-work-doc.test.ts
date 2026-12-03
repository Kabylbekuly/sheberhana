import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApiErrorSchema,
  CreateKbPageSchema,
  CreateProjectSchema,
  DocMarginSchema,
  KB_OWNER,
  WORK_DOC_INBOX_TITLE,
  WorkDocListItemSchema,
  WorkDocSchema,
} from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { docAuthor } from "../src/api/work-doc.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { userAccess, userRoute } from "../src/auth/permissions.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { getVersion } from "../src/db/kb.ts";
import { insertProject } from "../src/db/projects.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { nowSecond } from "../src/core/time.ts";
import { insertPairSession } from "../src/db/pair.ts";
import { createPage, trashPage } from "../src/kb/pages.ts";
import { SESSION_COOKIE } from "../src/token.ts";
import { insertDocLink } from "../src/workdoc/links.ts";

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;
const T0 = "2026-12-02 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  const off = bus.on((e) => events.push(e));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/Users/owner/${name}`, check: "npm test", review: false }), "2026-12-02 10:00").id;
  const pa = project("alpha");
  const pb = project("beta");

  const anya = createUser(db, { name: "Аня", time: T0 });
  const borya = createUser(db, { name: "Боря", time: T0 });
  const vera = createUser(db, { name: "Вера", time: T0 });
  ensureProjectMember(db, { project_id: pa, user_id: anya.id, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pa, user_id: borya.id, role: "viewer", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pb, user_id: vera.id, role: "member", time: T0, added_by: 1 });

  const owner = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : undefined };
  };

  const loginUser = async (userId: number) => {
    const { code } = issueLoginCode(db, userId, Date.now());
    const res = await app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Test" } });
    assert.equal(res.statusCode, 302, res.body);
    const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(res.headers["set-cookie"]));
    assert.ok(m, String(res.headers["set-cookie"]));
    const secret = m[1]!;
    return async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
      const r = await app.inject({
        method,
        url,
        headers: { host: HOST, origin: SITE, cookie: `${USER_COOKIE}=${secret}` },
        ...(payload !== undefined ? { payload: payload as object } : {}),
      });
      return { status: r.statusCode, body: r.body ? (JSON.parse(r.body) as unknown) : undefined };
    };
  };

  return { db, bus, events, off, app, pa, pb, anya: anya.id, borya: borya.id, vera: vera.id, owner, loginUser };
}

test("владелец: список с «Входящими» без дубля → создание → чтение → сохранение → 409 → поля с задачами", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });

  // Первый GET создаёт «Входящие» и шлёт kb.changed
  const list1 = await s.owner("GET", `/api/projects/${s.pa}/docs`);
  assert.equal(list1.status, 200);
  const items1 = WorkDocListItemSchema.array().parse(list1.body);
  assert.equal(items1.length, 1);
  assert.equal(items1[0]!.title, WORK_DOC_INBOX_TITLE);
  assert.equal(items1[0]!.links, 0);
  assert.equal(items1[0]!.updated_by, KB_OWNER);
  assert.deepEqual(s.events, [{ type: "kb.changed", project_id: s.pa, page_id: items1[0]!.id }]);

  // Повторный GET не создаёт второй документ и не шлёт событие
  s.events.length = 0;
  const list2 = await s.owner("GET", `/api/projects/${s.pa}/docs`);
  assert.equal(list2.status, 200);
  const items2 = WorkDocListItemSchema.array().parse(list2.body);
  assert.deepEqual(
    items2.map((d) => [d.id, d.title]),
    [[items1[0]!.id, WORK_DOC_INBOX_TITLE]],
  );
  assert.deepEqual(s.events, []);

  // Создание документа → 201 + kb.changed
  const createdRes = await s.owner("POST", `/api/projects/${s.pa}/docs`, { title: "План запуска" });
  assert.equal(createdRes.status, 201);
  const created = WorkDocSchema.parse(createdRes.body);
  assert.equal(created.project_id, s.pa);
  assert.equal(created.title, "План запуска");
  assert.equal(created.body, "");
  assert.equal(created.version, 1);
  assert.equal(created.updated_by, KB_OWNER);
  assert.deepEqual(s.events, [{ type: "kb.changed", project_id: s.pa, page_id: created.id }]);

  // Чтение документа
  const readRes = await s.owner("GET", `/api/projects/${s.pa}/docs/${created.id}`);
  assert.equal(readRes.status, 200);
  assert.deepEqual(WorkDocSchema.parse(readRes.body), created);

  // Сохранение текста и заголовка → версия 2 + kb.changed
  s.events.length = 0;
  const saveRes = await s.owner("PUT", `/api/projects/${s.pa}/docs/${created.id}`, {
    body: "Первый абзац\n\nВторой абзац",
    base_version: 1,
    title: "План запуска v2",
  });
  assert.equal(saveRes.status, 200);
  const saved = WorkDocSchema.parse(saveRes.body);
  assert.equal(saved.version, 2);
  assert.equal(saved.title, "План запуска v2");
  assert.equal(saved.body, "Первый абзац\n\nВторой абзац");
  assert.equal(saved.updated_by, KB_OWNER);
  assert.deepEqual(s.events, [{ type: "kb.changed", project_id: s.pa, page_id: created.id }]);

  // Конфликт версии (base_version = 1 при текущей 2) → 409, текст не меняется, события нет
  s.events.length = 0;
  const conflict = await s.owner("PUT", `/api/projects/${s.pa}/docs/${created.id}`, {
    body: "Чужая правка",
    base_version: 1,
  });
  assert.equal(conflict.status, 409);
  const err = ApiErrorSchema.parse(conflict.body);
  assert.equal(err.error, "conflict");
  assert.deepEqual(s.events, []);
  const afterConflict = WorkDocSchema.parse((await s.owner("GET", `/api/projects/${s.pa}/docs/${created.id}`)).body);
  assert.equal(afterConflict.version, 2);
  assert.equal(afterConflict.body, "Первый абзац\n\nВторой абзац");

  // Поля: пусто → добавляем связи с задачей и без задачи → margin отдаёт связи и снимок задачи
  const emptyMargin = await s.owner("GET", `/api/projects/${s.pa}/docs/${created.id}/margin`);
  assert.equal(emptyMargin.status, 200);
  assert.deepEqual(DocMarginSchema.parse(emptyMargin.body), { links: [] });

  const taskRes = await s.owner("POST", `/api/projects/${s.pa}/tasks`, {
    id: "SPR-54-SERVER-SAMPLE",
    title: "Сделать API",
    area: "SERVER",
    priority: "P1",
    scope: ["app/server/src/x.ts"],
  });
  assert.equal(taskRes.status, 201);

  const linkWithTask = insertDocLink(s.db, {
    project_id: s.pa,
    page_id: created.id,
    anchor: "SPR-54-SERVER-SAMPLE",
    kind: "task",
    status: "created",
    task_id: "SPR-54-SERVER-SAMPLE",
    author: KB_OWNER,
    excerpt: "Первый абзац",
    variant: { kind: "task", title: "Сделать API", summary: "Описание" },
  });
  const linkPending = insertDocLink(s.db, {
    project_id: s.pa,
    page_id: created.id,
    kind: "task",
    status: "queued",
    author: `user:${s.anya}`,
    excerpt: "Второй абзац",
    variant: { kind: "task", title: "Ещё задача", summary: "Черновик" },
  });

  const marginRes = await s.owner("GET", `/api/projects/${s.pa}/docs/${created.id}/margin`);
  assert.equal(marginRes.status, 200);
  const margin = DocMarginSchema.parse(marginRes.body);
  assert.equal(margin.links.length, 2);
  assert.equal(margin.links[0]!.id, linkWithTask.id);
  assert.deepEqual(margin.links[0]!.task, {
    id: "SPR-54-SERVER-SAMPLE",
    title: "Сделать API",
    status: "new",
    owner: null,
  });
  assert.equal(margin.links[1]!.id, linkPending.id);
  assert.equal(margin.links[1]!.author_name, "Аня");
  assert.equal(margin.links[1]!.task, null);

  // Список показывает 2 документа и число связей у второго
  const list3 = WorkDocListItemSchema.array().parse((await s.owner("GET", `/api/projects/${s.pa}/docs`)).body);
  assert.deepEqual(
    list3.map((d) => [d.id, d.links]),
    [
      [items1[0]!.id, 0],
      [created.id, 2],
    ],
  );
});

test("ошибки: нечисловые и чужие :pid/:id, обычная страница БЗ и корзина — 404; неверное тело — 400", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });

  const doc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pa}/docs`, { title: "Рабочий" })).body);
  const kbPage = createPage(s.db, s.pa, CreateKbPageSchema.parse({ title: "Обычная страница БЗ", body: "текст" }), {
    name: KB_OWNER,
    kind: "owner",
  });
  const trashedDoc = WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pa}/docs`, { title: "Удалённый" })).body);
  trashPage(s.db, s.pa, trashedDoc.id, { name: KB_OWNER, kind: "owner" });

  // Нечисловой и несуществующий :pid
  for (const badPid of ["abc", "9999"]) {
    assert.equal((await s.owner("GET", `/api/projects/${badPid}/docs`)).status, 404);
    assert.equal((await s.owner("POST", `/api/projects/${badPid}/docs`, { title: "x" })).status, 404);
    assert.equal((await s.owner("GET", `/api/projects/${badPid}/docs/${doc.id}`)).status, 404);
    assert.equal((await s.owner("PUT", `/api/projects/${badPid}/docs/${doc.id}`, { body: "x", base_version: 1 })).status, 404);
    assert.equal((await s.owner("GET", `/api/projects/${badPid}/docs/${doc.id}/margin`)).status, 404);
  }

  // Нечисловой, несуществующий :id, обычная страница БЗ и документ из корзины
  for (const badId of ["abc", "9999", String(kbPage.id), String(trashedDoc.id)]) {
    assert.equal((await s.owner("GET", `/api/projects/${s.pa}/docs/${badId}`)).status, 404, `GET ${badId}`);
    assert.equal((await s.owner("PUT", `/api/projects/${s.pa}/docs/${badId}`, { body: "x", base_version: 1 })).status, 404, `PUT ${badId}`);
    assert.equal((await s.owner("GET", `/api/projects/${s.pa}/docs/${badId}/margin`)).status, 404, `margin ${badId}`);
  }

  // Документ чужого проекта
  assert.equal((await s.owner("GET", `/api/projects/${s.pb}/docs/${doc.id}`)).status, 404);
  assert.equal((await s.owner("PUT", `/api/projects/${s.pb}/docs/${doc.id}`, { body: "x", base_version: 1 })).status, 404);
  assert.equal((await s.owner("GET", `/api/projects/${s.pb}/docs/${doc.id}/margin`)).status, 404);

  // Обычная страница БЗ и удалённый документ не попадают в список документов
  const list = WorkDocListItemSchema.array().parse((await s.owner("GET", `/api/projects/${s.pa}/docs`)).body);
  assert.deepEqual(
    list.map((d) => d.id),
    [doc.id],
  );

  // Неверные тела → 400
  for (const badCreate of [{}, { title: "" }, { title: "   " }, { title: "Ок", author: "owner" }]) {
    assert.equal((await s.owner("POST", `/api/projects/${s.pa}/docs`, badCreate)).status, 400, JSON.stringify(badCreate));
  }
  for (const badSave of [
    {},
    { body: "x" },
    { body: "x", base_version: 0 },
    { body: "x", base_version: 1, title: "  " },
    { body: "x", base_version: 1, updated_by: "owner" },
  ]) {
    assert.equal((await s.owner("PUT", `/api/projects/${s.pa}/docs/${doc.id}`, badSave)).status, 400, JSON.stringify(badSave));
  }
});

test("права людей: участник пишет от user:<id>, наблюдатель только читает (403 на запись), не участник — 404", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });

  const anya = await s.loginUser(s.anya); // member в alpha
  const borya = await s.loginUser(s.borya); // viewer в alpha
  const vera = await s.loginUser(s.vera); // member в beta (не участник alpha)

  // Участник читает список (создаются «Входящие») и создаёт свой документ
  const listAnya = await anya("GET", `/api/projects/${s.pa}/docs`);
  assert.equal(listAnya.status, 200);
  const inbox = WorkDocListItemSchema.array().parse(listAnya.body)[0]!;
  assert.equal(inbox.title, WORK_DOC_INBOX_TITLE);

  const createdRes = await anya("POST", `/api/projects/${s.pa}/docs`, { title: "Заметки Ани" });
  assert.equal(createdRes.status, 201);
  const created = WorkDocSchema.parse(createdRes.body);
  assert.equal(created.updated_by, `user:${s.anya}`);
  assert.equal(created.updated_by_name, "Аня");
  assert.equal(getVersion(s.db, created.id, 1)?.author, `user:${s.anya}`);

  // Участник сохраняет документ — в версии и ответе автор user:<id>, а не owner
  const savedRes = await anya("PUT", `/api/projects/${s.pa}/docs/${created.id}`, {
    body: "Текст от Ани",
    base_version: 1,
  });
  assert.equal(savedRes.status, 200);
  const saved = WorkDocSchema.parse(savedRes.body);
  assert.equal(saved.version, 2);
  assert.equal(saved.updated_by, `user:${s.anya}`);
  assert.equal(saved.updated_by_name, "Аня");
  const v2 = getVersion(s.db, created.id, 2);
  assert.equal(v2?.author, `user:${s.anya}`);
  assert.equal(v2?.author_kind, "owner"); // kind в kb — «человек»; кто именно — в author
  assert.equal(v2?.body, "Текст от Ани");

  // Участник читает документ и поля
  assert.equal((await anya("GET", `/api/projects/${s.pa}/docs/${created.id}`)).status, 200);
  assert.equal((await anya("GET", `/api/projects/${s.pa}/docs/${created.id}/margin`)).status, 200);

  // Наблюдатель читает всё (200), но POST и PUT — 403, документ не меняется
  assert.equal((await borya("GET", `/api/projects/${s.pa}/docs`)).status, 200);
  assert.equal((await borya("GET", `/api/projects/${s.pa}/docs/${created.id}`)).status, 200);
  assert.equal((await borya("GET", `/api/projects/${s.pa}/docs/${created.id}/margin`)).status, 200);
  assert.equal((await borya("POST", `/api/projects/${s.pa}/docs`, { title: "Нельзя" })).status, 403);
  assert.equal((await borya("PUT", `/api/projects/${s.pa}/docs/${created.id}`, { body: "Сломал", base_version: 2 })).status, 403);
  const intact = WorkDocSchema.parse((await s.owner("GET", `/api/projects/${s.pa}/docs/${created.id}`)).body);
  assert.equal(intact.version, 2);
  assert.equal(intact.body, "Текст от Ани");

  // Не участник проекта alpha — 404 на чтение и запись
  assert.equal((await vera("GET", `/api/projects/${s.pa}/docs`)).status, 404);
  assert.equal((await vera("POST", `/api/projects/${s.pa}/docs`, { title: "Чужой" })).status, 404);
  assert.equal((await vera("GET", `/api/projects/${s.pa}/docs/${created.id}`)).status, 404);
  assert.equal((await vera("PUT", `/api/projects/${s.pa}/docs/${created.id}`, { body: "Чужой", base_version: 2 })).status, 404);
  assert.equal((await vera("GET", `/api/projects/${s.pa}/docs/${created.id}/margin`)).status, 404);

  // Зарезервированные маршруты ⌘K (suggest, choose) в USER_ROUTES — только member
  for (const suffix of ["suggest", "choose"]) {
    const url = `/api/projects/:pid/docs/:id/${suffix}`;
    assert.equal(userRoute("POST", url)?.need, "member");
    assert.deepEqual(userAccess(s.db, s.anya, "POST", url, { pid: String(s.pa), id: String(created.id) }), { ok: true });
    assert.equal(userAccess(s.db, s.borya, "POST", url, { pid: String(s.pa), id: String(created.id) }).ok, false);
    const viewerDeny = userAccess(s.db, s.borya, "POST", url, { pid: String(s.pa), id: String(created.id) });
    assert.equal(!viewerDeny.ok && viewerDeny.status, 403);
    const outsiderDeny = userAccess(s.db, s.vera, "POST", url, { pid: String(s.pa), id: String(created.id) });
    assert.equal(!outsiderDeny.ok && outsiderDeny.status, 404);
  }
});

test("GET списка: наблюдатель и телефон не создают «Входящие» и не шлют kb.changed, участник создаёт", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });
  const pages = () => (s.db.prepare("SELECT COUNT(*) AS n FROM kb_pages").get() as { n: number }).n;
  const before = pages();

  // Наблюдатель: пустой список, база не растёт, событий нет
  const borya = await s.loginUser(s.borya);
  s.events.length = 0;
  const viewerList = await borya("GET", `/api/projects/${s.pa}/docs`);
  assert.equal(viewerList.status, 200);
  assert.deepEqual(viewerList.body, []);
  assert.equal(pages(), before);
  assert.deepEqual(
    s.events.filter((e) => e.type === "kb.changed"),
    [],
  );

  // Телефон (сессия пары): тоже только читает
  const secret = "phone-secret-token";
  insertPairSession(s.db, secret, nowSecond(new Date()), "PhoneTest");
  const phone = await s.app.inject({
    method: "GET",
    url: `/api/projects/${s.pa}/docs`,
    headers: { host: HOST, cookie: `${SESSION_COOKIE}=${secret}` },
  });
  assert.equal(phone.statusCode, 200, phone.body);
  assert.deepEqual(JSON.parse(phone.body), []);
  assert.equal(pages(), before);
  assert.deepEqual(
    s.events.filter((e) => e.type === "kb.changed"),
    [],
  );

  // Участник (member): «Входящие» создаются один раз
  const anya = await s.loginUser(s.anya);
  const memberList = await anya("GET", `/api/projects/${s.pa}/docs`);
  assert.equal(memberList.status, 200);
  const items = WorkDocListItemSchema.array().parse(memberList.body);
  assert.deepEqual(
    items.map((d) => d.title),
    [WORK_DOC_INBOX_TITLE],
  );
  assert.equal(pages(), before + 1);
  assert.deepEqual(
    s.events.filter((e) => e.type === "kb.changed"),
    [{ type: "kb.changed", project_id: s.pa, page_id: items[0]!.id }],
  );

  // Теперь наблюдатель видит «Входящие», но ничего не создаёт
  s.events.length = 0;
  const viewerAgain = WorkDocListItemSchema.array().parse((await borya("GET", `/api/projects/${s.pa}/docs`)).body);
  assert.deepEqual(
    viewerAgain.map((d) => d.id),
    [items[0]!.id],
  );
  assert.equal(pages(), before + 1);
  assert.deepEqual(s.events, []);
});

test("docAuthor: человек (владелец, участник, телефон) — kind owner, агент и MCP — kind agent; имя — actorWho", () => {
  assert.deepEqual(docAuthor({ kind: "owner", user_id: 1, name: "Владелец" }), { name: "owner", kind: "owner" });
  assert.deepEqual(docAuthor({ kind: "user", user_id: 7, name: "Аня" }), { name: "user:7", kind: "owner" });
  assert.equal(docAuthor({ kind: "phone", user_id: 1, name: "Владелец" }).kind, "owner");
  assert.deepEqual(docAuthor({ kind: "agent", name: "senior-dev" }), { name: "agent:senior-dev", kind: "agent" });
  assert.deepEqual(docAuthor({ kind: "mcp", name: "MCP" }), { name: "mcp", kind: "agent" });
});
