import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { kbStarterBody } from "@sheberhana/shared";
import { json, mockApi, renderAt } from "../../../test/helpers.tsx";
import { agent, kbPage, kbTree, kbTreeItem, plan, project, task } from "../../../test/fixtures.ts";

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const TREE = kbTree({
  pages: [
    kbTreeItem({ id: 3, title: "Что строим", position: 0 }),
    kbTreeItem({ id: 4, parent_id: 3, kind: "requirements", title: "Требования", position: 0 }),
    kbTreeItem({ id: 6, parent_id: 4, kind: "free", title: "Детали", position: 0 }),
    kbTreeItem({ id: 5, kind: "decisions", title: "Решения", position: 1 }),
  ],
  open_questions: 2,
});

const PAGE3 = kbPage({ id: 3, body: "Смотри [[Требования]] и [[SPR-13-WEB-ADD_X]].\n\n**жирный**" });

function api(extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1": project({ id: 1, name: "alpha" }),
    "GET /api/projects/1/kb": TREE,
    "GET /api/projects/1/kb/pages/3": PAGE3,
    "GET /api/projects/1/kb/pages/4": kbPage({ id: 4, parent_id: 3, kind: "requirements", title: "Требования", body: "Список." }),
    "GET /api/projects/1/kb/pages/6": kbPage({ id: 6, parent_id: 4, kind: "free", title: "Детали", body: "Мелочи." }),
    ...extra,
  });
}

test("дерево с вложенностью, текущая страница выделена, тело — Markdown", async () => {
  api();
  renderAt("/p/1/kb/3");
  const tree = await screen.findByRole("navigation", { name: "Дерево страниц" });
  const current = within(tree).getByRole("link", { name: "Что строим" });
  expect(current.getAttribute("aria-current")).toBe("page");
  expect(within(tree).getByRole("link", { name: "Решения" }).getAttribute("aria-current")).toBeNull();
  // вложенность: «Детали» внутри «Требования» внутри «Что строим»
  const li3 = tree.querySelector('li[data-page="3"]')!;
  const li4 = li3.querySelector('li[data-page="4"]')!;
  expect(li4.querySelector('li[data-page="6"]')).toBeTruthy();
  const article = await screen.findByRole("article");
  expect(within(article).getByRole("heading", { name: "Что строим" })).toBeTruthy();
  // заголовки текста страницы — не h1: h1 на странице один, и он в шапке
  expect(article.querySelector(".markdown h1")).toBeNull();
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  expect(within(article).getByText("жирный").tagName).toBe("STRONG");
  expect(within(article).getByText(/изменено: владелец/)).toBeTruthy();
  expect(within(article).getByText(/версия 2/)).toBeTruthy();
  expect(within(article).getByRole("link", { name: "Править" }).getAttribute("href")).toBe("/p/1/kb/3/edit");
  expect(within(article).getByRole("link", { name: "История" }).getAttribute("href")).toBe("/p/1/kb/3/history");
  expect(within(article).getByRole("link", { name: "Подстраница" }).getAttribute("href")).toBe("/p/1/kb/new?parent=3");
  expect(screen.getByRole("link", { name: /Вопросы/ }).textContent).toContain("2");
  expect(screen.getByRole("link", { name: "Корзина" }).getAttribute("href")).toBe("/p/1/kb/trash");
  expect(screen.getByRole("link", { name: /Новая страница/ }).getAttribute("href")).toBe("/p/1/kb/new");
});

test("ссылки на страницу и задачу переходят без перезагрузки", async () => {
  const user = userEvent.setup();
  api({
    "GET /api/projects/1/tasks": [task({ id: "SPR-13-WEB-ADD_X", status: "work" })],
    "GET /api/agents": [],
  });
  const { router } = renderAt("/p/1/kb/3");
  const article = await screen.findByRole("article");
  // задачи догружаются позже и перерисовывают текст — берём ссылки после них
  const taskLink = await within(article).findByRole("link", { name: "SPR-13-WEB-ADD_X" });
  expect(taskLink.getAttribute("href")).toBe("/p/1/tasks/SPR-13-WEB-ADD_X");
  const pageLink = within(article).getByRole("link", { name: "Требования" });
  expect(pageLink.getAttribute("href")).toBe("/p/1/kb/4");

  await user.click(pageLink);
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/kb/4"));
  expect(await screen.findByText("Список.")).toBeTruthy();
  const tree = screen.getByRole("navigation", { name: "Дерево страниц" });
  expect(within(tree).getByRole("link", { name: "Требования" }).getAttribute("aria-current")).toBe("page");

  await router.navigate("/p/1/kb/3");
  const again = await screen.findByRole("link", { name: "SPR-13-WEB-ADD_X" });
  await user.click(again);
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-13-WEB-ADD_X"));
});

