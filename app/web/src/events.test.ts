import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import type { ServerEvent } from "@sheberhana/shared";
import { qk } from "./api.ts";
import { connectEvents, getEventsStatus, subscribeEvents } from "./events.ts";
import { FakeSocket, newClient } from "./test/helpers.tsx";
import { dashboard, feedPage, orchestra, orchestraMessage, plan, run, task } from "./test/fixtures.ts";

let client: QueryClient;
let close: () => void;
let invalidate: MockInstance<QueryClient["invalidateQueries"]>;

function keys(): unknown[] {
  return invalidate.mock.calls.map((c) => c[0]?.queryKey);
}

beforeEach(() => {
  FakeSocket.reset();
  client = newClient();
  invalidate = vi.spyOn(client, "invalidateQueries");
  close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
});

afterEach(() => {
  close();
  vi.useRealTimers();
});

test("адрес и состояние связи", () => {
  expect(FakeSocket.last().url).toBe("ws://test/api/events");
  expect(getEventsStatus()).toBe("online");
  close();
  expect(getEventsStatus()).toBe("offline");
  expect(FakeSocket.last().closed).toBe(true);
});

test("task.changed — заменяет задачу в списке, добавляет новую, сбрасывает карточку", () => {
  const a = task({ id: "SPR-1-WEB-A", title: "старое" });
  const b = task({ id: "SPR-1-WEB-B" });
  client.setQueryData(qk.tasks(1), [a]);
  const s = FakeSocket.last();
  s.emit({ type: "task.changed", project_id: 1, task: { ...a, title: "новое" } });
  s.emit({ type: "task.changed", project_id: 1, task: b });
  expect(client.getQueryData(qk.tasks(1))).toEqual([{ ...a, title: "новое" }, b]);
  const links = ["chats", 1, "links"];
  const head = [["chats", 1, "chat"], ["chats", 1, "list"]];
  expect(keys()).toEqual([qk.task(1, "SPR-1-WEB-A"), qk.dashboard(), links, ...head, qk.task(1, "SPR-1-WEB-B"), qk.dashboard(), links, ...head]);
});

test("task.changed без загруженного списка — список не создаётся", () => {
  FakeSocket.last().emit({ type: "task.changed", project_id: 2, task: task({ project_id: 2 }) });
  expect(client.getQueryData(qk.tasks(2))).toBeUndefined();
});

test("task.changed — обновляет задачу и в общем списке всех проектов", () => {
  const a = task({ id: "SPR-1-WEB-A", title: "старое" });
  const b = task({ id: "SPR-2-WEB-B", project_id: 2 });
  client.setQueryData(qk.allTasks(), [a]);
  const s = FakeSocket.last();
  s.emit({ type: "task.changed", project_id: 1, task: { ...a, title: "новое" } });
  s.emit({ type: "task.changed", project_id: 2, task: b });
  expect(client.getQueryData(qk.allTasks())).toEqual([{ ...a, title: "новое" }, b]);
});

test("task.event — сбрасывает карточку задачи", () => {
  FakeSocket.last().emit({
    type: "task.event",
    project_id: 1,
    task_id: "SPR-1-WEB-ADD_X",
    event: { id: 1, task_id: "SPR-1-WEB-ADD_X", time: "2026-11-20 10:00", who: "dev-1", text: "заметка" },
  });
  expect(keys()).toEqual([qk.task(1, "SPR-1-WEB-ADD_X"), qk.dashboard()]);
});

test("run.started и run.finished — запуски, исполнители, расход, все исполнители, панель", () => {
  const s = FakeSocket.last();
  s.emit({ type: "run.started", run: run({ project_id: 3 }) });
  expect(keys()).toEqual([["runs", 3], qk.runners(3), ["usage"], qk.allRunners(), qk.dashboard()]);
  invalidate.mockClear();
  s.emit({ type: "run.finished", run: run({ project_id: 3, status: "ok" }), usage: null });
  expect(keys()).toEqual([["runs", 3], qk.runners(3), ["usage"], qk.allRunners(), qk.dashboard()]);
});

