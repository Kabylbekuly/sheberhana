import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateKbPageSchema,
  CreateProjectSchema,
  DocEntrySchema,
  KB_OWNER,
  KbPageSchema,
  WORK_DOC_INBOX_TITLE,
  WorkDocSchema,
} from "@sheberhana/shared";
import type { DocVariant, ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { DOC_TRASHED_ERROR } from "../src/api/work-doc.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { userRoute } from "../src/auth/permissions.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertPairSession } from "../src/db/pair.ts";
import { insertProject } from "../src/db/projects.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { createPage, listTrash } from "../src/kb/pages.ts";
import { SESSION_COOKIE } from "../src/token.ts";
import { kickQueue } from "../src/workdoc/choose.ts";
import type { ChooseDeps } from "../src/workdoc/choose.ts";
import { getDocLink, insertDocLink } from "../src/workdoc/links.ts";
import { createWorkDoc } from "../src/workdoc/store.ts";

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;
const T0 = "2026-12-03 10:00:00";
const OWNER = { name: KB_OWNER, kind: "owner" as const };
const VARIANT: DocVariant = { kind: "task", title: "Экспорт", summary: "кнопка" };

type Method = "GET" | "POST" | "PUT" | "DELETE";
type Res = { status: number; body: unknown };

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  const off = bus.on((e) => events.push(e));
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/Users/owner/${name}`, check: "npm test", review: false }), "2026-12-03 10:00").id;
  const pa = project("alpha");
  const pb = project("beta");
  const anya = createUser(db, { name: "Аня", time: T0 }).id;
  const borya = createUser(db, { name: "Боря", time: T0 }).id;
  const vera = createUser(db, { name: "Вера", time: T0 }).id;
  ensureProjectMember(db, { project_id: pa, user_id: anya, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pa, user_id: borya, role: "viewer", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pb, user_id: vera, role: "member", time: T0, added_by: 1 });

  const parse = (body: string): unknown => (body ? (JSON.parse(body) as unknown) : undefined);
  const owner = async (method: Method, url: string, payload?: unknown): Promise<Res> => {
    const r = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: r.statusCode, body: parse(r.body) };
  };
  const loginUser = async (userId: number) => {
    const { code } = issueLoginCode(db, userId, Date.now());
    const res = await app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Test" } });
    assert.equal(res.statusCode, 302, res.body);
    const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(res.headers["set-cookie"]));
    assert.ok(m);
    const secret = m[1]!;
    return async (method: Method, url: string): Promise<Res> => {
      const r = await app.inject({ method, url, headers: { host: HOST, origin: SITE, cookie: `${USER_COOKIE}=${secret}` } });
      return { status: r.statusCode, body: parse(r.body) };
    };
  };
  const phone = async (method: Method, url: string): Promise<Res> => {
    const secret = "phone-secret-token";
    if (!db.prepare("SELECT 1 FROM pair_sessions LIMIT 1").get()) insertPairSession(db, secret, nowSecond(new Date()), "PhoneTest");
    const r = await app.inject({ method, url, headers: { host: HOST, origin: SITE, cookie: `${SESSION_COOKIE}=${secret}` } });
    return { status: r.statusCode, body: parse(r.body) };
  };
  return { db, bus, events, off, app, pa, pb, anya, borya, vera, owner, loginUser, phone };
}

function link(pid: number, pageId: number, status: "queued" | "planning") {
  return { project_id: pid, page_id: pageId, kind: "task" as const, status, author: KB_OWNER, excerpt: "абзац", variant: VARIANT };
}

test("GET …/docs/entries: документы и страницы БЗ с видом и kind; корзина и чужой проект — нет; «Входящие» у пустого", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });
  const req = createPage(s.db, s.pa, CreateKbPageSchema.parse({ title: "Требования", kind: "requirements" }), OWNER);
  const doc = createWorkDoc(s.db, s.pa, "План", OWNER);
  const gone = createWorkDoc(s.db, s.pa, "Старый", OWNER);
  assert.equal((await s.owner("DELETE", `/api/projects/${s.pa}/docs/${gone.id}`)).status, 200);
  createPage(s.db, s.pb, CreateKbPageSchema.parse({ title: "Чужая" }), OWNER);
  s.events.length = 0;

  const res = await s.owner("GET", `/api/projects/${s.pa}/docs/entries`);
  assert.equal(res.status, 200);
  const list = DocEntrySchema.array().parse(res.body);
  assert.deepEqual(
    list.map((e) => [e.id, e.view, e.kind]),
    [
      [req.id, "page", "requirements"],
      [doc.id, "doc", "free"],
    ],
  );
  assert.deepEqual(s.events, [], "живой документ есть — «Входящие» не создаются");

  // GET …/docs/<id> рядом со статическим entries работает как раньше
  const one = await s.owner("GET", `/api/projects/${s.pa}/docs/${doc.id}`);
  assert.equal(one.status, 200);
  assert.equal(WorkDocSchema.parse(one.body).title, "План");

  // У проекта без документов владелец получает «Входящие» и kb.changed
  const empty = await s.owner("GET", `/api/projects/${s.pb}/docs/entries`);
  assert.equal(empty.status, 200);
  const emptyList = DocEntrySchema.array().parse(empty.body);
  const inbox = emptyList.find((e) => e.view === "doc");
  assert.ok(inbox);
  assert.equal(inbox.title, WORK_DOC_INBOX_TITLE);
  assert.deepEqual(emptyList.map((e) => e.view).sort(), ["doc", "page"]);
  assert.deepEqual(s.events, [{ type: "kb.changed", project_id: s.pb, page_id: inbox.id }]);

  // нечисловой и несуществующий проект — 404
  assert.equal((await s.owner("GET", `/api/projects/x/docs/entries`)).status, 404);
  assert.equal((await s.owner("GET", `/api/projects/999/docs/entries`)).status, 404);
});

test("GET …/docs/entries: участник и наблюдатель читают, не участник — 404, телефон читает; наблюдатель и телефон не создают «Входящие»", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });
  const url = `/api/projects/${s.pa}/docs/entries`;
  assert.deepEqual(userRoute("GET", "/api/projects/:pid/docs/entries")?.need, "viewer");

  const page = createPage(s.db, s.pa, CreateKbPageSchema.parse({ title: "Страница" }), OWNER);
  const borya = await s.loginUser(s.borya);
  const viewer = await borya("GET", url);
  assert.equal(viewer.status, 200);
  assert.deepEqual(
    DocEntrySchema.array().parse(viewer.body).map((e) => [e.id, e.view]),
    [[page.id, "page"]],
  );
  const ph = await s.phone("GET", url);
  assert.equal(ph.status, 200, JSON.stringify(ph.body));
  assert.deepEqual(
    DocEntrySchema.array().parse(ph.body).map((e) => e.id),
    [page.id],
  );
  assert.equal(s.events.length, 0, "наблюдатель и телефон ничего не создают");

  const vera = await s.loginUser(s.vera);
  assert.equal((await vera("GET", url)).status, 404);

  const anya = await s.loginUser(s.anya);
  const member = await anya("GET", url);
  assert.equal(member.status, 200);
  const items = DocEntrySchema.array().parse(member.body);
  assert.deepEqual(
    items.map((e) => [e.view, e.title]),
    [
      ["page", "Страница"],
      ["doc", WORK_DOC_INBOX_TITLE],
    ],
  );
  assert.equal(s.events.filter((e) => e.type === "kb.changed").length, 1);
});

test("DELETE …/docs/:id владельцем: корзина БЗ, kb.changed, queued → failed, planning цел, kickQueue молчит; restore — снова документ", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });
  const doc = createWorkDoc(s.db, s.pa, "План", OWNER);
  const keep = createWorkDoc(s.db, s.pa, "Другой", OWNER);
  const queued = insertDocLink(s.db, link(s.pa, doc.id, "queued"));
  const planning = insertDocLink(s.db, link(s.pa, doc.id, "planning"));
  s.events.length = 0;

  const del = await s.owner("DELETE", `/api/projects/${s.pa}/docs/${doc.id}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  const trashed = KbPageSchema.parse(del.body);
  assert.equal(trashed.id, doc.id);
  assert.notEqual(trashed.deleted, null);
  assert.deepEqual(s.events, [{ type: "kb.changed", project_id: s.pa, page_id: doc.id }]);
  assert.deepEqual(
    listTrash(s.db, s.pa).map((p) => p.id),
    [doc.id],
  );

  const q = getDocLink(s.db, s.pa, queued.id);
  assert.equal(q.status, "failed");
  assert.equal(q.error, DOC_TRASHED_ERROR);
  assert.equal(DOC_TRASHED_ERROR, "документ в корзине");
  assert.equal(getDocLink(s.db, s.pa, planning.id).status, "planning");

  const deps: ChooseDeps = {
    db: s.db,
    bus: s.bus,
    board: { note: () => assert.fail("заметка не нужна") } as unknown as ChooseDeps["board"],
    planner: { startQuickTask: async () => assert.fail("планировщик по документу в корзине") },
  };
  assert.equal(await kickQueue(deps, s.pa), null);

  // документа больше нет ни в списке, ни по id; повторный DELETE — 404
  const entries = DocEntrySchema.array().parse((await s.owner("GET", `/api/projects/${s.pa}/docs/entries`)).body);
  assert.deepEqual(
    entries.map((e) => e.id),
    [keep.id],
  );
  assert.equal((await s.owner("GET", `/api/projects/${s.pa}/docs/${doc.id}`)).status, 404);
  assert.equal((await s.owner("DELETE", `/api/projects/${s.pa}/docs/${doc.id}`)).status, 404);

  // restore через базу знаний возвращает документ документом
  const restored = await s.owner("POST", `/api/projects/${s.pa}/kb/pages/${doc.id}/restore`);
  assert.equal(restored.status, 200);
  const back = await s.owner("GET", `/api/projects/${s.pa}/docs/${doc.id}`);
  assert.equal(back.status, 200);
  assert.equal(WorkDocSchema.parse(back.body).title, "План");
  const view = s.db.prepare("SELECT view FROM kb_pages WHERE id = ?").get(doc.id);
  assert.equal(view?.view, "doc");
});

