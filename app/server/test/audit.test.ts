import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { AuditPageSchema, AuditVerifySchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createTelegramChannel } from "../src/notify/telegram.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";

const TOKEN = "s3cr3t_header_token_0123456789abcdef0123456789abcdef0123456789ab";
const auth = { authorization: `Bearer ${TOKEN}` };

function mkRepo(t: { after: (fn: () => void) => void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-audit-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  return dir;
}

test("действия через API и MCP оставляют записи с верным actor; GET и ошибки не пишутся", async (t) => {
  const repo = mkRepo(t);
  const db = openDb(":memory:");
  const app = buildApp({
    db,
    token: TOKEN,
    version: "1.0.0",
    engines: { fake: createFakeAdapter() },
  });
  t.after(() => app.close());

  // 1. Действия через API от owner
  const pr = await app.inject({
    method: "POST",
    url: "/api/projects",
    headers: auth,
    payload: { name: "demo", path: repo, check: "true", review: false },
  });
  assert.equal(pr.statusCode, 201, pr.body);
  const pid = pr.json().id as number;

  const updPr = await app.inject({
    method: "PATCH",
    url: `/api/projects/${pid}`,
    headers: auth,
    payload: { max_runners: 3 },
  });
  assert.equal(updPr.statusCode, 200, updPr.body);

  const tk = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks`,
    headers: auth,
    payload: { id: "SPR-1-SERVER-API_ONE", title: "API task", scope: ["src/a.ts"] },
  });
  assert.equal(tk.statusCode, 201, tk.body);

  // 2. Действие от имени агента через API
  const taken = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks/SPR-1-SERVER-API_ONE/take`,
    headers: auth,
    payload: { agent: "dev-1" },
  });
  assert.equal(taken.statusCode, 200, taken.body);

  // 3. Глобальные действия через API (agent, launch settings)
  const ag = await app.inject({
    method: "POST",
    url: "/api/agents",
    headers: auth,
    payload: { name: "worker-1", role: "worker", engine: "fake" },
  });
  assert.equal(ag.statusCode, 201, ag.body);

  const ls = await app.inject({
    method: "PUT",
    url: "/api/launch/settings",
    headers: auth,
    payload: { concurrency: 3 },
  });
  assert.equal(ls.statusCode, 200, ls.body);

  // 4. Действия через MCP → actor = "mcp"
  let rpcId = 0;
  const mcpCall = async (name: string, args: unknown) => {
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: auth,
      payload: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().result as { content: { type: string; text: string }[]; isError?: boolean };
  };

  const mcpTask = await mcpCall("create_task", {
    project_id: pid,
    id: "SPR-1-SERVER-MCP_TWO",
    title: "MCP task",
    scope: ["src/b.ts"],
  });
  assert.ok(!mcpTask.isError, mcpTask.content[0]?.text);

  const mcpUpd = await mcpCall("update_task", {
    project_id: pid,
    task_id: "SPR-1-SERVER-MCP_TWO",
    priority: "P0",
  });
  assert.ok(!mcpUpd.isError, mcpUpd.content[0]?.text);

  const mcpNote = await mcpCall("add_note", {
    project_id: pid,
    task_id: "SPR-1-SERVER-MCP_TWO",
    who: "custom-label",
    text: "заметка из mcp",
  });
  assert.ok(!mcpNote.isError, mcpNote.content[0]?.text);

  // Чтение через MCP и ошибочный запрос не должны писать в audit_log
  const mcpRead = await mcpCall("list_tasks", { project_id: pid });
  assert.ok(!mcpRead.isError);
  const bad = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks`,
    headers: auth,
    payload: { id: "SPR-1-SERVER-API_ONE", title: "dup" },
  });
  assert.equal(bad.statusCode, 409);

  // Проверяем GET /api/audit (без фильтров и с фильтрами)
  const allRes = await app.inject({ method: "GET", url: "/api/audit", headers: auth });
  assert.equal(allRes.statusCode, 200, allRes.body);
  const all = AuditPageSchema.parse(allRes.json());
  const pairs = [...all.items].reverse().map((x) => [x.actor, x.action, x.target]);
  assert.deepEqual(pairs, [
    ["owner", "project.create", `project:${pid}`],
    ["owner", "project.update", `project:${pid}`],
    ["owner", "task.create", "SPR-1-SERVER-API_ONE"],
    ["agent:dev-1", "task.take", "SPR-1-SERVER-API_ONE"],
    ["owner", "agent.create", `agent:${ag.json().id}`],
    ["owner", "launch.settings", "launch:settings"],
    ["mcp", "task.create", "SPR-1-SERVER-MCP_TWO"],
    ["mcp", "task.update", "SPR-1-SERVER-MCP_TWO"],
    ["mcp", "task.note", "SPR-1-SERVER-MCP_TWO"],
  ]);

  // Фильтры ?project, ?actor, ?limit, ?before
  const mcpOnly = AuditPageSchema.parse(
    (await app.inject({ method: "GET", url: `/api/audit?project=${pid}&actor=mcp`, headers: auth })).json(),
  );
  assert.equal(mcpOnly.items.length, 3);
  assert.ok(mcpOnly.items.every((x) => x.actor === "mcp" && x.project_id === pid));

  const page1 = AuditPageSchema.parse(
    (await app.inject({ method: "GET", url: "/api/audit?limit=2", headers: auth })).json(),
  );
  assert.equal(page1.items.length, 2);
  assert.ok(page1.next_before !== null);
  const page2 = AuditPageSchema.parse(
    (await app.inject({ method: "GET", url: `/api/audit?limit=2&before=${page1.next_before}`, headers: auth })).json(),
  );
  assert.equal(page2.items.length, 2);
  assert.ok(page2.items[0]!.id < page1.items[1]!.id);

  // Цепочка целиком валидна
  const ver = AuditVerifySchema.parse((await app.inject({ method: "GET", url: "/api/audit/verify", headers: auth })).json());
  assert.deepEqual(ver, { ok: true, checked: 9 });
});

test("ручная правка записи в базе → GET /api/audit/verify указывает на неё", async (t) => {
  const repo = mkRepo(t);
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "1.0.0" });
  t.after(() => app.close());

  const pr = await app.inject({ method: "POST", url: "/api/projects", headers: auth, payload: { name: "p", path: repo } });
  const pid = pr.json().id as number;
  await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks`,
    headers: auth,
    payload: { id: "SPR-1-SERVER-ONE", title: "one", scope: ["src/a.ts"] },
  });
  await app.inject({
    method: "PATCH",
    url: `/api/projects/${pid}/tasks/SPR-1-SERVER-ONE`,
    headers: auth,
    payload: { priority: "P0" },
  });

  const before = AuditVerifySchema.parse((await app.inject({ method: "GET", url: "/api/audit/verify", headers: auth })).json());
  assert.deepEqual(before, { ok: true, checked: 3 });

  const items = AuditPageSchema.parse((await app.inject({ method: "GET", url: "/api/audit", headers: auth })).json()).items;
  const middle = [...items].reverse()[1]!;
  db.prepare("UPDATE audit_log SET action = 'task.forged' WHERE id = ?").run(middle.id);

  const after = AuditVerifySchema.parse((await app.inject({ method: "GET", url: "/api/audit/verify", headers: auth })).json());
  assert.deepEqual(after, { ok: false, checked: 2, broken_at: middle.id });
});

