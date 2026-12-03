import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { EngineEvent } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { chatMcpUrl } from "../src/api/chat-turns.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { addChatMessage, createChat, getChatTurnRow } from "../src/db/chats.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { createChatMcpKey, createMcpKey } from "../src/db/mcp-keys.ts";
import { CHAT_MCP_FILE, CHAT_MCP_SERVER, openChatHands, revokeStaleChatKeys, unrevokedChatKeys } from "../src/chats/hands.ts";
import { runChatTurn, type ChatTurnDeps } from "../src/chats/turn.ts";

// Руки хода чата (SPR-59-SERVER-CHAT_HANDS): ключ своего чата на один ход, конфигурация MCP — текстом в задании
// движка, не файлом в папке хода (её модель читает); после хода — и при ответе, и при сбое, и при остановке — ключ
// отозван (/mcp — 401). Неудачный отзыв повторяется; ключи, пережившие сбой сервиса, отзываются при старте и перед ходом.

const TOKEN = "d".repeat(64);
const URL = "http://127.0.0.1:4310/mcp";
type T = { after: (fn: () => void | Promise<void>) => void };

function setup(t: T) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-chat-hands-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true", review: false }), "2026-12-03 10:00");
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: path.join(root, "other"), check: "true", review: false }), "2026-12-03 10:00");
  const bus = new EventBus();
  const app = buildApp({ db, token: TOKEN, version: "test", bus });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  /** initialize на /mcp с ключом: 200 — ключ действует, 401 — отозван. */
  const mcpStatus = async (key: string) =>
    (await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${key}` },
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    })).statusCode;
  const liveKeys = () => Number((db.prepare("SELECT COUNT(*) AS n FROM mcp_keys WHERE revoked_at IS NULL").get() as { n: number }).n);
  const allKeys = () => Number((db.prepare("SELECT COUNT(*) AS n FROM mcp_keys").get() as { n: number }).n);
  return { root, repo, db, bus, app, pid: project.id, otherPid: other.id, dir: path.join(root, "chats"), mcpStatus, liveKeys, allKeys };
}
type S = ReturnType<typeof setup>;

/** Ключ и адрес из текста конфигурации MCP. */
function readConfig(text: string): { key: string; url: string } {
  const cfg = JSON.parse(text) as { mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }> };
  const srv = cfg.mcpServers[CHAT_MCP_SERVER]!;
  assert.equal(srv.type, "http");
  assert.match(srv.headers.Authorization, /^Bearer qjk_/);
  return { key: srv.headers.Authorization.slice("Bearer ".length), url: srv.url };
}

test("openChatHands: ключ своего чата текстом конфигурации, на диск не пишется; close — 401; повтор close безопасен", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const dir = path.join(s.dir, `chat-${chat.id}`);
  const h = await openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir, url: URL });
  const { key, url } = readConfig(h.config);
  assert.equal(url, URL);
  assert.ok(!h.config.includes(TOKEN), "токена владельца в конфигурации нет");
  assert.equal(fs.existsSync(path.join(dir, CHAT_MCP_FILE)), false, "файла с ключом в папке хода нет");
  const row = s.db.prepare("SELECT project_id, chat_id, revoked_at FROM mcp_keys WHERE id = ?").get(h.keyId) as Record<string, unknown>;
  assert.deepEqual({ ...row }, { project_id: s.pid, chat_id: chat.id, revoked_at: null });
  assert.equal(await s.mcpStatus(key), 200);

  h.close();
  assert.equal(await s.mcpStatus(key), 401);
  h.close();
  assert.equal(s.liveKeys(), 0);
  assert.deepEqual(unrevokedChatKeys(s.db), []);
});

test("openChatHands: mcp.json с ключом от прежней версии рук в папке хода удаляется", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const dir = path.join(s.dir, `chat-${chat.id}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, CHAT_MCP_FILE), "Bearer qjk_old", { mode: 0o600 });
  const h = await openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir, url: URL });
  t.after(() => h.close());
  assert.equal(fs.existsSync(path.join(dir, CHAT_MCP_FILE)), false);
  assert.equal(await s.mcpStatus(readConfig(h.config).key), 200);
});

