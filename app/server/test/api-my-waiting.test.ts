import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, PhonePairSchema } from "@sheberhana/shared";
import { SESSION_COOKIE, readCookie } from "../src/token.ts";
import { createMcpKey, createMcpRequest } from "../src/db/mcp-keys.ts";
import { buildApp } from "../src/api/app.ts";
import { userAccess } from "../src/auth/permissions.ts";
import { setAuditMeta } from "../src/core/audit.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, addMessage, createTopic, ensureProjectRoom } from "../src/db/rooms.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { MyWaitingSchema } from "../src/rooms/my-waiting.ts";

// GET /api/me/waiting (SPR-46-SERVER-REMINDERS): участнику — только его пункты и только его проекты;
// владельцу — ещё «ждёт меня» главной; агенту — 403. Сроки комнаты: читать участнику, менять — лиду и владельцу.

const TOKEN = "t";
const NOW = "2026-11-30 10:00:00";

function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  app.addHook("onRequest", async (req) => {
    const a = req.headers["x-test-actor"];
    if (typeof a === "string" && a.startsWith("user:")) setAuditMeta(req, { actor: a as `user:${number}` });
    else if (typeof a === "string" && a.startsWith("agent:")) setAuditMeta(req, { actor: a as `agent:${string}` });
  });
  const mk = (name: string) => insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-30 09:00").id;
  const pid = mk("demo");
  const other = mk("other");
  const room = ensureProjectRoom(db, pid, "demo", NOW);
  const otherRoom = ensureProjectRoom(db, other, "other", NOW);
  const person = (name: string, project: number, roomId: number, role: "tester" | "lead") => {
    const u = createUser(db, { name, time: NOW });
    ensureProjectMember(db, { project_id: project, user_id: u.id, role: "member", time: NOW, added_by: 1 });
    const m = addMember(db, { room_id: roomId, kind: "human", name, role });
    db.prepare("UPDATE room_members SET user_id = ? WHERE id = ?").run(u.id, m.id);
    return u.id;
  };
  const anya = person("Аня", pid, room.id, "tester");
  const bob = person("Боб", pid, room.id, "tester");
  const stranger = person("Чужой", other, otherRoom.id, "tester");
  const req = async (method: "GET" | "POST" | "PUT", url: string, actor?: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}`, ...(actor ? { "x-test-actor": actor } : {}) },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  return { db, app, pid, other, room, otherRoom, anya, bob, stranger, req };
}

const retest = (db: ReturnType<typeof setup>["db"], roomId: number, author: string, title: string) => {
  const t = createTopic(db, { room_id: roomId, kind: "case", title, author, time: NOW });
  db.prepare("UPDATE topics SET status = 'retest' WHERE id = ?").run(t.id);
  return t;
};

test("GET /api/me/waiting: участнику — только его пункты и только его проекты", async () => {
  const s = setup();
  try {
    retest(s.db, s.room.id, "Аня", "Баг Ани");
    retest(s.db, s.room.id, "Боб", "Баг Боба");
    const foreign = retest(s.db, s.otherRoom.id, "Чужой", "Чужой баг");
    // упоминание Ани в чужом проекте — не её проект, не видно
    addMessage(s.db, "owner", { room_id: s.otherRoom.id, topic_id: foreign.id, text: "@Аня глянь", time: NOW });
    const c = await s.req("POST", `/api/projects/${s.pid}/tasks`, undefined, { id: "SPR-1-OPS-PHONE", title: "Проверить на телефоне", scope: ["-"] });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.equal((await s.req("POST", `/api/projects/${s.pid}/tasks/SPR-1-OPS-PHONE/assign`, undefined, { user_id: s.anya })).status, 200);

    const res = await s.req("GET", "/api/me/waiting", `user:${s.anya}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const w = MyWaitingSchema.parse(res.body);
    assert.equal(w.user.id, s.anya);
    assert.equal(w.attention, undefined);
    assert.deepEqual(w.items.map((i) => [i.kind, i.title]).sort(), [["retest", "Баг Ани"], ["task", "Проверить на телефоне"]]);
    assert.ok(w.items.every((i) => i.project_id === s.pid && i.mine));

    const st = MyWaitingSchema.parse((await s.req("GET", "/api/me/waiting", `user:${s.stranger}`)).body);
    assert.deepEqual(st.items.map((i) => i.title), ["Чужой баг"]);
    assert.ok(st.items.every((i) => i.project_id === s.other));

    // владелец — с «ждёт меня» главной; агент — нельзя
    const own = MyWaitingSchema.parse((await s.req("GET", "/api/me/waiting")).body);
    assert.equal(own.user.owner, true);
    assert.ok(Array.isArray(own.attention));
    assert.equal((await s.req("GET", "/api/me/waiting", "agent:w1")).status, 403);
    assert.equal((await s.req("POST", "/api/me/reminders/read", `user:${s.anya}`, {})).status, 200);

    // права входа человека: маршруты в разрешённом списке
    assert.deepEqual(userAccess(s.db, s.anya, "GET", "/api/me/waiting", {}), { ok: true });
    assert.deepEqual(userAccess(s.db, s.anya, "POST", "/api/me/reminders/read", {}), { ok: true });
    assert.equal(userAccess(s.db, s.anya, "GET", "/api/projects/:pid/room/reminders", { pid: String(s.pid) }).ok, true);
    assert.equal(userAccess(s.db, s.anya, "GET", "/api/projects/:pid/room/reminders", { pid: String(s.other) }).ok, false);
    assert.equal(userAccess(s.db, s.anya, "PUT", "/api/projects/:pid/room/reminders", { pid: String(s.pid) }).ok, false);
  } finally {
    await s.app.close();
  }
});

