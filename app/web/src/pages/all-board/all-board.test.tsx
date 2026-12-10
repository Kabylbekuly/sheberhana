import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { connectEvents } from "../../events.ts";
import { FakeSocket, json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { optionLabels, pickOption } from "../../test/select.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
  localStorage.clear();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

const TASKS = [
  task({ id: "SPR-1-WEB-A", title: "Первая", status: "new", project_id: 1 }),
  task({ id: "SPR-1-API-B", title: "Вторая", status: "work", owner: "dev-1", area: "API", project_id: 1, cost: 0.4 }),
  task({ id: "SPR-2-WEB-C", title: "Третья", status: "new", priority: "P0", project_id: 2 }),
  task({ id: "SPR-2-WEB-D", title: "Четвёртая", status: "done", project_id: 2 }),
  task({ id: "SPR-2-WEB-DR", title: "Черновик беты", status: "draft", project_id: 2 }),
];

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project(), project({ id: 2, name: "beta", path: "/work/beta" })],
    "GET /api/tasks": TASKS,
    ...over,
  });
}

const col = (name: string) => screen.getByRole("region", { name });
const ids = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-task]")].map((n) => n.dataset.task);
const card = (id: string) => document.querySelector<HTMLElement>(`[data-task="${id}"]`)!;
const heads = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);

