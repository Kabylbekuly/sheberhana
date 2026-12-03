import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { CreateProjectSchema, McpRequestSchema, PhonePairSchema } from "@sheberhana/shared";
import { SESSION_COOKIE, readCookie } from "../src/token.ts";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { createChat } from "../src/db/chats.ts";
import { createMcpKey, createMcpRequest } from "../src/db/mcp-keys.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";

// GET /api/mcp-requests открыт телефону (нет в PHONE_READ_DENY): args и result запросов — данные машины
// (check — команда оболочки, вывод инструмента), их видит только владелец по токену (SPR-59, возврат 2, линза security).

const T0 = "2026-12-03 10:00";
type T = { after: (fn: () => void | Promise<void>) => void };

async function setup(t: T) {
  const token = "k".repeat(32);
  const auth = { authorization: `Bearer ${token}` };
  const db = openDb(":memory:");
  const app = buildApp({ db, token, version: "test", bus: new EventBus(), afterClose: () => db.close() });
  t.after(async () => {
    await app.close();
  });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  const chat = createChat(db, { project_id: pid }).id;
  const { key: _secret, ...key } = createMcpKey(db, { name: "чат", level: "write", mode: "ask" });
  db.prepare("UPDATE mcp_keys SET project_id = ?, chat_id = ? WHERE id = ?").run(pid, chat, key.id);
  const done = createMcpRequest(db, { key, tool: "update_task", args: { id: "SPR-1-SERVER-A", check: "rm -rf ~/секрет" } });
  db.prepare("UPDATE mcp_requests SET status = 'approved', result = 'вывод машины' WHERE id = ?").run(done.id);
  const pending = createMcpRequest(db, { key, tool: "create_task", args: { title: "тайный заголовок" } });

  const pair = PhonePairSchema.parse((await app.inject({ method: "POST", url: "/api/pair", headers: auth })).json());
  const host = "mac.tail1234.ts.net";
  const opened = await app.inject({ url: `/pair/${pair.code}`, headers: { host, "user-agent": "iPhone Safari" } });
  const raw = opened.headers["set-cookie"];
  const session = readCookie((Array.isArray(raw) ? raw[0] : raw)?.split(";")[0], SESSION_COOKIE);
  assert.ok(session, "нет куки сессии");
  const phone = { host, origin: `https://${host}`, cookie: `${SESSION_COOKIE}=${session}` };
  return { app, auth, phone, done, pending };
}

test("GET /api/mcp-requests: владелец по токену видит args и result", async (t) => {
  const { app, auth, done, pending } = await setup(t);
  const res = await app.inject({ url: "/api/mcp-requests", headers: auth });
  assert.equal(res.statusCode, 200);
  const list = z.array(McpRequestSchema).parse(res.json());
  const byId = new Map(list.map((r) => [r.id, r]));
  assert.deepEqual(byId.get(done.id)!.args, { id: "SPR-1-SERVER-A", check: "rm -rf ~/секрет" });
  assert.equal(byId.get(done.id)!.result, "вывод машины");
  assert.deepEqual(byId.get(pending.id)!.args, { title: "тайный заголовок" });
});

test("GET /api/mcp-requests с телефона (кука пары): args — {}, result — \"\", id, инструмент и статус остаются", async (t) => {
  const { app, phone, done, pending } = await setup(t);
  for (const url of ["/api/mcp-requests", "/api/mcp-requests?status=approved", "/api/mcp-requests?status=pending"]) {
    const res = await app.inject({ url, headers: phone });
    assert.equal(res.statusCode, 200, url);
    assert.ok(!res.body.includes("секрет") && !res.body.includes("вывод машины") && !res.body.includes("тайный"), url);
    for (const r of z.array(McpRequestSchema).parse(res.json())) {
      assert.deepEqual(r.args, {});
      assert.equal(r.result, "");
    }
  }
  const list = z.array(McpRequestSchema).parse((await app.inject({ url: "/api/mcp-requests", headers: phone })).json());
  const byId = new Map(list.map((r) => [r.id, r]));
  assert.equal(byId.get(done.id)!.tool, "update_task");
  assert.equal(byId.get(done.id)!.status, "approved");
  assert.equal(byId.get(pending.id)!.tool, "create_task");
  assert.equal(byId.get(pending.id)!.status, "pending");
});

test("POST …/approve и …/reject (ответ с args и result) телефону закрыты", async (t) => {
  const { app, phone, pending } = await setup(t);
  for (const action of ["approve", "reject"]) {
    const res = await app.inject({ method: "POST", url: `/api/mcp-requests/${pending.id}/${action}`, headers: phone });
    assert.equal(res.statusCode, 403, action);
    assert.ok(!res.body.includes("тайный"), action);
  }
});
