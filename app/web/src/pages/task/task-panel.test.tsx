import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FakeSocket, json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, run, task } from "../../test/fixtures.ts";
import { connectEvents } from "../../events.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
const tasks = [task({ id: "SPR-1-WEB-A", title: "Первая", priority: "P0", status: "new" }), task({ id: "SPR-1-WEB-B", title: "Вторая", priority: "P1", status: "new" })];
function api(extra: Record<string, unknown> = {}) {
  mockApi({
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": tasks,
    "GET /api/projects/1/tasks?parent=SPR-1-WEB-A": [],
    "GET /api/projects/1/tasks?parent=SPR-1-WEB-B": [],
    "GET /api/tasks": tasks,
    "GET /api/projects/1/runners": [],
    // дерево проектов в меню грузит чаты открытого проекта
    "GET /api/projects/1/chats": [],
    ...Object.fromEntries(tasks.map((t) => [`GET /api/projects/1/tasks/${t.id}`, { ...t, body: `Описание ${t.id.slice(-1)}`, events: [] }])),
    ...extra,
  });
}

test.each(["/p/1", "/board"])("%s: панель, адрес, J/K, другая карточка, Esc и фокус", async (board) => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt(board);
  const first = await screen.findByRole("link", { name: "Первая" });
  await user.click(first);
  const panel = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A");
  expect(await within(panel).findByText("Описание A")).toBeTruthy();
  expect(panel.contains(document.activeElement)).toBe(true);
  expect(first.isConnected).toBe(true);
  // на общей доске проект не выбран: в дереве меню ни один проект не раскрыт
  if (board === "/board") {
    const nav = screen.getByRole("navigation", { name: "Разделы" });
    expect(within(nav).queryByRole("link", { name: "Документы" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Проект" })).toBeNull();
  }
  await user.keyboard("j");
  expect(await within(panel).findByText("Описание B")).toBeTruthy();
  await user.keyboard("k");
  expect(await within(panel).findByText("Описание A")).toBeTruthy();
  await user.click(document.querySelector<HTMLAnchorElement>('a[data-panel-task][href="/p/1/tasks/SPR-1-WEB-B"]')!);
  expect(await within(panel).findByText("Описание B")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe(board);
  expect(document.activeElement).toBe(first);
});

test("вкладки сохраняют фон, dragStart не закрывает панель, Назад возвращает фильтры", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1?q=Первая");
  await user.click(await screen.findByRole("link", { name: "Первая" }));
  const panel = await screen.findByRole("dialog");
  await user.click(within(panel).getByRole("tab", { name: /Журнал/ }));
  expect(router.state.location.search).toBe("?tab=journal");
  fireEvent.dragStart(document.querySelector('[data-task="SPR-1-WEB-A"]')!);
  expect(screen.getByRole("dialog")).toBe(panel);
  fireEvent.dragEnd(document.querySelector('[data-task="SPR-1-WEB-A"]')!);
  await act(() => router.navigate(-1));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.search).toBe("?q=Первая");
});

test("прямой адрес и открытие на всю страницу показывают полную задачу", async () => {
  api();
  const first = renderAt("/p/1/tasks/SPR-1-WEB-A");
  expect(await screen.findByText("Описание A")).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  first.unmount();
  const user = userEvent.setup();
  renderAt("/p/1");
  await user.click(await screen.findByRole("link", { name: "Первая" }));
  await user.click(await screen.findByRole("link", { name: "Открыть на всю страницу" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByText("Описание A")).toBeTruthy();
});

test("ошибка и отсутствующая задача остаются внутри панели", async () => {
  api({ "GET /api/projects/1/tasks/SPR-1-WEB-A": () => json({ error: "not_found", message: "Нет задачи" }, 404) });
  const user = userEvent.setup();
  renderAt("/p/1");
  await user.click(await screen.findByRole("link", { name: "Первая" }));
  const panel = await screen.findByRole("dialog");
  expect(await within(panel).findByText("Задача SPR-1-WEB-A не найдена.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Первая" })).toBeTruthy();
});

test("рабочий документ — фон панели: метка на полях открывает задачу поверх документа, Esc возвращает к нему", async () => {
  const doc = { id: 5, project_id: 1, title: "План", body: "Абзац <!--sheber:SPR-1-WEB-A-->", version: 1, updated: "2026-12-02 10:00:00", updated_by: "owner", updated_by_name: "Владелец" };
  const link = { id: 1, project_id: 1, page_id: 5, anchor: "SPR-1-WEB-A", kind: "task", status: "created", plan_id: null, task_id: "SPR-1-WEB-A", author: "owner", author_name: "Владелец", excerpt: "Абзац", variant: { kind: "task", title: "Первая", summary: "" }, error: null, created: doc.updated, updated: doc.updated, task: { id: "SPR-1-WEB-A", title: "Первая", status: "new", owner: null } };
  api({ "GET /api/projects/1/docs": [], "GET /api/projects/1/docs/5": doc, "GET /api/projects/1/docs/5/margin": { links: [link] } });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/docs/5");
  const box = await screen.findByRole("textbox", { name: "Текст документа" });
  await user.click(await screen.findByRole("link", { name: "Первая" }));
  const panel = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A");
  expect(await within(panel).findByText("Описание A")).toBeTruthy();
  expect(box.isConnected).toBe(true);
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/p/1/docs/5");
});

test("чат проекта — фон панели: задача из «Задач чата» открывается поверх чата, Esc возвращает в чат", async () => {
  const at = "2026-12-03 10:00:00";
  const chat = { id: 5, project_id: 1, title: "Про вход", agent_id: null, archived: false, created: at, updated: at, agent_name: null, engine: null, model: null, spent_usd: 0 };
  const linkTask = { id: "SPR-1-WEB-A", title: "Первая", status: "new", area: "WEB", complexity: null };
  const link = { id: 7, chat_id: 5, project_id: 1, kind: "task", status: "linked", message_ids: [1], excerpt: "", request_message_id: null, task_id: "SPR-1-WEB-A", plan_id: null, card_message_id: null, error: "", created: at, updated: at, task: linkTask, plan: null };
  api({
    "GET /api/projects/1/chats/5": chat,
    "GET /api/projects/1/chats/5/messages": { items: [{ id: 1, chat_id: 5, author: "owner", role_key: null, model: null, kind: "message", text: "Сделай вход", run_id: null, created: at }], next_before: null },
    "GET /api/projects/1/chats/5/turn": { chat_id: 5, state: "idle", run_id: null, queued: 0 },
    "GET /api/projects/1/chats/5/links": { links: [link], confirms: [] },
    "GET /api/projects/1/chat-settings": { agent_id: null, main_agent_id: null },
    "GET /api/agents": [],
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/c/5");
  const field = await screen.findByRole("textbox", { name: "Сообщение" });
  const side = screen.getByRole("region", { name: "Задачи чата" });
  await user.click(await within(side).findByRole("link", { name: "Первая" }));
  const panel = await screen.findByRole("dialog");
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-A");
  expect(await within(panel).findByText("Описание A")).toBeTruthy();
  // чат остался под панелью
  expect(field.isConnected).toBe(true);
  expect(screen.getByText("Сделай вход")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/p/1/c/5");
});

test("task.changed обновляет панель, run.event дописывает живой лог", async () => {
  let body = "До события";
  api({
    "GET /api/projects/1/tasks/SPR-1-WEB-A": () => json({ ...tasks[0], body, events: [] }),
    "GET /api/projects/1/runs?task=SPR-1-WEB-A": [{ run: run({ task_id: "SPR-1-WEB-A" }), usage: null }],
    "GET /api/projects/1/runs/7/log": () => new Response("2026-11-20 10:00:00 start worker dev-1\n"),
    "GET /api/projects/1/runs/7/feed": { run_id: 7, items: [{ kind: "start", at: "2026-11-20 10:00:00", title: "начал", text: "", count: 1 }], truncated: false, bytes: 40 },
  });
  const user = userEvent.setup();
  const { client } = renderAt("/p/1");
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  try {
    await user.click(await screen.findByRole("link", { name: "Первая" }));
    const panel = await screen.findByRole("dialog");
    expect(await within(panel).findByText(body)).toBeTruthy();
    body = "После события";
    act(() => FakeSocket.last().emit({ type: "task.changed", project_id: 1, task: tasks[0] }));
    expect(await within(panel).findByText(body)).toBeTruthy();
    await user.click(within(panel).getByRole("tab", { name: "Запуски" }));
    await user.click(await within(panel).findByText("идёт"));
    // раскрытый запуск по умолчанию — лента; сырой лог — по кнопке «Лог»
    expect(await within(panel).findByRole("list", { name: "Лента запуска 7" })).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Лог" }));
    const log = await within(panel).findByRole("log");
    act(() => FakeSocket.last().emit({ type: "run.event", project_id: 1, task_id: "SPR-1-WEB-A", run_id: 7, event: { type: "text", text: "Живое сообщение" } }));
    await waitFor(() => expect(log.textContent).toContain("Живое сообщение"));
  } finally { close(); }
});

test("последний шаг агента — над вкладками панели: из API, меняется по run.step, пропадает по run.finished", async () => {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const work = { ...tasks[0]!, status: "work", owner: "dev-1" };
  api({
    "GET /api/projects/1/tasks": [work, tasks[1]],
    "GET /api/projects/1/tasks/SPR-1-WEB-A": { ...work, last_step: { kind: "edit", text: "меняет app/web/src/api.ts", at: stamp(new Date(Date.now() - 12 * 60_000)) }, body: "Описание A", events: [] },
    "GET /api/projects/1/runs?task=SPR-1-WEB-A": [],
  });
  const user = userEvent.setup();
  const { client } = renderAt("/p/1");
  const close = connectEvents(client, { WebSocketImpl: FakeSocket, url: "ws://test/api/events" });
  const emit = (e: unknown) => act(() => FakeSocket.last().emit(e));
  try {
    await user.click(await screen.findByRole("link", { name: "Первая" }));
    const panel = await screen.findByRole("dialog");
    const line = await waitFor(() => {
      const el = panel.querySelector<HTMLElement>("[data-part=last-step] [data-run-step]");
      expect(el).toBeTruthy();
      return el!;
    });
    expect(line.dataset.runStep).toBe("edit");
    expect(line.dataset.stale).toBe("true");
    expect(line.textContent).toMatch(/^меняет app\/web\/src\/api\.ts· нет вывода 1[23] мин$/);
    // выше вкладок («Запуски» в их числе)
    const tab = await within(panel).findByRole("tab", { name: "Запуски" });
    expect(line.compareDocumentPosition(tab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // у задачи не в работе строки нет
    await user.click(document.querySelector<HTMLAnchorElement>('a[data-panel-task][href="/p/1/tasks/SPR-1-WEB-B"]')!);
    expect(await within(panel).findByText("Описание B")).toBeTruthy();
    expect(panel.querySelector("[data-part=last-step]")).toBeNull();
    await user.click(document.querySelector<HTMLAnchorElement>('a[data-panel-task][href="/p/1/tasks/SPR-1-WEB-A"]')!);
    await waitFor(() => expect(panel.querySelector("[data-part=last-step]")).toBeTruthy());

    emit({ type: "run.step", run_id: 7, project_id: 1, task_id: "SPR-1-WEB-A", step: { kind: "ask", text: "ждёт ответа владельца", at: stamp(new Date()) } });
    await waitFor(() => expect(panel.querySelector("[data-run-step]")!.textContent).toBe("ждёт ответа владельца"));
    expect(panel.querySelector("[data-run-step]")!.className).toContain("text-primary");
    emit({ type: "run.finished", run: run({ task_id: "SPR-1-WEB-A", status: "ok", exit_code: 0 }), usage: null });
    await waitFor(() => expect(panel.querySelector("[data-part=last-step]")).toBeNull());
    expect(within(panel).getByText("Описание A")).toBeTruthy();
  } finally { close(); }
});

test("задача с PR: строка «PR #N · CI: … · ревью: …» со ссылкой; без PR строки нет", async () => {
  const t = task({ id: "SPR-1-WEB-A", title: "Первая", status: "done", pr_number: 7, pr_url: "https://github.com/o/r/pull/7", pr_ready: true });
  api({ "GET /api/projects/1/tasks/SPR-1-WEB-A": { ...t, body: "Описание A", events: [] } });
  const first = renderAt("/p/1/tasks/SPR-1-WEB-A");
  expect(await screen.findByText("Описание A")).toBeTruthy();
  const line = document.querySelector<HTMLElement>("[data-part=pr]")!;
  expect(line.textContent).toBe("PR #7 · CI: зелёный · ревью: одобрено");
  expect(line.dataset.pr).toBe("ready");
  expect(within(line).getByRole("link", { name: "PR #7" }).getAttribute("href")).toBe("https://github.com/o/r/pull/7");
  first.unmount();

  api();
  renderAt("/p/1/tasks/SPR-1-WEB-B");
  expect(await screen.findByText("Описание B")).toBeTruthy();
  expect(document.querySelector("[data-part=pr]")).toBeNull();
});