test("runner.state — исполнители проекта, все исполнители, панель", () => {
  FakeSocket.last().emit({ type: "runner.state", project_id: 4, name: "dev-1", task_id: null, alive: true, idle: true });
  expect(keys()).toEqual([qk.runners(4), qk.allRunners(), qk.dashboard()]);
});

test("сброс [\"dashboard\"] задевает обзор, ленту и «ждёт меня», а run.event панель не трогает", () => {
  client.setQueryData(qk.dashboard(), dashboard());
  client.setQueryData(qk.dashboardFeed({ limit: 50 }), feedPage());
  client.setQueryData(qk.attention(), { items: [] });
  client.setQueryData(qk.allRunners(), []);
  const s = FakeSocket.last();
  s.emit({ type: "run.event", run_id: 7, project_id: 1, task_id: null, event: { type: "text", text: "привет" } });
  for (const k of [qk.dashboard(), qk.dashboardFeed({ limit: 50 }), qk.attention(), qk.allRunners()]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(false);
  }
  s.emit({ type: "task.changed", project_id: 1, task: task() });
  for (const k of [qk.dashboard(), qk.dashboardFeed({ limit: 50 }), qk.attention()]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(true);
  }
  expect(client.getQueryState(qk.allRunners())?.isInvalidated).toBe(false);
  s.emit({ type: "runner.state", project_id: 1, name: "dev-1", task_id: null, alive: false, idle: true });
  expect(client.getQueryState(qk.allRunners())?.isInvalidated).toBe(true);
});

test("главная (qk.home) обновляется на тех же событиях, что и панель", () => {
  client.setQueryData(qk.home(), { x: 1 });
  client.setQueryData(qk.home(3), { x: 2 });
  const s = FakeSocket.last();
  s.emit({ type: "run.event", run_id: 7, project_id: 1, task_id: null, event: { type: "text", text: "привет" } });
  expect(client.getQueryState(qk.home())?.isInvalidated).toBe(false);
  s.emit({ type: "task.changed", project_id: 1, task: task() });
  expect(client.getQueryState(qk.home())?.isInvalidated).toBe(true);
  expect(client.getQueryState(qk.home(3))?.isInvalidated).toBe(true);
  client.setQueryData(qk.home(), { x: 1 });
  s.emit({ type: "runner.state", project_id: 1, name: "dev-1", task_id: null, alive: false, idle: true });
  expect(client.getQueryState(qk.home())?.isInvalidated).toBe(true);
});

test("плохой JSON и событие не по схеме пропускаются; подписчики получают события", () => {
  const got: ServerEvent[] = [];
  const off = subscribeEvents((e) => got.push(e));
  const s = FakeSocket.last();
  s.emit("{не json");
  s.emit({ type: "нет такого" });
  s.emit({ type: "task.changed", project_id: 1 });
  const ev = { type: "run.event", run_id: 7, project_id: 1, task_id: null, event: { type: "text", text: "привет" } };
  s.emit(ev);
  expect(got).toEqual([ev]);
  expect(invalidate).not.toHaveBeenCalled();
  off();
  s.emit(ev);
  expect(got).toHaveLength(1);
});

test("обрыв — переподключение 1 с, 2 с, 4 с … до 10 с; после него кэш перечитывается целиком", () => {
  vi.useFakeTimers();
  const delays = [1000, 2000, 4000, 8000, 10000, 10000];
  for (const d of delays) {
    const before = FakeSocket.instances.length;
    FakeSocket.last().drop();
    expect(getEventsStatus()).toBe("offline");
    vi.advanceTimersByTime(d - 1);
    expect(FakeSocket.instances.length).toBe(before);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.instances.length).toBe(before + 1);
  }
  invalidate.mockClear();
  FakeSocket.last().open();
  expect(getEventsStatus()).toBe("online");
  expect(invalidate).toHaveBeenCalledWith();

  // после удачного подключения задержка снова 1 с
  const before = FakeSocket.instances.length;
  FakeSocket.last().drop();
  vi.advanceTimersByTime(1000);
  expect(FakeSocket.instances.length).toBe(before + 1);
});

test("после close() переподключения нет", () => {
  vi.useFakeTimers();
  const s = FakeSocket.last();
  close();
  s.drop();
  vi.advanceTimersByTime(20_000);
  expect(FakeSocket.instances).toHaveLength(1);
});

