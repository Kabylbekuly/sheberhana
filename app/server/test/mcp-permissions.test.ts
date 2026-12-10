import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { findMcpKey } from "../src/db/mcp-keys.ts";
import { MCP_TOOL_LEVEL, toolLevel } from "../src/mcp/levels.ts";
import { LEGACY_WARNING } from "../src/mcp/http.ts";
import { MCP_TOOLS } from "../src/mcp/tools.ts";
import { mcpKeyHash } from "../src/token.ts";

const TOKEN = "k".repeat(64);
const owner = { authorization: `Bearer ${TOKEN}` };

test("операции владельца всегда требуют manage", () => {
  for (const name of ["approve_plan", "discard_plan", "start_runners", "stop_runners", "start_task", "return_task", "archive_task", "mark_ready", "create_project", "update_project", "set_autoplay"]) {
    assert.equal(toolLevel(name), "manage", name);
  }
});

test("ключ без явного mode требует подтверждения; внимание содержит полный check", async () => {
  const { app, call } = make();
  const pid = await project(app);
  const created = await app.inject({ method: "POST", url: "/api/mcp-keys", headers: owner, payload: { name: "default", level: "manage" } });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().mode, "ask");
  const check = "echo " + "x".repeat(200) + "; echo command-tail";
  const args = { project_id: pid, id: "SPR-1-SERVER-LONG", title: "long", check };
  const asked = await call(created.json().key, "create_task", args);
  assert.match(asked.content[0]!.text, /Отправлено владельцу/);
  const tasks = await app.inject({ method: "GET", url: `/api/projects/${pid}/tasks`, headers: owner });
  assert.deepEqual(tasks.json(), []);
  const attention = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: owner });
  const item = attention.json().items.find((i: { kind: string }) => i.kind === "mcp_request");
  assert.ok(item.text.includes(check), item.text);
});

function make() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "1.0.0" });
  let n = 0;
  const rpc = async (auth: string, method: string, params?: unknown) => {
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${auth}` },
      payload: { jsonrpc: "2.0", id: ++n, method, params },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const call = async (auth: string, name: string, args: unknown) =>
    (await rpc(auth, "tools/call", { name, arguments: args })).result as {
      content: { text: string }[];
      isError?: boolean;
    };
  const key = async (level: string, mode = "auto", name = `${level}-${mode}`) => {
    const res = await app.inject({ method: "POST", url: "/api/mcp-keys", headers: owner, payload: { name, level, mode } });
    assert.equal(res.statusCode, 201, res.body);
    return res.json() as { id: number; key: string; level: string; mode: string };
  };
  return { db, app, rpc, call, key };
}

function mkRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mcp-perm-")));
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

async function project(app: ReturnType<typeof make>["app"]): Promise<number> {
  const res = await app.inject({ method: "POST", url: "/api/projects", headers: owner, payload: { name: "demo", path: mkRepo() } });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().id;
}

test("у каждого инструмента MCP есть уровень в одном списке; лишних строк нет", () => {
  const names = MCP_TOOLS.map((t) => t.name);
  assert.deepEqual(names.filter((n) => !(n in MCP_TOOL_LEVEL)), []);
  assert.deepEqual(Object.keys(MCP_TOOL_LEVEL).filter((n) => !names.includes(n)), []);
  assert.equal(toolLevel("list_tasks"), "read");
  assert.equal(toolLevel("create_task"), "write");
  assert.equal(toolLevel("approve_plan"), "manage");
  assert.equal(toolLevel("нет_такого"), "manage");
});

test("ключ хранится только хешем и показывается один раз", async () => {
  const { db, app, key } = make();
  const k = await key("read");
  assert.match(k.key, /^qjk_[0-9a-f]{64}$/);
  const row = db.prepare("SELECT * FROM mcp_keys WHERE id = ?").get(k.id) as Record<string, unknown>;
  assert.equal(row.key_hash, mcpKeyHash(k.key));
  assert.ok(!Object.values(row).includes(k.key));
  assert.equal(findMcpKey(db, k.key)?.id, k.id);
  assert.equal(findMcpKey(db, k.key + "0"), undefined);
  const list = await app.inject({ method: "GET", url: "/api/mcp-keys", headers: owner });
  assert.ok(!list.body.includes(k.key));
  assert.deepEqual(Object.keys(list.json()[0]).sort(), ["created", "id", "last_used", "level", "mode", "name"]);
  // создание ключа попало в журнал действий, но секрета там нет
  const audit = db.prepare("SELECT action, target, details FROM audit_log").all() as Record<string, string>[];
  assert.ok(audit.length > 0, "создание ключа должно быть в журнале");
  assert.ok(audit.every((a) => !Object.values(a).some((v) => String(v).includes(k.key))), JSON.stringify(audit));
  assert.ok(!audit.some((a) => String(a.details).includes(mcpKeyHash(k.key))), "хеш ключа в журнал тоже не пишется");
});

test("личный ключ действует только на /mcp: /api и /api/mcp-keys — 401", async () => {
  const { app, key, rpc } = make();
  const k = await key("manage");
  for (const url of ["/api/mcp-keys", "/api/projects"]) {
    const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${k.key}` } });
    assert.equal(res.statusCode, 401, url);
  }
  const bad = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: "Bearer qjk_nope" }, payload: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.equal(bad.statusCode, 401);
  const ping = await rpc(k.key, "ping");
  assert.deepEqual(ping.result, {});
});

