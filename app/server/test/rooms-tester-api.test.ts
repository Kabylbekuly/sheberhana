import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { PHONE_ACTOR } from "../src/api/pair.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { testerEnabled } from "../src/rooms/tester.ts";

// API настройки агента-тестировщика чата (SPR-50-SERVER-ROOM_TESTER_AGENT): только владелец, по умолчанию выключено.

const TOKEN = "t";
const NOW = "2026-12-01 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
    if (a === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-01 09:00").id;
  const u = createUser(db, { name: "Аня", time: NOW });
  ensureProjectMember(db, { project_id: pid, user_id: u.id, role: "owner", time: NOW, added_by: 1 });
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  const req = async (method: "GET" | "PUT", url: string, body?: unknown, actor?: string) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(body !== undefined ? { payload: body as object } : {}),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  return { app, db, pid, room, user: u.id, req, base: `/api/projects/${pid}/room/tester` };
}

test("API тестировщика: по умолчанию выключен, включается и выключается, видно дежурного агента", async () => {
  const s = setup();
  try {
    const got = await s.req("GET", s.base);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body, { enabled: false, agent: null });

    const a = insertAgent(s.db, { name: "qa-sonnet", role: "lead", engine: "fake", allowed_commands: [] });
    addMember(s.db, { room_id: s.room.id, kind: "agent", agent_id: a.id, role: "tester", on_duty: true });
    const on = await s.req("PUT", s.base, { enabled: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual(on.body, { enabled: true, agent: { id: a.id, name: "qa-sonnet" } });
    assert.equal(testerEnabled(s.db, s.room.id), true);

    const off = await s.req("PUT", s.base, { enabled: false });
    assert.deepEqual(off.body.enabled, false);
    assert.equal(testerEnabled(s.db, s.room.id), false);
  } finally {
    await s.app.close();
  }
});

test("API тестировщика: неверное тело — 400, чужой проект — 404, человек со входом — 403", async () => {
  const s = setup();
  try {
    const bad = await s.req("PUT", s.base, { enabled: "да" });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "bad_request");
    assert.match(String(bad.body.message), /enabled/);
    const extra = await s.req("PUT", s.base, { enabled: true, agent_id: 5 });
    assert.equal(extra.status, 400);
    assert.equal(testerEnabled(s.db, s.room.id), false);

    const nf = await s.req("GET", "/api/projects/999/room/tester");
    assert.equal(nf.status, 404);
    assert.equal(nf.body.error, "not_found");

    const user = await s.req("PUT", s.base, { enabled: true }, `user:${s.user}`);
    assert.equal(user.status, 403);
    assert.equal(user.body.error, "forbidden");
    assert.match(String(user.body.message), /только владелец/);
    assert.equal(testerEnabled(s.db, s.room.id), false);

    const userGet = await s.req("GET", s.base, undefined, `user:${s.user}`);
    assert.equal(userGet.status, 403);
    assert.equal(userGet.body.error, "forbidden");
    assert.match(String(userGet.body.message), /только владелец/);
    assert.equal(userGet.body.enabled, undefined);

    const nan = await s.req("GET", "/api/projects/abc/room/tester");
    assert.equal(nan.status, 404);
  } finally {
    await s.app.close();
  }
});

// Вход с телефона — это владелец: проверка в маршруте его пропускает (запись телефону закрывает отдельно
// белый список PHONE_WRITE_ALLOW в общем хуке token.ts; здесь пометка ставится после него, так что проверяется сам маршрут).
test("API тестировщика: вход с телефона проходит проверку владельца в маршруте", async () => {
  const s = setup();
  try {
    const got = await s.req("GET", s.base, undefined, "phone");
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body, { enabled: false, agent: null });
    const on = await s.req("PUT", s.base, { enabled: true }, "phone");
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(testerEnabled(s.db, s.room.id), true);
  } finally {
    await s.app.close();
  }
});
