import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ServerEventSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { listChatLinks } from "../src/db/chat-links.ts";
import { createChat } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { createChatMcpKey, createMcpKey, getMcpRequest, revokeMcpKey } from "../src/db/mcp-keys.ts";
import { approveMcpRequest, decideChatKey, rejectMcpRequest } from "../src/mcp/approve.ts";
import type { ApproveDeps } from "../src/mcp/approve.ts";

// Карточка подтверждения в чате (SPR-59-SERVER-CHAT_BRIDGE): POST …/chats/:id/confirms/:keyId/approve|reject.

const TOKEN = "f".repeat(64);
const owner = { authorization: `Bearer ${TOKEN}` };
type T = { after: (fn: () => void | Promise<void>) => void };
type Result = { content: { text: string }[]; isError?: boolean };

function mkRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-chat-confirm-")));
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
  const api = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: owner, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? (JSON.parse(res.body) as any) : undefined };
  };
  const mkProject = async (name: string) => (await api("POST", "/api/projects", { name, path: mkRepo() })).body.id as number;
  const pid = await mkProject("a");
  const pid2 = await mkProject("b");
  const chat = createChat(db, { project_id: pid }).id;
  const chat2 = createChat(db, { project_id: pid }).id;
  let n = 0;
  const call = async (auth: string, name: string, args: unknown): Promise<Result> => {
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${auth}` },
      payload: { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().result as Result;
  };
  const turnKey = (chatId = chat) => createChatMcpKey(db, { project_id: pid, chat_id: chatId });
  const status = async (id: string) => (await api("GET", `/api/projects/${pid}/tasks/${id}`)).body.status as string;
  const confirm = (keyId: number, action: "approve" | "reject", p = pid, c = chat) =>
    api("POST", `/api/projects/${p}/chats/${c}/confirms/${keyId}/${action}`);
  return { db, app, bus, events, api, pid, pid2, chat, chat2, call, turnKey, status, confirm };
}

test("«Разрешить» выполняет запросы хода по порядку с actor mcp, повтор — 409; chat.cards", async (t) => {
  const { db, pid, chat, call, turnKey, status, confirm, events } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  await call(k.key, "archive_task", { project_id: pid, task_id: "SPR-1-SERVER-ONE", reason: "передумали" });
  assert.equal(await status("SPR-1-SERVER-ONE"), "draft");

  const before = (db.prepare("SELECT MAX(id) AS m FROM audit_log").get() as { m: number | null }).m ?? 0;
  const seen = events.length;
  const ok = await confirm(k.id, "approve");
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(
    ok.body.map((r: { tool: string; status: string }) => [r.tool, r.status]),
    [
      ["mark_ready", "approved"],
      ["archive_task", "approved"],
    ],
    JSON.stringify(ok.body),
  );
  assert.ok(ok.body[0].id < ok.body[1].id);
  // по порядку: сначала в очередь, затем в архив — итог old (в обратном порядке mark_ready упал бы)
  assert.equal(await status("SPR-1-SERVER-ONE"), "old");
  const rows = db.prepare("SELECT actor, target FROM audit_log WHERE id > ?").all(before) as Record<string, string>[];
  const touched = rows.filter((r) => String(r.target).includes("SPR-1-SERVER-ONE"));
  assert.ok(touched.length > 0, JSON.stringify(rows));
  assert.ok(touched.every((r) => r.actor === "mcp"), JSON.stringify(rows));
  assert.ok(events.slice(seen).some((e) => e.type === "chat.cards" && e.chat_id === chat));

  const again = await confirm(k.id, "approve");
  assert.equal(again.status, 409);
  assert.equal((await confirm(k.id, "reject")).status, 409);
});

test("«Отклонить» не выполняет; чужой проект, чат или ключ — 404", async (t) => {
  const { db, pid, pid2, chat, chat2, call, turnKey, status, confirm, events } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  await call(k.key, "start_task", { project_id: pid, task_id: "SPR-1-SERVER-ONE" });

  const other = turnKey(chat2);
  const personal = createMcpKey(db, { name: "личный", level: "manage", mode: "ask" });
  for (const [keyId, p, c] of [
    [k.id, pid2, chat],
    [k.id, pid, chat2],
    [other.id, pid, chat],
    [personal.id, pid, chat],
    [9999, pid, chat],
    [k.id, pid, 9999],
    [k.id, 9999, chat],
  ] as const) {
    const r = await confirm(keyId, "approve", p, c);
    assert.equal(r.status, 404, `${keyId}/${p}/${c}: ${JSON.stringify(r.body)}`);
    assert.equal((await confirm(keyId, "reject", p, c)).status, 404);
  }
  assert.equal(await status("SPR-1-SERVER-ONE"), "draft");

  const seen = events.length;
  const no = await confirm(k.id, "reject");
  assert.equal(no.status, 200);
  assert.deepEqual(no.body.map((r: { status: string }) => r.status), ["rejected", "rejected"]);
  assert.ok(no.body.every((r: { result: string }) => r.result === ""));
  assert.equal(await status("SPR-1-SERVER-ONE"), "draft");
  assert.ok(events.slice(seen).some((e) => e.type === "chat.cards" && e.chat_id === chat));
  assert.equal((await confirm(k.id, "approve")).status, 409);
});

test("ключ хода отозван — «Разрешить» всё равно выполняет: и в чате, и через /api/mcp-requests", async (t) => {
  const { db, pid, chat, call, turnKey, status, confirm, api, events } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-TWO", title: "два" });
  const r1 = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-TWO"] });
  // check — запросом; после «Разрешить» задача создаётся и связывается с чатом
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-CHK", title: "с проверкой", check: "true" });
  assert.equal((await api("GET", `/api/projects/${pid}/tasks/SPR-1-SERVER-CHK`)).status, 404);
  assert.ok(revokeMcpKey(db, k.id), "ход кончился");

  // «Ждёт меня»: тот же запрос, решение там снимает его в карточке
  const id1 = Number(/id (\d+)/.exec(r1.content[0]!.text)![1]);
  const attention = await api("GET", "/api/dashboard/attention");
  assert.ok(attention.body.items.some((i: { kind: string }) => i.kind === "mcp_request"));
  const seen = events.length;
  const one = await api("POST", `/api/mcp-requests/${id1}/approve`);
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.body.status, "approved", one.body.result);
  assert.equal(await status("SPR-1-SERVER-ONE"), "new");
  assert.ok(events.slice(seen).some((e) => e.type === "chat.cards" && e.chat_id === chat));

  const rest = await confirm(k.id, "approve");
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.deepEqual(rest.body.map((r: { tool: string; status: string }) => [r.tool, r.status]), [
    ["mark_ready", "approved"],
    ["create_task", "approved"],
  ]);
  assert.equal(await status("SPR-1-SERVER-TWO"), "new");
  assert.equal(await status("SPR-1-SERVER-CHK"), "draft");
  assert.ok(listChatLinks(db, chat).some((l) => l.task_id === "SPR-1-SERVER-CHK" && l.status === "linked"));
  const view = await api("GET", `/api/projects/${pid}/chats/${chat}/links`);
  assert.deepEqual(
    view.body.confirms.map((c: { key_id: number; requests: { status: string }[] }) => [c.key_id, c.requests.map((r) => r.status)]),
    [[k.id, ["approved", "approved", "approved"]]],
  );
});

test("answer_task ключом чата: задача на паузе до «Разрешить», после — снята", async (t) => {
  const { pid, call, turnKey, status, confirm, api } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  assert.equal((await api("POST", `/api/projects/${pid}/tasks/SPR-1-SERVER-ONE/hold`, { reason: "вопрос" })).status, 200);
  const r = await call(k.key, "answer_task", { project_id: pid, task_id: "SPR-1-SERVER-ONE", text: "делай так" });
  assert.match(r.content[0]!.text, /Отправлено владельцу/);
  assert.equal(await status("SPR-1-SERVER-ONE"), "hold");
  const ok = await confirm(k.id, "approve");
  assert.equal(ok.body[0].status, "approved", ok.body[0].result);
  assert.notEqual(await status("SPR-1-SERVER-ONE"), "hold");
});

const reqId = (r: Result) => Number(/id (\d+)/.exec(r.content[0]!.text)![1]);

/** Приложение для approve.ts, которое перед каждым inject зовёт before(n) — n-й вызов, с нуля. */
function wrapApp(real: ApproveDeps["app"], before: (n: number) => void): ApproveDeps["app"] {
  let n = 0;
  return {
    inject: (opts: unknown, cb: unknown) => {
      before(n++);
      return (real.inject as unknown as (o: unknown, c: unknown) => unknown)(opts, cb);
    },
  } as unknown as ApproveDeps["app"];
}

test("«Разрешить»: ошибка инструмента — failed с текстом, остальные запросы хода выполняются", async (t) => {
  const { pid, call, turnKey, status, confirm } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "start_task", { project_id: pid, task_id: "SPR-1-SERVER-NOPE" });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  const ok = await confirm(k.id, "approve");
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.map((r: { tool: string; status: string }) => [r.tool, r.status]), [
    ["start_task", "failed"],
    ["mark_ready", "approved"],
  ]);
  assert.match(ok.body[0].result, /SPR-1-SERVER-NOPE/);
  assert.equal(await status("SPR-1-SERVER-ONE"), "new");
});

test("«Разрешить»: сбой выполнения (бросок) — failed «Ошибка: …», цикл идёт дальше; одиночный — тоже", async (t) => {
  const { db, bus, app, pid, chat, call, turnKey, status, events } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-TWO", title: "два" });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-TWO"] });
  const throwFirst = wrapApp(app, (n) => {
    if (n === 0) throw new Error("сбой inject");
  });
  const seen = events.length;
  const out = await decideChatKey({ db, bus, token: TOKEN, app: throwFirst }, chat, k.id, "approved");
  assert.deepEqual(out.map((r) => [r.tool, r.status]), [
    ["mark_ready", "failed"],
    ["mark_ready", "approved"],
  ]);
  assert.match(out[0]!.result, /^Ошибка: .*сбой inject/);
  assert.equal(await status("SPR-1-SERVER-ONE"), "draft");
  assert.equal(await status("SPR-1-SERVER-TWO"), "new");
  assert.ok(events.slice(seen).some((e) => e.type === "chat.cards" && e.chat_id === chat));

  // одиночный запрос через approveMcpRequest — тот же путь
  const r = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  const boom = wrapApp(app, () => {
    throw new Error("снова");
  });
  const one = await approveMcpRequest({ db, bus, token: TOKEN, app: boom }, reqId(r));
  assert.equal(one.status, "failed");
  assert.match(one.result, /^Ошибка: .*снова/);
  assert.equal(await status("SPR-1-SERVER-ONE"), "draft");
});

test("«Разрешить»: сбой связи с чатом и записи итога не оставляют запрос висеть и не рвут цикл", async (t) => {
  const { db, bus, app, pid, chat, call, turnKey, status } = await setup(t);
  const k = turnKey();
  const r1 = await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-CHK", title: "с проверкой", check: "true" });
  const r2 = await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-BAD", title: "итог не пишется", check: "true" });
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  db.exec(
    "CREATE TRIGGER no_link BEFORE INSERT ON chat_links WHEN NEW.task_id = 'SPR-1-SERVER-CHK' " +
      "BEGIN SELECT RAISE(ABORT, 'связь сломана'); END",
  );
  db.exec(
    `CREATE TRIGGER no_result BEFORE UPDATE OF result ON mcp_requests WHEN NEW.id = ${reqId(r2)} ` +
      "BEGIN SELECT RAISE(ABORT, 'диск'); END",
  );

  const out = await decideChatKey({ db, bus, token: TOKEN, app }, chat, k.id, "approved");
  assert.deepEqual(out.map((r) => [r.id, r.tool, r.status]), [
    [reqId(r1), "create_task", "approved"],
    [reqId(r2), "create_task", "approved"],
    [out[2]!.id, "mark_ready", "approved"],
  ]);
  // связь не создалась — итог говорит об этом
  assert.match(out[0]!.result, /не связана с чатом: .*связь сломана/);
  assert.ok(!listChatLinks(db, chat).some((l) => l.task_id === "SPR-1-SERVER-CHK"));
  // итог не записался совсем — запрос всё равно решён (не pending), следующие выполнены
  assert.equal(getMcpRequest(db, reqId(r2))!.result, "");
  assert.equal(await status("SPR-1-SERVER-BAD"), "draft");
  assert.equal(await status("SPR-1-SERVER-ONE"), "new");
});

test("запрос, решённый в «Ждёт меня» во время «Разрешить», пропускается; остальные выполняются", async (t) => {
  const { db, bus, app, pid, chat, call, turnKey, status } = await setup(t);
  const k = turnKey();
  for (const id of ["SPR-1-SERVER-ONE", "SPR-1-SERVER-TWO", "SPR-1-SERVER-SIX"]) {
    await call(k.key, "create_task", { project_id: pid, id, title: id });
  }
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  const r2 = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-TWO"] });
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-SIX"] });
  const deps = { db, bus, token: TOKEN, app };
  const racing = wrapApp(app, (n) => {
    if (n === 0) rejectMcpRequest(deps, reqId(r2));
  });
  const out = await decideChatKey({ ...deps, app: racing }, chat, k.id, "approved");
  assert.deepEqual(out.map((r) => r.status), ["approved", "approved"]);
  assert.ok(!out.some((r) => r.id === reqId(r2)));
  assert.equal(getMcpRequest(db, reqId(r2))!.status, "rejected");
  assert.equal(await status("SPR-1-SERVER-ONE"), "new");
  assert.equal(await status("SPR-1-SERVER-TWO"), "draft");
  assert.equal(await status("SPR-1-SERVER-SIX"), "new");
});

test("«Отклонить» через /api/mcp-requests/:id/reject: запрос из чата — chat.cards, личного ключа — без", async (t) => {
  const { db, pid, chat, call, turnKey, api, events } = await setup(t);
  const k = turnKey();
  const r = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  let seen = events.length;
  const no = await api("POST", `/api/mcp-requests/${reqId(r)}/reject`);
  assert.equal(no.status, 200, JSON.stringify(no.body));
  assert.equal(no.body.status, "rejected");
  assert.ok(events.slice(seen).some((e) => e.type === "chat.cards" && e.chat_id === chat));

  const personal = createMcpKey(db, { name: "личный", level: "manage", mode: "ask" });
  const p = await call(personal.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  seen = events.length;
  assert.equal((await api("POST", `/api/mcp-requests/${reqId(p)}/reject`)).status, 200);
  assert.ok(!events.slice(seen).some((e) => e.type === "chat.cards"));
});

/** База, у которой бросает только чтение чата запроса (mcpRequestChat); остальное — настоящая база. */
function breakChatRead(db: ApproveDeps["db"]): ApproveDeps["db"] {
  return new Proxy(db, {
    get(target, p) {
      if (p === "prepare") {
        return (sql: string) => {
          if (sql.includes("r.chat_id IS NOT NULL")) throw new Error("чтение чата упало");
          return target.prepare(sql);
        };
      }
      const v = Reflect.get(target, p, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

test("сбой чтения чата запроса: выполненное действие не становится failed, «Отклонить» не бросает", async (t) => {
  const { db, bus, app, pid, chat, call, turnKey, status } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  const deps = { db: breakChatRead(db), bus, token: TOKEN, app };

  // mark_ready выполнен — запрос approved, а не failed «Ошибка» (повтор дал бы conflict)
  const r1 = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  const one = await approveMcpRequest(deps, reqId(r1));
  assert.equal(one.status, "approved", one.result);
  assert.equal(await status("SPR-1-SERVER-ONE"), "new");

  // create_task с check: задача создана, итог approved с пометкой, связи нет
  const r2 = await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-CHK", title: "чек", check: "true" });
  const out = await decideChatKey(deps, chat, k.id, "approved");
  assert.deepEqual(out.map((r) => [r.id, r.status]), [[reqId(r2), "approved"]]);
  assert.match(out[0]!.result, /не связана с чатом: .*чтение чата упало/);
  assert.equal(await status("SPR-1-SERVER-CHK"), "draft");
  assert.ok(!listChatLinks(db, chat).some((l) => l.task_id === "SPR-1-SERVER-CHK"));

  // «Отклонить» — одиночный и весь ход: решение записано, ошибки нет
  const r3 = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-CHK"] });
  assert.equal(rejectMcpRequest(deps, reqId(r3)).status, "rejected");
  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-CHK"] });
  assert.deepEqual((await decideChatKey(deps, chat, k.id, "rejected")).map((r) => r.status), ["rejected"]);
  assert.equal(await status("SPR-1-SERVER-CHK"), "draft");
});

/** Шина, у которой падает сама отправка chat.cards (обычный EventBus глушит только сбои подписчиков). */
function breakCards(bus: EventBus, t: T): void {
  const real = bus.emit.bind(bus);
  bus.emit = (e) => {
    if (e.type === "chat.cards") throw new Error("шина упала");
    real(e);
  };
  t.after(() => {
    bus.emit = real;
  });
}

test("сбой шины на chat.cards: «Разрешить»/«Отклонить» и запрос с /mcp не становятся ошибкой", async (t) => {
  const { db, bus, app, pid, chat, call, turnKey, status, confirm } = await setup(t);
  const k = turnKey();
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-ONE", title: "один" });
  await call(k.key, "create_task", { project_id: pid, id: "SPR-1-SERVER-TWO", title: "два" });
  breakCards(bus, t);
  // /mcp: запрос записан, ответ — «Отправлено…», без ошибки (повтор модели дал бы дубль запроса)
  const r1 = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-ONE"] });
  assert.ok(!r1.isError, JSON.stringify(r1));
  assert.match(r1.content[0]!.text, /^Отправлено владельцу/);
  assert.equal(getMcpRequest(db, reqId(r1))?.status, "pending");
  const deps = { db, bus, token: TOKEN, app };

  // одиночный «Разрешить»: действие выполнено, итог записан и возвращён
  const one = await approveMcpRequest(deps, reqId(r1));
  assert.equal(one.status, "approved");
  assert.equal(await status("SPR-1-SERVER-ONE"), "new");

  const r2 = await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-TWO"] });
  assert.equal(rejectMcpRequest(deps, reqId(r2)).status, "rejected");

  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-TWO"] });
  const no = await decideChatKey(deps, chat, k.id, "rejected");
  assert.deepEqual(no.map((r) => r.status), ["rejected"]);

  await call(k.key, "mark_ready", { project_id: pid, task_ids: ["SPR-1-SERVER-TWO"] });
  const ok = await confirm(k.id, "approve");
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.map((r: { status: string }) => r.status), ["approved"]);
  assert.equal(await status("SPR-1-SERVER-TWO"), "new");
});