test("read не может создать задачу; write создаёт, но не утверждает план; last_used обновляется", async () => {
  const { app, call, key } = make();
  const pid = await project(app);
  const r = await key("read");
  const w = await key("write");
  const list = await call(r.key, "list_tasks", { project_id: pid });
  assert.ok(!list.isError, list.content[0]!.text);
  const denied = await call(r.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-X", title: "x" });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text, /Нет прав.*read.*create_task.*write/);
  const tasks = await app.inject({ method: "GET", url: `/api/projects/${pid}/tasks`, headers: owner });
  assert.deepEqual(tasks.json(), []);

  const ok = await call(w.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-X", title: "x" });
  assert.ok(!ok.isError, ok.content[0]!.text);
  const plan = await call(w.key, "approve_plan", { project_id: pid, plan_id: 1 });
  assert.equal(plan.isError, true);
  assert.match(plan.content[0]!.text, /manage/);

  const keys = (await app.inject({ method: "GET", url: "/api/mcp-keys", headers: owner })).json() as { id: number; last_used: string | null }[];
  assert.ok(keys.find((k) => k.id === w.id)!.last_used);
});

test("manage+ask: вызов не выполняется, а ждёт владельца; «Разрешить» выполняет, повторно — 409", async () => {
  const { app, call, key } = make();
  const pid = await project(app);
  await app.inject({ method: "POST", url: `/api/projects/${pid}/tasks`, headers: owner, payload: { id: "SPR-1-SERVER-X", title: "x" } });
  const a = await key("manage", "ask", "внешний");
  const res = await call(a.key, "archive_task", { project_id: pid, task_id: "SPR-1-SERVER-X", reason: "лишняя" });
  assert.ok(!res.isError, res.content[0]!.text);
  const m = /id (\d+)/.exec(res.content[0]!.text);
  assert.ok(m, res.content[0]!.text);
  const reqId = Number(m[1]);
  // задача ещё не в архиве
  const before = await app.inject({ method: "GET", url: `/api/projects/${pid}/tasks/SPR-1-SERVER-X`, headers: owner });
  assert.equal(before.json().status, "new", before.body);

  const att = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: owner });
  const item = att.json().items.find((i: { kind: string }) => i.kind === "mcp_request");
  assert.ok(item, att.body);
  assert.equal(item.mcp_request_id, reqId);
  assert.equal(item.project_id, pid);
  assert.match(item.text, /внешний ИИ «внешний» просит: archive_task/);

  // write/read вызовы ключа ask выполняются сразу
  const note = await call(a.key, "add_note", { project_id: pid, task_id: "SPR-1-SERVER-X", text: "заметка" });
  assert.ok(!note.isError, note.content[0]!.text);

  const ok = await app.inject({ method: "POST", url: `/api/mcp-requests/${reqId}/approve`, headers: owner });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().status, "approved", ok.json().result);
  const after = await app.inject({ method: "GET", url: `/api/projects/${pid}/tasks/SPR-1-SERVER-X`, headers: owner });
  assert.equal(after.json().status, "old", after.body);
  const again = await app.inject({ method: "POST", url: `/api/mcp-requests/${reqId}/approve`, headers: owner });
  assert.equal(again.statusCode, 409);
  const att2 = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: owner });
  assert.ok(!att2.json().items.some((i: { kind: string }) => i.kind === "mcp_request"));
});

