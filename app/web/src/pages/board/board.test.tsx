import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { connectEvents } from "../../events.ts";
import { FakeSocket, json, mockApi, renderAt } from "../../test/helpers.tsx";
import { project, task } from "../../test/fixtures.ts";
import { pickOption } from "../../test/select.ts";

afterEach(() => {
  toast.dismiss();
  cleanup();
  vi.unstubAllGlobals();
  FakeSocket.reset();
  localStorage.clear();
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

const TASKS = [
  task({ id: "SPR-1-WEB-N2", title: "Новая 2", status: "new", priority: "P2" }),
  task({ id: "SPR-1-WEB-N1", title: "Новая 1", status: "new", priority: "P0" }),
  task({ id: "SPR-1-API-N3", title: "Новая 3", status: "new", priority: "P2", area: "API" }),
  task({ id: "SPR-1-WEB-W", title: "В работе", status: "work", owner: "dev-1", cost: 0.5, tokens: 35000 }),
  task({ id: "SPR-1-WEB-R", title: "Проверка", status: "review", owner: "dev-2" }),
  task({
    id: "SPR-1-WEB-H",
    title: "Пауза",
    status: "hold",
    hold_reason: "нужен ключ\nподробности ниже",
    depends_on: ["SPR-1-WEB-W", "SPR-1-WEB-R", "SPR-1-WEB-D1"],
    returns: 2,
  }),
  task({ id: "SPR-1-WEB-D1", title: "Старая готовая", status: "done", merged: "2026-11-21 11:00", updated: "2026-11-21 10:00" }),
  task({
    id: "SPR-1-WEB-D2",
    title: "Свежая готовая",
    status: "done",
    updated: "2026-11-22 10:00",
    cost: 1.25,
  }),
  task({ id: "SPR-1-WEB-O", title: "В архиве", status: "old" }),
];
const DRAFT = task({ id: "SPR-1-WEB-DR", title: "Черновик", status: "draft" });
const RUNNERS = [
  { project_id: 1, name: "dev-1", task_id: "SPR-1-WEB-W", alive: true, idle: false },
  { project_id: 1, name: "dev-3", task_id: null, alive: true, idle: true },
];

const CHECKS = { full: { running: 2, waiting: 1, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 }, running: 2, waiting: 1 };

/** Ответ `GET /api/projects/:pid/waiting`: причины по новым задачам и загрузка. */
function waitingBody(tasks: unknown[] = [], load: Record<string, unknown> = {}) {
  return { tasks, load: { runners: { live: 2, idle: 1, max: 10 }, auto_start: false, engines: [], checks: CHECKS, ...load } };
}

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project()],
    "GET /api/projects/1": project(),
    "GET /api/projects/1/tasks": TASKS,
    "GET /api/projects/1/runners": RUNNERS,
    "GET /api/projects/1/waiting": waitingBody(),
    ...over,
  });
}

const col = (name: string) => screen.getByRole("region", { name });
const ids = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-task]")].map((n) => n.dataset.task);
const card = (id: string) => document.querySelector<HTMLElement>(`[data-task="${id}"]`)!;
const heads = () => screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
const posts = <T extends { method: string },>(calls: T[]) => calls.filter((c) => c.method === "POST");

test("сброс в работу: запуск, ожидание взятия и task.changed", async () => {
  let resolve!: (r: Response) => void;
  const { calls } = api({
    "POST /api/projects/1/tasks/SPR-1-WEB-N1/start": () => new Promise<Response>((r) => { resolve = r; }),
  });
  const { client } = renderAt("/p/1");
  const stop = connectEvents(client, { WebSocketImpl: FakeSocket });
  await screen.findByText("Новая 1");
  fireEvent.dragStart(card("SPR-1-WEB-N1"));
  expect(col("В работе").dataset.drop).toBe("ok");
  fireEvent.drop(col("В работе"));
  await waitFor(() => expect(ids(col("В работе"))).toContain("SPR-1-WEB-N1"));
  expect(within(card("SPR-1-WEB-N1")).getByText("запускается…")).toBeTruthy();
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  await act(async () => resolve(json({ task: TASKS[1], runner: "auto-1" })));
  await screen.findByText("Исполнитель запущен");
  expect(within(card("SPR-1-WEB-N1")).getByText("запускается…")).toBeTruthy();
  act(() => FakeSocket.last().emit({ type: "task.changed", project_id: 1, task: { ...TASKS[1], status: "work", owner: "auto-1" } }));
  await waitFor(() => expect(within(card("SPR-1-WEB-N1")).queryByText("запускается…")).toBeNull());
  expect(ids(col("В работе"))).toContain("SPR-1-WEB-N1");
  stop();
});

test("сброс: отказ 409 возвращает в новые с причиной и ссылкой", async () => {
  api({ "POST /api/projects/1/tasks/SPR-1-WEB-N1/start": () => json({ error: "conflict", message: "пустой scope" }, 409) });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  fireEvent.dragStart(card("SPR-1-WEB-N1"));
  fireEvent.drop(col("В работе"));
  await waitFor(() => expect(within(card("SPR-1-WEB-N1")).getByRole("alert").textContent).toContain("не указаны файлы"));
  expect(ids(col("Новые"))).toContain("SPR-1-WEB-N1");
  expect(within(card("SPR-1-WEB-N1")).getByRole("link", { name: "Заполнить карточку" })).toBeTruthy();
});

test("черновик в работу: ready перед start; отказ запуска оставляет в новых", async () => {
  const { calls } = api({
    "GET /api/projects/1/tasks": [DRAFT],
    "POST /api/projects/1/tasks/ready": [{ ...DRAFT, status: "new" }],
    "POST /api/projects/1/tasks/SPR-1-WEB-DR/start": () => json({ error: "conflict", message: "ждёт: DEP" }, 409),
  });
  renderAt("/p/1");
  await screen.findByText("Черновик");
  for (const name of ["В работе", "На проверке"]) {
    expect(col(name).dataset.collapsed).toBeUndefined();
    expect(within(col(name)).queryByRole("button")).toBeNull();
  }
  fireEvent.dragStart(card(DRAFT.id));
  fireEvent.drop(col("В работе"));
  await waitFor(() => expect(within(card(DRAFT.id)).getByRole("alert").textContent).toContain("ждёт задачи: DEP"));
  expect(ids(col("Новые"))).toContain(DRAFT.id);
  expect(posts(calls).map((c) => c.url)).toEqual(["/api/projects/1/tasks/ready", `/api/projects/1/tasks/${DRAFT.id}/start`]);
});

