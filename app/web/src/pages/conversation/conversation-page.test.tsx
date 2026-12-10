import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ChatLink, ChatLinkTask, ChatLinkView, ChatMessage, ChatRole, ChatTurnState, ChatView, Role } from "@sheberhana/shared";
import { connectEvents } from "../../events.ts";
import { FakeSocket, json, mockApi, renderAt, sent } from "../../test/helpers.tsx";
import { agent, model, project, task } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const AT = "2026-12-03 10:00:00";
const C = "/api/projects/1/chats";

function chatView(over: Partial<ChatView> = {}): ChatView {
  return {
    id: 5,
    project_id: 1,
    title: "Про вход",
    agent_id: 3,
    archived: false,
    created: AT,
    updated: AT,
    agent_name: "dev-1",
    engine: "claude",
    model: "opus",
    spent_usd: 1.25,
    ...over,
  };
}

function msg(id: number, text: string, over: Partial<ChatMessage> = {}): ChatMessage {
  return { id, chat_id: 5, author: "owner", role_key: null, model: null, kind: "message", text, run_id: null, created: AT, ...over };
}

const idle = (chat_id = 5, over: Partial<ChatTurnState> = {}): ChatTurnState => ({
  chat_id,
  state: "idle",
  run_id: null,
  queued: 0,
  ...over,
});

const AGENTS = [agent({ id: 3, name: "dev-1", model: "opus" }), agent({ id: 4, name: "lead", model: "sonnet" })];

function routesFor(id: number, chat: ChatView, items: ChatMessage[], extra: Record<string, unknown> = {}) {
  return {
    [`GET ${C}/${id}`]: chat,
    [`GET ${C}/${id}/messages`]: { items, next_before: null },
    [`GET ${C}/${id}/turn`]: idle(id),
    // «Задачи чата» и карточки: один запрос links на чат
    [`GET ${C}/${id}/links`]: { links: [], confirms: [] },
    // роли чата и критика (SPR-60)
    [`GET ${C}/${id}/roles`]: [],
    [`GET ${C}/${id}/critique`]: { chat_id: id, running: [] },
    ...extra,
  };
}

const BASE = {
  "GET /api/health": HEALTH,
  "GET /api/projects": [project({ id: 1, name: "alpha" })],
  "GET /api/projects/1": project({ id: 1, name: "alpha" }),
  "GET /api/agents": AGENTS,
  "GET /api/projects/1/chat-settings": { agent_id: null, main_agent_id: 3 },
  "GET /api/roles": [],
  "GET /api/models": [],
};

let closeEvents: (() => void) | null = null;

beforeEach(() => {
  FakeSocket.reset();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  closeEvents?.();
  closeEvents = null;
  vi.unstubAllGlobals();
});

async function open(extra: Record<string, unknown> = {}, chat = chatView(), items = [msg(1, "Привет"), msg(2, "**Здравствуйте**", { author: "agent:3", model: "opus" })]) {
  const api = mockApi({ ...BASE, ...routesFor(5, chat, items), ...extra });
  const r = renderAt("/p/1/c/5");
  await screen.findByRole("heading", { level: 1, name: chat.title });
  return { ...api, ...r };
}

function live(client: Parameters<typeof connectEvents>[0]) {
  closeEvents = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  FakeSocket.last().open();
  return (e: unknown) => act(() => FakeSocket.last().emit(e));
}

const field = () => screen.getByRole("textbox", { name: "Сообщение" }) as HTMLTextAreaElement;
const feedIds = () =>
  within(screen.getByRole("log", { name: "Сообщения чата" }))
    .getAllByRole("listitem")
    .map((li) => Number(li.dataset.id));

test("открытие: заголовок, расход, лента с Markdown и модель", async () => {
  await open();
  expect(screen.getByText("$1.25")).toBeTruthy();
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  expect(screen.getByText("Здравствуйте").tagName).toBe("STRONG");
  const select = (await screen.findByRole("combobox", { name: "Основная модель" })) as HTMLSelectElement;
  expect(select.value).toBe("3");
});

test("шапка: этап, «влито N из M» и полный расход с подсказкой; без полей — как раньше", async () => {
  await open({}, chatView({ stage: "work", merged: 1, total: 3, spent_total_usd: 2.75 }));
  const stage = screen.getByRole("list", { name: "Этап чата" });
  expect(within(stage).getAllByRole("listitem").map((li) => li.textContent?.replace(/\s*→$/, ""))).toEqual(["Обсуждение", "Задачи", "В работе", "Готово"]);
  expect(stage.querySelector("[aria-current='step']")?.textContent).toContain("В работе");
  expect(document.querySelector("[data-part='chat-merged']")?.textContent).toBe("влито 1 из 3");
  const spent = screen.getByText("$2.75 всего");
  expect(spent.getAttribute("title")).toBe("чат $1.25 + задачи $1.50");
  cleanup();
  await open({}, chatView({ stage: "discussion", merged: 0, total: 0, spent_total_usd: 1.25 }));
  expect(document.querySelector("[data-part='chat-merged']")?.textContent).toBe("влито 0 из 0");
});