test("plan.changed — сбрасывает планы, карточку, списки задач и панель; чужой проект не трогает", () => {
  client.setQueryData(qk.plans(1), []);
  client.setQueryData(qk.plan(1, 5), {});
  client.setQueryData(qk.tasks(1), []);
  client.setQueryData(qk.allTasks(), []);
  client.setQueryData(qk.dashboard(), dashboard());
  client.setQueryData(qk.plans(2), []);
  client.setQueryData(qk.plan(2, 5), {});
  client.setQueryData(qk.tasks(2), []);
  FakeSocket.last().emit({ type: "plan.changed", project_id: 1, plan: plan() });
  expect(keys()).toEqual([qk.plans(1), qk.tasks(1), qk.allTasks(), qk.dashboard(), ["chats", 1, "links"], ["chats", 1, "chat"], ["chats", 1, "list"]]);
  for (const k of [qk.plans(1), qk.plan(1, 5), qk.tasks(1), qk.allTasks(), qk.dashboard()]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(true);
  }
  for (const k of [qk.plans(2), qk.plan(2, 5), qk.tasks(2)]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(false);
  }
});

test("kb.changed — сбрасывает базу знаний, планы и панель проекта; чужой проект не трогает", () => {
  client.setQueryData(qk.kbTree(1), {});
  client.setQueryData(qk.kbPage(1, 3), {});
  client.setQueryData(qk.plans(1), []);
  client.setQueryData(qk.planKb(1, 5), []);
  client.setQueryData(qk.dashboard(), dashboard());
  client.setQueryData(qk.kbTree(2), {});
  client.setQueryData(qk.plans(2), []);
  FakeSocket.last().emit({ type: "kb.changed", project_id: 1, page_id: 3 });
  expect(keys()).toEqual([["kb", 1], ["plans", 1], qk.dashboard()]);
  for (const k of [qk.kbTree(1), qk.kbPage(1, 3), qk.plans(1), qk.planKb(1, 5), qk.dashboard()]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(true);
  }
  for (const k of [qk.kbTree(2), qk.plans(2)]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(false);
  }
});

/** Загруженные запросы двух оркестров: списки проектов 1 и 2, детали оркестров 7 (обе сборки) и 8. */
function seedOrchestras(): void {
  client.setQueryData(qk.orchestras(1), []);
  client.setQueryData(qk.orchestra(7), {});
  client.setQueryData(qk.orchestra(7, 2), {});
  client.setQueryData(qk.orchestras(2), []);
  client.setQueryData(qk.orchestra(8), {});
  client.setQueryData(qk.dashboard(), dashboard());
}

function invalidated(k: readonly unknown[]): boolean | undefined {
  return client.getQueryState(k)?.isInvalidated;
}

test("orchestra.changed — сбрасывает список проекта и все сборки оркестра; чужой оркестр и проект не трогает", () => {
  seedOrchestras();
  FakeSocket.last().emit({ type: "orchestra.changed", project_id: 1, orchestra: orchestra({ status: "paused" }) });
  expect(keys()).toEqual([qk.orchestras(1), ["orchestra", 7]]);
  for (const k of [qk.orchestras(1), qk.orchestra(7), qk.orchestra(7, 2)]) expect(invalidated(k)).toBe(true);
  for (const k of [qk.orchestras(2), qk.orchestra(8), qk.dashboard()]) expect(invalidated(k)).toBe(false);
});

test("orchestra.message — сбрасывает только деталь своего оркестра", () => {
  seedOrchestras();
  FakeSocket.last().emit({
    type: "orchestra.message",
    project_id: 1,
    orchestra_id: 7,
    build: 2,
    message: orchestraMessage({ build_id: 12 }),
  });
  expect(keys()).toEqual([["orchestra", 7]]);
  for (const k of [qk.orchestra(7), qk.orchestra(7, 2)]) expect(invalidated(k)).toBe(true);
  for (const k of [qk.orchestras(1), qk.orchestras(2), qk.orchestra(8)]) expect(invalidated(k)).toBe(false);
});