test("общая доска: запуск в проекте карточки, ожидание и откат 409", async () => {
  let resolve!: (r: Response) => void;
  const { calls } = api({
    "GET /api/tasks": [TASKS[2]],
    "POST /api/projects/2/tasks/SPR-2-WEB-C/start": () => new Promise<Response>((r) => { resolve = r; }),
  });
  renderAt("/board");
  await screen.findByText("Третья");
  expect(col("В работе").dataset.collapsed).toBeUndefined();
  expect(col("На проверке").dataset.collapsed).toBeUndefined();
  fireEvent.dragStart(card("SPR-2-WEB-C"));
  expect(col("В работе").dataset.drop).toBe("ok");
  fireEvent.drop(col("В работе"));
  await waitFor(() => expect(ids(col("В работе"))).toContain("SPR-2-WEB-C"));
  expect(within(card("SPR-2-WEB-C")).getByText("запускается…")).toBeTruthy();
  await waitFor(() => expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/api/projects/2/tasks/SPR-2-WEB-C/start"]));
  await act(async () => resolve(json({ error: "conflict", message: "пустой scope" }, 409)));
  await waitFor(() => expect(ids(col("Новые"))).toContain("SPR-2-WEB-C"));
  expect(within(card("SPR-2-WEB-C")).getByRole("alert").textContent).toContain("не указаны файлы");
  expect(within(card("SPR-2-WEB-C")).getByRole("link", { name: "Заполнить карточку" }).getAttribute("href")).toBe("/p/2/tasks/SPR-2-WEB-C/edit");
});

test("переключатель «Доски»: на общей доске выбрано «Все проекты», «Этот проект» — последний открытый или недоступен", async () => {
  api();
  localStorage.setItem("sheberhana.project", "2");
  const user = userEvent.setup();
  const { router, unmount } = renderAt("/board");
  const scope = await screen.findByRole("group", { name: "Какие задачи на доске" });
  expect(within(scope).getByRole("link", { name: "Все проекты" }).getAttribute("aria-current")).toBe("page");
  const mine = await within(scope).findByRole("link", { name: "Этот проект" });
  expect(mine.getAttribute("href")).toBe("/p/2");
  await user.click(mine);
  expect(router.state.location.pathname).toBe("/p/2");
  unmount();
  localStorage.clear();
  renderAt("/board");
  const bare = await screen.findByRole("group", { name: "Какие задачи на доске" });
  expect(within(bare).queryByRole("link", { name: "Этот проект" })).toBeNull();
  expect(within(bare).getByText("Этот проект").getAttribute("aria-disabled")).toBe("true");
});

test("те же колонки, на карточке — проект; один запрос; пустые колонки свёрнуты", async () => {
  const { calls } = api();
  renderAt("/board");
  await screen.findByText("Первая");
  expect(screen.getByRole("heading", { level: 1, name: "Общая доска" })).toBeTruthy();
  expect(heads()).toEqual(["Черновики1", "Новые2", "В работе1$0.40", "На проверке0", "На паузе0", "Готово1$0.00"]);
  expect(col("На проверке").dataset.collapsed).toBeUndefined();
  expect(ids(col("Новые"))).toEqual(["SPR-2-WEB-C", "SPR-1-WEB-A"]);
  expect(ids(col("В работе"))).toEqual(["SPR-1-API-B"]);
  expect(ids(col("Готово"))).toEqual(["SPR-2-WEB-D"]);
  await waitFor(() => expect(within(card("SPR-2-WEB-C")).getByText("beta")).toBeTruthy());
  expect(within(card("SPR-1-WEB-A")).getByText("alpha")).toBeTruthy();
  expect(within(card("SPR-2-WEB-D")).getByText("beta")).toBeTruthy();
  expect(within(card("SPR-1-WEB-A")).getByText("SPR-1-WEB-A").getAttribute("title")).toBe("SPR-1-WEB-A");
  expect(calls.filter((c) => c.url.startsWith("/api/tasks"))).toHaveLength(1);
  expect(calls.some((c) => /\/api\/projects\/\d+\/tasks/.test(c.url))).toBe(false);
});

test("фильтр проекта оставляет задачи одного; область работает вместе с ним; «Сбросить» только при фильтре", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/board");
  await screen.findByText("Первая");
  const filters = within(screen.getByRole("search", { name: "Фильтр задач" }));
  await waitFor(async () => expect(await optionLabels(user, filters.getByLabelText("Проект"))).toContain("beta"));
  expect(filters.queryByRole("button", { name: "Сбросить" })).toBeNull();
  await pickOption(user, filters.getByLabelText("Проект"), "2");
  expect(card("SPR-1-WEB-A")).toBeNull();
  expect(ids(col("Новые"))).toEqual(["SPR-2-WEB-C"]);
  expect(router.state.location.search).toBe("?project=2");
  await pickOption(user, filters.getByLabelText("Проект"), "1");
  await pickOption(user, filters.getByLabelText("Область"), "API");
  expect(ids(col("В работе"))).toEqual(["SPR-1-API-B"]);
  expect(filters.getByText("найдено: 1")).toBeTruthy();
  await user.click(filters.getByRole("button", { name: "Сбросить" }));
  expect(router.state.location.search).toBe("");
});

test("нажатие на карточку открывает задачу в её проекте", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/board");
  await screen.findByText("Третья");
  await user.click(screen.getByRole("link", { name: "Третья" }));
  expect(router.state.location.pathname).toBe("/p/2/tasks/SPR-2-WEB-C");
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Общая доска" })).toBeTruthy();
});

test("перетаскивание черновика в «Новые» — запрос в проект задачи; в «Готово» — без запроса", async () => {
  let ready = false;
  const moved = { ...TASKS[4]!, status: "new" as const };
  const { calls } = api({
    "GET /api/tasks": () => json(ready ? [...TASKS.slice(0, 4), moved] : TASKS),
    "POST /api/projects/2/tasks/ready": () => {
      ready = true;
      return json([moved]);
    },
  });
  renderAt("/board");
  await screen.findByText("Черновик беты");
  fireEvent.dragStart(card("SPR-2-WEB-DR"));
  fireEvent.drop(col("Готово"));
  expect(calls.some((c) => c.method === "POST")).toBe(false);
  fireEvent.dragStart(card("SPR-2-WEB-DR"));
  fireEvent.drop(col("Новые"));
  await waitFor(() => expect(ids(col("Новые"))).toContain("SPR-2-WEB-DR"));
  await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
  expect(calls.find((c) => c.method === "POST")).toEqual({
    method: "POST",
    url: "/api/projects/2/tasks/ready",
    body: { ids: ["SPR-2-WEB-DR"] },
  });
});