test("плавающая кнопка «Автоплей» сохраняет auto_start, показывает счётчики; ошибка сохраняет прежний выбор", async () => {
  let fail = false;
  let on = false;
  const { calls } = api({
    "GET /api/projects/1/tasks": [
      ...TASKS,
      task({ id: "SPR-1-WEB-S1", title: "С файлами 1", status: "new", scope: ["app/a.ts"] }),
      task({ id: "SPR-1-WEB-S2", title: "С файлами 2", status: "new", scope: ["app/b.ts"] }),
      task({ id: "SPR-1-WEB-S3", title: "Без файлов", status: "new", scope: ["-"] }),
    ],
    "GET /api/projects/1": () => json(project({ auto_start: on })),
    "PUT /api/projects/1/autoplay": async (req: Request) => {
      if (fail) return json({ error: "conflict", message: "не сохранено" }, 409);
      on = ((await req.json()) as { enabled: boolean }).enabled;
      return json({ enabled: on, until: null });
    },
    "GET /api/projects/1/autoplay": { enabled: true, until: null },
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(screen.queryByRole("button", { name: "Автозапуск" })).toBeNull();
  const fab = screen.getByRole("button", { name: /^Автоплей/ });
  expect(fab.getAttribute("aria-label")).toContain("сам делает задачи из очереди, пока они есть");
  expect(fab.getAttribute("title")).toBe("Проект сам делает задачи из очереди, пока они есть");
  await waitFor(() => expect(fab.hasAttribute("disabled")).toBe(false));
  expect(fab.getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("status").textContent).toBe("");
  fab.focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.click(await screen.findByRole("button", { name: "Без срока" }));
  await screen.findByText("Автоплей включён · alpha");
  expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ enabled: true });
  expect(fab.getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("status").textContent).toBe("идёт: 1 в работе · осталось 2");
  fail = true;
  await userEvent.click(fab);
  await screen.findByText("Не удалось изменить автоплей");
  expect(calls.filter((c) => c.method === "PUT").at(-1)?.body).toEqual({ enabled: false });
  expect(fab.getAttribute("aria-pressed")).toBe("true");
});

test("«Автоплей» недоступен, если проект не загрузился", async () => {
  api({ "GET /api/projects/1": () => json({ error: "internal", message: "сбой" }, 500) });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(await screen.findByText("Автоплей недоступен")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Автоплей/ }).hasAttribute("disabled")).toBe(true);
});

async function openMenu(id: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: `Действия с задачей ${id}` }));
  await screen.findByRole("menu");
  return user;
}

test("колонки: порядок, числа, сумма расхода у «В работе» и «Готово»", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(heads()).toEqual(["Черновики0", "Новые3", "В работе1$0.50", "На проверке1", "На паузе1", "Готово2$1.25"]);
  // пустая колонка не свёрнута: на месте, со словом «пусто»
  expect(col("Черновики").dataset.collapsed).toBeUndefined();
  expect(within(col("Черновики")).getByText("пусто")).toBeTruthy();
  expect(ids(col("Новые"))).toEqual(["SPR-1-WEB-N1", "SPR-1-API-N3", "SPR-1-WEB-N2"]);
  expect(ids(col("Готово"))).toEqual(["SPR-1-WEB-D2", "SPR-1-WEB-D1"]);
  expect(screen.getAllByRole("heading", { level: 3 })[1]!.className).toContain("sticky");
});