test("orchestra.typing — ничего не сбрасывает, но доходит до подписчиков subscribeEvents", () => {
  seedOrchestras();
  const got: ServerEvent[] = [];
  const off = subscribeEvents((e) => got.push(e));
  const ev = { type: "orchestra.typing", project_id: 1, orchestra_id: 7, build: 1, writing: ["analyst", "orchestrator"] };
  FakeSocket.last().emit(ev);
  off();
  expect(got).toEqual([ev]);
  expect(invalidate).not.toHaveBeenCalled();
  for (const k of [qk.orchestras(1), qk.orchestra(7), qk.orchestra(7, 2), qk.orchestra(8)]) {
    expect(invalidated(k)).toBe(false);
  }
});

test("события оркестра доходят до подписчиков вместе со сбросом запросов", () => {
  const got: ServerEvent[] = [];
  const off = subscribeEvents((e) => got.push(e));
  const changed = { type: "orchestra.changed", project_id: 1, orchestra: orchestra() };
  const message = { type: "orchestra.message", project_id: 1, orchestra_id: 7, build: 1, message: orchestraMessage() };
  FakeSocket.last().emit(changed);
  FakeSocket.last().emit(message);
  off();
  expect(got).toEqual([changed, message]);
});

test("plan.changed доходит до подписчиков subscribeEvents", () => {
  const got: ServerEvent[] = [];
  const off = subscribeEvents((e) => got.push(e));
  const ev = { type: "plan.changed", project_id: 1, plan: plan() };
  FakeSocket.last().emit(ev);
  off();
  expect(got).toEqual([ev]);
});

const STEP = { kind: "read", text: "читает app/web/src/events.ts", at: "2026-11-29 19:00:00" } as const;
const stepEvent = (step: unknown, over: Record<string, unknown> = {}) =>
  ({ type: "run.step", run_id: 7, project_id: 1, task_id: "SPR-1-WEB-A", step, ...over });

test("run.step — ставит и меняет шаг в списках и карточке, чужие задачи и проекты не трогает, запросов не делает", () => {
  const a = task({ id: "SPR-1-WEB-A", status: "work" });
  const b = task({ id: "SPR-1-WEB-B", status: "work" });
  const twin = task({ id: "SPR-1-WEB-A", project_id: 2, status: "work" });
  client.setQueryData(qk.tasks(1), [a, b]);
  client.setQueryData(qk.allTasks(), [a, twin]);
  client.setQueryData(qk.task(1, "SPR-1-WEB-A"), { ...a, body: "", events: [] });
  const s = FakeSocket.last();
  s.emit(stepEvent(STEP));
  expect(client.getQueryData(qk.tasks(1))).toEqual([{ ...a, last_step: STEP }, b]);
  expect(client.getQueryData(qk.allTasks())).toEqual([{ ...a, last_step: STEP }, twin]);
  expect(client.getQueryData(qk.task(1, "SPR-1-WEB-A"))).toEqual({ ...a, last_step: STEP, body: "", events: [] });
  const next = { ...STEP, kind: "ask", text: "ждёт ответа владельца" };
  s.emit(stepEvent(next));
  expect(client.getQueryData(qk.tasks(1))).toEqual([{ ...a, last_step: next }, b]);
  expect(keys()).toEqual([]);
});

test("run.step: null и run.finished убирают шаг; без задачи и без загруженных данных — ничего", () => {
  const a = { ...task({ id: "SPR-1-WEB-A", status: "work" }), last_step: STEP };
  const s = FakeSocket.last();
  s.emit(stepEvent(STEP, { project_id: 5 }));
  expect(client.getQueryData(qk.tasks(5))).toBeUndefined();
  expect(client.getQueryData(qk.task(5, "SPR-1-WEB-A"))).toBeUndefined();
  client.setQueryData(qk.tasks(1), [a]);
  client.setQueryData(qk.task(1, "SPR-1-WEB-A"), { ...a, body: "", events: [] });
  s.emit(stepEvent(null, { task_id: null }));
  expect(client.getQueryData(qk.tasks(1))).toEqual([a]);
  s.emit(stepEvent(null));
  expect(client.getQueryData<object[]>(qk.tasks(1))!.some((t) => "last_step" in t)).toBe(false);
  expect("last_step" in client.getQueryData<object>(qk.task(1, "SPR-1-WEB-A"))!).toBe(false);
  client.setQueryData(qk.tasks(1), [a]);
  client.setQueryData(qk.allTasks(), [a]);
  s.emit({ type: "run.finished", run: run({ task_id: "SPR-1-WEB-A", status: "ok" }), usage: null });
  expect("last_step" in client.getQueryData<object[]>(qk.tasks(1))![0]!).toBe(false);
  expect("last_step" in client.getQueryData<object[]>(qk.allTasks())![0]!).toBe(false);
});

