import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, configure, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RoadmapItem, RoadmapMilestoneNode, RoadmapStats, RoadmapTree, RoadmapVersionNode, TaskDetail } from "@sheberhana/shared";
import { json, mockApi, sent, renderAt } from "../../test/helpers.tsx";
import { dashboard, project, task } from "../../test/fixtures.ts";
import { optionLabels, pickOption } from "../../test/select.ts";

configure({ asyncUtilTimeout: 5000 });

// В приложении /p/:pid/overview ведёт на доску (SPR-85); страница сохранена, здесь подключаем её обратно.
vi.mock("../project-overview/route.tsx", async () => {
  const { ProjectOverviewPage } = await import("../project-overview/ProjectOverviewPage.tsx");
  const { createElement } = await import("react");
  return { route: { path: "p/:pid/overview", element: createElement(ProjectOverviewPage) }, routes: undefined };
});

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };
const URL_ = "/p/1/overview?tab=roadmap";
const R = "/api/projects/1/roadmap";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function item(over: Partial<RoadmapItem> = {}): RoadmapItem {
  return {
    id: 1,
    project_id: 1,
    parent_id: null,
    kind: "version",
    key: "0.6",
    title: "Карта",
    goal: "",
    due: null,
    status: "planned",
    done_when: [],
    position: 0,
    tag: null,
    released_at: null,
    changelog: "",
    created: "2026-11-30 10:00:00",
    updated: "2026-11-30 10:00:00",
    ...over,
  };
}

const stats = (over: Partial<RoadmapStats> = {}): RoadmapStats => ({
  total: 0,
  done: 0,
  merged: 0,
  in_work: 0,
  cost: 0,
  first_merged: null,
  last_merged: null,
  ...over,
});

const milestone = (over: Partial<RoadmapMilestoneNode> = {}): RoadmapMilestoneNode => ({
  ...item({ id: 10, kind: "milestone", parent_id: 1, key: "", title: "Сервис карты" }),
  stats: stats(),
  tasks: [],
  ...over,
});

const version = (over: Partial<RoadmapVersionNode> = {}): RoadmapVersionNode => ({
  ...item(),
  stats: stats(),
  tasks: [],
  milestones: [],
  ...over,
});

const TASKS = [
  task({ id: "SPR-1-SERVER-ADD_API", title: "API карты", area: "SERVER", status: "done", merged: "2026-11-30 12:00" }),
  task({ id: "SPR-1-WEB-ADD_TAB", title: "Вкладка карты", status: "work" }),
  task({ id: "SPR-1-WEB-ADD_FREE", title: "Свободная задача", status: "new" }),
  task({ id: "SPR-1-DOCS-ADD_OLD", title: "Уже влитая", area: "DOCS", status: "done", merged: "2026-11-29 12:00" }),
  task({ id: "SPR-1-WEB-ADD_LOOSE", title: "Вне вех", status: "new" }),
];

/** Карта как у sheberhana: выпущенная 0.5, текущая 0.6 с двумя вехами и задачей вне вех. */
function tree(): RoadmapTree {
  return {
    unplanned: 2,
    versions: [
      version({
        id: 1,
        key: "0.6",
        title: "Карта",
        goal: "Видно, куда идём",
        due: "2026-12-20",
        status: "active",
        done_when: [
          { text: "карта на сайте", done: true },
          { text: "релиз тегом", done: false },
        ],
        stats: stats({ total: 12, done: 7, merged: 5, in_work: 2, cost: 12.345 }),
        tasks: ["SPR-1-WEB-ADD_LOOSE"],
        milestones: [
          milestone({ id: 10, title: "Сервис карты", stats: stats({ total: 3, done: 2, merged: 1, cost: 4.5 }), tasks: ["SPR-1-SERVER-ADD_API"] }),
          milestone({ id: 11, title: "Сайт карты", position: 1, status: "active", due: "2026-12-10", tasks: ["SPR-1-WEB-ADD_TAB"] }),
        ],
      }),
      version({
        id: 2,
        key: "0.5",
        title: "Основа",
        position: 1,
        status: "released",
        tag: "v0.5",
        released_at: "2026-11-20 09:00:00",
        changelog: "## v0.5 «Основа» — 2026-11-20\n\n### Сервис\n\n- Первая задача (SPR-1-SERVER-ADD_FIRST)\n",
        stats: stats({ total: 1, done: 1, merged: 1, cost: 1 }),
      }),
    ],
  };
}

