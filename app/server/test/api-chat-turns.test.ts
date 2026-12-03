import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApiErrorSchema,
  ChatCritiqueStateSchema,
  ChatMessagePageSchema,
  ChatTurnStateSchema,
  CreateProjectSchema,
  ServerEventSchema,
} from "@sheberhana/shared";
import type { EngineEvent, ServerEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { addChatRole } from "../src/db/chat-roles.ts";
import { createChat, getChatTurnRow, pendingOwnerMessages, updateChat } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";

// Ходы основной модели через API (SPR-58-SERVER-CHAT_QUEUE): chat.message → очередь → ответ в ленте; turn и stop.

const TOKEN = "t";
type TurnEvent = Extract<ServerEvent, { type: "chat.turn" }>;

/** Движок-заглушка: шаг, затем ждёт release (или остановки), затем ответ «ответ N». */
function gatedAdapter() {
  const jobs: EngineJob[] = [];
  const gates: Array<() => void> = [];
  const adapter: EngineAdapter = {
    name: "stub",
    chatIsolation: true,
    async *run(job) {
      jobs.push(job);
      const n = jobs.length;
      const gate = new Promise<void>((resolve) => {
        gates.push(resolve);
        // сигнал мог оборваться до этой точки (закрытие под нагрузкой): слушатель abort уже не сработает
        if (job.signal.aborted) resolve();
        else job.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "step", tool: "Read", text: "README.md" } satisfies EngineEvent;
      await gate;
      if (job.signal.aborted) {
        yield { type: "end", exit_code: null, error: "остановлен" };
        return;
      }
      yield { type: "text", text: `ответ ${n}` };
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "stub-big" };
      yield { type: "end", exit_code: 0 };
    },
  };
  return { adapter, jobs, release: (i: number) => gates[i]!() };
}

function setup(t: TestContext, opts: { engines?: boolean; plansDir?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chat-turns-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const stub = gatedAdapter();
  // роли чата отвечают на движке claude (ROLE_MODEL_ENGINE) — своя заглушка, чтобы ходы ролей считались отдельно
  const roleStub = gatedAdapter();
  const app = buildApp({
    db,
    token: TOKEN,
    version: "test",
    bus,
    ...(opts.engines === false ? {} : { engines: { stub: stub.adapter, claude: roleStub.adapter } }),
    ...(opts.plansDir === false ? {} : { plansDir: path.join(root, "plans") }),
    logsDir: path.join(root, "logs"),
    afterClose: () => db.close(),
  });
  t.after(async () => {
    try {
      await app.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const mk = (name: string, dir: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: dir, check: "true", review: false }), "2026-12-03 10:00").id;
  const pid = mk("demo", repo);
  const otherPid = mk("other", path.join(root, "other"));
  insertAgent(db, { name: "главный", role: "lead", engine: "stub", model: "stub-big", allowed_commands: [] });
  const chatId = createChat(db, { project_id: pid }).id;
  const req = async (method: "GET" | "POST", url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    return { status: res.statusCode, body: res.body ? (res.json() as unknown) : undefined };
  };
  const base = `/api/projects/${pid}/chats/${chatId}`;
  const say = async (text: string) => assert.equal((await req("POST", `${base}/messages`, { text })).status, 201);
  const feed = async () => ChatMessagePageSchema.parse((await req("GET", `${base}/messages`)).body).items;
  const turn = async () => ChatTurnStateSchema.parse((await req("GET", `${base}/turn`)).body);
  const nextTurn = (matches: (event: TurnEvent) => boolean) =>
    new Promise<TurnEvent>((resolve) => {
      const off = bus.on((event) => {
        if (event.type !== "chat.turn" || event.chat_id !== chatId || !matches(event)) return;
        off();
        resolve(event);
      });
      t.after(off);
    });
  const nextCritique = (matches: (event: CritiqueEvent) => boolean) =>
    new Promise<CritiqueEvent>((resolve) => {
      const off = bus.on((event) => {
        if (event.type !== "chat.critique" || event.chat_id !== chatId || !matches(event)) return;
        off();
        resolve(event);
      });
      t.after(off);
    });
  return { db, app, events, stub, roleStub, pid, otherPid, chatId, req, base, say, feed, turn, nextTurn, nextCritique };
}

type CritiqueEvent = Extract<ServerEvent, { type: "chat.critique" }>;
/** Ждёт, пока заглушка движка получит n запусков (запуск идёт после подготовки папки хода). */
async function jobsReach(stub: { jobs: EngineJob[] }, n: number): Promise<void> {
  for (let i = 0; i < 2000 && stub.jobs.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(stub.jobs.length, n);
}

const started = (event: TurnEvent) => event.state === "running" && event.run_id !== null;
const idle = (event: TurnEvent) => event.state === "idle";

test("POST сообщения → ход → ответ модели в ленте; второе сообщение во время хода — второй ход после первого", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  const first = s.nextTurn(started);
  await s.say("первый");
  await first;
  const running = await s.turn();
  assert.equal(running.state, "running");
  assert.notEqual(running.run_id, null);
  assert.equal(running.queued, 0);

  await s.say("второй");
  assert.equal((await s.turn()).queued, 1);
  assert.equal(s.stub.jobs.length, 1, "второй ход не идёт параллельно");

  const second = s.nextTurn((e) => started(e) && e.run_id !== running.run_id);
  s.stub.release(0);
  await second;
  assert.equal(s.stub.jobs.length, 2);
  assert.match(s.stub.jobs[1]!.prompt, /второй/);
  const finished = s.nextTurn(idle);
  s.stub.release(1);
  await finished;
  assert.equal((await s.turn()).state, "idle");

  const items = await s.feed();
  assert.deepEqual(
    items.map((m) => [m.author.startsWith("agent:") ? "agent" : m.author, m.text]),
    [
      ["owner", "первый"],
      ["owner", "второй"],
      ["agent", "ответ 1"],
      ["agent", "ответ 2"],
    ],
  );
  const turns = s.events.filter((e): e is Extract<ServerEvent, { type: "chat.turn" }> => e.type === "chat.turn");
  assert.ok(turns.some((e) => e.state === "running" && e.queued === 1));
  assert.equal(turns.at(-1)!.state, "idle");
});

test("stop: обрывает ход, снимает очередь, «Ход остановлен»; без хода — 409", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  const none = await s.req("POST", `${s.base}/stop`);
  assert.equal(none.status, 409);
  ApiErrorSchema.parse(none.body);

  const first = s.nextTurn(started);
  await s.say("долго");
  await first;
  await s.say("ещё");
  const finished = s.nextTurn(idle);
  const r = await s.req("POST", `${s.base}/stop`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const st = ChatTurnStateSchema.parse(r.body);
  assert.equal(st.queued, 0);
  await finished;
  assert.equal((await s.turn()).state, "idle");
  assert.equal(s.stub.jobs.length, 1, "снятое сообщение не запускает ход");
  const items = await s.feed();
  assert.equal(items.at(-1)!.text, "Ход остановлен");
  assert.equal(getChatTurnRow(s.db, s.chatId)!.answered_id, items.filter((m) => m.author === "owner").at(-1)!.id);
});

test("чужой проект и несуществующий чат → 404; неверный id → 400", async (t) => {
  const s = setup(t);
  for (const url of [`/api/projects/${s.otherPid}/chats/${s.chatId}`, `/api/projects/${s.pid}/chats/9999`, `/api/projects/9999/chats/${s.chatId}`]) {
    assert.equal((await s.req("GET", `${url}/turn`)).status, 404, url);
    assert.equal((await s.req("POST", `${url}/stop`)).status, 404, url);
  }
  assert.equal((await s.req("GET", `/api/projects/${s.pid}/chats/x/turn`)).status, 400);
});

test("без движков: маршруты есть, ход не запускается, в чат — системное сообщение", async (t) => {
  const s = setup(t, { engines: false });
  await s.say("есть кто?");
  assert.deepEqual(await s.turn(), { chat_id: s.chatId, state: "idle", run_id: null, queued: 0 });
  assert.equal((await s.req("POST", `${s.base}/stop`)).status, 409);
  const items = await s.feed();
  assert.equal(items.length, 2);
  assert.equal(items[1]!.author, "system");
  assert.match(items[1]!.text, /Ход не запущен: у сервиса нет движков/);
  assert.equal(s.stub.jobs.length, 0);
});

test("без рабочей папки ходов: маршруты есть, ход не запускается, в чат — системное сообщение", async (t) => {
  const s = setup(t, { plansDir: false });
  await s.say("есть кто?");
  assert.deepEqual(await s.turn(), { chat_id: s.chatId, state: "idle", run_id: null, queued: 0 });
  assert.equal((await s.req("POST", `${s.base}/stop`)).status, 409);
  const items = await s.feed();
  assert.equal(items.length, 2);
  assert.equal(items[1]!.author, "system");
  assert.equal(items[1]!.text, "Ход не запущен: у сервиса нет рабочей папки ходов");
  assert.equal(s.stub.jobs.length, 0);
  const sys = s.events.filter((e) => e.type === "chat.message" && e.message.author === "system");
  assert.equal(sys.length, 1, "системное сообщение — событием chat.message");
});

test("закрытие сервиса прерывает идущий ход и дожидается его", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  const first = s.nextTurn(started);
  await s.say("x");
  await first;
  await s.app.close();
  assert.equal(s.stub.jobs[0]!.signal.aborted, true);
});

// ── критика ролей и @роль (SPR-60-SERVER-CHAT_CRITIQUE)

const critiqueOf = (body: unknown) => ChatCritiqueStateSchema.parse(body);

test("POST critique: две роли чата идут одновременно, ответ — running из двух; критика в ленте, основная модель молчит", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chatId, "architect");
  addChatRole(s.db, s.chatId, "security");
  const r = await s.req("POST", `${s.base}/critique`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(critiqueOf(r.body).running.map((x) => x.role_key), ["architect", "security"]);
  // обе роли запущены движком, пока ни одна не закончила
  await jobsReach(s.roleStub, 2);
  assert.equal(critiqueOf((await s.req("GET", `${s.base}/critique`)).body).running.length, 2);
  const done = s.nextCritique((e) => e.running.length === 0);
  s.roleStub.release(0);
  s.roleStub.release(1);
  await done;
  const items = await s.feed();
  assert.deepEqual(items.filter((m) => m.kind === "critique").map((m) => m.author).sort(), ["role:architect", "role:security"]);
  assert.equal(s.stub.jobs.length, 0, "основная модель не запускалась");
  assert.deepEqual(critiqueOf((await s.req("GET", `${s.base}/critique`)).body), { chat_id: s.chatId, running: [] });
});

test("POST critique: roles — только эти роли; пять ключей и роль не из чата — 400; ролей нет — 409; архив — 409", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  const none = await s.req("POST", `${s.base}/critique`, {});
  assert.equal(none.status, 409);
  assert.match(ApiErrorSchema.parse(none.body).message, /добавьте роль/);
  addChatRole(s.db, s.chatId, "architect");
  addChatRole(s.db, s.chatId, "security");
  assert.equal((await s.req("POST", `${s.base}/critique`, { roles: ["architect", "security", "growth", "qa", "devops"] })).status, 400);
  const foreign = await s.req("POST", `${s.base}/critique`, { roles: ["growth"] });
  assert.equal(foreign.status, 400);
  assert.match(ApiErrorSchema.parse(foreign.body).message, /growth/);
  assert.equal(s.roleStub.jobs.length, 0);

  const one = await s.req("POST", `${s.base}/critique`, { roles: ["security"] });
  assert.deepEqual(critiqueOf(one.body).running.map((x) => x.role_key), ["security"]);
  await jobsReach(s.roleStub, 1);
  const stopped = s.nextCritique((e) => e.running.length === 0);
  assert.equal((await s.req("POST", `${s.base}/stop`)).status, 200);
  await stopped;

  updateChat(s.db, s.pid, s.chatId, { archived: true });
  assert.equal((await s.req("POST", `${s.base}/critique`, {})).status, 409);
  updateChat(s.db, s.pid, s.chatId, { archived: false });
  s.db.prepare("UPDATE projects SET archived = 1 WHERE id = ?").run(s.pid);
  assert.equal((await s.req("POST", `${s.base}/critique`, {})).status, 409);
  assert.equal(s.roleStub.jobs.length, 1);
  for (const url of [`/api/projects/${s.otherPid}/chats/${s.chatId}`, `/api/projects/${s.pid}/chats/9999`]) {
    assert.equal((await s.req("POST", `${url}/critique`, {})).status, 404, url);
    assert.equal((await s.req("GET", `${url}/critique`)).status, 404, url);
  }
});