test("без номера страницы открывается первая страница дерева", async () => {
  api();
  renderAt("/p/1/kb");
  const article = await screen.findByRole("article");
  expect(await within(article).findByRole("heading", { name: "Что строим" })).toBeTruthy();
  const tree = screen.getByRole("navigation", { name: "Дерево страниц" });
  expect(within(tree).getByRole("link", { name: "Что строим" }).getAttribute("aria-current")).toBe("page");
});

test("третий уровень — с кнопкой «Подстраница», шестой (KB_MAX_DEPTH) — без", async () => {
  api();
  renderAt("/p/1/kb/6");
  expect(await screen.findByText("Мелочи.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Подстраница" }).getAttribute("href")).toBe("/p/1/kb/new?parent=6");
  cleanup();

  // цепочка 3 → 4 → 6 → 7 → 8 → 9: страница 9 на шестом уровне
  const deep = kbTree({
    pages: [
      ...TREE.pages,
      kbTreeItem({ id: 7, parent_id: 6, kind: "free", title: "Четвёртый", position: 0 }),
      kbTreeItem({ id: 8, parent_id: 7, kind: "free", title: "Пятый", position: 0 }),
      kbTreeItem({ id: 9, parent_id: 8, kind: "free", title: "Шестой", position: 0 }),
    ],
    open_questions: 2,
  });
  api({
    "GET /api/projects/1/kb": deep,
    "GET /api/projects/1/kb/pages/8": kbPage({ id: 8, parent_id: 7, kind: "free", title: "Пятый", body: "Пятый уровень." }),
    "GET /api/projects/1/kb/pages/9": kbPage({ id: 9, parent_id: 8, kind: "free", title: "Шестой", body: "Шестой уровень." }),
  });
  renderAt("/p/1/kb/8");
  expect(await screen.findByText("Пятый уровень.")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Подстраница" })).toBeTruthy();
  cleanup();
  api({
    "GET /api/projects/1/kb": deep,
    "GET /api/projects/1/kb/pages/9": kbPage({ id: 9, parent_id: 8, kind: "free", title: "Шестой", body: "Шестой уровень." }),
  });
  renderAt("/p/1/kb/9");
  expect(await screen.findByText("Шестой уровень.")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Подстраница" })).toBeNull();
});

test("поиск: запрос, результаты со сниппетом, Esc очищает", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/kb/search": [
      { page_id: 4, title: "Требования", kind: "requirements", snippet: "…обязан уметь входить…" },
    ],
  });
  renderAt("/p/1/kb/3");
  await screen.findByRole("navigation", { name: "Дерево страниц" });
  const input = screen.getByRole("searchbox", { name: "Поиск по базе знаний" });
  await user.type(input, "уметь");
  const results = await screen.findByRole("list", { name: "Результаты поиска" });
  expect(within(results).getByText("…обязан уметь входить…")).toBeTruthy();
  expect(within(results).getByRole("link").getAttribute("href")).toBe("/p/1/kb/4");
  const search = calls.find((c) => c.url.startsWith("/api/projects/1/kb/search"));
  expect(decodeURIComponent(search!.url)).toBe("/api/projects/1/kb/search?q=уметь");
  expect(screen.queryByRole("navigation", { name: "Дерево страниц" })).toBeNull();

  await user.keyboard("{Escape}");
  expect((input as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("navigation", { name: "Дерево страниц" })).toBeTruthy();
});