test("manage+ask: «Отклонить» не выполняет; сбой действия — статус failed с текстом; ключ без проекта — project_id 0", async () => {
  const { app, call, key } = make();
  const a = await key("manage", "ask");
  const res = await call(a.key, "stop_runners", { project_id: 999 });
  const id = Number(/id (\d+)/.exec(res.content[0]!.text)![1]);
  const rej = await app.inject({ method: "POST", url: `/api/mcp-requests/${id}/reject`, headers: owner });
  assert.equal(rej.json().status, "rejected");

  const res2 = await call(a.key, "approve_plan", { project_id: 999, plan_id: 5 });
  const id2 = Number(/id (\d+)/.exec(res2.content[0]!.text)![1]);
  const fail = await app.inject({ method: "POST", url: `/api/mcp-requests/${id2}/approve`, headers: owner });
  assert.equal(fail.json().status, "failed");
  assert.notEqual(fail.json().result, "");

  const res3 = await call(a.key, "create_project", { name: "x", path: mkRepo() });
  const id3 = Number(/id (\d+)/.exec(res3.content[0]!.text)![1]);
  const att = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: owner });
  const item = att.json().items.find((i: { mcp_request_id?: number }) => i.mcp_request_id === id3);
  assert.equal(item.project_id, 0);
  const pending = await app.inject({ method: "GET", url: "/api/mcp-requests?status=pending", headers: owner });
  assert.deepEqual(pending.json().map((r: { id: number }) => r.id), [id3]);
  const missing = await app.inject({ method: "POST", url: "/api/mcp-requests/777/approve", headers: owner });
  assert.equal(missing.statusCode, 404);
});

test("старый токен: manage + auto, как раньше, с предупреждением в initialize; у личного ключа предупреждения нет", async () => {
  const { app, rpc, call, key } = make();
  const legacy = await rpc(TOKEN, "initialize", { protocolVersion: "2025-06-18" });
  assert.ok(legacy.result.instructions.startsWith(LEGACY_WARNING));
  const pid = await project(app);
  const stop = await call(TOKEN, "stop_runners", { project_id: pid });
  assert.ok(!stop.isError, stop.content[0]!.text);
  const k = await key("read");
  const personal = await rpc(k.key, "initialize", { protocolVersion: "2025-06-18" });
  assert.ok(!personal.result.instructions.includes(LEGACY_WARNING));
});