test("task.changed — шаг остаётся, пока задача в работе, и пропадает при уходе из работы", () => {
  const a = task({ id: "SPR-1-WEB-A", status: "work" });
  client.setQueryData(qk.tasks(1), [{ ...a, last_step: STEP }]);
  const s = FakeSocket.last();
  s.emit({ type: "task.changed", project_id: 1, task: { ...a, tokens: 500 } });
  expect(client.getQueryData(qk.tasks(1))).toEqual([{ ...a, tokens: 500, last_step: STEP }]);
  s.emit({ type: "task.changed", project_id: 1, task: { ...a, status: "review" } });
  expect(client.getQueryData(qk.tasks(1))).toEqual([{ ...a, status: "review" }]);
});

// --- чат проекта (SPR-58)

const chatRow = {
  id: 5,
  project_id: 1,
  title: "Новый чат",
  agent_id: null,
  archived: false,
  created: "2026-12-03 10:00:00",
  updated: "2026-12-03 10:05:00",
};
const chatMsg = {
  id: 40,
  chat_id: 5,
  author: "owner",
  role_key: null,
  model: null,
  kind: "message",
  text: "привет",
  run_id: null,
  created: "2026-12-03 10:06:00",
};

test("chat.changed — чат в кэше обновляется на месте, списки проекта сбрасываются", () => {
  const view = { ...chatRow, agent_name: null, engine: "claude", model: "claude-haiku-5-5", spent_usd: 0.12 };
  client.setQueryData(qk.chat(1, 5), view);
  client.setQueryData(qk.chatList(1), [view]);
  FakeSocket.last().emit({ type: "chat.changed", project_id: 1, chat: { ...chatRow, title: "Про релиз" } });
  expect(client.getQueryData(qk.chat(1, 5))).toEqual({ ...view, title: "Про релиз" });
  expect(client.getQueryState(qk.chatList(1))?.isInvalidated).toBe(true);
  expect(keys()).toEqual([["chats", 1, "list"], qk.chatRoles(1, 5)]);
});

test("chat.changed — сбрасывает роли только этого чата", () => {
  for (const k of [qk.chatRoles(1, 5), qk.chatRoles(1, 6), qk.chatRoles(2, 5)]) client.setQueryData(k, []);
  FakeSocket.last().emit({ type: "chat.changed", project_id: 1, chat: chatRow });
  expect(client.getQueryState(qk.chatRoles(1, 5))?.isInvalidated).toBe(true);
  for (const k of [qk.chatRoles(1, 6), qk.chatRoles(2, 5)]) expect(client.getQueryState(k)?.isInvalidated).toBe(false);
});

test("chat.critique — состояние критики кладётся в кэш без служебных полей события", () => {
  const s = FakeSocket.last();
  s.emit({ type: "chat.critique", project_id: 1, chat_id: 5, running: [{ role_key: "architect", run_id: 12 }, { role_key: "growth", run_id: null }] });
  expect(client.getQueryData(qk.chatCritique(1, 5))).toEqual({
    chat_id: 5,
    running: [{ role_key: "architect", run_id: 12 }, { role_key: "growth", run_id: null }],
  });
  s.emit({ type: "chat.critique", project_id: 1, chat_id: 5, running: [] });
  expect(client.getQueryData(qk.chatCritique(1, 5))).toEqual({ chat_id: 5, running: [] });
  expect(client.getQueryData(qk.chatCritique(2, 5))).toBeUndefined();
  expect(invalidate).not.toHaveBeenCalled();
});

test("chat.changed без загруженного чата — карточка не создаётся", () => {
  FakeSocket.last().emit({ type: "chat.changed", project_id: 2, chat: { ...chatRow, project_id: 2 } });
  expect(client.getQueryData(qk.chat(2, 5))).toBeUndefined();
});

