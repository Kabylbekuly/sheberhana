import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiErrorSchema, CreateKbPageSchema, CreateProjectSchema, DocChooseResultSchema, KB_OWNER, WorkDocSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { createPage } from "../src/kb/pages.ts";
import { listPageLinks } from "../src/workdoc/links.ts";

const TOKEN = "t".repeat(64);
const HOST = "mac.tail1234.ts.net";
const SITE = `https://${HOST}`;
const T0 = "2026-12-02 10:00:00";

type Method = "GET" | "POST";
type Res = { status: number; body: unknown };

/** plans: папка планов есть (планировщик есть, движков нет) или нет (планирование не настроено). */
function setup(t: { after: (fn: () => Promise<void> | void) => void }, opts: { plans: boolean }) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  const off = bus.on((e) => events.push(e));
  const root = opts.plans ? fs.mkdtempSync(path.join(os.tmpdir(), "sheber-doc-choose-")) : undefined;
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    bus,
    ...(root ? { plansDir: path.join(root, "plans") } : {}),
    afterClose: () => db.close(),
  });
  t.after(async () => {
    off();
    await app.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/Users/owner/${name}`, check: "npm test", review: false }), "2026-12-02 10:00").id;
  const pa = project("alpha");
  const pb = project("beta");
  const anya = createUser(db, { name: "Аня", time: T0 });
  const borya = createUser(db, { name: "Боря", time: T0 });
  ensureProjectMember(db, { project_id: pa, user_id: anya.id, role: "member", time: T0, added_by: 1 });
  ensureProjectMember(db, { project_id: pa, user_id: borya.id, role: "viewer", time: T0, added_by: 1 });

  const owner = async (method: Method, url: string, payload?: unknown): Promise<Res> => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as unknown) : undefined };
  };

  // вход человека — как в api-login.test.ts: код → /login/<код> → кука сессии
  const loginUser = async (userId: number) => {
    const { code } = issueLoginCode(db, userId, Date.now());
    const res = await app.inject({ url: `/login/${code}`, headers: { host: HOST, "user-agent": "Test" } });
    assert.equal(res.statusCode, 302, res.body);
    const m = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(res.headers["set-cookie"]));
    assert.ok(m, String(res.headers["set-cookie"]));
    const secret = m[1]!;
    return async (method: Method, url: string, payload?: unknown): Promise<Res> => {
      const r = await app.inject({
        method,
        url,
        headers: { host: HOST, origin: SITE, cookie: `${USER_COOKIE}=${secret}` },
        ...(payload !== undefined ? { payload: payload as object } : {}),
      });
      return { status: r.statusCode, body: r.body ? (JSON.parse(r.body) as unknown) : undefined };
    };
  };

  return { db, events, pa, pb, anya: anya.id, borya: borya.id, owner, loginUser };
}

const TASK_VARIANT = { kind: "task", title: "Экспорт отчёта", summary: "CSV" };

async function newDoc(s: ReturnType<typeof setup>) {
  return WorkDocSchema.parse((await s.owner("POST", `/api/projects/${s.pa}/docs`, { title: "План релиза" })).body);
}

async function newTask(s: ReturnType<typeof setup>, id: string) {
  const res = await s.owner("POST", `/api/projects/${s.pa}/tasks`, { id, title: "Экспорт", area: "SERVER", priority: "P1", scope: ["app/x.ts"] });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

test("владелец: task → 201 и ключ link-<id>, kb.changed; append → 201 и ID задачи", async (t) => {
  const s = setup(t, { plans: true });
  const doc = await newDoc(s);
  await newTask(s, "SPR-1-SERVER-EXPORT");
  s.events.length = 0;

  const res = await s.owner("POST", `/api/projects/${s.pa}/docs/${doc.id}/choose`, { text: "Нужна выгрузка", variant: TASK_VARIANT });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const out = DocChooseResultSchema.parse(res.body);
  assert.equal(out.anchor, `link-${out.link.id}`);
  assert.equal(out.link.author, KB_OWNER);
  assert.equal(out.link.page_id, doc.id);
  // движков в сервисе нет — быстрая задача не запустилась, связь помечена failed с причиной
  assert.equal(out.link.status, "failed");
  assert.ok(out.link.error && out.link.error.length > 0);
  assert.ok(s.events.some((e) => e.type === "kb.changed" && e.project_id === s.pa && e.page_id === doc.id));

  s.events.length = 0;
  const app = await s.owner("POST", `/api/projects/${s.pa}/docs/${doc.id}/choose`, {
    text: "Добавить заголовки",
    variant: { kind: "append", title: "Дополнить", summary: "", task_id: "SPR-1-SERVER-EXPORT" },
  });
  assert.equal(app.status, 201, JSON.stringify(app.body));
  const appended = DocChooseResultSchema.parse(app.body);
  assert.equal(appended.anchor, "SPR-1-SERVER-EXPORT");
  assert.equal(appended.link.status, "created");
  assert.ok(s.events.some((e) => e.type === "kb.changed" && e.page_id === doc.id));
  assert.ok(s.events.some((e) => e.type === "task.event" && e.task_id === "SPR-1-SERVER-EXPORT" && e.event.who === KB_OWNER));

  // повтор того же выбора (двойной клик) — 200, та же связь, без поля reused, вторая заметка не пишется
  s.events.length = 0;
  const repeat = await s.owner("POST", `/api/projects/${s.pa}/docs/${doc.id}/choose`, {
    text: "Добавить заголовки",
    variant: { kind: "append", title: "Дополнить", summary: "", task_id: "SPR-1-SERVER-EXPORT" },
  });
  assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
  assert.deepEqual(Object.keys(repeat.body as object).sort(), ["anchor", "link"]);
  assert.equal(DocChooseResultSchema.parse(repeat.body).link.id, appended.link.id);
  assert.ok(!s.events.some((e) => e.type === "task.event"));
});

test("ошибки: лишнее поле и clarify — 400; не-документ и чужой проект — 404; без планировщика task — 409", async (t) => {
  const s = setup(t, { plans: false });
  const doc = await newDoc(s);
  const url = `/api/projects/${s.pa}/docs/${doc.id}/choose`;
  s.events.length = 0;

  for (const bad of [
    { text: "Абзац", variant: TASK_VARIANT, author: "owner" },
    { text: "   ", variant: TASK_VARIANT },
    { text: "Абзац" },
    { text: "Абзац", variant: { kind: "append", title: "Дополнить", summary: "" } },
  ]) {
    const r = await s.owner("POST", url, bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(ApiErrorSchema.parse(r.body).error, "bad_request");
  }
  const clarify = await s.owner("POST", url, {
    text: "Абзац",
    variant: { kind: "clarify", title: "Уточнить", summary: "", question: "Какой формат?" },
  });
  assert.equal(clarify.status, 400);

  const kbPage = createPage(s.db, s.pa, CreateKbPageSchema.parse({ title: "Обычная страница", body: "" }),{ name: KB_OWNER, kind: "owner" });
  for (const bad of [
    `/api/projects/${s.pa}/docs/${kbPage.id}/choose`,
    `/api/projects/${s.pa}/docs/9999/choose`,
    `/api/projects/${s.pa}/docs/abc/choose`,
    `/api/projects/${s.pb}/docs/${doc.id}/choose`,
    `/api/projects/9999/docs/${doc.id}/choose`,
  ]) {
    assert.equal((await s.owner("POST", bad, { text: "Абзац", variant: TASK_VARIANT })).status, 404, bad);
  }

  const noPlanner = await s.owner("POST", url, { text: "Абзац", variant: TASK_VARIANT });
  assert.equal(noPlanner.status, 409);
  assert.equal(ApiErrorSchema.parse(noPlanner.body).error, "conflict");

  assert.deepEqual(listPageLinks(s.db, s.pa, doc.id), []);
  assert.deepEqual(
    s.events.filter((e) => e.type === "kb.changed"),
    [],
  );
});

test("права: участник — 201 от user:<id>, наблюдатель — 403 и ничего не пишется", async (t) => {
  const s = setup(t, { plans: false });
  const doc = await newDoc(s);
  await newTask(s, "SPR-1-SERVER-EXPORT");
  const url = `/api/projects/${s.pa}/docs/${doc.id}/choose`;
  const body = { text: "Абзац Ани", variant: { kind: "append", title: "Дополнить", summary: "", task_id: "SPR-1-SERVER-EXPORT" } };

  const anya = await s.loginUser(s.anya);
  const res = await anya("POST", url, body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const out = DocChooseResultSchema.parse(res.body);
  assert.equal(out.link.author, `user:${s.anya}`);
  assert.equal(out.link.author_name, "Аня");
  const note = s.db
    .prepare("SELECT who FROM task_events WHERE task_id = ? AND text LIKE 'Дополнение%'")
    .all("SPR-1-SERVER-EXPORT")
    .map((r) => String(r.who));
  assert.deepEqual(note, [`user:${s.anya}`]);

  const borya = await s.loginUser(s.borya);
  const denied = await borya("POST", url, body);
  assert.equal(denied.status, 403);
  assert.equal(listPageLinks(s.db, s.pa, doc.id).length, 1);
});