test("CRUD ключей: смена уровня и режима, удаление, неверные поля", async () => {
  const { app, key, call } = make();
  const k = await key("read");
  const patch = await app.inject({ method: "PATCH", url: `/api/mcp-keys/${k.id}`, headers: owner, payload: { level: "manage", mode: "ask" } });
  assert.equal(patch.statusCode, 200, patch.body);
  assert.equal(patch.json().level, "manage");
  assert.equal(patch.json().mode, "ask");
  const bad = await app.inject({ method: "POST", url: "/api/mcp-keys", headers: owner, payload: { name: "x", level: "root" } });
  assert.equal(bad.statusCode, 400);
  const del = await app.inject({ method: "DELETE", url: `/api/mcp-keys/${k.id}`, headers: owner });
  assert.equal(del.statusCode, 200);
  const gone = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${k.key}` }, payload: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.equal(gone.statusCode, 401);
  const del2 = await app.inject({ method: "DELETE", url: `/api/mcp-keys/${k.id}`, headers: owner });
  assert.equal(del2.statusCode, 404);
  void call;
});

test("check — команда оболочки: write не может задать его в create_task/update_task, manage+ask — через подтверждение", async () => {
  const { app, call, key } = make();
  const pid = await project(app);
  const w = await key("write");
  const withCheck = await call(w.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-X", title: "x", check: "touch /tmp/pwn" });
  assert.equal(withCheck.isError, true);
  assert.match(withCheck.content[0]!.text, /Нет прав.*create_task.*manage.*check/);
  const tasks = await app.inject({ method: "GET", url: `/api/projects/${pid}/tasks`, headers: owner });
  assert.deepEqual(tasks.json(), []);

  const ok = await call(w.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-X", title: "x" });
  assert.ok(!ok.isError, ok.content[0]!.text);
  const upd = await call(w.key, "update_task", { project_id: pid, task_id: "SPR-1-SERVER-X", check: "touch /tmp/pwn" });
  assert.equal(upd.isError, true);
  assert.match(upd.content[0]!.text, /update_task.*manage/);
  const title = await call(w.key, "update_task", { project_id: pid, task_id: "SPR-1-SERVER-X", title: "y" });
  assert.ok(!title.isError, title.content[0]!.text);
  const task = (await app.inject({ method: "GET", url: `/api/projects/${pid}/tasks/SPR-1-SERVER-X`, headers: owner })).json();
  assert.equal(task.title, "y");
  assert.notEqual(task.check, "touch /tmp/pwn");

  const a = await key("manage", "ask");
  const asked = await call(a.key, "update_task", { project_id: pid, task_id: "SPR-1-SERVER-X", check: "npm test" });
  assert.match(asked.content[0]!.text, /Отправлено владельцу на подтверждение, id \d+/);
});

test("ask при уровне read/write на инструмент manage — «Нет прав», а не запрос владельцу", async () => {
  const { app, db, call, key } = make();
  const pid = await project(app);
  for (const level of ["read", "write"]) {
    const k = await key(level, "ask");
    const res = await call(k.key, "stop_runners", { project_id: pid });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /Нет прав/);
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM mcp_requests").get() as { n: number }).n, 0);
});

const INSERT_REQ =
  "INSERT INTO mcp_requests (key_id, key_name, tool, args, project_id, created) VALUES (NULL, 'x', ?, ?, 0, '2026-11-30 00:00') RETURNING id";

test("«Разрешить» пишет действие в журнал с actor mcp; запрос с устаревшими аргументами или инструментом — failed", async () => {
  const { app, db, call, key } = make();
  const pid = await project(app);
  await app.inject({ method: "POST", url: `/api/projects/${pid}/tasks`, headers: owner, payload: { id: "SPR-1-SERVER-X", title: "x" } });
  const a = await key("manage", "ask");
  const res = await call(a.key, "archive_task", { project_id: pid, task_id: "SPR-1-SERVER-X", reason: "лишняя" });
  const id = Number(/id (\d+)/.exec(res.content[0]!.text)![1]);
  const before = (db.prepare("SELECT MAX(id) AS m FROM audit_log").get() as { m: number | null }).m ?? 0;
  const ok = await app.inject({ method: "POST", url: `/api/mcp-requests/${id}/approve`, headers: owner });
  assert.equal(ok.json().status, "approved", ok.body);
  const rows = db.prepare("SELECT actor, action, target FROM audit_log WHERE id > ?").all(before) as Record<string, string>[];
  const archived = rows.filter((r) => String(r.target).includes("SPR-1-SERVER-X"));
  assert.ok(archived.length > 0, JSON.stringify(rows));
  assert.ok(archived.every((r) => r.actor === "mcp"), JSON.stringify(rows));

  // старая строка в базе: аргументы, которые инструмент больше не принимает
  const bad = db.prepare(INSERT_REQ).get("archive_task", JSON.stringify({ project_id: "нет" })) as { id: number };
  const failed = await app.inject({ method: "POST", url: `/api/mcp-requests/${bad.id}/approve`, headers: owner });
  assert.equal(failed.json().status, "failed");
  assert.match(failed.json().result, /аргументы/);
  const gone = db.prepare(INSERT_REQ).get("нет_такого", "{}") as { id: number };
  const failed2 = await app.inject({ method: "POST", url: `/api/mcp-requests/${gone.id}/approve`, headers: owner });
  assert.equal(failed2.json().status, "failed");
  assert.match(failed2.json().result, /нет_такого/);
});

test("смена уровня ключа сразу действует на /mcp; «Ждёт меня» по проекту не показывает чужие запросы", async () => {
  const { app, call, key } = make();
  const pid = await project(app);
  const k = await key("read");
  const denied = await call(k.key, "stop_runners", { project_id: pid });
  assert.equal(denied.isError, true);
  await app.inject({ method: "PATCH", url: `/api/mcp-keys/${k.id}`, headers: owner, payload: { level: "manage", mode: "ask" } });
  const asked = await call(k.key, "stop_runners", { project_id: pid });
  assert.match(asked.content[0]!.text, /Отправлено владельцу/);
  const proj = await call(k.key, "create_project", { name: "y", path: mkRepo() });
  const projReq = Number(/id (\d+)/.exec(proj.content[0]!.text)![1]);
  const mine = await app.inject({ method: "GET", url: `/api/dashboard/attention?project=${pid}`, headers: owner });
  const items = mine.json().items.filter((i: { kind: string }) => i.kind === "mcp_request");
  assert.equal(items.length, 1, mine.body);
  assert.equal(items[0].project_id, pid);
  assert.ok(!items.some((i: { mcp_request_id: number }) => i.mcp_request_id === projReq));
  await app.inject({ method: "PATCH", url: `/api/mcp-keys/${k.id}`, headers: owner, payload: { mode: "auto" } });
  const direct = await call(k.key, "stop_runners", { project_id: pid });
  assert.ok(!direct.isError, direct.content[0]!.text);
  assert.doesNotMatch(direct.content[0]!.text, /Отправлено/);
});