test("шапка: tasks, done без merged и частичное слияние берутся из ответа API", async () => {
  await open({}, chatView({ stage: "tasks", merged: 0, total: 2 }));
  expect(document.querySelector("[data-part='chat-merged']")?.textContent).toBe("влито 0 из 2");
  expect(document.querySelector("[data-stage='tasks'][aria-current='step']")).toBeTruthy();
  cleanup();
  await open({}, chatView({ stage: "done", total: 3 }));
  expect(document.querySelector("[data-part='chat-merged']")?.textContent).toBe("влито 0 из 3");
  expect(document.querySelector("[data-stage='done'][aria-current='step']")).toBeTruthy();
});

test("шапка обновляется по task.changed без перезагрузки", async () => {
  let view = chatView({ stage: "work", merged: 0, total: 2 });
  const { client } = await open({ [`GET ${C}/5`]: () => json(view) }, view);
  const emit = live(client);
  view = chatView({ stage: "work", merged: 1, total: 2 });
  emit({ type: "task.changed", project_id: 1, task: task({ project_id: 1 }) });
  await waitFor(() => expect(document.querySelector("[data-part='chat-merged']")?.textContent).toBe("влито 1 из 2"));
});

test("плашка: ссылка «Исходная идея» только при корректном source; у обычного чата и мусора её нет", async () => {
  await open({}, chatView({ read_only: true, source: "idea:7" }));
  expect(screen.getByRole("link", { name: "Исходная идея" }).getAttribute("href")).toBe("/p/1/idea-source/7");
  cleanup();
  for (const source of ["idea:0", "idea:-3", "idea:abc", "idea:7/../x", "idea:1e3", undefined]) {
    await open({}, chatView({ read_only: true, ...(source ? { source } : {}) }));
    expect(screen.queryByRole("link", { name: "Исходная идея" })).toBeNull();
    cleanup();
  }
  await open({}, chatView({ source: "idea:7" }));
  expect(screen.queryByRole("link", { name: "Исходная идея" })).toBeNull();
});

test("перенесённый чат: без поля ввода и кнопок задач, с пояснением", async () => {
  await open({}, chatView({ read_only: true, source: "idea:7" }));
  expect(document.querySelector("[data-part='chat-read-only']")?.textContent).toContain("Перенесено из «Идей» — только для чтения");
  expect(screen.queryByRole("textbox", { name: "Сообщение" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Выделить/ })).toBeNull();
});

test("«Раньше» догружает страницу по next_before", async () => {
  const { calls } = await open({
    [`GET ${C}/5/messages`]: { items: [msg(10, "новое")], next_before: 10 },
    [`GET ${C}/5/messages?before=10`]: { items: [msg(7, "старое")], next_before: null },
  });
  await waitFor(() => expect(feedIds()).toEqual([10]));
  await userEvent.setup().click(screen.getByRole("button", { name: "Раньше" }));
  await waitFor(() => expect(feedIds()).toEqual([7, 10]));
  expect(calls.some((c) => c.url === `${C}/5/messages?before=10`)).toBe(true);
  expect(screen.queryByRole("button", { name: "Раньше" })).toBeNull();
});

test("чат не найден — пустое состояние со ссылкой на доску", async () => {
  mockApi({ ...BASE, [`GET ${C}/9`]: () => json({ error: "not_found", message: "нет" }, 404) });
  renderAt("/p/1/c/9");
  expect(await screen.findByText("Чат не найден")).toBeTruthy();
  expect(screen.getByRole("link", { name: "К доске проекта" }).getAttribute("href")).toBe("/p/1");
});