test("openChatHands: сбой подготовки — ключ сразу отозван, ошибка наружу", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const dir = path.join(s.dir, `chat-${chat.id}`);
  // на месте mcp.json — непустая папка: rm без recursive бросает
  fs.mkdirSync(path.join(dir, CHAT_MCP_FILE), { recursive: true });
  fs.writeFileSync(path.join(dir, CHAT_MCP_FILE, "x"), "x");
  await assert.rejects(openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir, url: URL }));
  assert.equal(s.allKeys(), 1, "ключ был создан");
  assert.equal(s.liveKeys(), 0, "и отозван");
});

/** База бросает на отзыве ключа, пока fail = true. */
function failRevoke(s: S, t: T) {
  const state = { fail: true };
  const orig = s.db.prepare.bind(s.db);
  const patched = (sql: string) => {
    if (state.fail && sql.includes("SET revoked_at")) throw new Error("database is locked");
    return orig(sql);
  };
  Object.defineProperty(s.db, "prepare", { value: patched, configurable: true, writable: true });
  t.after(() => {
    delete (s.db as unknown as Record<string, unknown>).prepare;
  });
  return state;
}

test("close: отзыв не удался — ключ в списке неотозванных, не бросает; повтор close отзывает", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const h = await openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir: path.join(s.dir, `chat-${chat.id}`), url: URL });
  const { key } = readConfig(h.config);
  const db = failRevoke(s, t);
  assert.doesNotThrow(() => h.close());
  assert.deepEqual(unrevokedChatKeys(s.db), [h.keyId], "ключ отмечен неотозванным");
  assert.equal(await s.mcpStatus(key), 200, "пока база не отвечает, ключ ещё действует");
  db.fail = false;
  h.close();
  assert.equal(await s.mcpStatus(key), 401, "повтор close отозвал");
  assert.deepEqual(unrevokedChatKeys(s.db), []);
});

test("неотозванный ключ (сбой close) отзывает следующий ход с руками, даже без повтора close", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const dir = path.join(s.dir, `chat-${chat.id}`);
  const h1 = await openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir, url: URL });
  const db = failRevoke(s, t);
  h1.close();
  db.fail = false;
  const h2 = await openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir, url: URL });
  t.after(() => h2.close());
  assert.equal(await s.mcpStatus(readConfig(h1.config).key), 401, "старый ключ отозван перед новым ходом");
  assert.equal(await s.mcpStatus(readConfig(h2.config).key), 200, "ключ идущего хода действует");
  assert.deepEqual(unrevokedChatKeys(s.db), []);
});

test("revokeStaleChatKeys: отзывает ключи чатов без идущего хода (сбой сервиса), не трогает идущие и личные", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  // ключ хода, чей finally не выполнился (kill сервиса посреди хода)
  const orphan = createChatMcpKey(s.db, { project_id: s.pid, chat_id: chat.id });
  const personal = createMcpKey(s.db, { name: "личный", level: "read", mode: "ask" });
  const h = await openChatHands(s.db, { project_id: s.pid, chat_id: chat.id, dir: path.join(s.dir, `chat-${chat.id}`), url: URL });
  t.after(() => h.close());
  assert.equal(await s.mcpStatus(orphan.key), 401, "осиротевший ключ отозван уже при открытии нового хода");
  const orphan2 = createChatMcpKey(s.db, { project_id: s.pid, chat_id: chat.id });
  assert.equal(revokeStaleChatKeys(s.db), 1);
  assert.equal(await s.mcpStatus(orphan2.key), 401);
  assert.equal(await s.mcpStatus(readConfig(h.config).key), 200, "ключ идущего хода не тронут");
  assert.equal(await s.mcpStatus(personal.key), 200, "личный ключ не тронут");
  assert.equal(revokeStaleChatKeys(s.db), 0, "повтор — нечего отзывать");
});