test("меню карточки — те же пункты, что на доске проекта", async () => {
  api();
  renderAt("/board");
  await screen.findByText("Черновик беты");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Действия с задачей SPR-2-WEB-DR" }));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
    "Открыть",
    "Править",
    "Скопировать ID",
    "В новые",
    "В работу",
    "На паузу",
  ]);
});

test("task.changed — карточка переезжает в другую колонку без перезагрузки", async () => {
  api();
  const { client } = renderAt("/board");
  const stop = connectEvents(client, { WebSocketImpl: FakeSocket as never, url: "ws://test" });
  await screen.findByText("Первая");
  expect(ids(col("Новые"))).toContain("SPR-1-WEB-A");
  act(() => {
    FakeSocket.last().emit({ type: "task.changed", project_id: 1, task: { ...TASKS[0]!, status: "review" } });
  });
  await waitFor(() => expect(ids(col("На проверке"))).toEqual(["SPR-1-WEB-A"]));
  expect(ids(col("Новые"))).toEqual(["SPR-2-WEB-C"]);
  stop();
});

test("сложность: плашка на карточке, фильтр с «обычной» для задачи без поля, сброс", async () => {
  api({
    "GET /api/tasks": [
      task({ id: "SPR-1-WEB-E", title: "Задача-1", status: "new", project_id: 1, complexity: "easy" }),
      task({ id: "SPR-1-WEB-H", title: "Задача-2", status: "new", project_id: 1, complexity: "hard" }),
      task({ id: "SPR-2-WEB-N", title: "Без поля", status: "new", project_id: 2 }),
    ],
  });
  const user = userEvent.setup();
  const { router } = renderAt("/board");
  await screen.findByText("Задача-1");
  expect(card("SPR-1-WEB-E").querySelector("[data-complexity='easy']")).not.toBeNull();
  expect(card("SPR-2-WEB-N").querySelector("[data-complexity]")).toBeNull();
  await pickOption(user, screen.getByLabelText("Сложность"), "normal");
  expect(ids(col("Новые"))).toEqual(["SPR-2-WEB-N"]);
  expect(router.state.location.search).toBe("?complexity=normal");
  await pickOption(user, screen.getByLabelText("Сложность"), "hard");
  expect(ids(col("Новые"))).toEqual(["SPR-1-WEB-H"]);
  await user.click(screen.getByRole("button", { name: "Сбросить" }));
  expect(router.state.location.search).toBe("");
  expect(ids(col("Новые"))).toHaveLength(3);
});

const SCOPED = [
  task({ id: "SPR-1-WEB-Q1", title: "Альфа 1", status: "new", project_id: 1, scope: ["a.ts"] }),
  task({ id: "SPR-1-WEB-Q2", title: "Альфа 2", status: "work", owner: "dev-1", project_id: 1, scope: ["b.ts"] }),
  task({ id: "SPR-2-WEB-Q3", title: "Бета 1", status: "new", project_id: 2, scope: ["c.ts"] }),
  task({ id: "SPR-3-WEB-Q4", title: "Гамма пустая", status: "new", project_id: 3 }),
];
const THREE = [project(), project({ id: 2, name: "beta", path: "/work/beta" }), project({ id: 3, name: "gamma", path: "/work/gamma" }), project({ id: 4, name: "old", path: "/work/old", archived: true })];