test("@архитектор: role_key, ход только Архитектора, очередь основной модели не стартует", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chatId, "architect");
  addChatRole(s.db, s.chatId, "security");
  const begun = s.nextCritique((e) => e.running.length > 0);
  await s.say("@архитектор глянь схему");
  const ev = await begun;
  assert.deepEqual(ev.running.map((x) => x.role_key), ["architect"]);
  const owner = (await s.feed()).find((m) => m.author === "owner")!;
  assert.equal(owner.role_key, "architect");
  assert.deepEqual(pendingOwnerMessages(s.db, s.chatId), []);
  await jobsReach(s.roleStub, 1);
  assert.match(s.roleStub.jobs[0]!.prompt, /глянь схему/);
  assert.equal((await s.turn()).state, "idle");
  const done = s.nextCritique((e) => e.running.length === 0);
  s.roleStub.release(0);
  await done;
  assert.equal(s.stub.jobs.length, 0, "основная модель не отвечала");
  assert.equal(s.events.filter((e) => e.type === "chat.turn").length, 0);
  assert.equal((await s.feed()).at(-1)!.author, "role:architect");
});

test("@кто-то, кого нет в чате, — обычное сообщение: отвечает основная модель", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chatId, "architect");
  const first = s.nextTurn(started);
  await s.say("@маркетинг что скажешь");
  await first;
  const owner = (await s.feed()).find((m) => m.author === "owner")!;
  assert.equal(owner.role_key, null);
  assert.equal(s.roleStub.jobs.length, 0);
  const finished = s.nextTurn(idle);
  s.stub.release(0);
  await finished;
  assert.equal((await s.feed()).at(-1)!.author.startsWith("agent:"), true);
});