test("ошибка загрузки чата — «Повторить»", async () => {
  mockApi({ ...BASE, [`GET ${C}/5`]: () => json({ error: "boom", message: "сломалось" }, 500) });
  renderAt("/p/1/c/5");
  expect(await screen.findByText("сломалось")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
});

test("отправка: поле очищается, сообщение в ленте; событие с тем же id не дублирует", async () => {
  const { calls, client } = await open({ [`POST ${C}/5/messages`]: () => json(msg(3, "Как дела?")) });
  const emit = live(client);
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const user = userEvent.setup();
  await user.type(field(), "Как дела?{Enter}");
  await waitFor(() => expect(feedIds()).toEqual([1, 2, 3]));
  expect(field().value).toBe("");
  expect(sent(calls, "POST", `${C}/5/messages`)[0]?.body).toEqual({ text: "Как дела?" });

  emit({ type: "chat.message", project_id: 1, chat_id: 5, message: msg(3, "Как дела?") });
  emit({ type: "chat.message", project_id: 1, chat_id: 5, message: msg(4, "Хорошо", { author: "agent:3" }) });
  // чужой чат и чужой проект не трогают ленту
  emit({ type: "chat.message", project_id: 1, chat_id: 6, message: msg(50, "чужое", { chat_id: 6 }) });
  emit({ type: "chat.message", project_id: 2, chat_id: 5, message: msg(51, "чужое") });
  await waitFor(() => expect(feedIds()).toEqual([1, 2, 3, 4]));
});

test("ошибка отправки: текст остаётся, показан тост", async () => {
  await open({ [`POST ${C}/5/messages`]: () => json({ error: "limit", message: "дневной потолок" }, 429) });
  await userEvent.setup().type(field(), "Ещё вопрос{Enter}");
  expect(await screen.findByText("Сообщение не отправлено")).toBeTruthy();
  expect(field().value).toBe("Ещё вопрос");
});

test("ход: шаги и текст по chat.step, очередь, сброс по chat.turn idle, «Остановить»", async () => {
  const { calls, client } = await open({
    [`POST ${C}/5/stop`]: () => json(idle()),
  });
  const emit = live(client);
  emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "running", run_id: 77, queued: 0 });
  expect(await screen.findByText("думает…")).toBeTruthy();

  emit({ type: "chat.step", project_id: 1, chat_id: 5, run_id: 77, step: { kind: "read", text: "читает README.md", at: AT } });
  emit({ type: "chat.step", project_id: 1, chat_id: 5, run_id: 77, step: { kind: "other", text: "пишет", at: AT }, text: "Сейчас посмотрю" });
  // шаг чужого чата не попадает
  emit({ type: "chat.step", project_id: 1, chat_id: 6, run_id: 78, step: { kind: "edit", text: "чужой шаг", at: AT } });
  expect(await screen.findByText("читает README.md")).toBeTruthy();
  expect(screen.getByText("Сейчас посмотрю")).toBeTruthy();
  expect(screen.queryByText("чужой шаг")).toBeNull();

  emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "running", run_id: 77, queued: 2 });
  expect(await screen.findByText("в очереди: 2")).toBeTruthy();

  await userEvent.setup().click(screen.getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(sent(calls, "POST", `${C}/5/stop`)).toHaveLength(1));
  await waitFor(() => expect(screen.queryByText("читает README.md")).toBeNull());
  expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();

  // новый ход начинается с чистых шагов
  emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "running", run_id: 79, queued: 0 });
  expect(await screen.findByText("думает…")).toBeTruthy();
  emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "idle", run_id: null, queued: 0 });
  await waitFor(() => expect(screen.queryByText("думает…")).toBeNull());
});

test("смена модели шлёт updateChat({agent_id})", async () => {
  const { calls } = await open({ [`PATCH ${C}/5`]: () => json({ ...chatView({ agent_id: 4 }) }) });
  const select = await screen.findByRole("combobox", { name: "Основная модель" });
  await pickOption(userEvent.setup(), select, "4");
  await waitFor(() => expect(sent(calls, "PATCH", `${C}/5`)[0]?.body).toEqual({ agent_id: 4 }));
});