test("автоплей на общей доске: меню проектов без архивных, переключатель одного, «Включить везде, где есть задачи»", async () => {
  const state: Record<number, boolean> = { 1: false, 2: false, 3: false };
  const put = (id: number) => async (req: Request) => {
    state[id] = ((await req.json()) as { enabled: boolean }).enabled;
    return json({ enabled: state[id], until: null });
  };
  const { calls } = api({
    "GET /api/tasks": SCOPED,
    "GET /api/projects": () => json(THREE.map((p) => ({ ...p, auto_start: state[p.id] ?? false }))),
    "PUT /api/projects/1/autoplay": put(1),
    "PUT /api/projects/2/autoplay": put(2),
    "PUT /api/projects/3/autoplay": put(3),
    "GET /api/projects/1/autoplay": { enabled: true, until: null },
    "GET /api/projects/2/autoplay": { enabled: true, until: null },
  });
  const user = userEvent.setup();
  renderAt("/board");
  await screen.findByText("Альфа 1");
  const fab = screen.getByRole("button", { name: /^Автоплей/ });
  await waitFor(() => expect(fab.hasAttribute("disabled")).toBe(false));
  await user.click(fab);
  let menu = await screen.findByRole("menu");
  const items = within(menu).getAllByRole("menuitemcheckbox");
  expect(items.map((i) => i.textContent)).toEqual(["alpha1 в работе · осталось 1", "betaосталось 1", "gammaосталось 0"]);
  await user.click(items[1]!);
  await user.click(await screen.findByRole("button", { name: "Без срока" }));
  const puts = () => calls.filter((c) => c.method === "PUT").map((c) => [c.url, c.body]);
  await waitFor(() => expect(puts()).toEqual([["/api/projects/2/autoplay", { enabled: true }]]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await user.click(await screen.findByRole("button", { name: /^Автоплей/ }));
  menu = await screen.findByRole("menu");
  await waitFor(() => expect(within(menu).getAllByRole("menuitemcheckbox")[1]!.getAttribute("aria-checked")).toBe("true"));
  await user.click(within(menu).getByRole("menuitem", { name: "Включить везде, где есть задачи" }));
  await user.click(await screen.findByRole("button", { name: "Без срока" }));
  await waitFor(() => expect(puts()).toEqual([
    ["/api/projects/2/autoplay", { enabled: true }],
    ["/api/projects/1/autoplay", { enabled: true }],
  ]));
  await screen.findByText("Автоплей включён в проектах: 1");
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("идёт: 1 в работе · осталось 2"));
});

test("автоплей на общей доске: выбран один проект — кнопка включает его через форму без меню", async () => {
  let on = false;
  const { calls } = api({
    "GET /api/tasks": SCOPED,
    "GET /api/projects": () => json(THREE.map((p) => (p.id === 1 && on ? { ...p, auto_start: true } : p))),
    "PUT /api/projects/1/autoplay": () => {
      on = true;
      return json({ enabled: true, until: null });
    },
    "GET /api/projects/1/autoplay": { enabled: true, until: null },
  });
  const user = userEvent.setup();
  renderAt("/board?project=1");
  await screen.findByText("Альфа 1");
  const fab = await screen.findByRole("button", { name: /^Автоплей/, pressed: false });
  await user.click(fab);
  await user.click(await screen.findByRole("button", { name: "Без срока" }));
  await waitFor(() => expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/projects/1/autoplay", body: { enabled: true } }));
  expect(screen.queryByRole("menu")).toBeNull();
  await waitFor(() => expect(fab.getAttribute("aria-pressed")).toBe("true"));
  expect(screen.getByRole("status").textContent).toBe("идёт: 1 в работе · осталось 1");
});

test("автоплей на общей доске: проекты не загрузились — кнопка недоступна, видна ошибка", async () => {
  api({ "GET /api/projects": () => json({ error: "internal", message: "сбой" }, 500) });
  renderAt("/board");
  await screen.findByText("Первая");
  expect(await screen.findByText("Автоплей недоступен: не загрузились проекты")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Автоплей/ }).hasAttribute("disabled")).toBe(true);
});

