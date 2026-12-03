import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { ActorSchema, ApiErrorSchema, CreateProjectSchema, ProjectMemberSchema, TaskDetailSchema, UserSchema } from "@sheberhana/shared";
import type { Actor } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerAuditHooks } from "../src/api/audit.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { PHONE_ACTOR } from "../src/api/pair.ts";
import { actorOf, actorWho, registerUsers } from "../src/api/users.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { listAudit } from "../src/db/audit.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent } from "../src/db/tasks.ts";

// Люди и участники проектов через API (SPR-46-SERVER-USERS): /api/users, /api/projects/:pid/members, actorOf.

const TOKEN = "t";

function setup() {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, token: TOKEN, version: "test", bus, afterClose: () => db.close() });
  // заголовок x-test-actor — как вход с телефона (owner@phone) или вход человека (user:<id>) помечают запрос
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (a === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
    else if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-02 10:00").id;
  const req = async (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown, actor?: string) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  return { db, app, pid, req };
}

test("API: владелец заводит, переименовывает и отключает людей; владельца отключить нельзя", async () => {
  const s = setup();
  try {
    const list0 = await s.req("GET", "/api/users");
    assert.equal(list0.status, 200);
    const owner = UserSchema.array().parse(list0.body);
    assert.deepEqual(
      owner.map((u) => [u.id, u.name, u.is_owner, u.disabled]),
      [[1, "Владелец", true, false]],
    );

    const c = await s.req("POST", "/api/users", { name: "  Аня " });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const anya = UserSchema.parse(c.body);
    assert.equal(anya.name, "Аня");
    assert.equal(anya.is_owner, false);
    assert.equal(anya.telegram_user_id, null);

    assert.equal((await s.req("POST", "/api/users", { name: " " })).status, 400);
    assert.equal((await s.req("POST", "/api/users", { name: "Б", admin: true })).status, 400);

    const off = await s.req("PATCH", `/api/users/${anya.id}`, { disabled: true });
    assert.equal(off.status, 200);
    assert.equal(UserSchema.parse(off.body).disabled, true);
    const listed = UserSchema.array().parse((await s.req("GET", "/api/users")).body);
    assert.equal(listed.find((u) => u.id === anya.id)!.disabled, true, "отключённый остаётся в списке и помечен");

    const renamed = await s.req("PATCH", `/api/users/${anya.id}`, { name: "Анна", disabled: false });
    assert.deepEqual([UserSchema.parse(renamed.body).name, UserSchema.parse(renamed.body).disabled], ["Анна", false]);

    const ownerOff = await s.req("PATCH", "/api/users/1", { disabled: true });
    assert.equal(ownerOff.status, 400);
    assert.match(ApiErrorSchema.parse(ownerOff.body).message, /владельца отключить нельзя/);
    assert.equal(UserSchema.parse((await s.req("PATCH", "/api/users/1", { name: "Ерлан" })).body).name, "Ерлан");
    assert.equal((await s.req("PATCH", "/api/users/1", {})).status, 400);
    assert.equal((await s.req("PATCH", "/api/users/99", { name: "x" })).status, 404);
    assert.equal((await s.req("PATCH", "/api/users/abc", { name: "x" })).status, 404);

    // журнал действий: создание и правка от владельца
    const actions = listAudit(s.db, { limit: 50 }).items.map((e) => [e.actor, e.action, e.target]);
    assert.ok(actions.some(([a, act, t]) => a === "owner" && act === "user.create" && t === `user:${anya.id}`), JSON.stringify(actions));
    assert.ok(actions.some(([, act]) => act === "user.update"));
  } finally {
    await s.app.close();
  }
});

