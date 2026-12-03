import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { loadMcpTools, MCP_TOOLS } from "../src/mcp/tools.ts";

const TOKEN = "m".repeat(64);
const auth = { authorization: `Bearer ${TOKEN}` };

function make() {
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "9.9.9" });
  let n = 0;
  const rpc = async (method: string, params?: unknown) => {
    const res = await app.inject({ method: "POST", url: "/mcp", headers: auth, payload: { jsonrpc: "2.0", id: ++n, method, params } });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const call = async (name: string, args: unknown) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return r.result as { content: { type: string; text: string }[]; isError?: boolean };
  };
  return { app, rpc, call };
}

function mkRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mcp-")));
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

test("/mcp закрыт токеном", async () => {
  const { app } = make();
  const res = await app.inject({ method: "POST", url: "/mcp", payload: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.equal(res.statusCode, 401);
});

test("initialize: версия протокола клиента, инструменты, сведения о сервере", async () => {
  const { rpc } = make();
  const r = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(r.result.protocolVersion, "2025-06-18");
  assert.deepEqual(r.result.capabilities.tools, { listChanged: false });
  assert.equal(r.result.serverInfo.version, "9.9.9");
  const unknown = await rpc("initialize", { protocolVersion: "1999-01-01" });
  assert.match(unknown.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.notEqual(unknown.result.protocolVersion, "1999-01-01");
});

test("уведомление — 202 без тела; неизвестный метод — -32601; GET — 405", async () => {
  const { app, rpc } = make();
  const n = await app.inject({ method: "POST", url: "/mcp", headers: auth, payload: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.equal(n.statusCode, 202);
  assert.equal(n.body, "");
  const r = await rpc("nope/nope");
  assert.equal(r.error.code, -32601);
  const g = await app.inject({ method: "GET", url: "/mcp", headers: auth });
  assert.equal(g.statusCode, 405);
});

test("tools/list: у каждого инструмента — объектная JSON Schema", async () => {
  const { rpc } = make();
  const r = await rpc("tools/list");
  const tools = r.result.tools as { name: string; inputSchema: { type: string; required?: string[] } }[];
  assert.equal(tools.length, MCP_TOOLS.length);
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  for (const t of tools) assert.equal(t.inputSchema.type, "object", t.name);
  const create = tools.find((t) => t.name === "create_task")!;
  assert.deepEqual([...create.inputSchema.required!].sort(), ["id", "project_id", "title"]);
});

test("инструменты из папки mcp/tools/: все прежние имена на месте (до SPR-39-SERVER-AUTOLOAD_ROUTES)", async () => {
  const before = [
    "list_projects", "get_project", "create_project", "update_project",
    "list_tasks", "get_task", "create_task", "update_task", "mark_ready", "add_note", "hold_task", "resume_task",
    "answer_task", "archive_task", "start_task", "return_task",
    "quick_task", "create_plan", "list_plans", "get_plan", "approve_plan", "discard_plan",
    "start_runners", "list_runners", "stop_runners", "attention",
    "list_kb", "search_kb", "get_kb_page", "create_kb_page", "update_kb_page",
  ];
  const { rpc } = make();
  const listed = new Set((await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name));
  assert.deepEqual(before.filter((n) => !listed.has(n)), []);
  assert.deepEqual(before.filter((n) => !MCP_TOOLS.some((t) => t.name === n)), []);
});

test("mcp/tools/: временный файл группы подключается сам; одно имя в двух файлах — ошибка", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mcp-tools-"));
  const tool = (name: string) =>
    `{ name: "${name}", title: "t", description: "d", input: null, call: () => ({ method: "GET", url: "/api/health" }) }`;
  fs.writeFileSync(path.join(dir, "extra.ts"), `export const tools = [${tool("extra_one")}];\n`);
  fs.writeFileSync(path.join(dir, "helper.ts"), "export const x = 1;\n");
  assert.deepEqual(
    loadMcpTools(dir).map((t) => t.name),
    ["extra_one"],
  );
  fs.writeFileSync(path.join(dir, "more.ts"), `export const tools = [${tool("extra_one")}];\n`);
  assert.throws(() => loadMcpTools(dir), /extra_one объявлен дважды/);
  assert.deepEqual(loadMcpTools(path.join(dir, "nope")), []);
});

test("автоматизации через инструменты: create_automation и list_automations", async () => {
  const { call } = make();
  const project = JSON.parse((await call("create_project", { name: "demo", path: mkRepo() })).content[0]!.text);
  const created = await call("create_automation", {
    project_id: project.id,
    when: { kind: "cron", expr: "0 3 * * 1,3,5" },
    then: { kind: "create_task", title: "Ночная уборка", scope: ["docs/"] },
  });
  assert.ok(!created.isError, created.content[0]!.text);
  assert.equal(JSON.parse(created.content[0]!.text).enabled, true);
  const list = await call("list_automations", { project_id: project.id });
  const rules = JSON.parse(list.content[0]!.text) as { when: { kind: string }; then: { kind: string } }[];
  assert.deepEqual(rules.map((r) => `${r.when.kind}→${r.then.kind}`), ["cron→create_task"]);
  // недопустимая пара — ошибка сервиса
  const bad = await call("create_automation", { project_id: project.id, when: { kind: "task.returned" }, then: { kind: "start_role", role: "worker" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text, /lead_split/);
});

test("проект и задача через инструменты: создать, найти, изменить, заметка, ошибки API", async () => {
  const { call } = make();
  const repo = mkRepo();
  const created = await call("create_project", { name: "demo", path: repo });
  assert.ok(!created.isError, created.content[0]!.text);
  const project = JSON.parse(created.content[0]!.text);

  const list = await call("list_projects", {});
  assert.deepEqual(JSON.parse(list.content[0]!.text).map((p: { name: string }) => p.name), ["demo"]);

  const task = await call("create_task", {
    project_id: project.id,
    id: "SPR-1-SERVER-ADD_LOGIN",
    title: "Вход",
    scope: ["src/login.ts"],
    body: "## Цель\nвход\n",
  });
  assert.ok(!task.isError, task.content[0]!.text);
  assert.equal(JSON.parse(task.content[0]!.text).status, "new");

  const upd = await call("update_task", { project_id: project.id, task_id: "SPR-1-SERVER-ADD_LOGIN", priority: "P0" });
  assert.equal(JSON.parse(upd.content[0]!.text).priority, "P0");

  await call("add_note", { project_id: project.id, task_id: "SPR-1-SERVER-ADD_LOGIN", text: "проверь ещё выход" });
  const file = await call("get_task", { project_id: project.id, task_id: "SPR-1-SERVER-ADD_LOGIN" });
  assert.match(file.content[0]!.text, /проверь ещё выход/);

  const tasks = await call("list_tasks", { project_id: project.id, status: ["new"] });
  assert.deepEqual(JSON.parse(tasks.content[0]!.text).map((t: { id: string }) => t.id), ["SPR-1-SERVER-ADD_LOGIN"]);

  // ошибки API — isError с сообщением сервиса
  const dup = await call("create_task", { project_id: project.id, id: "SPR-1-SERVER-ADD_LOGIN", title: "ещё" });
  assert.equal(dup.isError, true);
  const missing = await call("get_project", { project_id: 999 });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /not_found/);
  // неверные аргументы — до запроса к API
  const bad = await call("create_task", { project_id: "x" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text, /Неверные аргументы/);
  const none = await call("no_such_tool", {});
  assert.equal(none.isError, true);
});

test("stdio-мост пересылает JSON-RPC в /mcp с токеном", async () => {
  const { app } = make();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mcp-home-"));
  fs.writeFileSync(path.join(home, "token"), TOKEN);
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const child = spawn(process.execPath, [new URL("../src/mcp/stdio.ts", import.meta.url).pathname], {
      env: { ...process.env, SHEBERHANA_HOME: home, SHEBERHANA_URL: url },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    child.stdin.end();
    await new Promise((r) => child.on("close", r));
    const lines = out.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.id), [1, 2]);
    assert.equal(lines[0].result.serverInfo.name, "sheberhana");
    assert.ok(lines[1].result.tools.length > 10);
  } finally {
    await app.close();
  }
});