test("карточка — ссылка на задачу; плашки; пауза — первая строка причины; ждёт — только неготовые", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const p0 = within(col("Новые")).getByText("P0");
  expect(p0.className).toContain("p0");
  const n1 = p0.closest<HTMLElement>("[data-task]")!;
  expect(within(n1).getByRole("link", { name: "Новая 1" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-N1");
  // название целиком, без обрезки
  expect(within(n1).getByRole("link", { name: "Новая 1" }).className).not.toContain("line-clamp");
  // кнопка действий не вложена в ссылку
  expect(within(n1).getByRole("button", { name: "Действия с задачей SPR-1-WEB-N1" }).closest("a")).toBeNull();
  // P2 — приглушённая плашка
  expect(within(card("SPR-1-WEB-N2")).getByText("P2").className).toContain("text-muted-foreground");
  expect(within(col("Готово")).getByText("не влита")).toBeTruthy();
  expect(within(card("SPR-1-WEB-D1")).getByLabelText("влита")).toBeTruthy();
  expect(within(card("SPR-1-WEB-D2")).getByText("не влита").getAttribute("data-tone")).toBe("warn");
  const hold = col("На паузе");
  const reason = within(hold).getByText("нужен ключ");
  expect(reason.getAttribute("title")).toBe("нужен ключ\nподробности ниже");
  expect(reason.className).not.toContain("truncate");
  expect(within(hold).getByText("ждёт: 2").getAttribute("title")).toBe("SPR-1-WEB-W, SPR-1-WEB-R");
  expect(within(hold).getByText("возвратов: 2")).toBeTruthy();
  expect(within(col("На проверке")).getByText("ждёт проверки")).toBeTruthy();
  const work = col("В работе");
  expect(within(work).getByText("dev-1").getAttribute("data-live")).toBe("true");
  expect(within(work).getByText("35 тыс. ток. · $0.50")).toBeTruthy();
  expect(within(work).getByText(/^в работе \d+/)).toBeTruthy();
  expect(card("SPR-1-WEB-N1").textContent).not.toContain("ток.");
  expect(within(col("На проверке")).getByText("dev-2").hasAttribute("data-live")).toBe(false);
});

test("длинный ID — целиком, переносится по символам, без обрезки", async () => {
  const LONG = "SPR-14-SERVER-ADD_DAILY_BACKUP";
  api({ "GET /api/projects/1/tasks": [task({ id: LONG, title: "Копия базы ночью", status: "new", area: "SERVER" })] });
  renderAt("/p/1");
  await screen.findByText("Копия базы ночью");
  const id = within(card(LONG)).getByText(LONG);
  expect(id.getAttribute("title")).toBe(LONG);
  expect(id.className).not.toContain("truncate");
  expect(id.className).not.toContain("whitespace-nowrap");
  expect(id.className).toContain("font-mono");
  expect(id.className).toContain("break-all");
});

test("шапка: «Новая задача» без сводки и списка исполнителей", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const h1 = screen.getByRole("heading", { level: 1, name: "Доска" });
  await waitFor(() => expect(h1.closest("header")?.querySelector("nav")?.textContent).toContain("alpha"));
  // кто работает — в правой части шапки сайта; здесь ни сводки, ни списка исполнителей
  expect(screen.queryByRole("group", { name: "Сводка" })).toBeNull();
  expect(screen.queryByRole("list", { name: "Исполнители" })).toBeNull();
  expect(screen.getByRole("link", { name: "Новая задача" }).getAttribute("href")).toBe("/p/1/tasks/new");
  expect(screen.queryByRole("link", { name: "Запустить исполнителей" })).toBeNull();
});

test("есть новые задачи, исполнители не запущены — ссылка «Запустить исполнителей»", async () => {
  api({ "GET /api/projects/1/runners": [] });
  renderAt("/p/1");
  expect((await screen.findByRole("link", { name: "Запустить исполнителей" })).getAttribute("href")).toBe("/p/1/agents");
});

test("пустая доска: «Задач пока нет», «Новая задача» и «Составить план»", async () => {
  api({ "GET /api/projects/1/tasks": [] });
  renderAt("/p/1");
  expect(await screen.findByText("Задач пока нет")).toBeTruthy();
  expect(col("В работе").dataset.collapsed).toBeUndefined();
  expect(col("На проверке").dataset.collapsed).toBeUndefined();
  expect(screen.getAllByRole("link", { name: "Новая задача" }).some((a) => a.getAttribute("href") === "/p/1/tasks/new")).toBe(true);
  expect(screen.getByRole("link", { name: "Составить план" }).getAttribute("href")).toBe("/p/1/tasks/quick");
});

test("архив и черновики — пункты меню «Вид», выбор в localStorage", async () => {
  api({ "GET /api/projects/1/tasks": [...TASKS, DRAFT] });
  const { router } = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = userEvent.setup();
  expect(screen.queryByText("В архиве")).toBeNull();
  const view = screen.getByRole("button", { name: "Вид" });
  expect(view.querySelector("[data-view-changed]")).toBeNull();
  await user.click(view);
  const menu = await screen.findByRole("menu");
  const drafts = within(menu).getByRole("menuitemcheckbox", { name: /^Черновики/ });
  expect(drafts.textContent).toBe("Черновики1");
  expect(drafts.getAttribute("aria-checked")).toBe("true");
  await user.click(within(menu).getByRole("menuitemcheckbox", { name: "Архив" }));
  expect(within(col("Архив")).getByText("В архиве")).toBeTruthy();
  // меню остаётся открытым — второй пункт подряд
  await user.click(within(screen.getByRole("menu")).getByRole("menuitemcheckbox", { name: /^Черновики/ }));
  expect(screen.queryByRole("region", { name: "Черновики" })).toBeNull();
  await user.keyboard("{Escape}");
  expect(view.querySelector("[data-view-changed]")).toBeTruthy();
  expect(router.state.location.search).toBe("");
  expect(JSON.parse(localStorage.getItem("sheberhana.board.view")!)).toMatchObject({ archive: true, drafts: false });

  cleanup();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(screen.getByRole("region", { name: "Архив" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Черновики" })).toBeNull();
});

test("испорченный localStorage — вид по умолчанию", async () => {
  localStorage.setItem("sheberhana.board.view", "{не json");
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(screen.getByRole("region", { name: "Черновики" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Архив" })).toBeNull();
});

test("фильтр: текст, область, исполнитель, спринт — в адресе; «Сбросить» только при фильтре; число найденных", async () => {
  api({ "GET /api/projects/1/tasks": [...TASKS, task({ id: "SPR-2-WEB-S", title: "Второй спринт", sprint: 2, status: "new" })] });
  const { router } = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = userEvent.setup();
  const search = within(screen.getByRole("search", { name: "Фильтр задач" }));
  expect(screen.queryByRole("button", { name: "Сбросить" })).toBeNull();
  expect(search.getByText("задач: 9")).toBeTruthy();

  await user.type(screen.getByRole("searchbox", { name: "Найти задачу" }), "новая 2");
  expect(ids(col("Новые"))).toEqual(["SPR-1-WEB-N2"]);
  expect(heads()[1]).toBe("Новые1");
  expect(search.getByText("найдено: 1")).toBeTruthy();
  expect(new URLSearchParams(router.state.location.search).get("q")).toBe("новая 2");
  await user.click(screen.getByRole("button", { name: "Сбросить" }));
  expect(router.state.location.search).toBe("");

  await pickOption(user, screen.getByLabelText("Область"), "API");
  expect(ids(col("Новые"))).toEqual(["SPR-1-API-N3"]);
  expect(router.state.location.search).toBe("?area=API");
  await pickOption(user, screen.getByLabelText("Область"), "");

  await pickOption(user, screen.getByLabelText("Исполнитель"), "dev-2");
  expect(heads()).toEqual(["Черновики0", "Новые0", "В работе0$0.00", "На проверке1", "На паузе0", "Готово0$0.00"]);
  expect(router.state.location.search).toBe("?owner=dev-2");
  await pickOption(user, screen.getByLabelText("Исполнитель"), "");

  await pickOption(user, screen.getByLabelText("Спринт"), "Спринт 2");
  expect(ids(col("Новые"))).toEqual(["SPR-2-WEB-S"]);
  expect(router.state.location.search).toBe("?sprint=2");
});

test("фильтр читается из адреса", async () => {
  api();
  renderAt("/p/1?q=N1");
  await screen.findByText("Новая 1");
  expect((screen.getByRole("searchbox", { name: "Найти задачу" }) as HTMLInputElement).value).toBe("N1");
  expect(ids(col("Новые"))).toEqual(["SPR-1-WEB-N1"]);
  expect(screen.getByRole("button", { name: "Сбросить" })).toBeTruthy();
});

test("клавиша C — новая задача, но не в поле поиска; / — фокус в поиск", async () => {
  api();
  const { router } = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = userEvent.setup();
  const search = screen.getByRole("searchbox", { name: "Найти задачу" });

  await user.keyboard("/");
  expect(document.activeElement).toBe(search);
  await user.keyboard("c");
  expect(router.state.location.pathname).toBe("/p/1");
  expect((search as HTMLInputElement).value).toBe("c");

  search.blur();
  await user.keyboard("c");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/new"));
});

test("меню действий: пункты по статусу", async () => {
  api({ "GET /api/projects/1/tasks": [...TASKS, DRAFT] });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const items = () => screen.getAllByRole("menuitem").map((i) => i.textContent);
  const base = ["Открыть", "Править", "Скопировать ID"];

  let user = await openMenu("SPR-1-WEB-DR");
  expect(items()).toEqual([...base, "В новые", "В работу", "На паузу"]);
  expect(screen.getByRole("group", { name: "Переместить в…" })).toBeTruthy();
  await user.keyboard("{Escape}");
  user = await openMenu("SPR-1-WEB-N1");
  expect(items()).toEqual([...base, "Запустить сейчас", "В работу", "На паузу"]);
  await user.keyboard("{Escape}");
  user = await openMenu("SPR-1-WEB-H");
  expect(items()).toEqual([...base, "Снять с паузы"]);
  await user.keyboard("{Escape}");
  user = await openMenu("SPR-1-WEB-D1");
  expect(items()).toEqual(base);
  expect(screen.queryByRole("group", { name: "Переместить в…" })).toBeNull();
  await user.keyboard("{Escape}");
  await openMenu("SPR-1-WEB-D2");
  expect(items()).toEqual([...base, "Влить"]);
});

test("меню открывается и правой кнопкой", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  fireEvent.contextMenu(card("SPR-1-WEB-N1"));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getByRole("menuitem", { name: "На паузу" })).toBeTruthy();
});

test("меню с клавиатуры: «Открыть» ведёт на задачу", async () => {
  api();
  const { router } = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Действия с задачей SPR-1-WEB-N1" }).focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("menu");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-N1"));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Новая 1" })).toBeTruthy();
});

test("перетаскивание черновика в «Новые» — один запрос перевода, карточка переезжает", async () => {
  let ready = false;
  const { calls } = api({
    "GET /api/projects/1/tasks": () => json([...TASKS, ready ? { ...DRAFT, status: "new" } : DRAFT]),
    "POST /api/projects/1/tasks/ready": () => {
      ready = true;
      return json([{ ...DRAFT, status: "new" }]);
    },
  });
  renderAt("/p/1");
  await screen.findByText("Черновик");
  fireEvent.dragStart(card("SPR-1-WEB-DR"));
  expect(col("Новые").dataset.drop).toBe("ok");
  expect(col("На паузе").dataset.drop).toBe("ok");
  expect(col("Готово").dataset.drop).toBe("no");
  expect(col("Готово").className).toContain("opacity-40");
  fireEvent.dragOver(col("Новые"));
  fireEvent.drop(col("Новые"));
  await waitFor(() => expect(ids(col("Новые"))).toContain("SPR-1-WEB-DR"));
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toEqual({ method: "POST", url: "/api/projects/1/tasks/ready", body: { ids: ["SPR-1-WEB-DR"] } });
  expect(await screen.findByText("Задача в новых")).toBeTruthy();
  expect(col("Новые").dataset.drop).toBeUndefined();
});

test("перетаскивание в «Готово» запрещено и запроса не делает", async () => {
  const { calls } = api({ "GET /api/projects/1/tasks": [...TASKS, DRAFT] });
  renderAt("/p/1");
  await screen.findByText("Черновик");
  fireEvent.dragStart(card("SPR-1-WEB-DR"));
  fireEvent.dragOver(col("Готово"));
  fireEvent.drop(col("Готово"));
  fireEvent.dragEnd(card("SPR-1-WEB-DR"));
  expect(ids(col("Черновики"))).toEqual(["SPR-1-WEB-DR"]);
  expect(posts(calls)).toHaveLength(0);
  // готовую задачу не перетащить вовсе
  expect(card("SPR-1-WEB-D1").getAttribute("draggable")).toBeNull();
});

test("ошибка перевода — карточка возвращается, сообщение сервиса в уведомлении", async () => {
  api({
    "GET /api/projects/1/tasks": [...TASKS, DRAFT],
    "POST /api/projects/1/tasks/ready": () => json({ error: "bad_state", message: "в черновике нет критериев" }, 409),
  });
  renderAt("/p/1");
  await screen.findByText("Черновик");
  fireEvent.dragStart(card("SPR-1-WEB-DR"));
  fireEvent.drop(col("Новые"));
  expect(await screen.findByText("в черновике нет критериев")).toBeTruthy();
  await waitFor(() => expect(ids(col("Черновики"))).toEqual(["SPR-1-WEB-DR"]));
  expect(ids(col("Новые"))).not.toContain("SPR-1-WEB-DR");
});

test("«Переместить в…» с клавиатуры — тот же запрос, что и перетаскивание", async () => {
  const { calls } = api({
    "GET /api/projects/1/tasks": [...TASKS, DRAFT],
    "POST /api/projects/1/tasks/ready": [{ ...DRAFT, status: "new" }],
  });
  renderAt("/p/1");
  await screen.findByText("Черновик");
  const user = userEvent.setup();
  screen.getByRole("button", { name: "Действия с задачей SPR-1-WEB-DR" }).focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("menu");
  // Открыть, Править, Скопировать ID, В новые
  await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  expect(document.activeElement?.textContent).toBe("В новые");
  await user.keyboard("{Enter}");
  await waitFor(() => expect(posts(calls)).toHaveLength(1));
  expect(posts(calls)[0]).toEqual({ method: "POST", url: "/api/projects/1/tasks/ready", body: { ids: ["SPR-1-WEB-DR"] } });
});

test("перетаскивание на «На паузе» — окно причины, затем POST …/hold", async () => {
  const { calls } = api({
    "POST /api/projects/1/tasks/SPR-1-WEB-N1/hold": { ...TASKS[1], status: "hold", hold_reason: "жду API" },
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  fireEvent.dragStart(card("SPR-1-WEB-N1"));
  fireEvent.drop(col("На паузе"));
  const dialog = await screen.findByRole("dialog");
  const user = userEvent.setup();
  await user.click(within(dialog).getByRole("button", { name: "На паузу" }));
  expect(within(dialog).getByText("Заполните поле")).toBeTruthy();
  expect(posts(calls)).toHaveLength(0);

  await user.type(within(dialog).getByLabelText(/Причина/), "жду API");
  await user.click(within(dialog).getByRole("button", { name: "На паузу" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts(calls)).toEqual([{ method: "POST", url: "/api/projects/1/tasks/SPR-1-WEB-N1/hold", body: { reason: "жду API" } }]);
  expect(await screen.findByText("Задача на паузе")).toBeTruthy();
});

test("снять с паузы из меню — POST …/resume и уведомление", async () => {
  const { calls } = api({
    "POST /api/projects/1/tasks/SPR-1-WEB-H/resume": { ...TASKS[5], status: "new" },
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = await openMenu("SPR-1-WEB-H");
  await user.click(screen.getByRole("menuitem", { name: "Снять с паузы" }));
  await waitFor(() => expect(calls.some((c) => c.url === "/api/projects/1/tasks/SPR-1-WEB-H/resume")).toBe(true));
  expect(await screen.findByText("Пауза снята")).toBeTruthy();
});

test("влить: подтверждение, POST /merge; отказ — ошибка в окне", async () => {
  let result = "bounced";
  const { calls } = api({
    "POST /api/projects/1/merge": () =>
      json([{ id: "SPR-1-WEB-D2", result, message: result === "merged" ? "влита" : "конфликт в app/x.ts" }]),
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = await openMenu("SPR-1-WEB-D2");
  await user.click(screen.getByRole("menuitem", { name: "Влить" }));
  const dialog = await screen.findByRole("alertdialog");
  await user.click(within(dialog).getByRole("button", { name: "Влить" }));
  expect(await within(dialog).findByText("конфликт в app/x.ts")).toBeTruthy();
  expect(calls.find((c) => c.method === "POST")?.body).toEqual({ id: "SPR-1-WEB-D2" });

  result = "merged";
  await user.click(within(dialog).getByRole("button", { name: "Влить" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(await screen.findByText("Задача влита")).toBeTruthy();
});

test("«Запустить сейчас» в меню: отказ — причина на карточке со ссылкой; удача — уведомление, причина убрана", async () => {
  let ok = false;
  const START = "/api/projects/1/tasks/SPR-1-WEB-N1/start";
  const { calls } = api({
    [`POST ${START}`]: () =>
      ok
        ? json({ task: TASKS[1], runner: "auto-1" })
        : json({ error: "conflict", message: "SPR-1-WEB-N1: пустой scope — сначала заполните scope" }, 409),
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  let user = await openMenu("SPR-1-WEB-N1");
  await user.click(screen.getByRole("menuitem", { name: "Запустить сейчас" }));
  const alert = await within(card("SPR-1-WEB-N1")).findByRole("alert");
  expect(alert.textContent).toContain("Не запущена: не указаны файлы, которые можно менять.");
  expect(within(alert).getByRole("link", { name: "Заполнить карточку" }).getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-N1/edit");
  // причина — только на своей карточке
  expect(within(card("SPR-1-WEB-N2")).queryByRole("alert")).toBeNull();
  expect(posts(calls).map((c) => (c as { url?: string }).url)).toEqual([START]);

  ok = true;
  user = await openMenu("SPR-1-WEB-N1");
  await user.click(screen.getByRole("menuitem", { name: "Запустить сейчас" }));
  expect(await screen.findByText("Исполнитель запущен")).toBeTruthy();
  await waitFor(() => expect(within(card("SPR-1-WEB-N1")).queryByRole("alert")).toBeNull());
});

test("«Запустить сейчас» в меню: предел исполнителей — причина без ссылки", async () => {
  api({
    "POST /api/projects/1/tasks/SPR-1-WEB-N1/start": () =>
      json({ error: "conflict", message: "SPR-1-WEB-N1: исполнителей уже 2 из 2 (max_runners) — дождитесь, пока кто-то освободится, или поднимите предел" }, 409),
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const user = await openMenu("SPR-1-WEB-N1");
  await user.click(screen.getByRole("menuitem", { name: "Запустить сейчас" }));
  const alert = await within(card("SPR-1-WEB-N1")).findByRole("alert");
  expect(alert.textContent).toContain("уже работают исполнители — 2 из 2");
  expect(within(alert).queryByRole("link")).toBeNull();
});

test("«Готово»: 177 задач — 10 последних карточек и «Показать ещё 50»", async () => {
  const done = Array.from({ length: 177 }, (_, i) =>
    task({ id: `SPR-1-WEB-D${i}`, title: `Готовая ${i}`, status: "done", updated: `2026-11-${String(1 + (i % 28)).padStart(2, "0")} 10:00` }),
  );
  api({ "GET /api/projects/1/tasks": [...done, TASKS[0]!] });
  renderAt("/p/1");
  await screen.findByText("Новая 2");
  expect(heads()).toContain("Готово177$0.00");
  expect(ids(col("Готово"))).toHaveLength(10);
  const user = userEvent.setup();
  await user.click(within(col("Готово")).getByRole("button", { name: "Показать ещё 50" }));
  expect(ids(col("Готово"))).toHaveLength(60);
});

test("группировка по спринту: подзаголовки, новые спринты сверху", async () => {
  api({
    "GET /api/projects/1/tasks": [
      task({ id: "SPR-3-WEB-A", title: "Третий", sprint: 3, status: "new", priority: "P3" }),
      task({ id: "SPR-1-WEB-B", title: "Первый", sprint: 1, status: "new", priority: "P0" }),
      task({ id: "SPR-2-WEB-C", title: "Второй", sprint: 2, status: "new" }),
    ],
  });
  renderAt("/p/1");
  await screen.findByText("Третий");
  expect(col("Новые").querySelector("[data-sprint]")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Вид" }));
  await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemcheckbox", { name: "Группировать по спринту" }));
  const subs = [...col("Новые").querySelectorAll<HTMLElement>("[data-sprint]")].map((n) => n.textContent);
  expect(subs).toEqual(["Спринт 3", "Спринт 2", "Спринт 1"]);
  expect(ids(col("Новые"))).toEqual(["SPR-3-WEB-A", "SPR-2-WEB-C", "SPR-1-WEB-B"]);
});

test("task.changed переносит карточку без нового запроса", async () => {
  const { calls } = api();
  const { client } = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const n = calls.filter((c) => c.url === "/api/projects/1/tasks").length;
  connectEvents(client, { WebSocketImpl: FakeSocket });
  act(() => {
    FakeSocket.last().open();
    FakeSocket.last().emit({
      type: "task.changed",
      project_id: 1,
      task: { ...TASKS[1], status: "work", owner: "dev-9" },
    });
  });
  await waitFor(() => expect(within(col("В работе")).getByText("Новая 1")).toBeTruthy());
  expect(within(col("Новые")).queryByText("Новая 1")).toBeNull();
  expect(calls.filter((c) => c.url === "/api/projects/1/tasks").length).toBe(n);
});

test("404 — сообщение об ошибке, повтор и ссылка на проекты", async () => {
  api({ "GET /api/projects/1/tasks": () => json({ error: "not_found", message: "проект не найден" }, 404) });
  renderAt("/p/1");
  expect((await screen.findByRole("alert")).textContent).toContain("проект не найден");
  expect(screen.getByText("Не удалось открыть доску")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Повторить" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "К проектам" }).getAttribute("href")).toBe("/projects");
});

const CX_TASKS = [
  task({ id: "SPR-1-WEB-CE", title: "Задача-1", status: "new", complexity: "easy" }),
  task({ id: "SPR-1-WEB-CH", title: "Задача-2", status: "new", complexity: "hard", complexity_auto: true }),
  task({ id: "SPR-1-WEB-CN", title: "Задача-3", status: "new", complexity: "normal" }),
  task({ id: "SPR-1-WEB-C0", title: "Без поля", status: "new" }),
];

test("оценка: «~5 мин» только у новых задач с оценкой", async () => {
  api({
    "GET /api/projects/1/tasks": [
      task({ id: "SPR-1-WEB-E1", title: "С оценкой", status: "new", estimate_min: 5 }),
      task({ id: "SPR-1-WEB-E2", title: "Без оценки", status: "new" }),
      task({ id: "SPR-1-WEB-E3", title: "В работе с оценкой", status: "work", owner: "dev-1", estimate_min: 9 }),
    ],
  });
  renderAt("/p/1");
  await screen.findByText("С оценкой");
  const est = card("SPR-1-WEB-E1").querySelector("[data-part=estimate]")!;
  expect(est.textContent).toBe("~5 мин");
  expect(est.className).toContain("text-[11px]");
  expect(card("SPR-1-WEB-E2").querySelector("[data-part=estimate]")).toBeNull();
  expect(card("SPR-1-WEB-E3").querySelector("[data-part=estimate]")).toBeNull();
});

test("сложность: плашка на карточке только у задач с полем; авто помечено", async () => {
  api({ "GET /api/projects/1/tasks": CX_TASKS });
  renderAt("/p/1");
  await screen.findByText("Задача-1");
  expect(card("SPR-1-WEB-CE").querySelector("[data-complexity='easy']")).not.toBeNull();
  const hard = card("SPR-1-WEB-CH").querySelector("[data-complexity='hard']")!;
  expect(hard.textContent).toContain("авто");
  expect(card("SPR-1-WEB-C0").querySelector("[data-complexity]")).toBeNull();
});

test("сложность: фильтр в адресе; «обычная» включает задачу без поля; сброс убирает", async () => {
  api({ "GET /api/projects/1/tasks": CX_TASKS });
  const { router } = renderAt("/p/1");
  await screen.findByText("Задача-1");
  const user = userEvent.setup();
  await pickOption(user, screen.getByLabelText("Сложность"), "hard");
  expect(ids(col("Новые"))).toEqual(["SPR-1-WEB-CH"]);
  expect(router.state.location.search).toBe("?complexity=hard");
  await pickOption(user, screen.getByLabelText("Сложность"), "normal");
  expect(ids(col("Новые"))).toEqual(["SPR-1-WEB-C0", "SPR-1-WEB-CN"]);
  await user.click(screen.getByRole("button", { name: "Сбросить" }));
  expect(router.state.location.search).toBe("");
  expect(ids(col("Новые"))).toHaveLength(4);
});

test("ширина: все шесть колонок тянутся одинаково, свёрнутых узких полос нет", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const row = document.querySelector<HTMLElement>("[data-board-row]")!;
  const sections = [...row.querySelectorAll<HTMLElement>(":scope > section")];
  expect(sections).toHaveLength(6);
  for (const s of sections) {
    expect(s.dataset.collapsed).toBeUndefined();
    expect(s.className).toMatch(/\bflex-1\b/);
    // шесть колонок помещаются на обычном экране без прокрутки вбок
    expect(s.className).toMatch(/\bmin-w-52\b/);
    expect(s.className).not.toMatch(/(^|\s)w-/);
  }
});

test("пустые колонки не сворачиваются: на месте, «пусто», без кнопки свернуть", async () => {
  api({ "GET /api/projects/1/tasks": TASKS.filter((t) => t.status !== "review" && t.status !== "hold") });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  for (const name of ["Черновики", "На проверке", "На паузе"]) {
    expect(col(name).dataset.collapsed).toBeUndefined();
    expect(within(col(name)).getByText("пусто")).toBeTruthy();
    expect(within(col(name)).queryByRole("button", { name: /Свернуть|развернуть/ })).toBeNull();
  }
});

test("колонки с задачей не свёрнуты", async () => {
  api({ "GET /api/projects/1/tasks": [...TASKS, DRAFT] });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(col("Черновики").dataset.collapsed).toBeUndefined();
  expect(col("На проверке").dataset.collapsed).toBeUndefined();
});

test("узкий экран: переключатель колонок с числами, выбор «На паузе» показывает её колонку", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const tabs = within(screen.getByRole("tablist", { name: "Колонки доски" }));
  expect(tabs.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Черновики0", "Новые3", "В работе1", "На проверке1", "На паузе1", "Готово2"]);
  expect(tabs.getByRole("tab", { name: "Новые3" }).getAttribute("aria-selected")).toBe("true");
  expect(col("Новые").dataset.active).toBe("true");
  expect(col("На паузе").dataset.active).toBe("false");
  expect(col("На паузе").className).toContain("max-sm:hidden");
  await userEvent.setup().click(tabs.getByRole("tab", { name: "На паузе1" }));
  expect(col("На паузе").dataset.active).toBe("true");
  expect(col("Новые").dataset.active).toBe("false");
  expect(ids(col("На паузе"))).toEqual(["SPR-1-WEB-H"]);
});

test("колонки: прокрутка с привязкой, заголовок обрезает название, но не число и сумму", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const row = document.querySelector<HTMLElement>("[data-board-row]")!;
  expect(row.className).toContain("snap-x");
  expect(col("Готово").className).toContain("snap-start");
  const head = within(col("Готово")).getByRole("heading", { level: 3 });
  expect(head.querySelector("[data-col-name]")!.className).toContain("truncate");
  expect(within(head).getByText("2").className).toContain("shrink-0");
  expect(within(head).getByText("$1.25").className).toContain("shrink-0");
});

test("«Готово»: у карточки видны плашки области и приоритета; подсказка «C» контрастная", async () => {
  api();
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const d2 = card("SPR-1-WEB-D2");
  expect(within(d2).getByText("WEB")).toBeTruthy();
  expect(within(d2).getByText("P2")).toBeTruthy();
  expect(screen.getByText("C").className).toContain("text-primary");
  expect(screen.getByText("C").className).toContain("bg-primary-foreground ");
  expect(screen.getByText("C").className).not.toContain("bg-primary-foreground/20");
});

// ---------- последний шаг агента ----------

const pad = (n: number) => String(n).padStart(2, "0");
/** Время шага в формате сервиса, `minAgo` минут назад. */
function stepAt(minAgo = 0): string {
  const d = new Date(Date.now() - minAgo * 60_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const LONG_STEP = "читает app/web/src/pages/board/очень/длинный/путь/к/файлу/board-kit.tsx";
const withStep = (step: unknown) => TASKS.map((t) => (t.id === "SPR-1-WEB-W" ? { ...t, last_step: step } : t));
const stepLine = (id: string) => card(id).querySelector<HTMLElement>("[data-run-step]");
const FINISHED = { id: 7, project_id: 1, task_id: "SPR-1-WEB-W", agent: "dev-1", role: "worker", engine: "claude", started: "2026-11-20 10:00:00", status: "ok", exit_code: 0, seconds: 5 };

test("последний шаг: карточка показывает шаг из API, обновляется по сокету, пропадает по run.finished", async () => {
  const { calls } = api({ "GET /api/projects/1/tasks": withStep({ kind: "read", text: LONG_STEP, at: stepAt() }) });
  const { client } = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const line = stepLine("SPR-1-WEB-W")!;
  expect(line.dataset.runStep).toBe("read");
  expect(line.textContent).toBe(LONG_STEP);
  expect(line.getAttribute("title")).toBe(LONG_STEP);
  expect(line.querySelector("svg")).toBeTruthy();
  expect(line.dataset.stale).toBeUndefined();
  // под заголовком, над строкой ID
  expect(line.previousElementSibling!.textContent).toContain("В работе");
  expect(line.nextElementSibling!.textContent).toContain("SPR-1-WEB-W");
  expect(stepLine("SPR-1-WEB-N1")).toBeNull();
  expect(stepLine("SPR-1-WEB-R")).toBeNull();

  const n = calls.filter((c) => c.url === "/api/projects/1/tasks").length;
  const stop = connectEvents(client, { WebSocketImpl: FakeSocket });
  const emit = (e: unknown) => act(() => FakeSocket.last().emit(e));
  const ev = { type: "run.step", run_id: 7, project_id: 1, task_id: "SPR-1-WEB-W" };
  try {
    act(() => FakeSocket.last().open());
    emit({ ...ev, step: { kind: "edit", text: "меняет app/web/src/api.ts", at: stepAt() } });
    await waitFor(() => expect(stepLine("SPR-1-WEB-W")!.textContent).toBe("меняет app/web/src/api.ts"));
    expect(stepLine("SPR-1-WEB-W")!.dataset.runStep).toBe("edit");
    // событие задачи (расход вырос) шаг не стирает
    emit({ type: "task.changed", project_id: 1, task: { ...TASKS[3], tokens: 36000 } });
    await waitFor(() => expect(within(card("SPR-1-WEB-W")).getByText(/36 тыс\. ток\./)).toBeTruthy());
    expect(stepLine("SPR-1-WEB-W")!.textContent).toBe("меняет app/web/src/api.ts");
    // ask — акцентом
    emit({ ...ev, step: { kind: "ask", text: "ждёт ответа владельца", at: stepAt() } });
    await waitFor(() => expect(stepLine("SPR-1-WEB-W")!.dataset.runStep).toBe("ask"));
    expect(stepLine("SPR-1-WEB-W")!.className).toContain("text-primary");
    expect(stepLine("SPR-1-WEB-W")!.className).not.toContain("text-muted-foreground");
    emit({ type: "run.finished", run: FINISHED, usage: null });
    await waitFor(() => expect(stepLine("SPR-1-WEB-W")).toBeNull());
    expect(card("SPR-1-WEB-W")).toBeTruthy();
    expect(calls.filter((c) => c.url === "/api/projects/1/tasks").length).toBe(n);
  } finally {
    stop();
  }
});

test("последний шаг старше 10 минут — приглушён, «нет вывода N мин»; свежий и ask — без пометки", async () => {
  api({ "GET /api/projects/1/tasks": withStep({ kind: "run", text: "запускает npm test", at: stepAt(12) }) });
  const first = renderAt("/p/1");
  await screen.findByText("Новая 1");
  const line = stepLine("SPR-1-WEB-W")!;
  expect(line.dataset.stale).toBe("true");
  expect(line.textContent).toMatch(/^запускает npm test· нет вывода 1[23] мин$/);
  expect(line.getAttribute("title")).toMatch(/^запускает npm test · нет вывода 1[23] мин$/);
  expect(line.className).toContain("opacity-60");
  first.unmount();

  api({ "GET /api/projects/1/tasks": withStep({ kind: "run", text: "запускает npm test", at: stepAt(8) }) });
  const second = renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(stepLine("SPR-1-WEB-W")!.dataset.stale).toBeUndefined();
  expect(stepLine("SPR-1-WEB-W")!.textContent).toBe("запускает npm test");
  second.unmount();

  // ждёт владельца — это не зависание
  api({ "GET /api/projects/1/tasks": withStep({ kind: "ask", text: "ждёт ответа владельца", at: stepAt(45) }) });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(stepLine("SPR-1-WEB-W")!.dataset.stale).toBeUndefined();
  expect(stepLine("SPR-1-WEB-W")!.textContent).toBe("ждёт ответа владельца");
});

test("последний шаг: длинный текст целиком, переносится, ширину карточки не меняет", async () => {
  api({ "GET /api/projects/1/tasks": withStep({ kind: "read", text: LONG_STEP, at: stepAt(20) }) });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  const line = stepLine("SPR-1-WEB-W")!;
  for (const cls of ["min-w-0", "max-w-full", "overflow-hidden"]) expect(line.className).toContain(cls);
  const text = within(line).getByText(LONG_STEP);
  expect(text.className).not.toContain("truncate");
  expect(text.className).toContain("[overflow-wrap:anywhere]");
  expect(text.className).toContain("min-w-0");
  // значок и пометка не сжимаются, сжимается только текст
  expect(line.querySelector("svg")!.getAttribute("class")).toContain("shrink-0");
  expect(within(line).getByText(/нет вывода/).className).toContain("shrink-0");
  expect(card("SPR-1-WEB-W").className).toContain("min-w-0");
});

// ---------- PR ----------

test("над «В работе» нет служебной строки загрузки машины (память, проверки, движки)", async () => {
  api({
    "GET /api/projects/1/waiting": waitingBody([], {
      runners: { live: 4, idle: 0, max: 10 },
      engines: [{ engine: "claude", busy: 6, limit: 6 }, { engine: "codex", busy: 1 }],
    }),
  });
  renderAt("/p/1");
  await screen.findByText("Новая 1");
  expect(document.querySelector("[data-part=work-load]")).toBeNull();
  expect(col("В работе").textContent).not.toMatch(/память|проверок|codex/);
});

test("карточка новой задачи: причина ожидания словами сервиса вместо «ждёт: N», мешающая задача — ссылкой", async () => {
  api({
    "GET /api/projects/1/tasks": [
      task({ id: "SPR-1-WEB-A", title: "Зависимость", status: "new", depends_on: ["SPR-1-WEB-W"] }),
      task({ id: "SPR-1-WEB-B", title: "Файлы", status: "new" }),
      task({ id: "SPR-1-WEB-C", title: "Исполнитель", status: "new" }),
      task({ id: "SPR-1-WEB-E", title: "Движок", status: "new" }),
      task({ id: "SPR-1-WEB-F", title: "Свободна", status: "new", depends_on: ["SPR-1-WEB-W"] }),
      task({ id: "SPR-1-WEB-W", title: "В работе", status: "work", owner: "dev-1" }),
    ],
    "GET /api/projects/1/waiting": waitingBody([
      { task_id: "SPR-1-WEB-A", kind: "dep", text: "ждёт SPR-1-WEB-W", blocker_id: "SPR-1-WEB-W" },
      { task_id: "SPR-1-WEB-B", kind: "scope", text: "файлы заняты задачей SPR-1-WEB-W", blocker_id: "SPR-1-WEB-W" },
      { task_id: "SPR-1-WEB-C", kind: "no_runner", text: "нет свободного исполнителя" },
      { task_id: "SPR-1-WEB-E", kind: "engine", text: "движок claude занят (6 из 6)", engine: "claude" },
    ]),
  });
  renderAt("/p/1");
  await screen.findByText("Зависимость");
  const why = (id: string) => card(id).querySelector<HTMLElement>("[data-part=wait-why]");
  await waitFor(() => expect(why("SPR-1-WEB-A")).not.toBeNull());
  const cases: [string, string, string][] = [
    ["SPR-1-WEB-A", "dep", "ждёт SPR-1-WEB-W"],
    ["SPR-1-WEB-B", "scope", "файлы заняты задачей SPR-1-WEB-W"],
    ["SPR-1-WEB-C", "no_runner", "нет свободного исполнителя"],
    ["SPR-1-WEB-E", "engine", "движок claude занят (6 из 6)"],
  ];
  for (const [id, kind, text] of cases) {
    const line = why(id)!;
    expect(line.dataset.kind).toBe(kind);
    expect(line.textContent).toBe(text);
  }
  // мешающая задача — ссылка на неё, поверх ссылки карточки
  for (const id of ["SPR-1-WEB-A", "SPR-1-WEB-B"]) {
    const a = within(card(id)).getByRole("link", { name: "SPR-1-WEB-W" });
    expect(a.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-W");
    expect(a.className).toContain("z-10");
  }
  expect(card("SPR-1-WEB-C").querySelector("[data-part=wait-blocker]")).toBeNull();
  // причина заменяет счётчик; задачи без причины в ответе — прежний счётчик зависимостей
  expect(within(card("SPR-1-WEB-A")).queryByText("ждёт: 1")).toBeNull();
  expect(why("SPR-1-WEB-F")).toBeNull();
  expect(within(card("SPR-1-WEB-F")).getByText("ждёт: 1")).toBeTruthy();
});

test("значок PR на карточке: номер-ссылка на GitHub, цвет по состоянию", async () => {
  const pr = (n: number) => ({ pr_number: n, pr_url: `https://github.com/o/r/pull/${n}` });
  api({
    "GET /api/projects/1/tasks": [
      task({ id: "SPR-1-WEB-PR1", title: "Идут проверки", status: "done", ...pr(1), pr_ready: false }),
      task({ id: "SPR-1-WEB-PR2", title: "Упали", status: "new", ...pr(2), pr_ready: false, pr_return_owner: "dev-1", returns: 1 }),
      task({ id: "SPR-1-WEB-PR3", title: "Одобрен", status: "done", ...pr(3), pr_ready: true }),
      task({ id: "SPR-1-WEB-PR4", title: "Влит", status: "done", ...pr(4), pr_ready: true, merged: "abc1234" }),
      task({ id: "SPR-1-WEB-NOPR", title: "Без PR", status: "done" }),
    ],
  });
  renderAt("/p/1");
  await screen.findByText("Идут проверки");
  const cases: [string, string, RegExp, string][] = [
    ["SPR-1-WEB-PR1", "running", /^PR #1: проверки идут/, "text-warning"],
    ["SPR-1-WEB-PR2", "failed", /^PR #2: проверки упали/, "text-destructive"],
    ["SPR-1-WEB-PR3", "ready", /^PR #3: одобрен/, "text-success"],
    ["SPR-1-WEB-PR4", "merged", /^PR #4: влит/, "text-muted-foreground"],
  ];
  for (const [id, state, name, color] of cases) {
    const n = id.slice(-1);
    const a = within(card(id)).getByRole("link", { name });
    expect(a.getAttribute("href")).toBe(`https://github.com/o/r/pull/${n}`);
    expect(a.getAttribute("target")).toBe("_blank");
    const b = a.querySelector<HTMLElement>("[data-pr]")!;
    expect(b.dataset.pr).toBe(state);
    expect(b.className).toContain(color);
    expect(b.textContent).toBe(`PR #${n}`);
  }
  expect(card("SPR-1-WEB-NOPR").querySelector("[data-pr]")).toBeNull();
});