test("«В корзину» после подтверждения шлёт DELETE и уводит в раздел", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "DELETE /api/projects/1/kb/pages/3": kbPage({ id: 3, deleted: "2026-11-26 10:00:00" }),
  });
  const { router } = renderAt("/p/1/kb/3");
  const article = await screen.findByRole("article");
  await user.click(within(article).getByRole("button", { name: "В корзину" }));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText(/вместе с подстраницами \(2\)/)).toBeTruthy();
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await user.click(within(dialog).getByRole("button", { name: "В корзину" }));
  await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/projects/1/kb/pages/3")).toBe(true));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/kb"));
});

test("пустая база: «Создать стартовые страницы» шлёт POST …/kb/starter", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/kb": kbTree({ pages: [], blank: true, open_questions: 0 }),
    "POST /api/projects/1/kb/starter": [kbPage()],
  });
  renderAt("/p/1/kb");
  await user.click(await screen.findByRole("button", { name: "Создать стартовые страницы" }));
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/api/projects/1/kb/starter")).toBe(true));
});

test("пустая база: «Опишите идею» шлёт POST …/kb/draft и переходит на страницу плана", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/kb": kbTree({ pages: [], blank: true, open_questions: 0 }),
    "POST /api/projects/1/kb/draft": () => json(plan({ id: 42, kind: "kb_draft", goal: "Заметки для врачей" }), 201),
  });
  const { router } = renderAt("/p/1/kb");
  const field = await screen.findByLabelText("Опишите идею");
  const submit = screen.getByRole("button", { name: /Написать черновик базы знаний/ });
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  await user.type(field, "Заметки для врачей");
  await user.click(submit);
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/plans/42"));
  const post = calls.find((c) => c.method === "POST" && c.url === "/api/projects/1/kb/draft");
  expect(post?.body).toEqual({ idea: "Заметки для врачей" });
});

test("база из пустых стартовых страниц (blank) тоже предлагает идею; заполненная — нет", async () => {
  api({ "GET /api/projects/1/kb": kbTree({ ...TREE, blank: true }) });
  renderAt("/p/1/kb/3");
  expect(await screen.findByLabelText("Опишите идею")).toBeTruthy();
  cleanup();
  api();
  renderAt("/p/1/kb/3");
  await screen.findByRole("article");
  expect(screen.queryByLabelText("Опишите идею")).toBeNull();
});

test("пустая страница: подсказка из комментария и «Написать»", async () => {
  api({ "GET /api/projects/1/kb/pages/3": kbPage({ id: 3, body: kbStarterBody("Что это за продукт.\nДля кого.") }) });
  renderAt("/p/1/kb/3");
  const hint = await screen.findByText(/Что это за продукт\./);
  expect(hint.textContent).toContain("Для кого.");
  expect(screen.getByRole("link", { name: "Написать" }).getAttribute("href")).toBe("/p/1/kb/3/edit");
});

test("несуществующая страница", async () => {
  api({ "GET /api/projects/1/kb/pages/99": () => json({ error: "not_found", message: "нет" }, 404) });
  renderAt("/p/1/kb/99");
  expect(await screen.findByText("Страница не найдена")).toBeTruthy();
});

test("корзина: список со временем удаления, «Восстановить» шлёт POST …/restore", async () => {
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/kb/trash": [kbTreeItem({ id: 8, title: "Старое", deleted: "2026-11-20 10:00:00" })],
    "POST /api/projects/1/kb/pages/8/restore": kbPage({ id: 8, title: "Старое" }),
  });
  renderAt("/p/1/kb/trash");
  const list = await screen.findByRole("list", { name: "Удалённые страницы" });
  expect(within(list).getByText("Старое")).toBeTruthy();
  expect(within(list).getByText(/удалена/).querySelector("time")?.getAttribute("title")).toBe("2026-11-20 10:00:00");
  await user.click(within(list).getByRole("button", { name: "Восстановить" }));
  await waitFor(() =>
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/projects/1/kb/pages/8/restore")).toBe(true),
  );
});

test("пустая корзина", async () => {
  api({ "GET /api/projects/1/kb/trash": [] });
  renderAt("/p/1/kb/trash");
  expect(await screen.findByText("Корзина пуста")).toBeTruthy();
});