test("DELETE …/docs/:id: документ с подстраницей — обе в корзине, queued-связи подстраницы тоже failed", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });
  const doc = createWorkDoc(s.db, s.pa, "План", OWNER);
  const sub = createPage(s.db, s.pa, CreateKbPageSchema.parse({ title: "Под", parent_id: doc.id }), OWNER);
  const subQ = insertDocLink(s.db, link(s.pa, sub.id, "queued"));
  assert.equal((await s.owner("DELETE", `/api/projects/${s.pa}/docs/${doc.id}`)).status, 200);
  assert.deepEqual(
    listTrash(s.db, s.pa)
      .map((p) => p.id)
      .sort((a, b) => a - b),
    [doc.id, sub.id],
  );
  assert.equal(getDocLink(s.db, s.pa, subQ.id).status, "failed");
});

test("DELETE …/docs/:id: участник, наблюдатель, не участник и телефон — отказ, ничего не удалено; страница БЗ, чужой и битый id — 404", async (t) => {
  const s = setup();
  t.after(async () => {
    s.off();
    await s.app.close();
  });
  const doc = createWorkDoc(s.db, s.pa, "План", OWNER);
  const q = insertDocLink(s.db, link(s.pa, doc.id, "queued"));
  const page = createPage(s.db, s.pa, CreateKbPageSchema.parse({ title: "Страница БЗ" }), OWNER);
  const foreign = createWorkDoc(s.db, s.pb, "Чужой", OWNER);
  const url = `/api/projects/${s.pa}/docs/${doc.id}`;
  assert.equal(userRoute("DELETE", "/api/projects/:pid/docs/:id"), undefined);

  const anya = await s.loginUser(s.anya);
  assert.equal((await anya("DELETE", url)).status, 403);
  const borya = await s.loginUser(s.borya);
  assert.equal((await borya("DELETE", url)).status, 403);
  const vera = await s.loginUser(s.vera);
  assert.ok([403, 404].includes((await vera("DELETE", url)).status));
  assert.equal((await s.phone("DELETE", url)).status, 403);
  assert.deepEqual(listTrash(s.db, s.pa), []);
  assert.equal(getDocLink(s.db, s.pa, q.id).status, "queued");
  assert.deepEqual(s.events, []);

  assert.equal((await s.owner("DELETE", `/api/projects/${s.pa}/docs/${page.id}`)).status, 404);
  assert.equal((await s.owner("DELETE", `/api/projects/${s.pa}/docs/${foreign.id}`)).status, 404);
  assert.equal((await s.owner("DELETE", `/api/projects/${s.pa}/docs/abc`)).status, 404);
  assert.equal((await s.owner("DELETE", `/api/projects/999/docs/${doc.id}`)).status, 404);
  assert.deepEqual(listTrash(s.db, s.pa), []);
  assert.deepEqual(listTrash(s.db, s.pb), []);
  assert.deepEqual(s.events, []);
});
