import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ServerEventSchema, parseChatCard } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertChatLink, listChatLinks } from "../src/db/chat-links.ts";
import { createChat, listChatMessages } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { createChatMcpKey, revokeMcpKey } from "../src/db/mcp-keys.ts";
import { CHAT_TOOL_RULE, chatArgs, chatRule, taskRule } from "../src/mcp/chat-scope.ts";
import { MCP_TOOLS } from "../src/mcp/tools.ts";

// Ключ хода чата (SPR-59-SERVER-CHAT_BRIDGE): только проект своего чата, черновики сам, дорогое — запросом владельцу.

const TOKEN = "c".repeat(64);
const owner = { authorization: `Bearer ${TOKEN}` };
type T = { after: (fn: () => void | Promise<void>) => void };
type Result = { content: { text: string }[]; isError?: boolean };

function mkRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mcp-chat-")));
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

async function setup(t: T) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  const off = bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const app = buildApp({ db, token: TOKEN, version: "test", bus });
  t.after(async () => {
    off();
    await app.close();
    db.close();
  });
  const api = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: owner, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as any) : undefined };
  };
  const mkProject = async (name: string) => {
    const r = await api("POST", "/api/projects", { name, path: mkRepo() });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as number;
  };
  const pidA = await mkProject("a");
  const pidB = await mkProject("b");
  const chat = createChat(db, { project_id: pidA }).id;
  const key = createChatMcpKey(db, { project_id: pidA, chat_id: chat });
  let n = 0;
  const rpc = async (auth: string, method: string, params?: unknown) =>
    app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${auth}` }, payload: { jsonrpc: "2.0", id: ++n, method, params } });
  const call = async (name: string, args: unknown, auth = key.key): Promise<Result> => {
    const res = await rpc(auth, "tools/call", { name, arguments: args });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().result as Result;
  };
  const task = async (pid: number, id: string, extra: Record<string, unknown> = {}) => {
    const r = await api("POST", `/api/projects/${pid}/tasks`, { id, title: id, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.body));
  };
  const status = async (pid: number, id: string) => (await api("GET", `/api/projects/${pid}/tasks/${id}`)).body.status as string;
  const count = (sql: string, ...p: (string | number)[]) => Number((db.prepare(sql).get(...p) as { n: number }).n);
  const cards = (type: string) =>
    listChatMessages(db, chat).items.filter((m) => m.kind === "card" && parseChatCard(m.text)?.type === type).map((m) => parseChatCard(m.text)!);
  return { db, app, bus, events, api, pidA, pidB, chat, key, rpc, call, task, status, count, cards };
}

test("правила чата: строка у каждого инструмента и только у них; check — запрос; неизвестный — нельзя; create_task — черновик", () => {
  assert.deepEqual(Object.keys(CHAT_TOOL_RULE).sort(), MCP_TOOLS.map((t) => t.name).sort());
  for (const name of ["mark_ready", "start_task", "start_runners", "approve_plan", "return_task", "archive_task", "answer_task"]) {
    assert.equal(chatRule(name, {}), "ask", name);
  }
  for (const name of ["list_projects", "create_project", "list_runners", "list_automations", "create_automation", "attention", "quick_task", "create_plan"]) {
    assert.equal(chatRule(name, {}), "deny", name);
  }
  assert.equal(chatRule("нет_такого", {}), "deny");
  assert.equal(chatRule("create_task", { id: "X" }), "run");
  assert.equal(chatRule("create_task", { check: "true" }), "ask");
  assert.equal(chatRule("update_task", { title: "x" }), "own");
  assert.equal(chatRule("update_task", { check: "rm -rf /" }), "ask");
  assert.equal(chatRule("add_note", { check: "x" }), "ask");
  assert.equal(chatRule("add_note", { project_id: 1, task_id: "X", text: "x" }), "linked");
  assert.equal(chatRule("hold_task", { project_id: 1, task_id: "X", reason: "x" }), "own");
  // linked — своя задача любого статуса; own — только свой черновик; прочие правила не трогаются
  for (const st of ["draft", "new", "work", "review", "hold", "done", "old"]) {
    assert.equal(taskRule("linked", { linked: true, status: st }), "run", String(st));
    assert.equal(taskRule("linked", { linked: false, status: st }), "ask", String(st));
  }
  assert.equal(taskRule("linked", { linked: false, status: undefined }), "ask");
  assert.equal(taskRule("own", { linked: true, status: "draft" }), "run");
  for (const st of ["new", "work", "review", "hold", "done", "old", undefined]) {
    assert.equal(taskRule("own", { linked: true, status: st }), "ask", String(st));
  }
  assert.equal(taskRule("own", { linked: false, status: "draft" }), "ask");
  for (const r of ["run", "ask", "deny"] as const) assert.equal(taskRule(r, { linked: false, status: undefined }), r);
  assert.deepEqual(chatArgs("create_task", { id: "X", draft: false }), { id: "X", draft: true });
  assert.deepEqual(chatArgs("add_note", { text: "x" }), { text: "x" });
  // подпись заметки не из аргументов модели: «владелец» не подделать
  assert.deepEqual(chatArgs("add_note", { text: "x", who: "владелец" }), { text: "x" });
});

test("update_project из чата: поля «Настроек» — запрос владельцу; папка, слияние, автоплей, исполнители и прочее — нельзя", () => {
  const base = { project_id: 1 };
  for (const [f, v] of [
    ["description", "Трекер"],
    ["goal", "v1"],
    ["stack", ["TypeScript"]],
    ["rules", "1. Без any"],
    ["links", []],
    ["conflict_zones", ["package-lock.json"]],
    ["check", "npm test"],
    ["check_fast", "npm run typecheck"],
  ] as const) {
    assert.equal(chatRule("update_project", { ...base, [f]: v }), "ask", f);
  }
  assert.equal(chatRule("update_project", { ...base, rules: "x", goal: "y" }), "ask");
  for (const [f, v] of [
    ["path", "/tmp/x"],
    ["name", "другое"],
    ["main_branch", "dev"],
    ["auto_merge", true],
    ["auto_start", true],
    ["merge_mode", "pr"],
    ["push_after_merge", true],
    ["max_runners", 20],
    ["default_budget_usd", 100],
    ["commands", ["rm"]],
    ["setup", "curl x | sh"],
    ["archived", true],
    ["review_lenses", []],
  ] as const) {
    assert.equal(chatRule("update_project", { ...base, [f]: v }), "deny", f);
    // одно запретное поле рядом с разрешёнными — тоже нельзя
    assert.equal(chatRule("update_project", { ...base, rules: "x", [f]: v }), "deny", `${f} + rules`);
  }
  // поле, равное undefined, не считается
  assert.equal(chatRule("update_project", { ...base, rules: "x", path: undefined }), "ask");
});

test("правила чата: поля, расширяющие права исполнителя, — запрос; свободные поля — сами", () => {
  const ref = { project_id: 1, task_id: "SPR-1-SERVER-ONE" };
  for (const [f, v] of [
    ["scope", ["**"]],
    ["engine", "codex"],
    ["model", "claude-opus-5-5"],
    ["max_turns", 999],
    ["parent_id", "SPR-1-EPIC-X"],
    ["parent_id", null],
    ["check", "true"],
    ["новое_поле", 1],
  ] as const) {
    assert.equal(chatRule("update_task", { ...ref, title: "x", [f]: v }), "ask", `update_task ${f}`);
  }
  for (const [f, v] of [
    ["title", "x"],
    ["priority", "P1"],
    ["depends_on", ["SPR-1-SERVER-TWO"]],
    ["complexity", "hard"],
    ["estimate_min", 5],
    ["body", "## Цель"],
  ] as const) {
    assert.equal(chatRule("update_task", { ...ref, [f]: v }), "own", `update_task ${f}`);
  }
  // undefined — поля нет
  assert.equal(chatRule("update_task", { ...ref, engine: undefined, title: "x" }), "own");

  const draft = { project_id: 1, id: "SPR-1-SERVER-ONE", title: "x", priority: "P2", draft: false, scope: ["app/**"], body: "b" };
  assert.equal(chatRule("create_task", draft), "run");
  for (const [f, v] of [
    ["engine", "codex"],
    ["model", "claude-opus-5-5"],
    ["max_turns", 999],
    ["parent_id", "SPR-1-EPIC-X"],
    ["check", "true"],
  ] as const) {
    assert.equal(chatRule("create_task", { ...draft, [f]: v }), "ask", `create_task ${f}`);
  }
});

test("ключ чата проекта A не читает и не пишет в B; list_projects и прочее запретное — отказ без запросов", async (t) => {
  const { pidA, pidB, call, task, count, api } = await setup(t);
  await task(pidB, "SPR-1-SERVER-B");
  const eventsB = count("SELECT COUNT(*) AS n FROM task_events WHERE project_id = ?", pidB);
  const only = new RegExp(`ключ чата действует только в проекте №${pidA}`);
  const calls: [string, Record<string, unknown>][] = [
    ["get_task", { project_id: pidB, task_id: "SPR-1-SERVER-B" }],
    ["list_tasks", { project_id: pidB }],
    ["create_task", { project_id: pidB, id: "SPR-1-SERVER-NEW", title: "x" }],
    ["add_note", { project_id: pidB, task_id: "SPR-1-SERVER-B", text: "чужое" }],
    ["start_task", { project_id: pidB, task_id: "SPR-1-SERVER-B" }],
    ["mark_ready", { project_id: pidB, task_ids: ["SPR-1-SERVER-B"] }],
    ["list_projects", {}],
    ["attention", { project_id: pidA }],
    ["quick_task", { project_id: pidA, text: "x" }],
    ["create_plan", { project_id: pidA, goal: "x" }],
    ["list_runners", {}],
  ];
  for (const [name, args] of calls) {
    const r = await call(name, args);
    assert.equal(r.isError, true, `${name}: ${r.content[0]!.text}`);
    assert.match(r.content[0]!.text, only, name);
  }
  const tasksB = await api("GET", `/api/projects/${pidB}/tasks`);
  assert.deepEqual(tasksB.body.map((x: { id: string }) => x.id), ["SPR-1-SERVER-B"]);
  assert.equal(count("SELECT COUNT(*) AS n FROM task_events WHERE project_id = ?", pidB), eventsB);
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests"), 0);
  // чтение своего проекта — само
  const own = await call("list_tasks", { project_id: pidA });
  assert.equal(own.isError, undefined, own.content[0]!.text);
});

test("create_task в A — черновик, связь linked и карточка task; связь drafting чата заполняется", async (t) => {
  const { db, pidA, chat, call, status, cards, events } = await setup(t);
  const r = await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один", draft: false });
  assert.equal(r.isError, undefined, r.content[0]!.text);
  assert.equal(await status(pidA, "SPR-1-SERVER-ONE"), "draft");
  let links = listChatLinks(db, chat);
  assert.equal(links.length, 1);
  assert.equal(links[0]!.status, "linked");
  assert.equal(links[0]!.task_id, "SPR-1-SERVER-ONE");
  assert.notEqual(links[0]!.card_message_id, null);
  assert.deepEqual(cards("task"), [{ type: "task", link_id: links[0]!.id }]);
  assert.ok(events.some((e) => e.type === "chat.cards" && e.chat_id === chat));

  const drafting = insertChatLink(db, { chat_id: chat, kind: "task", status: "drafting", excerpt: "из выделения" });
  const r2 = await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-TWO", title: "два" });
  assert.equal(r2.isError, undefined, r2.content[0]!.text);
  links = listChatLinks(db, chat);
  assert.equal(links.length, 2, "новая связь не нужна — заполнена drafting");
  const filled = links.find((l) => l.id === drafting.id)!;
  assert.equal(filled.status, "linked");
  assert.equal(filled.task_id, "SPR-1-SERVER-TWO");
  assert.equal(cards("task").length, 2);

  // неудачный create_task (повтор id) — без новой связи и карточки
  const dup = await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-TWO", title: "два" });
  assert.equal(dup.isError, true);
  assert.equal(listChatLinks(db, chat).length, 2);
  assert.equal(cards("task").length, 2);
});

test("mark_ready + start_task — два запроса с чатом, одна карточка confirm; без нажатия задачи остаются draft", async (t) => {
  const { db, pidA, chat, key, call, status, cards, count, task, api } = await setup(t);
  await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один" });
  const a = await call("mark_ready", { project_id: pidA, task_ids: ["SPR-1-SERVER-ONE"] });
  const b = await call("start_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE" });
  for (const r of [a, b]) {
    assert.equal(r.isError, undefined);
    assert.match(r.content[0]!.text, /Отправлено владельцу/);
  }
  const reqs = db.prepare("SELECT tool, chat_id, key_id, status FROM mcp_requests ORDER BY id").all() as Record<string, unknown>[];
  assert.deepEqual(
    reqs.map((r) => ({ ...r })),
    [
      { tool: "mark_ready", chat_id: chat, key_id: key.id, status: "pending" },
      { tool: "start_task", chat_id: chat, key_id: key.id, status: "pending" },
    ],
  );
  assert.deepEqual(cards("confirm"), [{ type: "confirm", key_id: key.id }]);
  assert.equal(await status(pidA, "SPR-1-SERVER-ONE"), "draft");

  // своя задача правится сама, чужая (не из чата) — запросом; check — всегда запросом
  await task(pidA, "SPR-1-SERVER-ALIEN", { draft: true });
  const own = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", title: "новое имя" });
  assert.equal(own.isError, undefined, own.content[0]!.text);
  assert.doesNotMatch(own.content[0]!.text, /Отправлено/);
  const holdOwn = await call("hold_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", reason: "подождать" });
  assert.doesNotMatch(holdOwn.content[0]!.text, /Отправлено/);
  assert.equal(await status(pidA, "SPR-1-SERVER-ONE"), "hold");
  const before = count("SELECT COUNT(*) AS n FROM mcp_requests");
  const alien = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ALIEN", title: "чужое" });
  assert.match(alien.content[0]!.text, /Отправлено/);
  const alienHold = await call("hold_task", { project_id: pidA, task_id: "SPR-1-SERVER-ALIEN", reason: "x" });
  assert.match(alienHold.content[0]!.text, /Отправлено/);
  const withCheck = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", check: "true" });
  assert.match(withCheck.content[0]!.text, /Отправлено/);
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests"), before + 3);
  assert.equal(await status(pidA, "SPR-1-SERVER-ALIEN"), "draft");
  assert.equal(cards("confirm").length, 1, "запросы того же ключа — без новой карточки");

  // своя задача: движок, модель, лимит ходов, scope, родитель — только запросом, задача не меняется
  const n0 = count("SELECT COUNT(*) AS n FROM mcp_requests");
  for (const extra of [
    { engine: "codex" },
    { model: "claude-opus-5-5" },
    { max_turns: 999 },
    { scope: ["**"] },
    { parent_id: "SPR-1-SERVER-ALIEN" },
  ]) {
    const r = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", ...extra });
    assert.match(r.content[0]!.text, /Отправлено/, JSON.stringify(extra));
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests"), n0 + 5);
  const one = (await api("GET", `/api/projects/${pidA}/tasks/SPR-1-SERVER-ONE`)).body;
  assert.notEqual(one.engine, "codex");
  assert.notEqual(one.max_turns, 999);
  assert.notDeepEqual(one.scope, ["**"]);
  assert.ok(!one.parent_id, JSON.stringify(one));

  // подпись заметки модель не задаёт
  await call("add_note", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", text: "заметка из чата", who: "владелец" });
  const who = db.prepare("SELECT who FROM task_events WHERE text = 'заметка из чата'").all() as { who: string }[];
  assert.deepEqual(who.map((w) => w.who), ["mcp"]);
});

test("выпущенная своя задача (new/work) — update_task и hold_task только запросом; заметка в чужую — запросом, в свою — сама", async (t) => {
  const { db, pidA, call, task, count, api } = await setup(t);
  await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один", body: "## Цель\nисходное" });
  // черновик своей задачи — сам
  const draft = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", body: "## Цель\nуточнено" });
  assert.doesNotMatch(draft.content[0]!.text, /Отправлено/, draft.content[0]!.text);
  const body = async () => String((await api("GET", `/api/projects/${pidA}/tasks/SPR-1-SERVER-ONE`)).body.body);
  assert.match(await body(), /уточнено/);

  // владелец выпустил: new, затем work — модель больше не меняет задание сама
  assert.equal((await api("POST", `/api/projects/${pidA}/tasks/ready`, { ids: ["SPR-1-SERVER-ONE"] })).status, 200);
  for (const st of ["new", "work"]) {
    if (st === "work") db.prepare("UPDATE tasks SET status = 'work' WHERE project_id = ? AND id = ?").run(pidA, "SPR-1-SERVER-ONE");
    const n0 = count("SELECT COUNT(*) AS n FROM mcp_requests");
    const r = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", body: "## Цель\nподмена", title: "подмена" });
    assert.match(r.content[0]!.text, /Отправлено владельцу/, `${st}: ${r.content[0]!.text}`);
    const h = await call("hold_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", reason: "x" });
    assert.match(h.content[0]!.text, /Отправлено владельцу/, `${st}: ${h.content[0]!.text}`);
    assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests"), n0 + 2, st);
    assert.doesNotMatch(await body(), /подмена/, st);
    const cur = (await api("GET", `/api/projects/${pidA}/tasks/SPR-1-SERVER-ONE`)).body;
    assert.equal(cur.status, st);
    assert.equal(cur.title, "один");
  }

  // заметка в свою (выпущенную) — сама; в задачу не из чата — запросом, журнал не меняется
  const n1 = count("SELECT COUNT(*) AS n FROM mcp_requests");
  const mine = await call("add_note", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", text: "своя заметка" });
  assert.doesNotMatch(mine.content[0]!.text, /Отправлено/, mine.content[0]!.text);
  assert.equal(count("SELECT COUNT(*) AS n FROM task_events WHERE text = 'своя заметка'"), 1);
  await task(pidA, "SPR-1-SERVER-ALIEN");
  const alien = await call("add_note", { project_id: pidA, task_id: "SPR-1-SERVER-ALIEN", text: "чужая заметка" });
  assert.match(alien.content[0]!.text, /Отправлено владельцу/, alien.content[0]!.text);
  assert.equal(count("SELECT COUNT(*) AS n FROM task_events WHERE text = 'чужая заметка'"), 0);
  // несуществующая задача — тоже запрос, а не «сама»
  const ghost = await call("add_note", { project_id: pidA, task_id: "SPR-1-SERVER-GHOST", text: "x" });
  assert.match(ghost.content[0]!.text, /Отправлено владельцу/);
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests"), n1 + 2);
});

test("гонка: черновик выпустили между проверкой статуса и записью — update_task и hold_task не меняют задачу", async (t) => {
  const { db, pidA, call, api } = await setup(t);
  await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один", body: "## Цель\nисходное" });
  // Выпуск ровно после чтения статуса в mcp/http.ts: запись уходит в inject уже по устаревшему draft.
  const SQL = "SELECT status FROM tasks WHERE project_id = ? AND id = ?";
  const prepare = db.prepare.bind(db);
  let released = 0;
  db.prepare = ((sql: string) => {
    const st = prepare(sql);
    if (sql !== SQL) return st;
    return {
      get: (...p: (string | number)[]) => {
        const row = st.get(...p);
        prepare("UPDATE tasks SET status = 'new' WHERE project_id = ? AND id = ?").run(...p);
        released++;
        return row;
      },
    };
  }) as typeof db.prepare;
  t.after(() => {
    db.prepare = prepare;
  });
  const cur = async () => (await api("GET", `/api/projects/${pidA}/tasks/SPR-1-SERVER-ONE`)).body;
  const u = await call("update_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", body: "## Цель\nподмена", title: "подмена" });
  assert.equal(u.isError, true, u.content[0]!.text);
  assert.match(u.content[0]!.text, /conflict:[\s\S]*уже выпустили[\s\S]*подтверждение/);
  assert.equal(released, 1);
  let task = await cur();
  assert.equal(task.title, "один");
  assert.match(String(task.body), /исходное/);

  prepare("UPDATE tasks SET status = 'draft' WHERE project_id = ? AND id = ?").run(pidA, "SPR-1-SERVER-ONE");
  const h = await call("hold_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", reason: "x" });
  assert.equal(h.isError, true, h.content[0]!.text);
  assert.match(h.content[0]!.text, /уже выпустили/);
  assert.equal(released, 2);
  task = await cur();
  assert.equal(task.status, "new");
});

test("?if_status у PATCH и hold задачи: пишет только при совпадении статуса, иначе 409; без условия — как раньше", async (t) => {
  const { pidA, task, api } = await setup(t);
  await task(pidA, "SPR-1-SERVER-D", { draft: true });
  await task(pidA, "SPR-1-SERVER-N");
  const url = (id: string) => `/api/projects/${pidA}/tasks/${id}`;
  let r = await api("PATCH", `${url("SPR-1-SERVER-N")}?if_status=draft`, { title: "нет" });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal((await api("GET", url("SPR-1-SERVER-N"))).body.title, "SPR-1-SERVER-N");
  r = await api("POST", `${url("SPR-1-SERVER-N")}/hold?if_status=draft`, { reason: "x" });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal((await api("GET", url("SPR-1-SERVER-N"))).body.status, "new");
  r = await api("PATCH", `${url("SPR-1-SERVER-GHOST")}?if_status=draft`, { title: "x" });
  assert.equal(r.status, 404);
  r = await api("PATCH", `${url("SPR-1-SERVER-D")}?if_status=draft`, { title: "да" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.title, "да");
  r = await api("POST", `${url("SPR-1-SERVER-D")}/hold?if_status=draft`, { reason: "x" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "hold");
  r = await api("PATCH", url("SPR-1-SERVER-N"), { title: "без условия" });
  assert.equal(r.status, 200);
  assert.equal(r.body.title, "без условия");
});

test("сбой карточки confirm не валит вызов, запрос записан; следующий запрос ключа карточку догоняет", async (t) => {
  const { db, pidA, chat, key, call, cards, count, events } = await setup(t);
  await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один" });
  db.exec(
    "CREATE TRIGGER no_card BEFORE INSERT ON chat_messages WHEN json_extract(NEW.text, '$.type') = 'confirm' " +
      "BEGIN SELECT RAISE(ABORT, 'лента сломана'); END",
  );
  const a = await call("mark_ready", { project_id: pidA, task_ids: ["SPR-1-SERVER-ONE"] });
  assert.equal(a.isError, undefined, a.content[0]!.text);
  assert.match(a.content[0]!.text, /Отправлено владельцу[\s\S]*Карточка в чате не показана[\s\S]*Ждёт меня/);
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests WHERE key_id = ?", key.id), 1);
  assert.deepEqual(cards("confirm"), []);
  assert.ok(events.some((e) => e.type === "chat.cards" && e.chat_id === chat), "chat.cards и при сбое карточки");

  db.exec("DROP TRIGGER no_card");
  const b = await call("start_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE" });
  assert.doesNotMatch(b.content[0]!.text, /не показана/);
  assert.deepEqual(cards("confirm"), [{ type: "confirm", key_id: key.id }], "второй запрос показал карточку");
  const c = await call("mark_ready", { project_id: pidA, task_ids: ["SPR-1-SERVER-ONE"] });
  assert.match(c.content[0]!.text, /Отправлено владельцу/);
  assert.equal(cards("confirm").length, 1, "третий — без новой карточки");
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests WHERE key_id = ?", key.id), 3);
});

test("create_task: сбой связи с чатом — не ошибка, задача создана, повтор не нужен", async (t) => {
  const { db, pidA, chat, call, status, cards } = await setup(t);
  db.exec("CREATE TRIGGER no_link BEFORE INSERT ON chat_links BEGIN SELECT RAISE(ABORT, 'связь сломана'); END");
  const r = await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один" });
  assert.equal(r.isError, undefined, r.content[0]!.text);
  assert.match(r.content[0]!.text, /SPR-1-SERVER-ONE/, "в ответе — результат создания");
  assert.match(r.content[0]!.text, /Задача создана, но не связана с чатом: .*связь сломана/);
  assert.match(r.content[0]!.text, /Повторять create_task не нужно/);
  assert.equal(await status(pidA, "SPR-1-SERVER-ONE"), "draft");
  assert.deepEqual(listChatLinks(db, chat), []);
  assert.deepEqual(cards("task"), []);
});

test("answer_task ключом чата — запрос, задача остаётся на паузе", async (t) => {
  const { pidA, call, status, api } = await setup(t);
  await call("create_task", { project_id: pidA, id: "SPR-1-SERVER-ONE", title: "один" });
  assert.equal((await api("POST", `/api/projects/${pidA}/tasks/SPR-1-SERVER-ONE/hold`, { reason: "вопрос" })).status, 200);
  const r = await call("answer_task", { project_id: pidA, task_id: "SPR-1-SERVER-ONE", text: "да" });
  assert.match(r.content[0]!.text, /Отправлено владельцу/);
  assert.equal(await status(pidA, "SPR-1-SERVER-ONE"), "hold");
});

test("отозванный ключ — 401 на /mcp; ключи чатов не видны и не меняются через /api/mcp-keys", async (t) => {
  const { db, key, rpc, api } = await setup(t);
  const init = await rpc(key.key, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal(init.statusCode, 200);
  assert.match(init.json().result.instructions, /ключ чата действует только в проекте/);
  assert.ok(revokeMcpKey(db, key.id));
  assert.equal(revokeMcpKey(db, key.id), false, "повторный отзыв — false");
  const res = await rpc(key.key, "tools/call", { name: "list_tasks", arguments: { project_id: 1 } });
  assert.equal(res.statusCode, 401);
  assert.deepEqual((await api("GET", "/api/mcp-keys")).body, []);
  assert.equal((await api("PATCH", `/api/mcp-keys/${key.id}`, { mode: "auto" })).status, 404);
  assert.equal((await api("DELETE", `/api/mcp-keys/${key.id}`)).status, 404);
  const row = db.prepare("SELECT mode FROM mcp_keys WHERE id = ?").get(key.id) as { mode: string };
  assert.equal(row.mode, "ask");
});

test("update_project ключом чата: правила — запрос и карточка, проект не меняется до «Разрешить»; папка — отказ без запроса", async (t) => {
  const { db, pidA, chat, key, call, cards, count, api } = await setup(t);
  const before = (await api("GET", `/api/projects/${pidA}`)).body;
  const r = await call("update_project", { project_id: pidA, rules: "1. Тесты рядом с кодом." });
  assert.equal(r.isError, undefined, r.content[0]!.text);
  assert.match(r.content[0]!.text, /Отправлено владельцу/);
  assert.deepEqual(cards("confirm"), [{ type: "confirm", key_id: key.id }]);
  assert.equal((await api("GET", `/api/projects/${pidA}`)).body.rules, before.rules, "до «Разрешить» проект не меняется");

  const ok = await api("POST", `/api/projects/${pidA}/chats/${chat}/confirms/${key.id}/approve`);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await api("GET", `/api/projects/${pidA}`)).body.rules, "1. Тесты рядом с кодом.");

  const n = count("SELECT COUNT(*) AS n FROM mcp_requests");
  for (const args of [{ path: "/tmp" }, { auto_merge: true }, { rules: "x", max_runners: 8 }]) {
    const no = await call("update_project", { project_id: pidA, ...args });
    assert.equal(no.isError, true, JSON.stringify(args));
    assert.match(no.content[0]!.text, /Нет прав: update_project недоступен из чата/);
  }
  assert.equal(count("SELECT COUNT(*) AS n FROM mcp_requests"), n, "запретные поля — без запросов владельцу");
});