/** Путь шапки: [подпись, адрес]. */
const pathLinks = () =>
  [...screen.getByRole("navigation", { name: "Путь" }).querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);

test("путь и вкладка называют проект; под шапкой — чья база и кто её читает", async () => {
  api({ "GET /api/projects": [project({ id: 1, name: "sheberhana" })] });
  renderAt("/p/1/kb");
  expect(await screen.findByRole("heading", { level: 1, name: "База знаний" })).toBeTruthy();
  expect(await screen.findByText("Своя у каждого проекта. Её читают lead и исполнители перед каждой задачей.")).toBeTruthy();
  await waitFor(() => expect(document.title).toBe("База знаний — sheberhana — SHEBERHANA"));
  expect(pathLinks()).toEqual([["sheberhana", "/p/1/overview"]]);
  cleanup();
  api({ "GET /api/projects": [project({ id: 1, name: "beta" })] });
  renderAt("/p/1/kb");
  await waitFor(() => expect(pathLinks()).toEqual([["beta", "/p/1/overview"]]));
});

test("страница базы знаний: путь «проект › База знаний › страница», заголовок — один h1", async () => {
  api({ "GET /api/projects": [project({ id: 1, name: "sheberhana" })] });
  renderAt("/p/1/kb/3");
  const article = await screen.findByRole("article");
  const title = within(article).getAllByRole("heading")[0]!.textContent ?? "";
  await waitFor(() => expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([title]));
  expect(pathLinks()).toEqual([
    ["sheberhana", "/p/1/overview"],
    ["База знаний", "/p/1/kb"],
  ]);
  expect(document.title).toBe(`${title} — sheberhana — SHEBERHANA`);
});

