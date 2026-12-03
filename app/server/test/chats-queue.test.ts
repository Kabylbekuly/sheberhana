import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, ServerEventSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { addChatMessage, createChat, getChatTurnRow, markAnswered, pendingOwnerMessages } from "../src/db/chats.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createChatTurns, type ChatTurnRunCall } from "../src/chats/queue.ts";

// Очередь ходов чата (SPR-58-SERVER-CHAT_QUEUE): подставной run с управляемым промисом.

type T = { after: (fn: () => void | Promise<void>) => void };

interface Call extends ChatTurnRunCall {
  /** Сообщения владельца, которые ход «взял» при старте. */
  took: number[];
  finish: () => void;
  fail: (e: Error) => void;
}

function setup(t: T, opts: { answer?: boolean } = {}) {
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-03 10:00");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(ServerEventSchema.parse(e)));
  const calls: Call[] = [];
  let running = 0;
  let maxRunning = 0;
  const answer = opts.answer ?? true;
  const turns = createChatTurns({
    db,
    bus,
    run: (call) => {
      // как runChatTurn: берёт неотвеченные синхронно, отмечает отвеченными в конце
      const took = pendingOwnerMessages(db, call.chat_id).map((m) => m.id);
      running++;
      maxRunning = Math.max(maxRunning, running);
      return new Promise<void>((resolve, reject) => {
        let ended = false;
        const end = () => {
          if (ended) return;
          ended = true;
          running--;
          if (answer && took.length > 0) markAnswered(db, call.chat_id, took.at(-1)!);
        };
        const c: Call = {
          ...call,
          took,
          finish: () => {
            end();
            resolve();
          },
          fail: (e) => {
            end();
            reject(e);
          },
        };
        call.signal.addEventListener("abort", () => c.finish(), { once: true });
        calls.push(c);
      });
    },
  });
  t.after(async () => {
    await turns.close();
    db.close();
  });
  const chat = () => createChat(db, { project_id: project.id }).id;
  const owner = (chatId: number, text = "привет") => {
    const m = addChatMessage(db, { chat_id: chatId, author: "owner", text });
    turns.enqueue(chatId);
    return m;
  };
  const turnEvents = (chatId: number) =>
    events.filter((e): e is Extract<ServerEvent, { type: "chat.turn" }> => e.type === "chat.turn" && e.chat_id === chatId);
  return { db, bus, events, calls, turns, chat, owner, turnEvents, pid: project.id, maxRunning: () => maxRunning };
}

const tick = () => new Promise((r) => setImmediate(r));

test("одно сообщение — один ход; события running → idle; повторный enqueue без новых сообщений ничего не запускает", async (t) => {
  const s = setup(t);
  const id = s.chat();
  const m = s.owner(id);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.calls[0]!.took, [m.id]);
  assert.deepEqual(s.turns.state(id), { chat_id: id, state: "running", run_id: null, queued: 0 });
  s.calls[0]!.finish();
  await tick();
  assert.deepEqual(s.turns.state(id), { chat_id: id, state: "idle", run_id: null, queued: 0 });
  assert.deepEqual(
    s.turnEvents(id).map((e) => [e.state, e.queued, e.project_id]),
    [
      ["running", 0, s.pid],
      ["idle", 0, s.pid],
    ],
  );
  s.turns.enqueue(id);
  s.turns.enqueue(9999);
  assert.equal(s.calls.length, 1);
});

test("сообщения во время хода ждут: queued растёт, второй ход после первого и берёт оба, не параллельно", async (t) => {
  const s = setup(t);
  const id = s.chat();
  s.owner(id, "1");
  const m2 = s.owner(id, "2");
  const m3 = s.owner(id, "3");
  assert.equal(s.calls.length, 1, "во время хода новый ход не стартует");
  assert.equal(s.turns.state(id).queued, 2);
  assert.deepEqual(
    s.turnEvents(id).map((e) => e.queued),
    [0, 1, 2],
  );
  s.calls[0]!.finish();
  await tick();
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.calls[1]!.took, [m2.id, m3.id]);
  assert.equal(s.maxRunning(), 1);
  assert.equal(s.turns.state(id).state, "running");
  assert.equal(s.turns.state(id).queued, 0);
  s.calls[1]!.finish();
  await tick();
  assert.equal(s.calls.length, 2);
  assert.equal(s.turns.state(id).state, "idle");
  assert.equal(pendingOwnerMessages(s.db, id).length, 0);
});

test("два чата идут параллельно и независимо", async (t) => {
  const s = setup(t);
  const a = s.chat();
  const b = s.chat();
  s.owner(a);
  s.owner(b);
  assert.equal(s.calls.length, 2);
  assert.equal(s.maxRunning(), 2);
  assert.deepEqual(
    s.calls.map((c) => c.chat_id),
    [a, b],
  );
  s.calls[1]!.finish();
  await tick();
  assert.equal(s.turns.state(a).state, "running");
  assert.equal(s.turns.state(b).state, "idle");
});