test("переименование в диалоге", async () => {
  let title = "Про вход";
  const { calls } = await open({
    [`GET ${C}/5`]: () => json(chatView({ title })),
    [`PATCH ${C}/5`]: async (req: Request) => {
      title = ((await req.json()) as { title: string }).title;
      return json(chatView({ title }));
    },
  });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Действия с чатом" }));
  await user.click(await screen.findByRole("menuitem", { name: "Переименовать" }));
  const dialog = await screen.findByRole("dialog");
  await user.type(within(dialog).getByRole("textbox"), "Вход по почте");
  await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(sent(calls, "PATCH", `${C}/5`)[0]?.body).toEqual({ title: "Вход по почте" }));
  expect(await screen.findByRole("heading", { level: 1, name: "Вход по почте" })).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

test("архив выключает ввод, «Из архива» возвращает", async () => {
  let archived = false;
  const { calls } = await open({
    [`GET ${C}/5`]: () => json(chatView({ archived })),
    [`PATCH ${C}/5`]: async (req: Request) => {
      archived = ((await req.json()) as { archived: boolean }).archived;
      return json(chatView({ archived }));
    },
  });
  const user = userEvent.setup();
  expect(field().disabled).toBe(false);
  await user.click(screen.getByRole("button", { name: "Действия с чатом" }));
  await user.click(await screen.findByRole("menuitem", { name: "В архив" }));
  await waitFor(() => expect(field().disabled).toBe(true));
  expect(sent(calls, "PATCH", `${C}/5`)[0]?.body).toEqual({ archived: true });
  expect(screen.getAllByText(/Чат в архиве/).length).toBeGreaterThan(0);

  await user.click(screen.getByRole("button", { name: "Действия с чатом" }));
  await user.click(await screen.findByRole("menuitem", { name: "Из архива" }));
  await waitFor(() => expect(field().disabled).toBe(false));
  expect(sent(calls, "PATCH", `${C}/5`)[1]?.body).toEqual({ archived: false });
});

test("шапка как в Claude: клик по названию — переименование; «Новый чат» и кнопок действий в шапке нет", async () => {
  await open();
  const user = userEvent.setup();
  const header = screen.getByRole("heading", { level: 1 }).closest("header")!;
  for (const name of ["Новый чат", "Переименовать", "В архив"]) {
    expect(within(header).queryByRole("button", { name })).toBeNull();
  }
  await user.click(within(screen.getByRole("heading", { level: 1 })).getByRole("button"));
  expect(await screen.findByRole("dialog", { name: "Переименовать чат" })).toBeTruthy();
});

test("переход на другой чат не путает ленты, шаги и поздний ответ отправки", async () => {
  let release: (r: Response) => void = () => {};
  const { router, client } = await open({
    [`POST ${C}/5/messages`]: () => new Promise<Response>((res) => (release = res)),
    ...routesFor(6, chatView({ id: 6, title: "Другой" }), [msg(20, "в шестом", { chat_id: 6 })]),
  });
  const emit = live(client);
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  emit({ type: "chat.turn", project_id: 1, chat_id: 5, state: "running", run_id: 77, queued: 0 });
  emit({ type: "chat.step", project_id: 1, chat_id: 5, run_id: 77, step: { kind: "read", text: "шаг пятого", at: AT } });
  expect(await screen.findByText("шаг пятого")).toBeTruthy();
  await userEvent.setup().type(field(), "долгое{Enter}");

  await act(() => router.navigate("/p/1/c/6"));
  expect(await screen.findByRole("heading", { level: 1, name: "Другой" })).toBeTruthy();
  await waitFor(() => expect(feedIds()).toEqual([20]));
  expect(screen.queryByText("шаг пятого")).toBeNull();
  expect(field().value).toBe("");

  // ответ отправки из пятого чата и события пятого чата в шестой не попадают
  await act(async () => release(json(msg(3, "долгое"))));
  emit({ type: "chat.message", project_id: 1, chat_id: 5, message: msg(4, "ответ пятому") });
  emit({ type: "chat.step", project_id: 1, chat_id: 5, run_id: 77, step: { kind: "read", text: "ещё шаг пятого", at: AT } });
  expect(feedIds()).toEqual([20]);
  expect(screen.queryByText("ещё шаг пятого")).toBeNull();

  emit({ type: "chat.message", project_id: 1, chat_id: 6, message: msg(21, "ответ шестому", { chat_id: 6, author: "agent:3" }) });
  await waitFor(() => expect(feedIds()).toEqual([20, 21]));
});

// ── выделение → задача или план, «Задачи чата»

function linkTask(over: Partial<ChatLinkTask> = {}): ChatLinkTask {
  return { id: "SPR-1-WEB-A", title: "Кнопка входа", status: "draft", area: "WEB", complexity: null, ...over };
}

function chatLink(over: Partial<ChatLinkView> = {}): ChatLinkView {
  return {
    id: 7,
    chat_id: 5,
    project_id: 1,
    kind: "task",
    status: "linked",
    message_ids: [1],
    excerpt: "",
    request_message_id: null,
    task_id: "SPR-1-WEB-A",
    plan_id: null,
    card_message_id: null,
    error: "",
    created: AT,
    updated: AT,
    task: linkTask(),
    plan: null,
    ...over,
  };
}

const created = (over: Partial<ChatLink> = {}): ChatLink => {
  const { task: _t, plan: _p, ...base } = chatLink({ status: "drafting", task: null, task_id: null, ...over });
  return base;
};

const toolbar = () => screen.queryByRole("toolbar", { name: "Выделение" });
const checkboxes = () => screen.queryAllByRole("checkbox", { name: /Выделить сообщение/ });

test("без выделения страница как раньше: нет флажков и панели действий; пустые «Задачи чата» — подсказка", async () => {
  await open();
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  expect(checkboxes()).toHaveLength(0);
  expect(toolbar()).toBeNull();
  const panel = screen.getByRole("region", { name: "Задачи чата" });
  expect(await within(panel).findByText("Выделите сообщения → Создать задачу")).toBeTruthy();
});

test("два сообщения → «Создать задачу»: один POST с их id и mode task; выделение снимается; «Создать план» — mode plan", async () => {
  const { calls } = await open({ [`POST ${C}/5/selection`]: () => json(created()) });
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Выделить" }));
  expect(toolbar()).toBeTruthy();
  expect(within(toolbar()!).queryByRole("button", { name: "Создать задачу" })).toBeNull();
  const [a, b] = checkboxes();
  await user.click(b!);
  await user.click(a!);
  expect(within(toolbar()!).getByText("Выделено: 2")).toBeTruthy();
  await user.click(within(toolbar()!).getByRole("button", { name: "Создать задачу" }));
  await waitFor(() => expect(toolbar()).toBeNull());
  const posts = sent(calls, "POST", `${C}/5/selection`);
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toEqual({ message_ids: [1, 2], mode: "task" });
  expect(checkboxes()).toHaveLength(0);
  // после создания связи «Задачи чата» перечитываются
  await waitFor(() => expect(sent(calls, "GET", `${C}/5/links`).length).toBeGreaterThan(1));

  await user.click(screen.getByRole("button", { name: "Выделить" }));
  await user.click(checkboxes()[1]!);
  await user.click(within(toolbar()!).getByRole("button", { name: "Создать план" }));
  await waitFor(() => expect(sent(calls, "POST", `${C}/5/selection`)).toHaveLength(2));
  expect(sent(calls, "POST", `${C}/5/selection`)[1]?.body).toEqual({ message_ids: [2], mode: "plan" });
});

test("кнопки заблокированы на время запроса, «Снять выделение» убирает выделение", async () => {
  let release: (r: Response) => void = () => {};
  const { calls } = await open({ [`POST ${C}/5/selection`]: () => new Promise<Response>((res) => (release = res)) });
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Выделить" }));
  await user.click(checkboxes()[0]!);
  await user.click(within(toolbar()!).getByRole("button", { name: "Создать задачу" }));
  await waitFor(() => expect((within(toolbar()!).getByRole("button", { name: "Создать план" }) as HTMLButtonElement).disabled).toBe(true));
  expect((within(toolbar()!).getByRole("button", { name: "Создать задачу" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => release(json(created())));
  await waitFor(() => expect(toolbar()).toBeNull());
  expect(sent(calls, "POST", `${C}/5/selection`)).toHaveLength(1);

  await user.click(screen.getByRole("button", { name: "Выделить" }));
  await user.click(checkboxes()[0]!);
  await user.click(within(toolbar()!).getByRole("button", { name: "Снять выделение" }));
  expect(toolbar()).toBeNull();
  expect(checkboxes()).toHaveLength(0);
  expect(sent(calls, "POST", `${C}/5/selection`)).toHaveLength(1);
});

test("выделенный текст в ответе попадает в excerpt, сообщение отмечается само", async () => {
  const { calls } = await open({ [`POST ${C}/5/selection`]: () => json(created({ excerpt: "Здравствуйте" })) });
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const strong = screen.getByText("Здравствуйте");
  const range = document.createRange();
  range.selectNodeContents(strong);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.mouseUp(strong);
  expect(await screen.findByRole("toolbar", { name: "Выделение" })).toBeTruthy();
  expect(within(toolbar()!).getByText("«Здравствуйте»")).toBeTruthy();
  const second = document.querySelector<HTMLElement>('li[data-part="message"][data-id="2"]')!;
  expect(second.dataset.selected).toBe("true");
  await userEvent.setup().click(within(toolbar()!).getByRole("button", { name: "Создать задачу" }));
  await waitFor(() => expect(sent(calls, "POST", `${C}/5/selection`)).toHaveLength(1));
  expect(sent(calls, "POST", `${C}/5/selection`)[0]?.body).toEqual({ message_ids: [2], excerpt: "Здравствуйте", mode: "task" });
});

test("выделение через два сообщения не становится отрывком", async () => {
  await open();
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const range = document.createRange();
  range.setStart(screen.getByText("Привет").firstChild!, 0);
  range.setEnd(screen.getByText("Здравствуйте").firstChild!, 3);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  fireEvent.mouseUp(screen.getByText("Здравствуйте"));
  expect(toolbar()).toBeNull();
});

test("ошибка создания — тост, выделение остаётся", async () => {
  await open({ [`POST ${C}/5/selection`]: () => json({ error: "boom", message: "модель занята" }, 500) });
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Выделить" }));
  await user.click(checkboxes()[0]!);
  await user.click(within(toolbar()!).getByRole("button", { name: "Создать задачу" }));
  expect(await screen.findByText("Задача не создана")).toBeTruthy();
  expect(within(toolbar()!).getByText("Выделено: 1")).toBeTruthy();
  expect(checkboxes()[0]!.getAttribute("aria-checked")).toBe("true");
});

test("«Задачи чата» показывают связи из ответа links: статус, вопрос, план «влито N из M», черновик в работе", async () => {
  const links = [
    chatLink({ task: linkTask({ status: "hold", question: { question: "Какой цвет?", options: ["синий"] } }) }),
    chatLink({
      id: 8,
      kind: "plan",
      task_id: null,
      plan_id: 3,
      task: null,
      plan: {
        id: 3,
        status: "approved",
        title: "Вход по почте",
        tasks: [linkTask({ id: "SPR-1-WEB-B", title: "Форма", status: "done", merged: "abc123" }), linkTask({ id: "SPR-1-WEB-C", title: "Письмо", status: "work" })],
      },
    }),
    chatLink({ id: 9, status: "drafting", task: null, task_id: null }),
  ];
  await open({ [`GET ${C}/5/links`]: { links, confirms: [] } });
  const panel = screen.getByRole("region", { name: "Задачи чата" });
  const task = await within(panel).findByRole("link", { name: "Кнопка входа" });
  expect(task.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-A");
  const taskItem = task.closest<HTMLElement>('[data-part="chat-link"]')!;
  expect(within(taskItem).getByText("вопрос")).toBeTruthy();
  expect(taskItem.querySelector('[data-status="hold"]')).toBeTruthy();
  expect(within(panel).getByText("Вход по почте")).toBeTruthy();
  expect(within(panel).getByText("влито 1 из 2")).toBeTruthy();
  expect(within(panel).getByRole("link", { name: "Письмо" })).toBeTruthy();
  expect(within(panel).getByText("Модель пишет черновик…")).toBeTruthy();
  // новые сверху
  expect([...panel.querySelectorAll<HTMLElement>('[data-part="chat-link"]')].map((li) => li.dataset.id)).toEqual(["9", "8", "7"]);
});

test("ошибка загрузки «Задач чата» — внутри панели, лента работает", async () => {
  await open({ [`GET ${C}/5/links`]: () => json({ error: "boom", message: "нет связей" }, 500) });
  const panel = screen.getByRole("region", { name: "Задачи чата" });
  expect(await within(panel).findByText("Не удалось загрузить задачи чата")).toBeTruthy();
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
});

// --- роли чата и критика (SPR-60)

function chatRole(over: Partial<ChatRole> & { role_key: string; title: string }): ChatRole {
  return {
    chat_id: 5,
    short_title: over.title.split(" / ")[0]!,
    engine: "claude",
    model: "claude-sonnet-5-5",
    model_name: "Sonnet",
    source: "default",
    ...over,
  };
}

const ARCH = chatRole({ role_key: "architect", title: "Архитектор", model: "claude-opus-5-5", model_name: "Opus" });
const GROWTH = chatRole({ role_key: "growth", title: "Маркетинг / Growth", model: "claude-fable-5-2", model_name: "Fable" });
const CATALOG: Role[] = [
  { id: 1, key: "architect", title: "Архитектор", rights: "worker", summary: "", instruction: "", builtin: true, position: 1 },
  { id: 2, key: "growth", title: "Маркетинг / Growth", rights: "worker", summary: "", instruction: "", builtin: true, position: 2 },
];
const MODELS = [
  model({ id: 1, model_id: "claude-opus-5-5", engine: "claude", name: "Opus" }),
  model({ id: 2, model_id: "claude-sonnet-5-5", engine: "claude", name: "Sonnet" }),
  model({ id: 3, model_id: "gpt-5", engine: "codex", name: "GPT" }),
];

const roleChips = () =>
  [...document.querySelectorAll<HTMLElement>("[data-slot=chat-roles] [data-part=role-chip] [data-part=role-label]")].map((el) => el.textContent);

test("роли в шапке: «+ Роль» добавляет роль чипом, смена модели — PATCH, «Критика ролей» — POST", async () => {
  let roles: ChatRole[] = [ARCH];
  const { calls } = await open({
    "GET /api/roles": CATALOG,
    "GET /api/models": MODELS,
    [`GET ${C}/5/roles`]: () => json(roles),
    [`POST ${C}/5/roles`]: () => {
      roles = [...roles, GROWTH];
      return json(GROWTH, 201);
    },
    [`PATCH ${C}/5/roles/architect`]: async (req: Request) => {
      const { model: m } = (await req.json()) as { model: string | null };
      const saved = m ? { ...ARCH, model: m, model_name: "Sonnet", source: "chat" as const } : ARCH;
      roles = roles.map((r) => (r.role_key === "architect" ? saved : r));
      return json(saved);
    },
    [`POST ${C}/5/critique`]: () => json({ chat_id: 5, running: [{ role_key: "architect", run_id: null }, { role_key: "growth", run_id: null }] }),
  });
  const user = userEvent.setup();
  await waitFor(() => expect(roleChips()).toEqual(["Архитектор · Opus"]));

  await user.click(screen.getByRole("button", { name: "Роль" }));
  await user.click(await screen.findByRole("menuitem", { name: "Маркетинг / Growth" }));
  await waitFor(() => expect(roleChips()).toEqual(["Архитектор · Opus", "Маркетинг · Fable"]));
  expect(sent(calls, "POST", `${C}/5/roles`)[0]?.body).toEqual({ role_key: "growth" });

  await user.click(screen.getByRole("button", { name: /^Роль Архитектор · Opus/ }));
  expect((await screen.findAllByRole("menuitemradio")).map((el) => el.textContent)).toEqual(["Как в настройках", "Opus", "Sonnet"]);
  await user.click(screen.getByRole("menuitemradio", { name: "Sonnet" }));
  await waitFor(() => expect(roleChips()).toEqual(["Архитектор · Sonnet", "Маркетинг · Fable"]));
  expect(sent(calls, "PATCH", `${C}/5/roles/architect`)[0]?.body).toEqual({ model: "claude-sonnet-5-5" });

  await user.click(screen.getByRole("button", { name: /^Роль Архитектор · Sonnet/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: "Как в настройках" }));
  await waitFor(() => expect(sent(calls, "PATCH", `${C}/5/roles/architect`)).toHaveLength(2));
  expect(sent(calls, "PATCH", `${C}/5/roles/architect`)[1]?.body).toEqual({ model: null });

  await user.click(screen.getByRole("button", { name: "Критика ролей" }));
  await waitFor(() => expect(sent(calls, "POST", `${C}/5/critique`)).toHaveLength(1));
  expect(sent(calls, "POST", `${C}/5/critique`)[0]?.body).toEqual({});
  // обе роли пишут, «Остановить» видна, повторно критику не позвать
  await waitFor(() => expect(document.querySelectorAll("[data-slot=chat-roles] [data-part=writing]")).toHaveLength(2));
  expect(screen.getByRole("button", { name: "Остановить" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "Критика ролей" }) as HTMLButtonElement).disabled).toBe(true);
});

test("chat.critique: «пишет…» у идущей роли, «Остановить» шлёт stop; ответ роли — «Архитектор · Opus» с отметкой критики", async () => {
  const { calls, client } = await open({
    "GET /api/roles": CATALOG,
    [`GET ${C}/5/roles`]: [ARCH, GROWTH],
    [`POST ${C}/5/stop`]: () => json(idle()),
  });
  const emit = live(client);
  await waitFor(() => expect(roleChips()).toEqual(["Архитектор · Opus", "Маркетинг · Fable"]));
  expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull();

  emit({ type: "chat.critique", project_id: 1, chat_id: 5, running: [{ role_key: "architect", run_id: 31 }] });
  const arch = () => document.querySelector<HTMLElement>("[data-slot=chat-roles] [data-role=architect]")!;
  await waitFor(() => expect(within(arch()).getByText("пишет…")).toBeTruthy());
  expect(within(document.querySelector<HTMLElement>("[data-slot=chat-roles] [data-role=growth]")!).queryByText("пишет…")).toBeNull();

  await userEvent.setup().click(screen.getByRole("button", { name: "Остановить" }));
  await waitFor(() => expect(sent(calls, "POST", `${C}/5/stop`)).toHaveLength(1));

  emit({
    type: "chat.message",
    project_id: 1,
    chat_id: 5,
    message: msg(3, "Есть риск", { author: "role:architect", role_key: "architect", model: "claude-opus-5-5", kind: "critique" }),
  });
  emit({ type: "chat.critique", project_id: 1, chat_id: 5, running: [] });
  await waitFor(() => expect(feedIds()).toEqual([1, 2, 3]));
  const item = screen.getByRole("log", { name: "Сообщения чата" }).querySelector<HTMLElement>("li[data-id='3']")!;
  expect(item.querySelector("[data-part=author]")?.textContent).toBe("Архитектор · Opus");
  expect(item.querySelector("[data-part=critique-badge]")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("button", { name: "Остановить" })).toBeNull());
  expect(screen.queryByText("пишет…")).toBeNull();
});

test("@ в поле ввода предлагает роли чата: выбор вставляет «@архитектор »", async () => {
  await open({ [`GET ${C}/5/roles`]: [ARCH, GROWTH] });
  await waitFor(() => expect(roleChips()).toHaveLength(2));
  const user = userEvent.setup();
  await user.type(field(), "@");
  const list = await screen.findByRole("listbox", { name: "Роли чата" });
  expect(within(list).getAllByRole("option").map((o) => o.getAttribute("data-role"))).toEqual(["architect", "growth"]);
  await user.click(within(list).getByRole("option", { name: /@архитектор/ }));
  expect(field().value).toBe("@архитектор ");
});

test("сообщение критики выделяется и уходит в «Создать задачу» как обычное", async () => {
  const items = [msg(1, "Что думаете?"), msg(2, "Схема хрупкая", { author: "role:architect", role_key: "architect", model: "claude-opus-5-5", kind: "critique" })];
  const { calls } = await open({ [`GET ${C}/5/roles`]: [ARCH], [`POST ${C}/5/selection`]: () => json(created({ message_ids: [2] })) }, chatView(), items);
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Выделить" }));
  const boxes = checkboxes();
  expect(boxes).toHaveLength(2);
  await user.click(boxes[1]!);
  await user.click(within(toolbar()!).getByRole("button", { name: "Создать задачу" }));
  await waitFor(() => expect(sent(calls, "POST", `${C}/5/selection`)).toHaveLength(1));
  expect(sent(calls, "POST", `${C}/5/selection`)[0]?.body).toEqual({ message_ids: [2], mode: "task" });
});

test("ошибка загрузки ролей — внутри строки ролей, чат работает", async () => {
  await open({ [`GET ${C}/5/roles`]: () => json({ error: "boom", message: "нет ролей" }, 500) });
  const strip = await waitFor(() => document.querySelector<HTMLElement>("[data-slot=chat-roles]")!);
  expect(await within(strip).findByText("Роли не загрузились")).toBeTruthy();
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  expect(field().disabled).toBe(false);
});

test("черновик из состояния перехода («Обсудить в чате»): цитата в поле, сообщение не отправлено, состояние стёрто", async () => {
  const draft = "Из документа [«План»](/p/1/docs/7?para=1), абзац 2:\n\n> Второй абзац\n\n\n";
  const { calls, router } = await open();
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  expect(field().value).toBe("");

  await act(() => router.navigate("/p/1/c/5", { state: { draft } }));
  await waitFor(() => expect(field().value).toBe(draft));
  // состояние истории стёрто: перезагрузка не вернёт цитату, а поле не пересоздаётся и держит черновик
  await waitFor(() => expect(router.state.location.state).toBeNull());
  expect(router.state.location.pathname).toBe("/p/1/c/5");
  expect(field().value).toBe(draft);

  // владелец дописал вопрос — правка не теряется; сам ход не запускался
  await userEvent.setup().type(field(), "Что тут не так?");
  expect(field().value).toBe(`${draft}Что тут не так?`);
  expect(sent(calls, "POST", `${C}/5/messages`)).toHaveLength(0);
});

test("черновик относится к своему чату: 5 (черновик) → 6 → 5 — в чате 6 и по возвращении в 5 поле пустое", async () => {
  const draft = "Из документа [«План»](/p/1/docs/7?para=0), абзац 1:\n\n> Первый абзац\n\n\n";
  const { router } = await open(routesFor(6, chatView({ id: 6, title: "Другой чат" }), [msg(9, "Там", { chat_id: 6 })]));
  await act(() => router.navigate("/p/1/c/5", { state: { draft } }));
  await waitFor(() => expect(field().value).toBe(draft));
  await waitFor(() => expect(router.state.location.state).toBeNull());

  await act(() => router.navigate("/p/1/c/6"));
  await screen.findByRole("heading", { level: 1, name: "Другой чат" });
  await waitFor(() => expect(feedIds()).toEqual([9]));
  expect(field().value).toBe("");

  await act(() => router.navigate("/p/1/c/5"));
  await screen.findByRole("heading", { level: 1, name: "Про вход" });
  await waitFor(() => expect(feedIds()).toEqual([1, 2]));
  expect(field().value).toBe("");
});

test("черновик в архивный чат не попадает: поле выключено и пустое, состояние стёрто", async () => {
  const draft = "Из документа [«План»](/p/1/docs/7?para=1), абзац 2:\n\n> Второй абзац\n\n\n";
  const { router } = await open({}, chatView({ archived: true }));
  await act(() => router.navigate("/p/1/c/5", { state: { draft } }));
  await waitFor(() => expect(router.state.location.state).toBeNull());
  expect(field().disabled).toBe(true);
  expect(field().value).toBe("");
});

test("состояние перехода без строки draft — поле пустое, как раньше", async () => {
  const { router } = await open();
  await act(() => router.navigate("/p/1/c/5", { state: { draft: 42 } }));
  await act(() => router.navigate("/p/1/c/5", { state: { other: "x" } }));
  expect(field().value).toBe("");
});