test("токен из заголовка, токен/текст Telegram и содержимое файлов не попадают в details", async (t) => {
  const repo = mkRepo(t);
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-audit-files-"));
  const tgDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-audit-tg-"));
  t.after(() => {
    fs.rmSync(filesDir, { recursive: true, force: true });
    fs.rmSync(tgDir, { recursive: true, force: true });
  });

  const BOT_TOKEN = "987654321:AAH_secret_telegram_bot_token_XYZ987654321";
  const EXTRA_SECRET = "extra_header_secret_value_999999";
  const FILE_SECRET = "TOP_SECRET_BINARY_FILE_PAYLOAD_DO_NOT_LOG";
  const TG_MESSAGE = "секретный текст сообщения владельца из Telegram";

  const fakeFetch: typeof fetch = (async () =>
    new Response(JSON.stringify({ ok: true, result: { id: 1, username: "demo_bot", message_id: 10 } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({
    db,
    bus,
    token: TOKEN,
    version: "1.0.0",
    filesDir,
    telegram: { tokenFile: path.join(tgDir, "telegram-token"), fetch: fakeFetch },
  });
  t.after(() => app.close());

  const headers = {
    authorization: `Bearer ${TOKEN}`,
    "x-api-key": EXTRA_SECRET,
    cookie: `sheberhana_token=${TOKEN}`,
  };

  const pr = await app.inject({ method: "POST", url: "/api/projects", headers, payload: { name: "sec", path: repo } });
  const pid = pr.json().id as number;
  const tk = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks`,
    headers,
    payload: {
      id: "SPR-1-SERVER-SEC",
      title: `check Bearer ${TOKEN}`,
      scope: ["src/sec.ts"],
      body: `## Цель\nсекретное тело ${FILE_SECRET}\n`,
    },
  });
  assert.equal(tk.statusCode, 201, tk.body);

  // Пробуем протащить токен прямо в поле reason
  const hold = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks/SPR-1-SERVER-SEC/hold`,
    headers,
    payload: { reason: `нужен ответ с ${TOKEN} и ${EXTRA_SECRET}` },
  });
  assert.equal(hold.statusCode, 200, hold.body);

  // Загрузка файла: содержимое не должно попасть в details
  const up = await app.inject({
    method: "POST",
    url: `/api/projects/${pid}/tasks/SPR-1-SERVER-SEC/files?name=secret.txt`,
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: Buffer.from(FILE_SECRET, "utf8"),
  });
  assert.equal(up.statusCode, 201, up.body);

  // Сохранение токена Telegram: токен не должен попасть в details
  const tgSet = await app.inject({
    method: "PUT",
    url: "/api/notifications/telegram",
    headers,
    payload: { token: BOT_TOKEN },
  });
  assert.equal(tgSet.statusCode, 200, tgSet.body);

  // Ответ на задачу из Telegram (без HTTP-запроса, через шину): текст сообщения не попадает в details
  const board = createBoard({ db, bus });
  const tg = createTelegramChannel({ db, board, tokenFile: path.join(tgDir, "telegram-token"), fetch: fakeFetch });
  const pair = tg.pair();
  await tg.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 777 }, text: `/start ${pair.code}` } });
  // привязываем отправленный вопрос и отвечаем текстом из Telegram
  const stateRaw = db.prepare("SELECT value FROM settings WHERE key = 'telegram'").get() as { value: string };
  const state = JSON.parse(stateRaw.value);
  state.questions = [{ message_id: 55, project_id: pid, task_id: "SPR-1-SERVER-SEC" }];
  db.prepare("UPDATE settings SET value = ? WHERE key = 'telegram'").run(JSON.stringify(state));
  await tg.handleUpdate({
    update_id: 2,
    message: { message_id: 56, chat: { id: 777 }, text: TG_MESSAGE, reply_to_message: { message_id: 55 } },
  });

  // Проверяем все сырые строки в audit_log
  const rows = db.prepare("SELECT id, actor, action, details FROM audit_log ORDER BY id").all() as {
    id: number;
    actor: string;
    action: string;
    details: string;
  }[];
  assert.ok(rows.length >= 6);
  for (const r of rows) {
    assert.ok(!r.details.includes(TOKEN), `токен заголовка утёк в ${r.action}: ${r.details}`);
    assert.ok(!r.details.includes(EXTRA_SECRET), `секрет заголовка утёк в ${r.action}: ${r.details}`);
    assert.ok(!r.details.includes(BOT_TOKEN), `токен Telegram утёк в ${r.action}: ${r.details}`);
    assert.ok(!r.details.includes(FILE_SECRET), `содержимое файла утекло в ${r.action}: ${r.details}`);
    assert.ok(!r.details.includes(TG_MESSAGE), `текст Telegram утёк в ${r.action}: ${r.details}`);
  }

  const fileRow = rows.find((r) => r.action === "file.upload");
  assert.ok(fileRow);
  assert.deepEqual(JSON.parse(fileRow.details), { name: "secret.txt", size: Buffer.byteLength(FILE_SECRET) });

  const tgResume = rows.find((r) => r.action === "task.resume");
  assert.ok(tgResume);
  assert.equal(tgResume.actor, "owner");

  const ver = AuditVerifySchema.parse((await app.inject({ method: "GET", url: "/api/audit/verify", headers: auth })).json());
  assert.equal(ver.ok, true);
});

test("GET /api/audit и /api/audit/verify закрыты токеном и проверяют параметры", async () => {
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "1.0.0" });
  const unauth1 = await app.inject({ method: "GET", url: "/api/audit" });
  assert.equal(unauth1.statusCode, 401);
  const unauth2 = await app.inject({ method: "GET", url: "/api/audit/verify" });
  assert.equal(unauth2.statusCode, 401);

  const bad = await app.inject({ method: "GET", url: "/api/audit?limit=0", headers: auth });
  assert.equal(bad.statusCode, 400);
  await app.close();
});