test("ошибка run не ломает очередь: следующий ход по пришедшему сообщению идёт", async (t) => {
  const s = setup(t);
  const id = s.chat();
  s.owner(id, "1");
  const m2 = s.owner(id, "2");
  s.calls[0]!.fail(new Error("упал"));
  await tick();
  assert.equal(s.calls.length, 2, "сообщение, пришедшее во время упавшего хода, не потеряно");
  assert.deepEqual(s.calls[1]!.took, [m2.id]);
  s.calls[1]!.fail(new Error("снова"));
  await tick();
  assert.equal(s.turns.state(id).state, "idle");
  s.owner(id, "3");
  assert.equal(s.calls.length, 3);
});

test("ход не ответил (дневной потолок): сообщения не повторяются по кругу, следующее сообщение запускает ход", async (t) => {
  const s = setup(t, { answer: false });
  const id = s.chat();
  const m1 = s.owner(id, "1");
  s.calls[0]!.finish();
  await tick();
  await tick();
  assert.equal(s.calls.length, 1, "неотвеченные, уже взятые ходом, не запускают новый ход");
  assert.equal(s.turns.state(id).state, "idle");
  const m2 = s.owner(id, "2");
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.calls[1]!.took, [m1.id, m2.id]);
});

test("run_id — из первого chat.step этого чата; шаги чужого чата и следующие шаги не меняют его", async (t) => {
  const s = setup(t);
  const id = s.chat();
  const other = s.chat();
  s.owner(id);
  const step = { kind: "read" as const, text: "a.ts", at: "2026-12-03 10:00:00" };
  s.bus.emit({ type: "chat.step", project_id: s.pid, chat_id: other, run_id: 5, step });
  assert.equal(s.turns.state(id).run_id, null);
  s.bus.emit({ type: "chat.step", project_id: s.pid, chat_id: id, run_id: 7, step });
  s.bus.emit({ type: "chat.step", project_id: s.pid, chat_id: id, run_id: 8, step });
  assert.equal(s.turns.state(id).run_id, 7);
  assert.deepEqual(
    s.turnEvents(id).map((e) => e.run_id),
    [null, 7],
  );
  s.calls[0]!.finish();
  await tick();
  assert.equal(s.turns.state(id).run_id, null);
});

test("stop прерывает ход и снимает очередь: ждущие сообщения отмечены отвеченными, следующего хода нет", async (t) => {
  const s = setup(t, { answer: false });
  const id = s.chat();
  s.owner(id, "1");
  s.owner(id, "2");
  const m3 = s.owner(id, "3");
  assert.equal(s.turns.stop(9999), undefined);
  const st = s.turns.stop(id);
  assert.deepEqual(st, { chat_id: id, state: "running", run_id: null, queued: 0 });
  assert.equal(s.calls[0]!.signal.aborted, true);
  assert.equal(getChatTurnRow(s.db, id)!.answered_id, m3.id);
  await tick();
  await tick();
  assert.equal(s.calls.length, 1, "после «Остановить» следующий ход не запускается");
  assert.equal(s.turns.state(id).state, "idle");
  assert.equal(s.turns.stop(id), undefined, "без хода — undefined");
  // новое сообщение после остановки — обычный ход
  s.owner(id, "4");
  assert.equal(s.calls.length, 2);
});

test("close прерывает все ходы и ждёт их; после close enqueue ничего не запускает; повторный close не бросает", async (t) => {
  const s = setup(t);
  const a = s.chat();
  const b = s.chat();
  s.owner(a);
  s.owner(b);
  s.owner(a, "в очереди");
  await s.turns.close();
  assert.ok(s.calls.every((c) => c.signal.aborted));
  assert.equal(s.calls.length, 2, "после close ход из очереди не запускается");
  assert.equal(s.turns.state(a).state, "idle");
  assert.equal(s.turns.state(b).state, "idle");
  s.owner(a, "после");
  assert.equal(s.calls.length, 2);
  await s.turns.close();
});

test("close ждёт ход, который завершается не сразу", async (t) => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "d", path: "/tmp/d", check: "true", review: false }), "2026-12-03 10:00").id;
  t.after(() => db.close());
  let finished = false;
  const turns = createChatTurns({
    db,
    bus: new EventBus(),
    run: async () => {
      await new Promise((r) => setTimeout(r, 20));
      finished = true;
    },
  });
  const id = createChat(db, { project_id: pid }).id;
  addChatMessage(db, { chat_id: id, author: "owner", text: "x" });
  turns.enqueue(id);
  await turns.close();
  assert.equal(finished, true);
});
