import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CHAT_ROLES_MAX, CreateProjectSchema, ServerEventSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { createChat } from "../src/db/chats.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createChatCritique, type ChatCritiqueRunCall } from "../src/chats/critique.ts";

// Критика ролей (SPR-60-SERVER-CHAT_CRITIQUE): подставной run с управляемым промисом.

type CritiqueEvent = Extract<ServerEvent, { type: "chat.critique" }>;

interface Call extends ChatCritiqueRunCall {
  finish: () => void;
  fail: (e: Error) => void;
}

function setup(t: TestContext, opts: { throwSync?: boolean } = {}) {
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-03 10:00");
  const bus = new EventBus();
  const events: CritiqueEvent[] = [];
  const offEvents = bus.on((e) => {
    const parsed = ServerEventSchema.parse(e);
    if (parsed.type === "chat.critique") events.push(parsed);
  });
  t.after(offEvents);
  const calls: Call[] = [];
  let running = 0;
  let maxRunning = 0;
  const critique = createChatCritique({
    db,
    bus,
    run: (call) => {
      if (opts.throwSync) throw new Error("сбой до промиса");
      running++;
      maxRunning = Math.max(maxRunning, running);
      return new Promise<void>((resolve, reject) => {
        let ended = false;
        const end = () => {
          if (ended) return false;
          ended = true;
          running--;
          return true;
        };
        const c: Call = {
          ...call,
          finish: () => {
            if (end()) resolve();
          },
          fail: (e) => {
            if (end()) reject(e);
          },
        };
        call.signal.addEventListener("abort", () => c.finish(), { once: true });
        calls.push(c);
      });
    },
  });
  t.after(async () => {
    await critique.close();
    db.close();
  });
  const chatId = createChat(db, { project_id: project.id }).id;
  const otherChat = createChat(db, { project_id: project.id }).id;
  return { db, bus, critique, calls, events, project, chatId, otherChat, maxRunning: () => maxRunning, running: () => running };
}

const critiqueReq = { kind: "critique" } as const;
const tick = () => new Promise((r) => setImmediate(r));
const keysOf = (st: { running: { role_key: string }[] }) => st.running.map((r) => r.role_key);

test("две роли стартуют сразу и идут одновременно; состояние и события chat.critique", async (t) => {
  const s = setup(t);
  const st = s.critique.start(s.chatId, ["architect", "security"], critiqueReq);
  assert.deepEqual(st, {
    chat_id: s.chatId,
    running: [
      { role_key: "architect", run_id: null },
      { role_key: "security", run_id: null },
    ],
  });
  assert.equal(s.calls.length, 2, "оба хода вызваны до завершения первого");
  assert.equal(s.maxRunning(), 2);
  assert.deepEqual(s.calls.map((c) => [c.chat_id, c.role_key, c.request.kind]), [
    [s.chatId, "architect", "critique"],
    [s.chatId, "security", "critique"],
  ]);
  assert.equal(s.events.length, 1, "одно событие на старт");
  assert.deepEqual(keysOf(s.events[0]!), ["architect", "security"]);
  assert.equal(s.events[0]!.project_id, s.project.id);

  s.calls[0]!.finish();
  await tick();
  assert.deepEqual(keysOf(s.critique.state(s.chatId)), ["security"]);
  assert.deepEqual(keysOf(s.events.at(-1)!), ["security"]);

  s.calls[1]!.fail(new Error("упал"));
  await tick();
  assert.deepEqual(s.critique.state(s.chatId), { chat_id: s.chatId, running: [] });
  assert.deepEqual(s.events.at(-1)!.running, []);
  assert.equal(s.events.length, 3);
  // соседний чат не задет
  assert.deepEqual(s.critique.state(s.otherChat), { chat_id: s.otherChat, running: [] });
});

test("повторный старт идущей роли её не дублирует, новую добавляет; повтор без новых — без события", async (t) => {
  const s = setup(t);
  s.critique.start(s.chatId, ["architect"], critiqueReq);
  const again = s.critique.start(s.chatId, ["architect"], critiqueReq);
  assert.deepEqual(keysOf(again), ["architect"]);
  assert.equal(s.calls.length, 1);
  assert.equal(s.events.length, 1, "повтор без новых ролей не шлёт событие");

  const more = s.critique.start(s.chatId, ["architect", "growth", "growth"], critiqueReq);
  assert.deepEqual(keysOf(more), ["architect", "growth"]);
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[1]!.role_key, "growth");
  // закончившаяся роль запускается снова
  s.calls[0]!.finish();
  await tick();
  s.critique.start(s.chatId, ["architect"], critiqueReq);
  assert.equal(s.calls.length, 3);
});

test("предел CHAT_ROLES_MAX: пять ключей — RangeError без запусков; больше четырёх одновременно не идёт", async (t) => {
  const s = setup(t);
  assert.throws(() => s.critique.start(s.chatId, ["a", "b", "c", "d", "e"], critiqueReq), RangeError);
  assert.equal(s.calls.length, 0);
  assert.equal(s.events.length, 0);
  // повторы ключей не считаются
  s.critique.start(s.chatId, ["a", "b", "a", "c", "d"], critiqueReq);
  assert.equal(s.calls.length, CHAT_ROLES_MAX);
  s.critique.start(s.chatId, ["e"], critiqueReq);
  assert.equal(s.calls.length, CHAT_ROLES_MAX, "пятая роль поверх четырёх идущих не стартует");
  assert.equal(s.critique.state(s.chatId).running.length, CHAT_ROLES_MAX);
});