test("старт сервиса (register): ключи чатов, пережившие сбой, отозваны", async (t) => {
  const s = setup(t);
  const chat = createChat(s.db, { project_id: s.pid });
  const orphan = createChatMcpKey(s.db, { project_id: s.pid, chat_id: chat.id });
  assert.equal(await s.mcpStatus(orphan.key), 200);
  // новый запуск сервиса на той же базе
  const app2 = buildApp({ db: s.db, token: TOKEN, version: "test", bus: new EventBus() });
  t.after(() => app2.close());
  assert.equal(await s.mcpStatus(orphan.key), 401);
});

type Seen = { mcpConfig: string | undefined; key?: string; status?: number; prompt: string; fileDuringTurn: boolean };

/** Движок с MCP: снимает job.mcpConfig и проверяет ключ из конфигурации на /mcp прямо во время хода. */
function handsAdapter(s: S, seen: Seen[], body: (job: EngineJob) => AsyncIterable<EngineEvent>, mcp = true): EngineAdapter {
  return {
    name: "claude",
    resume: true,
    chatIsolation: true,
    ...(mcp ? { mcp: true } : {}),
    async *run(job) {
      const snap: Seen = { mcpConfig: job.mcpConfig, prompt: job.prompt, fileDuringTurn: fs.existsSync(path.join(job.outDir!, CHAT_MCP_FILE)) };
      seen.push(snap);
      if (job.mcpConfig) {
        snap.key = readConfig(job.mcpConfig).key;
        snap.status = await s.mcpStatus(snap.key);
      }
      yield* body(job);
    },
  };
}

const answer = async function* (): AsyncIterable<EngineEvent> {
  yield { type: "text", text: "сделал" };
  yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "opus" };
  yield { type: "end", exit_code: 0 };
};

/** mcpUrl: функция адреса; null — поля mcpUrl в deps нет вовсе. */
function turnDeps(s: S, adapter: EngineAdapter, mcpUrl: (() => string | undefined) | null = () => URL): ChatTurnDeps {
  return { db: s.db, bus: s.bus, engines: { claude: adapter }, dir: s.dir, ...(mcpUrl ? { mcpUrl } : {}) };
}

let agents = 0;
function chatWithMessage(s: S) {
  const agent = insertAgent(s.db, { name: `клод ${++agents}`, role: "lead", engine: "claude", model: "opus", allowed_commands: [] });
  const chat = createChat(s.db, { project_id: s.pid, agent_id: agent.id });
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "давай делай" });
  return { agent, chat };
}

test("ход с руками: mcpConfig в задании, ключ действует во время хода; после ответа — 401; файла с ключом в папке хода нет", async (t) => {
  const s = setup(t);
  const created = await s.app.inject({
    method: "POST",
    url: `/api/projects/${s.pid}/tasks`,
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: { id: "SPR-7-SERVER-OLD", title: "старая" },
  });
  assert.equal(created.statusCode, 201, created.body);
  const { agent, chat } = chatWithMessage(s);
  const seen: Seen[] = [];
  const withSession = async function* (job: EngineJob): AsyncIterable<EngineEvent> {
    job.onSession?.("sess-1");
    yield* answer();
  };
  const r = await runChatTurn(turnDeps(s, handsAdapter(s, seen, withSession)), { chat_id: chat.id });
  assert.equal(r.status, "answered");
  assert.equal(seen.length, 1);
  assert.equal(readConfig(seen[0]!.mcpConfig!).url, URL);
  assert.ok(!seen[0]!.prompt.includes(seen[0]!.key!), "ключа в тексте задания нет");
  assert.equal(seen[0]!.status, 200, "во время хода ключ действует");
  assert.match(seen[0]!.prompt, new RegExp(`project_id = ${s.pid};`));
  assert.match(seen[0]!.prompt, /create_task/);
  assert.match(seen[0]!.prompt, /SPR-8-<ОБЛАСТЬ>-<ИМЯ>/, "спринт черновиков — следующий после 7");
  assert.doesNotMatch(seen[0]!.prompt, /Действий на доске у тебя пока нет/);
  assert.ok(!seen[0]!.prompt.includes(TOKEN), "токена владельца в задании нет");
  assert.equal(seen[0]!.fileDuringTurn, false, "mcp.json в папке хода не было и во время хода");
  assert.equal(await s.mcpStatus(seen[0]!.key!), 401, "ключ отозван");
  assert.equal(s.liveKeys(), 0);
  // сессия с руками — свой ключ сессии: ход без рук её не продолжит, и наоборот
  assert.equal(getChatTurnRow(s.db, chat.id)!.session_engine, `claude#${agent.id}+mcp`);
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "дальше" });
  const r2 = await runChatTurn(turnDeps(s, handsAdapter(s, seen, withSession)), { chat_id: chat.id });
  assert.equal(r2.resumed, true, "ход с руками продолжает сессию с руками");
  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "без рук" });
  const r3 = await runChatTurn(turnDeps(s, handsAdapter(s, seen, withSession), () => undefined), { chat_id: chat.id });
  assert.equal(r3.resumed, false, "ход без рук не продолжает сессию с руками");
  assert.match(seen[2]!.prompt, /Действий на доске у тебя пока нет/);
});