test("API: участники проекта — список целиком, роль меняется, неизвестный человек и повтор — 400", async () => {
  const s = setup();
  try {
    const mk = async (name: string) => UserSchema.parse((await s.req("POST", "/api/users", { name })).body).id;
    const a = await mk("Аня");
    const b = await mk("Боб");
    const url = `/api/projects/${s.pid}/members`;
    assert.deepEqual((await s.req("GET", url)).body, []);

    const put = await s.req("PUT", url, { members: [{ user_id: a, role: "member" }, { user_id: b, role: "viewer" }] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const members = ProjectMemberSchema.array().parse(put.body);
    assert.deepEqual(
      members.map((m) => [m.user_id, m.name, m.role, m.added_by]),
      [
        [a, "Аня", "member", 1],
        [b, "Боб", "viewer", 1],
      ],
    );

    const again = ProjectMemberSchema.array().parse((await s.req("PUT", url, { members: [{ user_id: b, role: "owner" }] })).body);
    assert.deepEqual(
      again.map((m) => [m.user_id, m.role]),
      [[b, "owner"]],
    );
    // отключённый остаётся участником и помечен
    await s.req("PATCH", `/api/users/${b}`, { disabled: true });
    assert.equal(ProjectMemberSchema.array().parse((await s.req("GET", url)).body)[0]!.disabled, true);

    assert.equal((await s.req("PUT", url, { members: [{ user_id: 99, role: "member" }] })).status, 400);
    assert.equal((await s.req("PUT", url, { members: [{ user_id: a, role: "member" }, { user_id: a, role: "viewer" }] })).status, 400);
    assert.equal((await s.req("PUT", url, { members: [{ user_id: a, role: "admin" }] })).status, 400);
    assert.equal((await s.req("GET", "/api/projects/999/members")).status, 404);
    assert.equal((await s.req("PUT", "/api/projects/999/members", { members: [] })).status, 404);
    // список не изменился после отказов
    assert.deepEqual(
      ProjectMemberSchema.array()
        .parse((await s.req("GET", url)).body)
        .map((m) => m.user_id),
      [b],
    );
    const audit = listAudit(s.db, { limit: 50 }).items.find((e) => e.action === "project.members");
    assert.equal(audit?.project_id, s.pid);
  } finally {
    await s.app.close();
  }
});

test("API: людьми и участниками управляет только владелец — телефон и человек со своим входом получают 403", async () => {
  const s = setup();
  try {
    const anya = UserSchema.parse((await s.req("POST", "/api/users", { name: "Аня" })).body).id;
    for (const actor of ["phone", `user:${anya}`]) {
      for (const [method, url, body] of [
        ["GET", "/api/users", undefined],
        ["POST", "/api/users", { name: "Чужой" }],
        ["PATCH", `/api/users/${anya}`, { disabled: true }],
        ["GET", `/api/projects/${s.pid}/members`, undefined],
        ["PUT", `/api/projects/${s.pid}/members`, { members: [{ user_id: anya, role: "owner" }] }],
      ] as const) {
        const r = await s.req(method, url, body, actor);
        assert.equal(r.status, 403, `${actor} ${method} ${url}`);
        assert.match(ApiErrorSchema.parse(r.body).message, /только владелец/);
      }
    }
    assert.equal(UserSchema.array().parse((await s.req("GET", "/api/users")).body).length, 2);
  } finally {
    await s.app.close();
  }
});

test("API: без токена — 401", async () => {
  const s = setup();
  try {
    const r = await s.app.inject({ method: "GET", url: "/api/users" });
    assert.equal(r.statusCode, 401);
  } finally {
    await s.app.close();
  }
});

test("actorOf: владелец по токену, телефон, человек, агент, MCP; подпись actorWho", async () => {
  const db = openDb(":memory:");
  const app = Fastify();
  registerErrorHandler(app);
  const audit = registerAuditHooks(app, { db, token: TOKEN, bus: new EventBus() });
  db.prepare("UPDATE users SET name = 'Ерлан' WHERE id = 1").run();
  db.prepare("INSERT INTO users (id, name, created) VALUES (7, 'Аня', '2026-12-02 10:00:00')").run();
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (a === "phone") setAuditMeta(req, { actor: PHONE_ACTOR });
    else if (typeof a === "string" && a !== "") setAuditMeta(req, { actor: a as "owner" });
  });
  app.get("/api/whoami", async (req) => actorOf(req, db));
  registerUsers(app, { db });
  try {
    // inject с обратным вызовом, как в mcp/http.ts: иначе метка MCP (AsyncLocalStorage) теряется
    const send = (via: FastifyInstance, opts: InjectOptions) =>
      new Promise<LightMyRequestResponse>((resolve, reject) => {
        via.inject(opts, (err, r) => (err || !r ? reject(err ?? new Error("нет ответа")) : resolve(r)));
      });
    const who = async (actor?: string, via: FastifyInstance = app): Promise<Actor> => {
      const r = await send(via, { method: "GET", url: "/api/whoami", headers: actor ? { "x-test-actor": actor } : {} });
      return ActorSchema.parse(r.json());
    };
    assert.deepEqual(await who(), { kind: "owner", user_id: 1, name: "Ерлан" });
    assert.deepEqual(await who("phone"), { kind: "phone", user_id: 1, name: "Ерлан" });
    assert.deepEqual(await who("user:7"), { kind: "user", user_id: 7, name: "Аня" });
    assert.deepEqual(await who("user:8"), { kind: "user", user_id: 8, name: "user:8" });
    assert.deepEqual(await who("agent:sonnet"), { kind: "agent", name: "sonnet" });
    const mcp = audit.mcpApp(app);
    assert.deepEqual(await who(undefined, mcp), { kind: "mcp", name: "MCP" });
    // через MCP управлять людьми нельзя
    assert.equal((await send(mcp, { method: "GET", url: "/api/users" })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/api/users" })).statusCode, 200);

    assert.equal(actorWho({ kind: "user", user_id: 7, name: "Аня" }), "user:7");
    assert.equal(actorWho({ kind: "owner", user_id: 1, name: "Ерлан" }), "owner");
    assert.equal(actorWho({ kind: "phone", user_id: 1, name: "Ерлан" }), PHONE_ACTOR);
    assert.equal(actorWho({ kind: "agent", name: "sonnet" }), "agent:sonnet");
    assert.equal(actorWho({ kind: "mcp", name: "MCP" }), "mcp");
  } finally {
    audit.dispose();
    await app.close();
    db.close();
  }
});

test("журнал задачи: запись от имени user:<id> отдаётся с именем, старые подписи — без него", async () => {
  const s = setup();
  try {
    const created = await s.req("POST", `/api/projects/${s.pid}/tasks`, {
      id: "SPR-1-SERVER-USERS",
      title: "t",
      area: "server",
      priority: "P2",
      scope: ["app/server/src/x.ts"],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const anya = UserSchema.parse((await s.req("POST", "/api/users", { name: "Аня" })).body).id;
    const ev = addEvent(s.db, s.pid, "SPR-1-SERVER-USERS", "2026-12-02 10:00", `user:${anya}`, "закрыла свою задачу");
    assert.equal(ev.who_name, "Аня");
    addEvent(s.db, s.pid, "SPR-1-SERVER-USERS", "2026-12-02 10:01", "owner", "заметка владельца");
    addEvent(s.db, s.pid, "SPR-1-SERVER-USERS", "2026-12-02 10:02", "user:999", "неизвестный человек");

    const r = await s.req("GET", `/api/projects/${s.pid}/tasks/SPR-1-SERVER-USERS`);
    assert.equal(r.status, 200);
    const events = TaskDetailSchema.parse(r.body).events ?? [];
    const byText = (t: string) => events.find((e) => e.text === t)!;
    assert.deepEqual([byText("закрыла свою задачу").who, byText("закрыла свою задачу").who_name], [`user:${anya}`, "Аня"]);
    assert.equal(byText("заметка владельца").who, "owner");
    assert.equal("who_name" in byText("заметка владельца"), false);
    assert.equal("who_name" in byText("неизвестный человек"), false);

    // переименование видно в старых записях: имя берётся при выдаче
    await s.req("PATCH", `/api/users/${anya}`, { name: "Анна" });
    const again = TaskDetailSchema.parse((await s.req("GET", `/api/projects/${s.pid}/tasks/SPR-1-SERVER-USERS`)).body).events ?? [];
    assert.equal(again.find((e) => e.text === "закрыла свою задачу")!.who_name, "Анна");
  } finally {
    await s.app.close();
  }
});