test("stop обрывает все роли чата, состояние пустеет; без ходов — undefined; другой чат не задет", async (t) => {
  const s = setup(t);
  assert.equal(s.critique.stop(s.chatId), undefined);
  s.critique.start(s.chatId, ["architect", "security"], critiqueReq);
  s.critique.start(s.otherChat, ["growth"], critiqueReq);
  const st = s.critique.stop(s.chatId);
  assert.ok(st);
  assert.equal(s.calls[0]!.signal.aborted, true);
  assert.equal(s.calls[1]!.signal.aborted, true);
  assert.equal(s.calls[2]!.signal.aborted, false, "роль другого чата идёт дальше");
  await tick();
  assert.deepEqual(s.critique.state(s.chatId).running, []);
  const last = s.events.filter((e) => e.chat_id === s.chatId).at(-1)!;
  assert.deepEqual(last.running, []);
  assert.equal(s.critique.stop(s.chatId), undefined);
  assert.deepEqual(keysOf(s.critique.state(s.otherChat)), ["growth"]);
});

test("prune обрывает только роли не из списка; другой чат не задет; без ходов и повторно — false", async (t) => {
  const s = setup(t);
  assert.equal(s.critique.prune(s.chatId, []), false);
  s.critique.start(s.chatId, ["architect", "security"], critiqueReq);
  s.critique.start(s.otherChat, ["growth"], critiqueReq);
  assert.equal(s.critique.prune(s.chatId, ["architect"]), true);
  assert.equal(s.calls[0]!.signal.aborted, false, "оставленная роль идёт дальше");
  assert.equal(s.calls[1]!.signal.aborted, true);
  assert.equal(s.calls[2]!.signal.aborted, false, "роль другого чата идёт дальше");
  await tick();
  assert.deepEqual(keysOf(s.critique.state(s.chatId)), ["architect"]);
  assert.equal(s.critique.prune(s.chatId, ["architect"]), false);
  assert.deepEqual(keysOf(s.critique.state(s.otherChat)), ["growth"]);
});

test("start сразу после stop/prune: оборванная роль получает новый ход после конца старого, старый его не снимает", async (t) => {
  const s = setup(t);
  const message = { id: 7, created: "2026-12-03 10:00:00", text: "@architect глянь" };
  s.critique.start(s.chatId, ["architect", "security"], critiqueReq);
  s.critique.stop(s.chatId);
  // старые ходы ещё не сняты (finally впереди) — а просьба уже пришла
  const st = s.critique.start(s.chatId, ["architect"], { kind: "mention", message });
  assert.deepEqual(keysOf(st), ["architect", "security"]);
  assert.equal(s.calls.length, 2, "новый ход ждёт конца оборванного");
  await tick();
  assert.equal(s.calls.length, 3, "новый ход запущен после конца старого");
  const fresh = s.calls[2]!;
  assert.equal(fresh.role_key, "architect");
  assert.deepEqual(fresh.request, { kind: "mention", message });
  assert.equal(fresh.signal.aborted, false);
  assert.deepEqual(keysOf(s.critique.state(s.chatId)), ["architect"], "конец старого хода не снял новый");
  assert.deepEqual(s.events.at(-1)!.running.map((r) => r.role_key), ["architect"]);

  // повтор, пока новый ход идёт, — не дублируется
  s.critique.start(s.chatId, ["architect"], critiqueReq);
  await tick();
  assert.equal(s.calls.length, 3);

  // то же после prune
  assert.equal(s.critique.prune(s.chatId, []), true);
  s.critique.start(s.chatId, ["architect"], critiqueReq);
  assert.equal(s.calls.length, 3);
  await tick();
  assert.equal(s.calls.length, 4);
  assert.equal(s.calls[3]!.signal.aborted, false);
  s.calls[3]!.finish();
  await tick();
  assert.deepEqual(s.critique.state(s.chatId).running, []);
  assert.deepEqual(s.events.at(-1)!.running, []);
});

test("mention: просьба уходит в run как есть", async (t) => {
  const s = setup(t);
  const message = { id: 7, created: "2026-12-03 10:00:00", text: "@architect глянь" };
  s.critique.start(s.chatId, ["architect"], { kind: "mention", message });
  assert.deepEqual(s.calls[0]!.request, { kind: "mention", message });
});

test("пустой список, неизвестный чат, после close — ничего не запускается", async (t) => {
  const s = setup(t);
  assert.deepEqual(s.critique.start(s.chatId, [], critiqueReq).running, []);
  assert.deepEqual(s.critique.start(9999, ["architect"], critiqueReq), { chat_id: 9999, running: [] });
  assert.equal(s.calls.length, 0);
  assert.equal(s.events.length, 0);
  s.critique.start(s.chatId, ["architect"], critiqueReq);
  await s.critique.close();
  assert.equal(s.calls[0]!.signal.aborted, true, "close обрывает идущие роли");
  assert.deepEqual(s.critique.state(s.chatId).running, []);
  s.critique.start(s.chatId, ["security"], critiqueReq);
  assert.equal(s.calls.length, 1, "после close новых ходов нет");
});

test("run, бросивший синхронно, не ломает критику: роль снята, событие пустое", async (t) => {
  const s = setup(t, { throwSync: true });
  s.critique.start(s.chatId, ["architect"], critiqueReq);
  await tick();
  assert.deepEqual(s.critique.state(s.chatId).running, []);
  assert.deepEqual(s.events.at(-1)!.running, []);
});