test("ход с руками: сбой движка (бросает) и остановка — ключ отозван, файла с ключом не было", async (t) => {
  const s = setup(t);
  const { chat } = chatWithMessage(s);
  const seen: Seen[] = [];
  const failing = handsAdapter(s, seen, async function* () {
    yield { type: "text", text: "начал" };
    throw new Error("движок упал");
  });
  const r1 = await runChatTurn(turnDeps(s, failing), { chat_id: chat.id });
  assert.equal(r1.status, "failed");
  assert.equal(seen[0]!.status, 200);
  assert.equal(seen[0]!.fileDuringTurn, false);
  assert.equal(await s.mcpStatus(seen[0]!.key!), 401);

  addChatMessage(s.db, { chat_id: chat.id, author: "owner", text: "ещё раз" });
  const ac = new AbortController();
  const stopping = handsAdapter(s, seen, async function* (job) {
    yield { type: "text", text: "думаю" };
    ac.abort();
    assert.equal(job.signal.aborted, true);
    yield { type: "end", exit_code: null, error: "остановлен" };
  });
  const r2 = await runChatTurn(turnDeps(s, stopping), { chat_id: chat.id, signal: ac.signal });
  assert.equal(r2.status, "stopped");
  assert.equal(seen.length, 2);
  assert.notEqual(seen[1]!.key, seen[0]!.key, "каждый ход — новый ключ");
  assert.equal(seen[1]!.status, 200);
  assert.equal(seen[1]!.fileDuringTurn, false);
  assert.equal(await s.mcpStatus(seen[1]!.key!), 401);
  assert.equal(s.liveKeys(), 0);
  assert.equal(s.allKeys(), 2);
});

test("без рук: движок без mcp или нет адреса сервиса — ни mcpConfig, ни ключа, прежняя строка задания", async (t) => {
  const s = setup(t);
  const cases: Array<{ mcp: boolean; url: (() => string | undefined) | null }> = [
    { mcp: false, url: () => URL },
    { mcp: true, url: () => undefined },
    { mcp: true, url: null },
  ];
  for (const c of cases) {
    const { chat } = chatWithMessage(s);
    const seen: Seen[] = [];
    const r = await runChatTurn(turnDeps(s, handsAdapter(s, seen, answer, c.mcp), c.url), { chat_id: chat.id });
    assert.equal(r.status, "answered", JSON.stringify(c));
    assert.equal(seen[0]!.mcpConfig, undefined, JSON.stringify(c));
    assert.match(seen[0]!.prompt, /Действий на доске у тебя пока нет/);
    assert.equal(fs.existsSync(path.join(s.dir, `chat-${chat.id}`, CHAT_MCP_FILE)), false);
  }
  assert.equal(s.allKeys(), 0);
});

test("chatMcpUrl: без listen — undefined; после listen — 127.0.0.1:<порт>/mcp", async (t) => {
  const s = setup(t);
  assert.equal(chatMcpUrl(s.app), undefined);
  await s.app.listen({ host: "127.0.0.1", port: 0 });
  const a = s.app.server.address();
  assert.ok(a && typeof a === "object");
  assert.equal(chatMcpUrl(s.app), `http://127.0.0.1:${a.port}/mcp`);
});