test("пустая база: три шага и запасные действия", async () => {
  api({ "GET /api/projects/1/kb": kbTree({ pages: [], blank: true, open_questions: 0 }) });
  renderAt("/p/1/kb");
  const steps = await screen.findByRole("list", { name: "Первые шаги" });
  expect(within(steps).getAllByRole("listitem")).toHaveLength(3);
  expect(within(steps).getByLabelText("Опишите идею")).toBeTruthy();
  expect(within(steps).getByRole("heading", { name: "Проверьте черновик" })).toBeTruthy();
  expect(within(steps).getByRole("heading", { name: "Дальше агенты работают по базе" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Создать стартовые страницы" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "Новая страница" }).getAttribute("href")).toBe("/p/1/kb/new");
});

test("непустая база: строка состояния со страницами, вопросами-ссылкой и последней правкой", async () => {
  api();
  renderAt("/p/1/kb/3");
  await screen.findByRole("article");
  const link = screen.getByRole("link", { name: "вопросов: 2" });
  expect(link.getAttribute("href")).toBe("/p/1/kb/questions");
  expect(screen.getByText("страниц: 4")).toBeTruthy();
  expect(screen.getByText(/последняя правка:/).textContent).toContain("владелец");
});

test("подсказка «Что сюда писать» сворачивается, состояние помнится", async () => {
  const user = userEvent.setup();
  api();
  renderAt("/p/1/kb/3");
  const toggle = await screen.findByRole("button", { name: "Что сюда писать" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Открытые вопросы")).toBeTruthy();
  expect(screen.getByText(/уже есть в коде/)).toBeTruthy();
  await user.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByText(/уже есть в коде/)).toBeNull();
  cleanup();
  api();
  renderAt("/p/1/kb/3");
  const again = await screen.findByRole("button", { name: "Что сюда писать" });
  expect(again.getAttribute("aria-expanded")).toBe("false");
});

test("блок «Ссылаются сюда»: страницы и задачи, контекст подсвечен, число в заголовке", async () => {
  api({
    "GET /api/projects/1/kb/pages/3": {
      ...kbPage({ id: 3, body: "Текст." }),
      links: [{ kind: "page", target: "Нет", label: null, to_id: null, title: null, status: null, subtitle: null }],
      backlinks: [
        { from_kind: "page", from_id: "4", title: "Требования", status: null, context: "см. [[Что строим]] выше" },
        { from_kind: "task", from_id: "SPR-13-WEB-ADD_X", title: "Задача", status: "work", context: "по [[Что строим]]" },
      ],
    },
  });
  renderAt("/p/1/kb/3");
  const block = await screen.findByRole("region", { name: /Ссылаются сюда/ });
  expect(block.querySelector("h2")?.textContent).toContain("2");
  expect(within(block).getByRole("link", { name: "Требования" }).getAttribute("href")).toBe("/p/1/kb/4");
  expect(within(block).getByRole("link", { name: "Задача" }).getAttribute("href")).toBe("/p/1/tasks/SPR-13-WEB-ADD_X");
  expect(block.querySelectorAll("mark").length).toBe(2);
  expect(block.querySelector("mark")?.textContent).toBe("[[Что строим]]");
  const out = document.querySelector('details[data-part="outlinks"]') as HTMLDetailsElement;
  expect(out.open).toBe(false);
});

test("«Ссылаются сюда» пусто — надпись", async () => {
  api();
  renderAt("/p/1/kb/3");
  expect(await screen.findByText("Сюда пока никто не ссылается")).toBeTruthy();
});

test("пустая ссылка — пунктир и переход к созданию страницы с заголовком", async () => {
  const user = userEvent.setup();
  api({
    "GET /api/projects/1/kb/pages/3": kbPage({ id: 3, body: "Нужна [[Новая идея]] и `[[в коде]]`." }),
    "GET /api/projects/1/tasks": [],
    "GET /api/agents": [agent({ id: 7, name: "dev-2" })],
  });
  const { router } = renderAt("/p/1/kb/3");
  const article = await screen.findByRole("article");
  const empty = await within(article).findByRole("link", { name: "Новая идея" });
  expect(empty.getAttribute("data-missing")).toBe("1");
  expect(within(article).queryByRole("link", { name: "в коде" })).toBeNull();
  await user.click(empty);
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/kb/new"));
  expect(router.state.location.search).toContain("title=");
  expect(((await screen.findByLabelText(/Заголовок/)) as HTMLInputElement).value).toBe("Новая идея");
});

// в jsdom нет Canvas: холст графа подменён заглушкой
vi.mock("force-graph", async () => ({ default: (await import("../../../test/force-graph-mock.ts")).FakeForceGraph }));

test("блок «Граф» под связями страницы: свёрнут и граф не запрашивает; раскрыли — граф вокруг страницы", async () => {
  const gnode = (key: string, kind: "task" | "page", label: string) => ({
    key, kind, id: key.slice(key.indexOf(":") + 1), label, subtitle: null, status: null, page_kind: null, link_kind: null,
    with_links: false, degree: 1,
  });
  const user = userEvent.setup();
  const { calls } = api({
    "GET /api/projects/1/graph": {
      nodes: [gnode("page:3", "page", "Что строим"), gnode("page:4", "page", "Требования"), gnode("page:6", "page", "Детали")],
      edges: [
        { kind: "parent", from: "page:3", to: "page:4" },
        { kind: "parent", from: "page:4", to: "page:6" },
      ],
    },
  });
  renderAt("/p/1/kb/3");
  const article = await screen.findByRole("article");
  const block = within(article).getByRole("region", { name: "Граф" });
  expect(within(block).getByRole("button", { name: "Граф" }).getAttribute("aria-expanded")).toBe("false");
  const graphCalls = () => calls.filter((c) => c.url.startsWith("/api/projects/1/graph"));
  expect(graphCalls()).toHaveLength(0);

  await user.click(within(block).getByRole("button", { name: "Граф" }));
  const box = await within(block).findByRole("group", { name: "Граф вокруг объекта: узлов 2, связей 1" });
  expect(graphCalls()).toHaveLength(1);
  expect(within(box).getByRole("button", { name: /страница «Что строим»/ }).getAttribute("data-match")).toBe("true");
  expect(within(block).getByRole("link", { name: "Открыть в полном графе" }).getAttribute("href")).toBe(
    "/p/1/kb/graph?node=page%3A3",
  );
  await user.click(within(block).getByRole("button", { name: "Глубина 2" }));
  expect(await within(block).findByRole("group", { name: "Граф вокруг объекта: узлов 3, связей 2" })).toBeTruthy();
});
