import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT_READ_ONLY_MESSAGE, ChatViewSchema, CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";

// Перенесённый чат идеи только для чтения (SPR-65-SERVER-IDEAS_TO_CHATS): отказ записи, фильтр по source.

const TOKEN = "t";

function setup() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-03 10:00").id;
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  const req = async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as Record<string, unknown>) : {} };
  };
  const oid = Number(
    db.prepare("INSERT INTO orchestras (project_id, goal, kind, report, created, updated) VALUES (?, 'Идея про заметки', 'idea', '', '2026-11-20 09:00:00', '2026-11-20 09:00:00')").run(pid).lastInsertRowid,
  );
  const chat = Number(
    db.prepare("INSERT INTO chats (project_id, title, created, updated, source, read_only) VALUES (?, 'Идея: заметки', '2026-11-20 09:00:00', '2026-11-20 09:00:00', ?, 1)").run(pid, `idea:${oid}`).lastInsertRowid,
  );
  db.prepare("INSERT INTO chat_messages (chat_id, author, kind, text, created) VALUES (?, 'owner', 'message', 'старое', '2026-11-20 09:00:00')").run(chat);
  const plain = Number(db.prepare("INSERT INTO chats (project_id, title, created, updated) VALUES (?, 'Обычный', '2026-11-20 09:00:00', '2026-11-20 09:00:00')").run(pid).lastInsertRowid);
  return { db, app, req, pid, oid, chat, plain, base: `/api/projects/${pid}/chats` };
}

test("запись в чат идеи: сообщение, критика, выделенное, роли — 409 с понятным текстом", async (t) => {
  const { app, req, base, chat, db } = setup();
  t.after(() => app.close());
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM chat_messages").get() as { n: number }).n;
  const before = count();
  for (const [url, payload] of [
    [`${base}/${chat}/messages`, { text: "привет" }],
    [`${base}/${chat}/critique`, {}],
    [`${base}/${chat}/selection`, { mode: "task", message_ids: [1] }],
    [`${base}/${chat}/roles`, { role_key: "architect" }],
  ] as const) {
    const r = await req("POST", url, payload);
    assert.equal(r.status, 409, `${url}: ${JSON.stringify(r.body)}`);
    assert.ok(JSON.stringify(r.body).includes(CHAT_READ_ONLY_MESSAGE), JSON.stringify(r.body));
  }
  assert.equal(count(), before);
});

test("обычный чат принимает сообщение (контроль)", async (t) => {
  const { app, req, base, plain } = setup();
  t.after(() => app.close());
  assert.equal((await req("POST", `${base}/${plain}/messages`, { text: "привет" })).status, 201);
});

test("чтение, переименование и архив чата идеи работают", async (t) => {
  const { app, req, base, chat, oid } = setup();
  t.after(() => app.close());
  const view = ChatViewSchema.parse((await req("GET", `${base}/${chat}`)).body);
  assert.equal(view.read_only, true);
  assert.equal(view.source, `idea:${oid}`);
  const page = await req("GET", `${base}/${chat}/messages`);
  assert.equal(page.status, 200);
  assert.equal((page.body.items as unknown[]).length, 1);
  const renamed = await req("PATCH", `${base}/${chat}`, { title: "Идея: новое имя" });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.title, "Идея: новое имя");
  assert.equal(renamed.body.read_only, true);
  const archived = await req("PATCH", `${base}/${chat}`, { archived: true });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.archived, true);
  assert.equal((await req("POST", `${base}/${chat}/messages`, { text: "x" })).status, 409);
});

test("фильтр ?source=idea:<id> находит перенесённый чат, в том числе архивный; чужие и обычные не попадают", async (t) => {
  const { app, req, base, chat, oid, plain } = setup();
  t.after(() => app.close());
  const list = async (query: string) => (await req("GET", `${base}${query}`)).body as unknown as { id: number; source?: string }[];
  assert.deepEqual((await list(`?source=idea:${oid}`)).map((c) => c.id), [chat]);
  const all = await list("");
  assert.deepEqual(all.map((c) => c.id).sort(), [chat, plain].sort());
  assert.equal(all.find((c) => c.id === chat)?.source, `idea:${oid}`);
  assert.deepEqual(await list(`?source=idea:${oid + 1}`), []);
  await req("PATCH", `${base}/${chat}`, { archived: true });
  assert.equal((await list(`?source=idea:${oid}`)).length, 1);
  assert.equal((await list(`?source=idea:${oid}&archived=0`)).length, 0);
  assert.equal((await req("GET", `${base}?source=bad`)).status, 400);
});