test("stop во время критики и хода основной модели обрывает и то и другое; повторный stop — 409", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chatId, "architect");
  addChatRole(s.db, s.chatId, "security");
  const first = s.nextTurn(started);
  await s.say("обычный вопрос");
  await first;
  await s.req("POST", `${s.base}/critique`, {});
  await jobsReach(s.roleStub, 2);
  const rolesDone = s.nextCritique((e) => e.running.length === 0);
  const turnDone = s.nextTurn(idle);
  const r = await s.req("POST", `${s.base}/stop`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  ChatTurnStateSchema.parse(r.body);
  assert.equal(s.roleStub.jobs[0]!.signal.aborted, true);
  assert.equal(s.roleStub.jobs[1]!.signal.aborted, true);
  assert.equal(s.stub.jobs[0]!.signal.aborted, true);
  await rolesDone;
  await turnDone;
  assert.equal((await s.req("POST", `${s.base}/stop`)).status, 409);
});

test("stop только во время критики: 200 с ChatTurnState idle, роли оборваны", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chatId, "architect");
  await s.req("POST", `${s.base}/critique`, {});
  await jobsReach(s.roleStub, 1);
  const rolesDone = s.nextCritique((e) => e.running.length === 0);
  const r = await s.req("POST", `${s.base}/stop`);
  assert.equal(r.status, 200);
  assert.deepEqual(ChatTurnStateSchema.parse(r.body), { chat_id: s.chatId, state: "idle", run_id: null, queued: 0 });
  assert.equal(s.roleStub.jobs[0]!.signal.aborted, true);
  await rolesDone;
  assert.deepEqual(critiqueOf((await s.req("GET", `${s.base}/critique`)).body).running, []);
});