function api(over: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "sheberhana" })],
    "GET /api/projects/1": project({ id: 1, name: "sheberhana" }),
    "GET /api/dashboard": dashboard(),
    "GET /api/projects/1/tasks": TASKS,
    [`GET ${R}`]: tree(),
    ...over,
  });
}

const versionBox = (key: string) => document.querySelector(`[data-version="${key}"]`) as HTMLElement;
const milestoneBox = (id: number) => document.querySelector(`[data-milestone="${id}"]`) as HTMLElement;

test("вкладка открывается по ?tab=roadmap: версии и вехи с прогрессом и расходом, задачи ссылками, «Готово, когда» отмечается", async () => {
  const { calls } = api({
    [`PATCH ${R}/1`]: item({ id: 1 }),
  });
  const user = userEvent.setup();
  const { router } = renderAt(URL_);

  expect(await screen.findByRole("heading", { name: "v0.6 «Карта»" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Дорожная карта" }).getAttribute("aria-selected")).toBe("true");
  expect(router.state.location.search).toBe("?tab=roadmap");

  const v = versionBox("0.6");
  expect(v.querySelector("[data-roadmap-status]")?.textContent).toBe("В работе");
  expect(within(v).getByText("срок 2026-12-20")).toBeTruthy();
  expect(within(v).getByText("Видно, куда идём")).toBeTruthy();
  const bar = within(v).getByRole("progressbar", { name: "Прогресс v0.6 «Карта»" });
  expect(bar.getAttribute("aria-valuenow")).toBe("7");
  expect(bar.getAttribute("aria-valuemax")).toBe("12");
  expect(bar.parentElement!.textContent).toContain("сделано 7 из 12 · влито 5 · в работе 2");
  expect(bar.parentElement!.textContent).toContain("расход $12.35");

  // вехи — те же цифры и свои задачи
  const m = milestoneBox(10);
  expect(within(m).getByRole("heading", { name: "Сервис карты" })).toBeTruthy();
  expect(m.querySelector("[data-part=progress]")?.textContent).toContain("сделано 2 из 3 · влито 1");
  expect(m.querySelector("[data-part=cost]")?.textContent).toBe("расход $4.50");
  const link = await within(m).findByRole("link", { name: "API карты" });
  expect(link.getAttribute("href")).toBe("/p/1/tasks/SPR-1-SERVER-ADD_API");
  const row = m.querySelector('[data-task="SPR-1-SERVER-ADD_API"]') as HTMLElement;
  expect(row.textContent).toContain("SPR-1-SERVER-ADD_API");
  expect(row.querySelector("[data-status]")?.getAttribute("data-status")).toBe("done");
  expect(row.textContent).toContain("влита");
  expect(milestoneBox(11).querySelector("[data-part=progress-text]")?.textContent).toBe("задач нет");
  expect(within(milestoneBox(11)).getByText("срок 2026-12-10")).toBeTruthy();

  // задачи версии вне вех — отдельной группой
  const own = within(v).getByRole("region", { name: "Задачи v0.6 «Карта» вне вех" });
  expect(within(own).getByText("Задачи вне вех")).toBeTruthy();
  expect(await within(own).findByRole("link", { name: "Вне вех" })).toBeTruthy();

  // выпущенная версия: дата, тег, список изменений; выпускать и менять состав нельзя
  const old = versionBox("0.5");
  expect(old.querySelector("[data-part=release]")?.textContent).toContain("Выпущена 2026-11-20 09:00:00 · тег v0.5");
  expect(old.querySelector("[data-part=changelog] pre")?.textContent).toContain("- Первая задача (SPR-1-SERVER-ADD_FIRST)");
  expect(within(old).queryByRole("button", { name: /Выпустить/ })).toBeNull();
  expect(within(old).queryByRole("button", { name: /Добавить задачи/ })).toBeNull();
  expect(screen.getByText("Вне карты задач: 2")).toBeTruthy();

  // «Готово, когда» — галочками; отметка уходит на сервис целым списком
  const done = within(v).getByRole("checkbox", { name: "карта на сайте" });
  expect(done.getAttribute("aria-checked")).toBe("true");
  await user.click(within(v).getByRole("checkbox", { name: "релиз тегом" }));
  await waitFor(() => expect(sent(calls, "PATCH", `${R}/1`)).toHaveLength(1));
  expect(sent(calls, "PATCH", `${R}/1`)[0]!.body).toEqual({
    done_when: [
      { text: "карта на сайте", done: true },
      { text: "релиз тегом", done: true },
    ],
  });
});

test("вкладка выбирается на странице «Проект»; ошибка загрузки — сообщение с повтором", async () => {
  let fail = true;
  api({
    "GET /api/projects/1/summary": () => json({ error: "internal", message: "нет сводки" }, 500),
    "GET /api/projects/1/passport": () => json({ error: "internal", message: "нет паспорта" }, 500),
    [`GET ${R}`]: () => (fail ? json({ error: "internal", message: "карта сломалась" }, 500) : json(tree())),
  });
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/overview");
  await user.click(await screen.findByRole("tab", { name: "Дорожная карта" }));
  expect(router.state.location.search).toBe("?tab=roadmap");
  expect(await screen.findByText("Дорожная карта не загрузилась")).toBeTruthy();
  expect(screen.getByText("карта сломалась")).toBeTruthy();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  expect(await screen.findByRole("heading", { name: "v0.6 «Карта»" })).toBeTruthy();
});

test("добавить задачу в веху выбором из невлитых задач вне карты и убрать её", async () => {
  const state = tree();
  const { calls } = api({
    [`GET ${R}`]: () => json(state),
    [`PUT ${R}/11/tasks`]: async (req: Request) => {
      const body = (await req.json()) as { tasks: string[] };
      state.versions[0]!.milestones[1]!.tasks = body.tasks;
      return json({ item_id: 11, tasks: body.tasks });
    },
  });
  const user = userEvent.setup();
  renderAt(URL_);
  await screen.findByRole("heading", { name: "v0.6 «Карта»" });

  await user.click(screen.getByRole("button", { name: "Добавить задачи в веху «Сайт карты»" }));
  const dialog = await screen.findByRole("dialog", { name: "Добавить задачи" });
  // только невлитые и не лежащие на карте: влитая и уже привязанные не предлагаются
  const options = () => within(dialog).getAllByRole("checkbox").map((c) => c.getAttribute("aria-label"));
  await waitFor(() => expect(options()).toEqual(["SPR-1-WEB-ADD_FREE Свободная задача"]));
  expect(within(dialog).getByRole("button", { name: "Добавить" })).toHaveProperty("disabled", true);
  await user.click(within(dialog).getByRole("checkbox", { name: "SPR-1-WEB-ADD_FREE Свободная задача" }));
  await user.click(within(dialog).getByRole("button", { name: "Добавить (1)" }));

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // набор уходит целиком: прежняя задача вехи и новая
  expect(sent(calls, "PUT", `${R}/11/tasks`)[0]!.body).toEqual({ tasks: ["SPR-1-WEB-ADD_TAB", "SPR-1-WEB-ADD_FREE"] });
  expect(await within(milestoneBox(11)).findByRole("link", { name: "Свободная задача" })).toBeTruthy();

  await user.click(within(milestoneBox(11)).getByRole("button", { name: "Убрать SPR-1-WEB-ADD_FREE" }));
  await waitFor(() => expect(within(milestoneBox(11)).queryByRole("link", { name: "Свободная задача" })).toBeNull());
  expect(sent(calls, "PUT", `${R}/11/tasks`)[1]!.body).toEqual({ tasks: ["SPR-1-WEB-ADD_TAB"] });
  expect(within(milestoneBox(11)).getByRole("link", { name: "Вкладка карты" })).toBeTruthy();
});

test("релиз: окно с тегом и списком изменений, предупреждение о невлитых, после релиза — дата, тег и список изменений", async () => {
  const state = tree();
  const changelog = "## v0.6 «Карта» — 2026-12-01\n\nВидно, куда идём\n\n### Сервис\n\n- API карты (SPR-1-SERVER-ADD_API)\n";
  const { calls } = api({
    [`GET ${R}`]: () => json(state),
    [`POST ${R}/1/release`]: async (req: Request) => {
      const body = (await req.json()) as { force?: boolean };
      if (!body.force) return json({ error: "conflict", message: "В версии 0.6 есть невлитые задачи" }, 409);
      const released = { status: "released" as const, tag: "v0.6", released_at: "2026-12-01 02:00:00", changelog };
      Object.assign(state.versions[0]!, released);
      return json({ item: item({ id: 1, ...released }), tag: "v0.6", forced: ["SPR-1-WEB-ADD_TAB", "SPR-1-WEB-ADD_LOOSE"] });
    },
  });
  const writeText = vi.fn(async (_text: string) => {});
  const user = userEvent.setup();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  renderAt(URL_);
  await screen.findByRole("heading", { name: "v0.6 «Карта»" });
  await within(milestoneBox(10)).findByRole("link", { name: "API карты" });

  await user.click(screen.getByRole("button", { name: "Выпустить v0.6 «Карта»" }));
  const dialog = await screen.findByRole("dialog", { name: "Выпустить версию 0.6" });
  expect(dialog.textContent).toContain("будет поставлен тег v0.6");
  // в список изменений идут влитые задачи версии и её вех
  const log = within(dialog).getByRole("region", { name: "Список изменений" });
  expect(within(log).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["API карты (SPR-1-SERVER-ADD_API)"]);
  // невлитые — предупреждение; без явной отметки выпустить нельзя
  const warn = within(dialog).getByRole("alert");
  expect(warn.textContent).toContain("Не влито задач: 2");
  expect(warn.textContent).toContain("Вкладка карты (SPR-1-WEB-ADD_TAB)");
  expect(warn.textContent).toContain("Вне вех (SPR-1-WEB-ADD_LOOSE)");
  const go = within(dialog).getByRole("button", { name: "Выпустить" });
  expect(go).toHaveProperty("disabled", true);
  await user.click(within(dialog).getByRole("checkbox", { name: "Выпустить без невлитых задач" }));
  await user.click(go);

  const result = await screen.findByRole("dialog", { name: "Версия 0.6 выпущена" });
  expect(sent(calls, "POST", `${R}/1/release`)[0]!.body).toEqual({ force: true });
  expect(result.textContent).toContain("Тег v0.6 поставлен 2026-12-01 02:00:00");
  expect(result.textContent).toContain("Выпущена без невлитых задач: SPR-1-WEB-ADD_TAB, SPR-1-WEB-ADD_LOOSE");
  expect(result.querySelector("[data-part=changelog] pre")?.textContent).toContain("- API карты (SPR-1-SERVER-ADD_API)");
  await user.click(within(result).getByRole("button", { name: "Скопировать список изменений" }));
  expect(writeText).toHaveBeenCalledWith(changelog);
  await user.click(within(result).getByRole("button", { name: "Закрыть" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // на карте версия выпущена: дата, тег, список изменений; состав больше не меняется
  const v = versionBox("0.6");
  await waitFor(() => expect(v.querySelector("[data-part=release]")?.textContent).toContain("Выпущена 2026-12-01 02:00:00 · тег v0.6"));
  expect(v.querySelector("[data-roadmap-status]")?.textContent).toBe("Выпущена");
  expect(within(v).queryByRole("button", { name: /Выпустить/ })).toBeNull();
  expect(within(v).queryByRole("button", { name: /Убрать/ })).toBeNull();
});

test("релиз без невлитых задач: предупреждения нет, отказ сервиса виден в окне", async () => {
  const state = tree();
  state.versions[0]!.tasks = [];
  state.versions[0]!.milestones[1]!.tasks = [];
  const { calls } = api({
    [`GET ${R}`]: state,
    [`POST ${R}/1/release`]: () => json({ error: "conflict", message: "Тег v0.6 уже есть в репозитории проекта" }, 409),
  });
  const user = userEvent.setup();
  renderAt(URL_);
  await within(await screen.findByRole("region", { name: "Сервис карты" })).findByRole("link", { name: "API карты" });
  await user.click(screen.getByRole("button", { name: "Выпустить v0.6 «Карта»" }));
  const dialog = await screen.findByRole("dialog", { name: "Выпустить версию 0.6" });
  expect(within(dialog).queryByRole("checkbox")).toBeNull();
  expect(dialog.textContent).not.toContain("Не влито");
  await user.click(within(dialog).getByRole("button", { name: "Выпустить" }));
  expect(await within(dialog).findByText("Тег v0.6 уже есть в репозитории проекта")).toBeTruthy();
  expect(sent(calls, "POST", `${R}/1/release`)[0]!.body).toEqual({});
});

test("пустое состояние и импорт из markdown: текст уходит на сервис, итог — сколько версий создано и обновлено", async () => {
  let state: RoadmapTree = { versions: [], unplanned: 3 };
  const { calls } = api({
    [`GET ${R}`]: () => json(state),
    [`POST ${R}/import`]: () => {
      state = tree();
      return json({ created: ["0.6", "0.7"], updated: ["0.5"] });
    },
  });
  const user = userEvent.setup();
  renderAt(URL_);
  expect(await screen.findByText("Дорожной карты нет — создайте версию или импортируйте ROADMAP.md")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Новая версия" })).toBeTruthy();

  await user.click(screen.getByRole("button", { name: "Импорт из markdown" }));
  const dialog = await screen.findByRole("dialog", { name: "Импорт из markdown" });
  // пустой текст не уходит
  await user.click(within(dialog).getByRole("button", { name: "Импортировать" }));
  expect(await within(dialog).findByText("Вставьте текст")).toBeTruthy();
  expect(sent(calls, "POST", `${R}/import`)).toHaveLength(0);

  const md = "### v0.6 «Карта» — видно, куда идём\n- Готово, когда: карта на сайте; релиз тегом";
  await user.click(within(dialog).getByRole("textbox", { name: /Текст ROADMAP.md/ }));
  await user.paste(md);
  await user.click(within(dialog).getByRole("button", { name: "Импортировать" }));
  const result = await within(dialog).findByRole("status");
  expect(sent(calls, "POST", `${R}/import`)[0]!.body).toEqual({ markdown: md });
  expect(result.textContent).toContain("Создано версий: 2 (v0.6, v0.7)");
  expect(result.textContent).toContain("Обновлено версий: 1 (v0.5)");
  await user.click(within(dialog).getByRole("button", { name: "Закрыть" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await screen.findByRole("heading", { name: "v0.6 «Карта»" })).toBeTruthy();
  expect(screen.queryByText(/Дорожной карты нет/)).toBeNull();
});

test("создать версию и веху, править веху, менять порядок, удалить", async () => {
  const state = tree();
  const { calls } = api({
    [`GET ${R}`]: () => json(state),
    [`POST ${R}`]: async (req: Request) => {
      const body = (await req.json()) as Partial<RoadmapItem>;
      return json(item({ id: 30, ...body }), 201);
    },
    [`PATCH ${R}/11`]: item({ id: 11, kind: "milestone", parent_id: 1, key: "", title: "Сайт" }),
    [`PUT ${R}/order`]: async (req: Request) => {
      const body = (await req.json()) as { parent_id: number | null; ids: number[] };
      const list = body.parent_id === null ? state.versions : state.versions[0]!.milestones;
      list.sort((a, b) => body.ids.indexOf(a.id) - body.ids.indexOf(b.id));
      return json(state);
    },
    [`DELETE ${R}/11`]: () => new Response(null, { status: 204 }),
  });
  const user = userEvent.setup();
  renderAt(URL_);
  await screen.findByRole("heading", { name: "v0.6 «Карта»" });

  // новая версия: ключ обязателен и проверяется до отправки
  await user.click(screen.getByRole("button", { name: "Новая версия" }));
  let dialog = await screen.findByRole("dialog", { name: "Новая версия" });
  await user.click(within(dialog).getByRole("button", { name: "Создать" }));
  expect(await within(dialog).findByText("Нужен ключ версии, например 0.6")).toBeTruthy();
  expect(within(dialog).getByText("Заполните поле")).toBeTruthy();
  expect(sent(calls, "POST", R)).toHaveLength(0);
  await user.type(within(dialog).getByRole("textbox", { name: /Ключ/ }), "0.7");
  await user.type(within(dialog).getByRole("textbox", { name: /Тема/ }), "Релизы");
  await user.type(within(dialog).getByRole("textbox", { name: "Готово, когда" }), "тег стоит{Enter}список изменений готов");
  await user.click(within(dialog).getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(sent(calls, "POST", R)[0]!.body).toEqual({
    kind: "version",
    key: "0.7",
    title: "Релизы",
    goal: "",
    due: null,
    status: "planned",
    done_when: [
      { text: "тег стоит", done: false },
      { text: "список изменений готов", done: false },
    ],
  });

  // новая веха — внутри версии
  await user.click(screen.getByRole("button", { name: "Новая веха в v0.6 «Карта»" }));
  dialog = await screen.findByRole("dialog", { name: "Новая веха в v0.6" });
  expect(within(dialog).queryByRole("textbox", { name: /Ключ/ })).toBeNull();
  await user.type(within(dialog).getByRole("textbox", { name: /Название/ }), "Документы");
  await user.click(within(dialog).getByRole("button", { name: "Создать" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(sent(calls, "POST", R)[1]!.body).toMatchObject({ kind: "milestone", parent_id: 1, title: "Документы" });

  // правка вехи
  await user.click(screen.getByRole("button", { name: "Изменить веху «Сайт карты»" }));
  dialog = await screen.findByRole("dialog", { name: "Веха «Сайт карты»" });
  const name = within(dialog).getByRole("textbox", { name: /Название/ });
  await user.clear(name);
  await user.type(name, "Сайт");
  await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(sent(calls, "PATCH", `${R}/11`)[0]!.body).toEqual({ title: "Сайт", goal: "", due: "2026-12-10", done_when: [], status: "active" });

  // порядок: веха выше, версия ниже — уходит полный порядок соседей
  await user.click(screen.getByRole("button", { name: "Выше: веха «Сайт карты»" }));
  await waitFor(() => expect(sent(calls, "PUT", `${R}/order`)).toHaveLength(1));
  expect(sent(calls, "PUT", `${R}/order`)[0]!.body).toEqual({ parent_id: 1, ids: [11, 10] });
  await waitFor(() =>
    expect([...versionBox("0.6").querySelectorAll("[data-milestone]")].map((m) => m.getAttribute("data-milestone"))).toEqual(["11", "10"]),
  );
  expect(screen.getByRole("button", { name: "Выше: v0.6 «Карта»" })).toHaveProperty("disabled", true);
  await user.click(screen.getByRole("button", { name: "Ниже: v0.6 «Карта»" }));
  await waitFor(() => expect(sent(calls, "PUT", `${R}/order`)).toHaveLength(2));
  expect(sent(calls, "PUT", `${R}/order`)[1]!.body).toEqual({ parent_id: null, ids: [2, 1] });
  await waitFor(() => expect([...document.querySelectorAll("[data-version]")].map((v) => v.getAttribute("data-version"))).toEqual(["0.5", "0.6"]));

  // удаление — из окна правки, с подтверждением; у выпущенной версии удаления и ключа нет
  await user.click(screen.getByRole("button", { name: "Изменить v0.5 «Основа»" }));
  dialog = await screen.findByRole("dialog", { name: "Версия v0.5" });
  expect(within(dialog).queryByRole("button", { name: "Удалить" })).toBeNull();
  expect(within(dialog).getByRole("textbox", { name: /Ключ/ })).toHaveProperty("disabled", true);
  await user.click(within(dialog).getByRole("button", { name: "Отмена" }));
  await user.click(screen.getByRole("button", { name: "Изменить веху «Сайт карты»" }));
  dialog = await screen.findByRole("dialog", { name: "Веха «Сайт карты»" });
  await user.click(within(dialog).getByRole("button", { name: "Удалить" }));
  const confirm = await screen.findByRole("alertdialog", { name: "Удалить веху «Сайт карты»?" });
  await user.click(within(confirm).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect(sent(calls, "DELETE", `${R}/11`)).toHaveLength(1));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
});

test("страница задачи: строка «Веха» показывает место на карте и переносит задачу в другую веху", async () => {
  const ID = "SPR-1-WEB-ADD_TAB";
  const state = tree();
  const place = () => {
    const v = state.versions[0]!;
    const m = v.milestones.find((x) => x.tasks.includes(ID));
    return { item: m ?? null, version: m ? v : null };
  };
  const detail: TaskDetail = { ...task({ id: ID, title: "Вкладка карты", status: "work" }), body: "## Цель\n\nВкладка.", events: [] };
  const put = (id: number) => async (req: Request) => {
    const body = (await req.json()) as { tasks: string[] };
    state.versions[0]!.milestones.find((m) => m.id === id)!.tasks = body.tasks;
    return json({ item_id: id, tasks: body.tasks });
  };
  const { calls } = api({
    [`GET /api/projects/1/tasks/${ID}`]: detail,
    [`GET /api/projects/1/tasks/${ID}/roadmap`]: () => json(place()),
    [`GET ${R}`]: () => json(state),
    [`PUT ${R}/10/tasks`]: put(10),
    [`PUT ${R}/11/tasks`]: put(11),
  });
  const user = userEvent.setup();
  renderAt(`/p/1/tasks/${ID}`);
  const fields = await screen.findByRole("region", { name: "Поля задачи" });
  const row = () => fields.querySelector("[data-part=task-milestone]") as HTMLElement;
  await waitFor(() => expect(row()?.textContent).toContain("v0.6 · Сайт карты"));
  expect(within(row()).getByRole("link", { name: "v0.6 · Сайт карты" }).getAttribute("href")).toBe("/p/1/overview?tab=roadmap");
  // карта не грузится, пока вехи не выбирают
  expect(sent(calls, "GET", R)).toHaveLength(0);

  await user.click(within(row()).getByRole("button", { name: "Изменить" }));
  const select = await within(fields).findByRole("combobox", { name: "Веха" });
  // выпущенная версия в выборе не участвует
  expect(await optionLabels(user, select)).toEqual(["не на карте", "v0.6 — вне вех", "Сервис карты", "Сайт карты"]);
  await pickOption(user, select, "Сервис карты");
  await waitFor(() => expect(row()?.textContent).toContain("v0.6 · Сервис карты"));
  // убрана из прежней вехи и добавлена к задачам новой
  expect(sent(calls, "PUT", `${R}/11/tasks`)[0]!.body).toEqual({ tasks: [] });
  expect(sent(calls, "PUT", `${R}/10/tasks`)[0]!.body).toEqual({ tasks: ["SPR-1-SERVER-ADD_API", ID] });
});
