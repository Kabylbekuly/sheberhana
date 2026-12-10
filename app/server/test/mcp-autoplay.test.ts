import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { callLevel, toolLevel } from "../src/mcp/levels.ts";
import { MCP_TOOLS, inputJsonSchema } from "../src/mcp/tools.ts";

const TOKEN = "k".repeat(64);
const owner = { authorization: `Bearer ${TOKEN}` };
const T0 = Date.parse("2026-12-10T12:00:00Z");

function make(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "1.0.0" });
  t.after(() => void app.close());
  let n = 0;
  const call = async (auth: string, name: string, args: unknown) => {
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${auth}` },
      payload: { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().result as { content: { text: string }[]; isError?: boolean };
  };
  const key = async (level: string, mode: string) => {
    const res = await app.inject({ method: "POST", url: "/api/mcp-keys", headers: owner, payload: { name: `${level}-${mode}`, level, mode } });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { key: string };
  };
  const state = async (pid: number) => (await app.inject({ method: "GET", url: `/api/projects/${pid}/autoplay`, headers: owner })).json();
  return { app, call, key, state };
}

async function project(app: ReturnType<typeof make>["app"]): Promise<number> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mcp-autoplay-")));
  execFileSync("git", ["init", "-q", dir]);
  const res = await app.inject({ method: "POST", url: "/api/projects", headers: owner, payload: { name: "demo", path: dir } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id;
}

test("set_autoplay: уровень manage; в схеме until описан, enabled:false с until отвергается до запроса", () => {
  assert.equal(toolLevel("set_autoplay"), "manage");
  assert.equal(callLevel("set_autoplay", { project_id: 1, enabled: true }), "manage");
  const tool = MCP_TOOLS.find((x) => x.name === "set_autoplay")!;
  assert.ok(tool);
  const schema = inputJsonSchema(tool) as { properties: Record<string, unknown> };
  assert.deepEqual(Object.keys(schema.properties).sort(), ["enabled", "project_id", "until"]);
  assert.equal(tool.input.safeParse({ project_id: 1, enabled: true, until: "2026-12-10T22:00:00+05:00" }).success, true);
  assert.equal(tool.input.safeParse({ project_id: 1, enabled: true, until: "evening" }).success, true);
  for (const until of ["22:00", "2026-12-10T22:00:00", "tomorrow"]) {
    assert.equal(tool.input.safeParse({ project_id: 1, enabled: true, until }).success, false, until);
  }
  assert.equal(tool.input.safeParse({ project_id: 1, enabled: false, until: "evening" }).success, false);
  assert.deepEqual(tool.call({ project_id: 7, enabled: true, until: "evening" }), { method: "PUT", url: "/api/projects/7/autoplay", body: { enabled: true, until: "evening" } });
  assert.deepEqual(tool.call({ project_id: 7, enabled: false }), { method: "PUT", url: "/api/projects/7/autoplay", body: { enabled: false } });
});

test("read и write ключи не управляют автоплеем напрямую", async (t) => {
  const { app, call, key, state } = make(t);
  const pid = await project(app);
  for (const level of ["read", "write"]) {
    const k = await key(level, "auto");
    const res = await call(k.key, "set_autoplay", { project_id: pid, enabled: true });
    assert.equal(res.isError, true, level);
    assert.match(res.content[0]!.text, /Нет прав.*set_autoplay.*manage/);
  }
  assert.deepEqual(await state(pid), { enabled: false, until: null });
});

test("manage auto: срок со смещением и evening применяются, выключение очищает", async (t) => {
  const { app, call, key, state } = make(t);
  const pid = await project(app);
  const k = await key("manage", "auto");
  const on = await call(k.key, "set_autoplay", { project_id: pid, enabled: true, until: "2026-12-10T22:00:00+05:00" });
  assert.ok(!on.isError, on.content[0]!.text);
  assert.deepEqual(JSON.parse(on.content[0]!.text), { enabled: true, until: "2026-12-10T17:00:00Z" });
  assert.deepEqual(await state(pid), { enabled: true, until: "2026-12-10T17:00:00Z" });
  const ev = await call(k.key, "set_autoplay", { project_id: pid, enabled: true, until: "evening" });
  assert.ok(!ev.isError, ev.content[0]!.text);
  assert.notEqual((await state(pid)).until, "2026-12-10T17:00:00Z");
  const past = await call(k.key, "set_autoplay", { project_id: pid, enabled: true, until: "2026-12-10T11:00:00Z" });
  assert.equal(past.isError, true);
  assert.match(past.content[0]!.text, /bad_request/);
  const off = await call(k.key, "set_autoplay", { project_id: pid, enabled: false });
  assert.deepEqual(JSON.parse(off.content[0]!.text), { enabled: false, until: null });
  const bad = await call(k.key, "set_autoplay", { project_id: pid, enabled: false, until: "evening" });
  assert.equal(bad.isError, true);
});

test("manage ask: запрос владельцу, до одобрения ничего не меняется; одобрение применяет срок", async (t) => {
  const { app, call, key, state } = make(t);
  const pid = await project(app);
  const k = await key("manage", "ask");
  const asked = await call(k.key, "set_autoplay", { project_id: pid, enabled: true, until: "2026-12-10T22:00:00Z" });
  assert.match(asked.content[0]!.text, /Отправлено владельцу/);
  assert.deepEqual(await state(pid), { enabled: false, until: null });
  const list = (await app.inject({ method: "GET", url: "/api/mcp-requests?status=pending", headers: owner })).json() as { id: number; tool: string }[];
  const req = list.find((r) => r.tool === "set_autoplay")!;
  assert.ok(req);
  const ok = await app.inject({ method: "POST", url: `/api/mcp-requests/${req.id}/approve`, headers: owner });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().status, "approved");
  assert.deepEqual(await state(pid), { enabled: true, until: "2026-12-10T22:00:00Z" });
});

test("ask: срок проверяется при исполнении — просроченный к одобрению не применяется", async (t) => {
  const { app, call, key, state } = make(t);
  const pid = await project(app);
  const k = await key("manage", "ask");
  await call(k.key, "set_autoplay", { project_id: pid, enabled: true, until: "2026-12-10T13:00:00Z" });
  const req = ((await app.inject({ method: "GET", url: "/api/mcp-requests?status=pending", headers: owner })).json() as { id: number; tool: string }[]).find((r) => r.tool === "set_autoplay")!;
  t.mock.timers.tick(2 * 3600_000);
  const res = await app.inject({ method: "POST", url: `/api/mcp-requests/${req.id}/approve`, headers: owner });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, "failed");
  assert.match(res.json().result, /в будущем/);
  assert.deepEqual(await state(pid), { enabled: false, until: null });
});