test("DELETE роли во время критики обрывает её ход без записи в ленту; другая роль доигрывает", { timeout: 30_000 }, async (t) => {
  const s = setup(t);
  addChatRole(s.db, s.chatId, "architect");
  addChatRole(s.db, s.chatId, "security");
  await s.req("POST", `${s.base}/critique`, {});
  await jobsReach(s.roleStub, 2);
  const architectJob = s.roleStub.jobs.findIndex((j) => j.prompt.includes("«Архитектор»"));
  assert.notEqual(architectJob, -1);
  const securityJob = 1 - architectJob;
  const left = s.nextCritique((e) => e.running.length === 1);
  const del = await s.app.inject({ method: "DELETE", url: `${s.base}/roles/architect`, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(del.statusCode, 204);
  assert.equal(s.roleStub.jobs[architectJob]!.signal.aborted, true, "ход убранной роли оборван");
  assert.equal(s.roleStub.jobs[securityJob]!.signal.aborted, false, "другая роль идёт дальше");
  assert.deepEqual((await left).running.map((x) => x.role_key), ["security"]);
  const done = s.nextCritique((e) => e.running.length === 0);
  s.roleStub.release(securityJob);
  await done;
  const items = await s.feed();
  assert.deepEqual(items.filter((m) => m.role_key === "architect"), [], "от убранной роли в ленте ничего");
  assert.deepEqual(items.filter((m) => m.kind === "critique").map((m) => m.author), ["role:security"]);
});

test("без движков: критика и @роль не запускаются, в чат — системное сообщение", async (t) => {
  const s = setup(t, { engines: false });
  addChatRole(s.db, s.chatId, "architect");
  const r = await s.req("POST", `${s.base}/critique`, {});
  assert.equal(r.status, 200);
  assert.deepEqual(critiqueOf(r.body), { chat_id: s.chatId, running: [] });
  assert.deepEqual(critiqueOf((await s.req("GET", `${s.base}/critique`)).body).running, []);
  await s.say("@architect глянь");
  const items = await s.feed();
  assert.deepEqual(items.map((m) => m.author), ["system", "owner", "system"]);
  assert.match(items[0]!.text, /Ход не запущен: у сервиса нет движков/);
  assert.match(items[2]!.text, /Ход не запущен: у сервиса нет движков/);
  assert.equal(s.stub.jobs.length + s.roleStub.jobs.length, 0);
});