test("пустая общая доска — «Задач пока нет»", async () => {
  api({ "GET /api/tasks": [] });
  renderAt("/board");
  expect(await screen.findByText("Задач пока нет")).toBeTruthy();
  expect(col("В работе").dataset.collapsed).toBeUndefined();
  expect(col("На проверке").dataset.collapsed).toBeUndefined();
});

test("последний шаг агента: из API на карточке в работе, обновляется по сокету только в своём проекте, пропадает по run.finished", async () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const at = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const twin = task({ id: "SPR-1-API-B", title: "Тёзка в бете", status: "work", project_id: 2 });
  api({ "GET /api/tasks": [...TASKS.map((t) => (t.id === "SPR-1-API-B" ? { ...t, last_step: { kind: "read", text: "читает README.md", at } } : t)), twin] });
  const { client } = renderAt("/board");
  const stop = connectEvents(client, { WebSocketImpl: FakeSocket as never, url: "ws://test" });
  const line = (title: string) => screen.getByText(title).closest<HTMLElement>("[data-task]")!.querySelector<HTMLElement>("[data-run-step]");
  await screen.findByText("Вторая");
  expect(line("Вторая")!.textContent).toBe("читает README.md");
  expect(line("Вторая")!.getAttribute("title")).toBe("читает README.md");
  expect(line("Тёзка в бете")).toBeNull();
  expect(line("Первая")).toBeNull();
  act(() => {
    FakeSocket.last().emit({ type: "run.step", run_id: 7, project_id: 1, task_id: "SPR-1-API-B", step: { kind: "run", text: "запускает npm test", at } });
  });
  await waitFor(() => expect(line("Вторая")!.textContent).toBe("запускает npm test"));
  expect(line("Вторая")!.dataset.runStep).toBe("run");
  expect(line("Тёзка в бете")).toBeNull();
  act(() => {
    FakeSocket.last().emit({ type: "run.finished", run: { id: 7, project_id: 1, task_id: "SPR-1-API-B", agent: "dev-1", role: "worker", engine: "claude", started: "2026-11-20 10:00:00", status: "ok", exit_code: 0, seconds: 5 }, usage: null });
  });
  await waitFor(() => expect(line("Вторая")).toBeNull());
  stop();
});

test("общая доска: причина ожидания новой задачи — из ответа её проекта, ссылка ведёт в её проект", async () => {
  const load = {
    runners: { live: 0, idle: 0, max: 3 },
    auto_start: false,
    engines: [],
    checks: { full: { running: 0, waiting: 0, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 }, running: 0, waiting: 0 },
  };
  const { calls } = api({
    "GET /api/projects/1/waiting": { tasks: [{ task_id: "SPR-1-WEB-A", kind: "no_runner", text: "нет свободного исполнителя" }], load },
    "GET /api/projects/2/waiting": {
      tasks: [{ task_id: "SPR-2-WEB-C", kind: "scope", text: "файлы заняты задачей SPR-2-WEB-D", blocker_id: "SPR-2-WEB-D" }],
      load,
    },
  });
  renderAt("/board");
  await screen.findByText("Третья");
  const why = (id: string) => card(id).querySelector<HTMLElement>("[data-part=wait-why]");
  await waitFor(() => expect(why("SPR-2-WEB-C")?.textContent).toBe("файлы заняты задачей SPR-2-WEB-D"));
  expect(within(card("SPR-2-WEB-C")).getByRole("link", { name: "SPR-2-WEB-D" }).getAttribute("href")).toBe("/p/2/tasks/SPR-2-WEB-D");
  await waitFor(() => expect(why("SPR-1-WEB-A")?.textContent).toBe("нет свободного исполнителя"));
  // запрашиваются только проекты с новыми задачами
  expect(calls.filter((c) => c.url.endsWith("/waiting")).map((c) => c.url).sort()).toEqual(["/api/projects/1/waiting", "/api/projects/2/waiting"]);
});