test("chat.message — сбрасывает карточку чата (расход) и списки проекта", () => {
  FakeSocket.last().emit({ type: "chat.message", project_id: 1, chat_id: 5, message: chatMsg });
  expect(keys()).toEqual([qk.chat(1, 5), ["chats", 1, "list"]]);
});

test("chat.turn — состояние хода кладётся в кэш без служебных полей события", () => {
  const s = FakeSocket.last();
  s.emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "running", run_id: 9, queued: 1 });
  expect(client.getQueryData(qk.chatTurn(1, 5))).toEqual({ chat_id: 5, state: "running", run_id: 9, queued: 1 });
  s.emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "idle", run_id: null, queued: 0 });
  expect(client.getQueryData(qk.chatTurn(1, 5))).toEqual({ chat_id: 5, state: "idle", run_id: null, queued: 0 });
});

test("chat.step — кэш не трогает, событие уходит подписчикам", () => {
  const got: unknown[] = [];
  const off = subscribeEvents((e) => got.push(e));
  const ev = { type: "chat.step", project_id: 1, chat_id: 5, run_id: 9, step: null, text: "кусок" };
  FakeSocket.last().emit(ev);
  expect(invalidate).not.toHaveBeenCalled();
  expect(got).toEqual([ev]);
  off();
});

// --- карточки чата (SPR-59)

test("chat.cards — сбрасывает вид карточек только своего чата", () => {
  for (const k of [qk.chatLinks(1, 5), qk.chatLinks(1, 6), qk.chatLinks(2, 5), qk.chatMessages(1, 5)]) client.setQueryData(k, {});
  FakeSocket.last().emit({ type: "chat.cards", project_id: 1, chat_id: 5 });
  expect(keys()).toEqual([qk.chatLinks(1, 5)]);
  expect(client.getQueryState(qk.chatLinks(1, 5))?.isInvalidated).toBe(true);
  for (const k of [qk.chatLinks(1, 6), qk.chatLinks(2, 5), qk.chatMessages(1, 5)]) {
    expect(client.getQueryState(k)?.isInvalidated).toBe(false);
  }
});

test("task.changed и plan.changed — сбрасывают виды карточек всех чатов проекта, чужой проект не трогают", () => {
  const s = FakeSocket.last();
  for (const [ev, p] of [
    [{ type: "task.changed", project_id: 1, task: task() }, 1],
    [{ type: "plan.changed", project_id: 1, plan: plan() }, 1],
  ] as const) {
    for (const k of [qk.chatLinks(p, 5), qk.chatLinks(p, 6), qk.chatLinks(2, 5), qk.chatMessages(p, 5)]) client.setQueryData(k, {});
    s.emit(ev);
    for (const k of [qk.chatLinks(p, 5), qk.chatLinks(p, 6)]) expect(client.getQueryState(k)?.isInvalidated).toBe(true);
    for (const k of [qk.chatLinks(2, 5), qk.chatMessages(p, 5)]) expect(client.getQueryState(k)?.isInvalidated).toBe(false);
  }
});

test("task.changed и plan.changed обновляют шапки и списки чатов только своего проекта", () => {
  client.setQueryData(qk.chat(1, 5), {});
  client.setQueryData(["chats", 1, "list"], []);
  client.setQueryData(qk.chat(2, 5), {});
  client.setQueryData(["chats", 2, "list"], []);
  FakeSocket.last().emit({ type: "task.changed", project_id: 1, task: task() });
  FakeSocket.last().emit({ type: "plan.changed", project_id: 1, plan: plan() });
  expect(keys()).toContainEqual(["chats", 1, "chat"]);
  expect(keys()).toContainEqual(["chats", 1, "list"]);
  expect(client.getQueryState(qk.chat(1, 5))?.isInvalidated).toBe(true);
  expect(client.getQueryState(["chats", 1, "list"])?.isInvalidated).toBe(true);
  expect(client.getQueryState(qk.chat(2, 5))?.isInvalidated).toBe(false);
  expect(client.getQueryState(["chats", 2, "list"])?.isInvalidated).toBe(false);
});