// SPR-59-SERVER-CHAT_SECURITY_FOLLOWUP: телефону — список владельца, но запрос MCP без аргументов (check — команда оболочки)
test("GET /api/me/waiting: запрос MCP — владельцу с аргументами, по куке пары телефона — только «просит: <tool>»", async () => {
  const s = setup();
  try {
    const auth = { authorization: `Bearer ${TOKEN}` };
    const { key: _secret, ...key } = createMcpKey(s.db, { name: "внешний", level: "manage", mode: "ask" });
    createMcpRequest(s.db, { key, tool: "update_task", args: { project_id: s.pid, task_id: "SPR-1-SERVER-A", check: "rm -rf ~/секрет" } });
    const mcpText = (body: unknown) => MyWaitingSchema.parse(body).attention?.find((i) => i.kind === "mcp_request")?.text;

    const own = await s.req("GET", "/api/me/waiting");
    assert.equal(own.status, 200);
    assert.equal(mcpText(own.body), "внешний ИИ «внешний» просит: update_task (task_id SPR-1-SERVER-A, check rm -rf ~/секрет)");

    const pair = PhonePairSchema.parse((await s.app.inject({ method: "POST", url: "/api/pair", headers: auth })).json());
    const host = "mac.tail1234.ts.net";
    const opened = await s.app.inject({ url: `/pair/${pair.code}`, headers: { host, "user-agent": "iPhone Safari" } });
    const raw = opened.headers["set-cookie"];
    const session = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
    assert.ok(session, "нет куки сессии");
    const phone = await s.app.inject({ url: "/api/me/waiting", headers: { host, origin: `https://${host}`, cookie: `${SESSION_COOKIE}=${session}` } });
    assert.equal(phone.statusCode, 200, phone.body);
    const body = MyWaitingSchema.parse(phone.json());
    assert.equal(body.user.owner, true, "телефону — список владельца");
    assert.equal(mcpText(body), "внешний ИИ «внешний» просит: update_task");
    assert.ok(!phone.body.includes("секрет"), phone.body);
  } finally {
    await s.app.close();
  }
});

test("сроки комнаты: читать участнику, менять — лиду или владельцу", async () => {
  const s = setup();
  try {
    const url = `/api/projects/${s.pid}/room/reminders`;
    const got = await s.req("GET", url, `user:${s.anya}`);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, {
      settings: { signal_hours: 4, author_days: 2, retest_days: 1, task_days: 3, conclusion_days: 1, work_start: 9, work_end: 19, work_days: "12345" },
      can_edit: false,
    });
    assert.equal((await s.req("PUT", url, `user:${s.anya}`, { signal_hours: 2 })).status, 403);
    assert.equal((await s.req("PUT", url, undefined, { work_start: 20, work_end: 10 })).status, 400);
    const put = await s.req("PUT", url, undefined, { signal_hours: 2, work_days: "123456" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const after = (await s.req("GET", url)).body as { settings: { signal_hours: number; work_days: string; task_days: number } };
    assert.equal(after.settings.signal_hours, 2);
    assert.equal(after.settings.work_days, "123456");
    assert.equal(after.settings.task_days, 3);
  } finally {
    await s.app.close();
  }
});
