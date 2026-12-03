import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { GraphFullNode, ProjectGraphFull } from "@sheberhana/shared";
import { json, mockApi, type ApiCall } from "../../test/helpers.tsx";
import { renderLegacyAt as renderAt } from "../../test/legacy-pages.tsx";
import { project } from "../../test/fixtures.ts";
import { FakeForceGraph, fakeCtx } from "../../test/force-graph-mock.ts";
import { GraphCanvas } from "./GraphCanvas.tsx";
import { ARROW_LENGTH, DIM_ALPHA, TOKEN_FALLBACK, type SimData, type SimLink, type SimNode } from "./engine.ts";
import { GROUP_COLORS, loadStore } from "./settings.ts";

type GraphNode = GraphFullNode;
type ProjectGraph = ProjectGraphFull;

// в jsdom нет Canvas: библиотека подменена заглушкой, которая запоминает настройки и обработчики
vi.mock("force-graph", async () => ({ default: (await import("../../test/force-graph-mock.ts")).FakeForceGraph }));

const HEALTH = { ok: true, service: "sheberhana", version: "0.1.0", uptimeSec: 3, db: { schemaVersion: 7 } };

function node(over: Partial<GraphNode> & Pick<GraphNode, "key" | "kind" | "id" | "label">): GraphNode {
  return { subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree: 0, ...over };
}

const GRAPH: ProjectGraph = {
  nodes: [
    node({ key: "page:3", kind: "page", id: "3", label: "Что строим", page_kind: "overview", degree: 4 }),
    node({ key: "page:4", kind: "page", id: "4", label: "Требования", page_kind: "requirements", degree: 1 }),
    node({ key: "task:SPR-1-WEB-A", kind: "task", id: "SPR-1-WEB-A", label: "Кнопка входа", status: "done", merged: "2026-11-25 10:00:00", degree: 1 }),
    node({ key: "task:SPR-1-WEB-B", kind: "task", id: "SPR-1-WEB-B", label: "Форма", status: "work", degree: 1 }),
    node({ key: "agent:2", kind: "agent", id: "2", label: "dev-2", subtitle: "dev · sonnet", degree: 1 }),
    node({ key: "ghost:page:Нет", kind: "ghost", id: "Нет такой", label: "Нет такой", link_kind: "page", degree: 1 }),
  ],
  edges: [
    { kind: "parent", from: "page:3", to: "page:4" },
    { kind: "link", from: "page:3", to: "task:SPR-1-WEB-A" },
    { kind: "link", from: "page:3", to: "task:SPR-1-WEB-B" },
    { kind: "link", from: "page:3", to: "ghost:page:Нет" },
    { kind: "link", from: "agent:2", to: "page:4" },
  ],
};

beforeEach(() => {
  localStorage.clear();
  FakeForceGraph.reset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute("data-theme");
});

function api(graph: ProjectGraph | ((req: Request) => Response) = GRAPH, extra: Record<string, unknown> = {}) {
  return mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1/graph": graph,
    ...extra,
  });
}

/** Граф с вехами и зависимостью: версия → веха → задача, задача версии, зависимость между задачами. */
const RELEASES: ProjectGraphFull = {
  nodes: [
    node({ key: "task:SPR-1-WEB-A", kind: "task", id: "SPR-1-WEB-A", label: "Кнопка входа", status: "done", area: "WEB", sprint: 1, cost: 8, degree: 2 }),
    node({ key: "task:SPR-1-SERVER-B", kind: "task", id: "SPR-1-SERVER-B", label: "Очередь", status: "work", area: "SERVER", sprint: 1, cost: 0.5, degree: 2 }),
    node({ key: "milestone:1", kind: "milestone", id: "1", label: "Первый релиз", subtitle: "v0.1", roadmap_kind: "version", degree: 2 }),
    node({ key: "milestone:2", kind: "milestone", id: "2", label: "Вход на сайт", roadmap_kind: "milestone", degree: 2 }),
    node({ key: "file:app/web", kind: "file", id: "app/web", label: "app/web", degree: 0 }),
  ],
  edges: [
    { kind: "depends", from: "task:SPR-1-SERVER-B", to: "task:SPR-1-WEB-A" },
    { kind: "milestone", from: "milestone:1", to: "milestone:2" },
    { kind: "milestone", from: "milestone:2", to: "task:SPR-1-WEB-A" },
    { kind: "milestone", from: "milestone:1", to: "task:SPR-1-SERVER-B" },
  ],
};

const graphCalls = (calls: ApiCall[]) => calls.filter((c) => c.url.startsWith("/api/projects/1/graph")).map((c) => c.url);

const box = () => screen.getByRole("group", { name: /^Граф проекта:/ });
const nodeEl = (label: RegExp) => within(box()).getByRole("button", { name: label });
const fg = () => FakeForceGraph.last();
const data = () => fg().prop<SimData>("graphData");
const sim = (key: string): SimNode => data().nodes.find((n) => n.id === key)!;
const link = (from: string, to: string): SimLink =>
  data().links.find((l) => l.source === from && l.target === to)!;

/** Нарисовать узел тем, что холст отдал библиотеке, и вернуть записанные вызовы Canvas. */
function paint(key: string, scale = 1) {
  const { ctx, ops } = fakeCtx();
  fg().prop<(n: SimNode, c: CanvasRenderingContext2D, s: number) => void>("nodeCanvasObject")(sim(key), ctx, scale);
  return ops;
}
const shapeAlpha = (key: string) => paint(key).find((o) => o.op === "fill")!.alpha;
const labelOf = (key: string, scale = 1) => paint(key, scale).find((o) => o.op === "fillText");

/** Как будто укладка расставила узлы: в ряд с шагом `step`. */
function place(step = 200) {
  data().nodes.forEach((n, i) => Object.assign(n, { x: i * step, y: i % 2 ? 60 : -60 }));
}

/** Как будто библиотека сообщила о клике, наведении, перетаскивании. */
function emit(handler: string, ...args: unknown[]) {
  act(() => {
    fg().prop<(...a: unknown[]) => void>(handler)(...args);
  });
}

test("граф рисуется на Canvas через force-graph: подпись, данные, формы и штрихи рёбер", async () => {
  const { calls } = api();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: "Граф проекта: узлов 6, связей 5" });
  expect(calls.find((c) => c.url.startsWith("/api/projects/1/graph"))!.url).toBe(
    "/api/projects/1/graph?kinds=page,task,agent,ghost",
  );
  expect(FakeForceGraph.instances).toHaveLength(1);
  // библиотека получила окно холста; оно скрыто от экранного чтеца
  expect(fg().element.getAttribute("aria-hidden")).toBe("true");
  expect(box().contains(fg().element)).toBe(true);
  expect(data().nodes.map((n) => n.id)).toEqual(GRAPH.nodes.map((n) => n.key));
  expect(data().links).toHaveLength(5);
  // размер узла — по числу связей
  expect(sim("page:3").r).toBeGreaterThan(sim("page:4").r);
  expect(fg().prop<(n: SimNode) => number>("nodeVal")(sim("page:3"))).toBeCloseTo(sim("page:3").r ** 2);
  // формы: страница — круг, задача — квадрат, агент — ромб
  expect(paint("page:3").some((o) => o.op === "arc")).toBe(true);
  expect(paint("task:SPR-1-WEB-B").some((o) => o.op === "rect")).toBe(true);
  expect(paint("agent:2").filter((o) => o.op === "lineTo")).toHaveLength(3);
  expect(paint("ghost:page:Нет").some((o) => o.op === "setLineDash")).toBe(true);
  const dash = fg().prop<(l: SimLink) => number[] | null>("linkLineDash");
  expect(dash(link("page:3", "page:4"))).toEqual([6, 4]);
  expect(dash(link("page:3", "task:SPR-1-WEB-A"))).toBeNull();
  // маленький граф: все узлы доступны с клавиатуры и подписаны
  expect(within(box()).getAllByRole("button")).toHaveLength(6);
  expect(labelOf("page:4", 0.2)!.args[0]).toBe("Требования");
  // стрелок по умолчанию нет
  expect(fg().prop<() => number>("linkDirectionalArrowLength")()).toBe(0);
});

test("наведение подсвечивает узел и соседей, остальное приглушает; уход курсора возвращает как было", async () => {
  api();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(1);
  emit("onNodeHover", sim("page:4"), null);
  expect(shapeAlpha("page:4")).toBe(1);
  expect(shapeAlpha("agent:2")).toBe(1);
  expect(shapeAlpha("page:3")).toBe(1);
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(DIM_ALPHA);
  expect(shapeAlpha("ghost:page:Нет")).toBe(DIM_ALPHA);
  const color = fg().prop<(l: SimLink) => string>("linkColor");
  const width = fg().prop<(l: SimLink) => number>("linkWidth");
  expect(color(link("page:3", "task:SPR-1-WEB-B"))).toContain(`, ${DIM_ALPHA})`);
  expect(color(link("agent:2", "page:4"))).not.toContain("rgba");
  expect(width(link("agent:2", "page:4"))).toBe(2);
  expect(width(link("page:3", "task:SPR-1-WEB-B"))).toBe(1);
  // перерисовка запрошена: холст отдал библиотеке новую функцию рисования
  expect(fg().called("nodeCanvasObject").length).toBeGreaterThan(1);

  emit("onNodeHover", null, sim("page:4"));
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(1);
  expect(color(link("page:3", "task:SPR-1-WEB-B"))).toContain(", 0.55)");
});

test("подписи гаснут при отдалении, кроме крупных узлов и узла под курсором", async () => {
  // большой граф: крупные — только узлы с тремя и более связями
  const many: ProjectGraph = {
    nodes: [
      node({ key: "page:1", kind: "page", id: "1", label: "Узел-центр", degree: 30 }),
      ...Array.from({ length: 30 }, (_, i) =>
        node({ key: `page:${i + 2}`, kind: "page", id: String(i + 2), label: `Лист ${i + 2}`, degree: 1 }),
      ),
    ],
    edges: Array.from({ length: 30 }, (_, i) => ({ kind: "link" as const, from: "page:1", to: `page:${i + 2}` })),
  };
  api(many);
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: "Граф проекта: узлов 31, связей 30" });
  // вблизи подписаны все
  expect(labelOf("page:5", 1.5)!.alpha).toBe(1);
  // издали — только крупный
  expect(labelOf("page:5", 0.4)).toBeUndefined();
  expect(labelOf("page:1", 0.4)!.alpha).toBe(1);
  // на полпути подпись полупрозрачная
  const mid = labelOf("page:5", 0.9)!.alpha;
  expect(mid).toBeGreaterThan(0);
  expect(mid).toBeLessThan(1);
  // узел под курсором подписан при любом масштабе
  emit("onNodeHover", sim("page:5"), null);
  expect(labelOf("page:5", 0.4)!.alpha).toBe(1);
});

test("клик выделяет узел и показывает соседей; клик по фону снимает выделение", async () => {
  api();
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  emit("onNodeClick", sim("page:4"));
  expect(nodeEl(/страница «Требования»/).getAttribute("data-selected")).toBe("true");
  expect(nodeEl(/страница «Требования»/).getAttribute("aria-pressed")).toBe("true");
  expect(shapeAlpha("agent:2")).toBe(1);
  expect(shapeAlpha("page:3")).toBe(1);
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(DIM_ALPHA);
  // выделенный узел обведён кольцом
  expect(paint("page:4").some((o) => o.op === "stroke")).toBe(true);
  // второй клик не сразу — не двойной: остаёмся на графе
  vi.mocked(Date.now).mockReturnValue(3_000);
  emit("onNodeClick", sim("page:4"));
  expect(router.state.location.pathname).toBe("/p/1/kb/graph");
  emit("onBackgroundClick");
  expect(nodeEl(/страница «Требования»/).getAttribute("data-selected")).toBeNull();
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(1);
});

test("двойной клик открывает узел", async () => {
  api(GRAPH, { "GET /api/projects/1/kb": { pages: [], open_questions: 0, blank: false } });
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  emit("onNodeClick", sim("page:4"));
  // быстрый клик по другому узлу — это выделение, а не двойной клик
  vi.mocked(Date.now).mockReturnValue(1_100);
  emit("onNodeClick", sim("page:3"));
  expect(router.state.location.pathname).toBe("/p/1/kb/graph");
  vi.mocked(Date.now).mockReturnValue(1_300);
  emit("onNodeClick", sim("page:3"));
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/kb/3"));
});

test("Enter на узле открывает: задачу, агента, призрак — новая страница с заголовком", async () => {
  api(GRAPH, {
    "GET /api/projects/1/kb": { pages: [], open_questions: 0, blank: false },
  });
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  fireEvent.keyDown(nodeEl(/задача «Форма»/), { key: "Enter" });
  expect(router.state.location.pathname).toBe("/p/1/tasks/SPR-1-WEB-B");
  await router.navigate("/p/1/kb/graph");
  fireEvent.keyDown(await screen.findByRole("button", { name: /агент «dev-2»/ }), { key: "Enter" });
  expect(router.state.location.pathname).toBe("/agents/2");
  await router.navigate("/p/1/kb/graph");
  fireEvent.keyDown(await screen.findByRole("button", { name: /пустая ссылка «Нет такой»/ }), { key: "Enter" });
  expect(router.state.location.pathname).toBe("/p/1/kb/new");
  expect(router.state.location.search).toBe("?title=%D0%9D%D0%B5%D1%82%20%D1%82%D0%B0%D0%BA%D0%BE%D0%B9");
});

test("Tab переходит по узлам, фокус виден на холсте, пробел выделяет, Enter открывает", async () => {
  api();
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  act(() => nodeEl(/страница «Что строим»/).focus());
  await user.tab();
  expect(document.activeElement?.getAttribute("data-key")).toBe("page:4");
  // узел с фокусом обведён пунктиром
  expect(paint("page:4").find((o) => o.op === "setLineDash")!.args[0]).toEqual([4, 2]);
  await user.keyboard(" ");
  expect(nodeEl(/страница «Требования»/).getAttribute("data-selected")).toBe("true");
  await user.keyboard("{Escape}");
  expect(nodeEl(/страница «Требования»/).getAttribute("data-selected")).toBeNull();
  await user.keyboard("{Enter}");
  expect(router.state.location.pathname).toBe("/p/1/kb/4");
});

test("перетаскивание закрепляет узел; «Сбросить» снимает закрепления, «Вписать» и масштаб работают", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  place();
  const n = sim("page:4");
  Object.assign(n, { x: 40, y: -12 });
  emit("onNodeDragEnd", n, { x: 5, y: 5 });
  expect(n.fx).toBe(40);
  expect(n.fy).toBe(-12);
  // закреплённый узел помечен точкой: вторая заливка
  expect(paint("page:4").filter((o) => o.op === "fill")).toHaveLength(2);

  emit("onNodeClick", sim("page:3"));
  const reheats = fg().called("d3ReheatSimulation").length;
  await user.click(screen.getByRole("button", { name: "Сбросить" }));
  expect(n.fx).toBeUndefined();
  expect(n.fy).toBeUndefined();
  expect(paint("page:4").filter((o) => o.op === "fill")).toHaveLength(1);
  expect(fg().called("d3ReheatSimulation").length).toBe(reheats + 1);
  expect(nodeEl(/страница «Что строим»/).getAttribute("data-selected")).toBeNull();

  const fits = fg().called("zoomToFit").length;
  await user.click(screen.getByRole("button", { name: "Вписать" }));
  expect(fg().called("zoomToFit").length).toBe(fits + 1);

  await user.click(screen.getByRole("button", { name: "Крупнее" }));
  expect(fg().called("zoom").at(-1)!.args[0]).toBeCloseTo(1.25);
  await user.click(screen.getByRole("button", { name: "Мельче" }));
  expect(fg().called("zoom").at(-1)!.args[0]).toBeCloseTo(1);
});

test("граф сам вписывается в окно, когда укладка остыла, — пока пользователь его не двигал", async () => {
  api();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  // укладка ещё не дала узлам места — вписывать рано
  emit("onEngineStop");
  expect(fg().called("zoomToFit")).toHaveLength(0);
  place();
  emit("onEngineStop");
  expect(fg().called("zoomToFit")).toHaveLength(1);
  fireEvent.wheel(fg().element);
  emit("onEngineStop");
  expect(fg().called("zoomToFit")).toHaveLength(1);
});

test("«Вписать» не растягивает маленький граф на всё окно", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  place(10);
  await user.click(screen.getByRole("button", { name: "Вписать" }));
  expect(fg().called("zoomToFit")).toHaveLength(0);
  expect(fg().called("zoom").at(-1)!.args[0]).toBe(2);
  const [cx, cy] = fg().called("centerAt").at(-1)!.args as [number, number];
  expect(cx).toBeGreaterThan(0);
  expect(cx).toBeLessThan(50);
  expect(Math.abs(cy)).toBeLessThan(20);
});

test("«Несвязанные» и «Призраки» уходят в запрос", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  await user.click(screen.getByRole("switch", { name: "Призраки" }));
  await waitFor(() => expect(graphCalls(calls)).toContain("/api/projects/1/graph?kinds=page,task,agent"));
  await user.click(screen.getByRole("switch", { name: "Несвязанные" }));
  await waitFor(() => expect(graphCalls(calls)).toContain("/api/projects/1/graph?kinds=page,task,agent&orphans=1"));
  await user.click(screen.getByRole("switch", { name: "Призраки" }));
  await waitFor(() => expect(graphCalls(calls)).toContain("/api/projects/1/graph?kinds=page,task,agent,ghost&orphans=1"));
});

test("запрос фильтра и «Влитые» прячут узлы на сайте; оставшиеся узлы стоят на своих местах", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: "Граф проекта: узлов 6, связей 5" });
  Object.assign(sim("page:3"), { x: 11, y: 22 });
  await user.click(screen.getByRole("switch", { name: "Влитые" }));
  await screen.findByRole("group", { name: "Граф проекта: узлов 5, связей 4" });
  expect(box().querySelector('[data-key="task:SPR-1-WEB-A"]')).toBeNull();
  expect(sim("task:SPR-1-WEB-A")).toBeUndefined();
  expect(sim("page:3")).toMatchObject({ x: 11, y: 22 });
  // число связей пересчитано по тому, что видно
  expect(nodeEl(/страница «Что строим»/).getAttribute("aria-label")).toBe("страница «Что строим», связей: 3");
  await user.type(screen.getByRole("textbox", { name: "Запрос фильтра" }), "-статус:work");
  await screen.findByRole("group", { name: "Граф проекта: узлов 4, связей 3" });
  expect(box().querySelector('[data-key="task:SPR-1-WEB-B"]')).toBeNull();
  expect(data().links).toHaveLength(3);
  // граф тот же самый, не пересоздан; на сервер за этим не ходили
  expect(FakeForceGraph.instances).toHaveLength(1);
  expect(graphCalls(calls)).toHaveLength(1);

  await user.clear(screen.getByRole("textbox", { name: "Запрос фильтра" }));
  await user.type(screen.getByRole("textbox", { name: "Запрос фильтра" }), "статус:hold");
  expect(await screen.findByText("Под фильтры ничего не попало")).toBeTruthy();
});

test("запрос фильтра: подсказки дописывают условие, неизвестный ключ — замечание", async () => {
  api(RELEASES);
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph?view=Релизы");
  // каталог пришёл, но в «Релизах» каталоги не собираются — его на графе нет
  await screen.findByRole("group", { name: "Граф проекта: узлов 4, связей 4" });
  const input = screen.getByRole("textbox", { name: "Запрос фильтра" }) as HTMLInputElement;
  const tips = () => within(screen.getByRole("list", { name: "Подсказки запроса" })).getAllByRole("button").map((b) => b.textContent);
  expect(tips()).toEqual(["статус:", "область:", "спринт:", "веха:", "путь:", "вид:"]);
  await user.click(screen.getByRole("button", { name: "область:" }));
  expect(input.value).toBe("область:");
  // значения — из графа проекта
  expect(tips()).toEqual(["область:SERVER", "область:WEB"]);
  await user.click(screen.getByRole("button", { name: "область:WEB" }));
  expect(input.value).toBe("область:WEB ");
  // веха и версия остаются рядом с подходящей задачей
  await screen.findByRole("group", { name: "Граф проекта: узлов 3, связей 2" });
  expect(data().nodes.map((n) => n.id)).toEqual(["task:SPR-1-WEB-A", "milestone:1", "milestone:2"]);

  await user.type(input, "автор:вася");
  expect(screen.getByRole("status", { name: "Замечания к запросу" }).textContent).toBe(
    "Неизвестный ключ «автор». Есть: статус, область, спринт, веха, путь, вид.",
  );
  // непонятое условие пропущено — граф тот же
  expect(data().nodes).toHaveLength(3);
});

test("поиск подсвечивает совпадения, Enter переходит к узлу и показывает его в центре", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  Object.assign(sim("task:SPR-1-WEB-B"), { x: 70, y: 30 });
  await user.type(screen.getByRole("searchbox", { name: "Поиск узла" }), "форм");
  expect(box().querySelector('[data-key="task:SPR-1-WEB-B"]')!.getAttribute("data-match")).toBe("true");
  expect(box().querySelector('[data-key="page:3"]')!.getAttribute("data-match")).toBeNull();
  // найденный узел обведён и подписан даже издали
  expect(paint("task:SPR-1-WEB-B", 0.2).some((o) => o.op === "stroke")).toBe(true);
  expect(labelOf("task:SPR-1-WEB-B", 0.2)!.alpha).toBe(1);
  expect(within(screen.getByRole("list", { name: "Найденные узлы" })).getAllByRole("button")).toHaveLength(1);
  await user.keyboard("{Enter}");
  expect(document.activeElement?.getAttribute("data-key")).toBe("task:SPR-1-WEB-B");
  expect(box().querySelector('[data-key="task:SPR-1-WEB-B"]')!.getAttribute("data-selected")).toBe("true");
  expect(fg().called("centerAt").at(-1)!.args.slice(0, 2)).toEqual([70, 30]);

  await user.clear(screen.getByRole("searchbox", { name: "Поиск узла" }));
  await user.type(screen.getByRole("searchbox", { name: "Поиск узла" }), "ничего такого");
  expect(screen.getByText("Ничего не нашлось")).toBeTruthy();
});

test("режим «Список»: таблица узлов с числом связей и соседями; холст при этом уничтожен", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  const canvas = fg();
  await user.click(screen.getByRole("button", { name: "Список" }));
  expect(screen.getByRole("button", { name: "Список" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("group", { name: /^Граф проекта:/ })).toBeNull();
  expect(canvas.destroyed).toBe(true);
  const table = screen.getByRole("table", { name: "Узлы графа: 6" });
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows).toHaveLength(6);
  const first = within(rows[0]!).getAllByRole("cell");
  expect(first[0]!.textContent).toBe("Что строим");
  expect(first[2]!.textContent).toBe("4");
  expect(first[3]!.textContent).toBe("Требования, Кнопка входа, Форма, Нет такой");
  expect(within(rows[0]!).getByRole("link", { name: "Что строим" }).getAttribute("href")).toBe("/p/1/kb/3");
  expect(document.getElementById("graph-row-task:SPR-1-WEB-B")!.getAttribute("href")).toBe("/p/1/tasks/SPR-1-WEB-B");

  await user.type(screen.getByRole("searchbox", { name: "Поиск узла" }), "dev");
  expect(table.querySelector('[data-key="agent:2"]')!.getAttribute("data-match")).toBe("true");
  await user.keyboard("{Enter}");
  expect(document.activeElement?.textContent).toBe("dev-2");
});

test("пустой граф — пояснение и ссылка на новую страницу", async () => {
  api({ nodes: [], edges: [] });
  renderAt("/p/1/kb/graph");
  expect(await screen.findByText("Связей пока нет: поставьте в странице ссылку [[…]]")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Новая страница" }).getAttribute("href")).toBe("/p/1/kb/new");
  expect(FakeForceGraph.instances).toHaveLength(0);
});

test("в «Собрать по» всё выключено — запроса нет, просьба выбрать", async () => {
  const { calls } = api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  await user.click(screen.getByRole("switch", { name: "Знания" }));
  expect(await screen.findByText("Выберите, по чему собрать граф")).toBeTruthy();
  expect(graphCalls(calls)).toHaveLength(1);
  expect(FakeForceGraph.last().destroyed).toBe(true);
});

test("связей выбранного вида в проекте нет — пояснение без ссылки на новую страницу", async () => {
  api({ nodes: [], edges: [] });
  renderAt("/p/1/kb/graph?view=Релизы");
  expect(await screen.findByText("Таких связей в проекте пока нет")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Новая страница" })).toBeNull();
});

test("сервис ответил ошибкой — сообщение и «Повторить»", async () => {
  let fail = true;
  const { calls } = api(() => (fail ? json({ error: "busy", message: "база занята" }, 500) : json(GRAPH)));
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  expect(await screen.findByText(/база занята/)).toBeTruthy();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Повторить" }));
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect(graphCalls(calls).length).toBeGreaterThan(1);
});

// --- панель настроек

test("панель: пять разделов сворачиваются по отдельности, сама панель прячется кнопкой «Настройки»", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  const panel = screen.getByRole("complementary", { name: "Настройки графа" });
  const head = (name: string) => within(panel).getByRole("button", { name });
  for (const name of ["Фильтры", "Собрать по", "Группы", "Отображение", "Силы"]) expect(head(name)).toBeTruthy();
  // открыты главные: фильтры и «Собрать по»
  expect(head("Фильтры").getAttribute("aria-expanded")).toBe("true");
  expect(head("Собрать по").getAttribute("aria-expanded")).toBe("true");
  expect(head("Силы").getAttribute("aria-expanded")).toBe("false");
  expect(within(panel).queryByRole("slider", { name: "Отталкивание" })).toBeNull();
  await user.click(head("Силы"));
  expect(within(panel).getByRole("slider", { name: "Отталкивание" })).toBeTruthy();
  expect(within(panel).getByRole("textbox", { name: "Запрос фильтра" })).toBeTruthy();
  await user.click(head("Фильтры"));
  expect(head("Фильтры").getAttribute("aria-expanded")).toBe("false");
  expect(within(panel).queryByRole("textbox", { name: "Запрос фильтра" })).toBeNull();
  expect(within(panel).getByRole("slider", { name: "Отталкивание" })).toBeTruthy();

  const toggle = screen.getByRole("button", { name: "Настройки" });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  await user.click(toggle);
  expect(screen.queryByRole("complementary", { name: "Настройки графа" })).toBeNull();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  // граф при этом на месте
  expect(FakeForceGraph.instances).toHaveLength(1);
  expect(fg().destroyed).toBe(false);
});

test("на телефоне панель — выдвижной лист", async () => {
  const width = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
  try {
    const { calls } = api();
    const user = userEvent.setup();
    renderAt("/p/1/kb/graph");
    await screen.findByRole("group", { name: /^Граф проекта:/ });
    // панель не занимает экран, пока её не позвали
    expect(screen.queryByRole("complementary", { name: "Настройки графа" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Настройки" }));
    const sheet = await screen.findByRole("dialog", { name: "Настройки графа" });
    expect(sheet.getAttribute("data-slot")).toBe("sheet-content");
    await user.click(within(sheet).getByRole("switch", { name: "Вехи" }));
    await waitFor(() =>
      expect(graphCalls(calls)).toContain("/api/projects/1/graph?kinds=page,task,agent,ghost&hubs=milestone"),
    );
    await user.click(within(sheet).getByRole("button", { name: "Закрыть" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  }
});

test("«Собрать по» меняет запрос к API; переключатели сочетаются", async () => {
  const { calls } = api(RELEASES);
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  const last = () => graphCalls(calls).at(-1);
  await user.click(screen.getByRole("switch", { name: "Вехи" }));
  await waitFor(() => expect(last()).toBe("/api/projects/1/graph?kinds=page,task,agent,ghost&hubs=milestone"));
  await user.click(screen.getByRole("switch", { name: "Файлы" }));
  await waitFor(() => expect(last()).toBe("/api/projects/1/graph?kinds=page,task,agent,ghost&hubs=milestone,file"));
  await user.click(screen.getByRole("switch", { name: "Знания" }));
  await waitFor(() => expect(last()).toBe("/api/projects/1/graph?kinds=task&hubs=milestone,file"));
  await user.click(screen.getByRole("switch", { name: "Задачи" }));
  await waitFor(() => expect(last()).toBe("/api/projects/1/graph?kinds=task&hubs=milestone,file&deps=1"));
  await user.click(screen.getByRole("switch", { name: "Идеи" }));
  await user.click(screen.getByRole("switch", { name: "Спринты" }));
  await user.click(screen.getByRole("switch", { name: "Области" }));
  await waitFor(() =>
    expect(last()).toBe("/api/projects/1/graph?kinds=task&hubs=idea,plan,milestone,file,sprint,area&deps=1"),
  );
  // хабы — шестиугольники, крупнее обычного узла и своим цветом
  await waitFor(() => expect(sim("milestone:1")).toBeTruthy());
  expect(paint("milestone:1").filter((o) => o.op === "lineTo")).toHaveLength(5);
  expect(sim("milestone:2").r).toBeGreaterThan(sim("task:SPR-1-SERVER-B").r);
  expect(paint("milestone:1").find((o) => o.op === "fill")!.fillStyle).toBe(TOKEN_FALLBACK.success);
  expect(within(screen.getByRole("list", { name: "Обозначения" })).getByText(/^хаб:/)).toBeTruthy();
  // зависимость задач — всегда со стрелкой, остальные рёбра — по настройке
  const arrow = fg().prop<(l: SimLink) => number>("linkDirectionalArrowLength");
  expect(arrow(link("task:SPR-1-SERVER-B", "task:SPR-1-WEB-A"))).toBe(ARROW_LENGTH);
  expect(arrow(link("milestone:1", "milestone:2"))).toBe(0);
});

test("группы: готовые наборы красят узлы, свои правила добавляются, двигаются и удаляются", async () => {
  api(RELEASES);
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph?view=Зависимости задач");
  await screen.findByRole("group", { name: "Граф проекта: узлов 2, связей 1" });
  const fill = (key: string) => paint(key).find((o) => o.op === "fill")!.fillStyle;
  // по умолчанию — по статусу
  expect(fill("task:SPR-1-WEB-A")).toBe(TOKEN_FALLBACK["status-done"]);
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK["status-work"]);

  await user.click(screen.getByRole("button", { name: "Группы" }));
  const preset = screen.getByRole("combobox", { name: "Набор групп" }) as HTMLSelectElement;
  expect(preset.value).toBe("status");
  expect(within(preset).getAllByRole("option").map((o) => o.textContent)).toEqual([
    "По статусу",
    "По области",
    "По вехе",
    "Свои правила",
  ]);
  const queries = () =>
    within(screen.getByRole("list", { name: "Правила групп" }))
      .getAllByRole("textbox")
      .map((i) => (i as HTMLInputElement).value);

  await user.selectOptions(preset, "area");
  expect(queries()).toEqual(["область:SERVER", "область:WEB"]);
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK[GROUP_COLORS[0]!]);
  expect(fill("task:SPR-1-WEB-A")).toBe(TOKEN_FALLBACK[GROUP_COLORS[1]!]);

  // своё правило: добавить, написать запрос, выбрать цвет
  await user.click(screen.getByRole("button", { name: "Добавить правило" }));
  expect(preset.value).toBe("custom");
  await user.type(screen.getByRole("textbox", { name: "Запрос правила 3" }), "статус:work");
  await user.selectOptions(screen.getByRole("combobox", { name: "Цвет правила 3" }), "signal");
  // правило ниже по списку слабее: задача остаётся цветом области
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK[GROUP_COLORS[0]!]);
  await user.click(screen.getByRole("button", { name: "Правило 3 выше" }));
  await user.click(screen.getByRole("button", { name: "Правило 2 выше" }));
  expect(queries()).toEqual(["статус:work", "область:SERVER", "область:WEB"]);
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK.signal);
  expect((screen.getByRole("button", { name: "Правило 1 выше" }) as HTMLButtonElement).disabled).toBe(true);
  await user.click(screen.getByRole("button", { name: "Правило 1 ниже" }));
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK[GROUP_COLORS[0]!]);

  for (let i = 0; i < 3; i++) await user.click(screen.getByRole("button", { name: "Удалить правило 1" }));
  expect(screen.getByText("Правил нет: узлы красятся по виду.")).toBeTruthy();
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK["status-work"]);
  // цвета меняют картинку, а не граф
  expect(fg().called("graphData")).toHaveLength(1);
});

test("группы «По вехе» сами просят вехи у API, но хабы на граф не попадают", async () => {
  const { calls } = api(RELEASES);
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph?view=Зависимости задач");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  await user.click(screen.getByRole("button", { name: "Группы" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Набор групп" }), "milestone");
  await waitFor(() => expect(graphCalls(calls).at(-1)).toBe("/api/projects/1/graph?kinds=task&hubs=milestone&deps=1"));
  expect(data().nodes.map((n) => n.id)).toEqual(["task:SPR-1-WEB-A", "task:SPR-1-SERVER-B"]);
  const fill = (key: string) => paint(key).find((o) => o.op === "fill")!.fillStyle;
  // веха раньше версии: задача вехи — её цветом, задача версии — цветом версии
  expect(fill("task:SPR-1-WEB-A")).toBe(TOKEN_FALLBACK[GROUP_COLORS[0]!]);
  expect(fill("task:SPR-1-SERVER-B")).toBe(TOKEN_FALLBACK[GROUP_COLORS[1]!]);
});

test("отображение: стрелки, порог подписей, толщина линий, размер по расходу", async () => {
  api(RELEASES);
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph?view=Релизы");
  await screen.findByRole("group", { name: "Граф проекта: узлов 4, связей 4" });
  await user.click(screen.getByRole("button", { name: "Отображение" }));
  const edge = () => link("milestone:1", "milestone:2");
  const arrow = () => fg().prop<(l: SimLink) => number>("linkDirectionalArrowLength")(edge());
  expect(arrow()).toBe(0);
  await user.click(screen.getByRole("switch", { name: "Стрелки" }));
  expect(arrow()).toBe(ARROW_LENGTH);

  fireEvent.change(screen.getByRole("slider", { name: "Толщина линий" }), { target: { value: "3" } });
  expect(fg().prop<(l: SimLink) => number>("linkWidth")(edge())).toBe(3);

  // маленький граф подписан весь; порог 0 — подписи не гаснут и на большом, проверяем само значение
  fireEvent.change(screen.getByRole("slider", { name: "Порог подписей" }), { target: { value: "2.5" } });
  expect(screen.getByRole("slider", { name: "Порог подписей" }).closest("div")!.textContent).toContain("2.5");

  // по связям задачи одного размера; по расходу дорогая крупнее
  expect(sim("task:SPR-1-WEB-A").r).toBe(sim("task:SPR-1-SERVER-B").r);
  const sets = fg().called("graphData").length;
  await user.selectOptions(screen.getByRole("combobox", { name: "Размер узла" }), "cost");
  expect(sim("task:SPR-1-WEB-A").r).toBeGreaterThan(sim("task:SPR-1-SERVER-B").r);
  expect(fg().called("graphData").length).toBe(sets + 1);
  expect(screen.getByRole("list", { name: "Обозначения" }).textContent).toContain("размер — расход задачи");
  expect(FakeForceGraph.instances).toHaveLength(1);
});

test("силы: ползунки меняют укладку на лету и подогревают её", async () => {
  api();
  const user = userEvent.setup();
  renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  await user.click(screen.getByRole("button", { name: "Силы" }));
  expect(fg().force("charge").values.strength).toBe(-180);
  const reheats = () => fg().called("d3ReheatSimulation").length;
  let before = reheats();
  fireEvent.change(screen.getByRole("slider", { name: "Отталкивание" }), { target: { value: "420" } });
  expect(fg().force("charge").values.strength).toBe(-420);
  expect(reheats()).toBe(before + 1);

  before = reheats();
  fireEvent.change(screen.getByRole("slider", { name: "Длина связи" }), { target: { value: "125" } });
  expect(fg().force("link").values.distance).toBe(125);
  expect(reheats()).toBe(before + 1);

  const centre = fg().force("center");
  fireEvent.change(screen.getByRole("slider", { name: "Центр" }), { target: { value: "0.2" } });
  expect(fg().force("center")).not.toBe(centre);

  fireEvent.change(screen.getByRole("slider", { name: "Притяжение связей" }), { target: { value: "0.5" } });
  const strength = fg().force("link").values.strength as (l: SimLink) => number;
  expect(strength({ source: sim("agent:2"), target: sim("agent:2"), kind: "link" })).toBeCloseTo(0.5 / Math.max(1, sim("agent:2").links));
  // данные те же, граф не пересоздан
  expect(fg().called("graphData")).toHaveLength(1);
  expect(FakeForceGraph.instances).toHaveLength(1);
});

// --- сохранённые виды

test("виды: текущий — в адресе; готовые открываются выбором и ссылкой", async () => {
  const { calls } = api(RELEASES);
  const user = userEvent.setup();
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  // адрес без параметра — вид по умолчанию, лишнего в адрес не дописываем
  expect(router.state.location.search).toBe("");
  const select = screen.getByRole("combobox", { name: "Вид" }) as HTMLSelectElement;
  expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual([
    "Знания",
    "Зависимости задач",
    "Релизы",
    "Конфликты по файлам",
  ]);
  await user.selectOptions(select, "Релизы");
  await waitFor(() => expect(graphCalls(calls).at(-1)).toBe("/api/projects/1/graph?kinds=task&hubs=milestone"));
  expect(new URLSearchParams(router.state.location.search).get("view")).toBe("Релизы");
  expect((screen.getByRole("switch", { name: "Вехи" }) as HTMLElement).getAttribute("aria-checked")).toBe("true");
  expect((screen.getByRole("switch", { name: "Знания" }) as HTMLElement).getAttribute("aria-checked")).toBe("false");

  await user.selectOptions(select, "Конфликты по файлам");
  await waitFor(() => expect(graphCalls(calls).at(-1)).toBe("/api/projects/1/graph?kinds=task&hubs=file"));
  expect((screen.getByRole("switch", { name: "Влитые" }) as HTMLElement).getAttribute("aria-checked")).toBe("false");

  await user.selectOptions(select, "Зависимости задач");
  await waitFor(() => expect(graphCalls(calls).at(-1)).toBe("/api/projects/1/graph?kinds=task&deps=1"));
});

test("виды: ссылка с ?view= открывает вид; последний открытый восстанавливается", async () => {
  const { calls } = api(RELEASES);
  const first = renderAt("/p/1/kb/graph?view=Релизы");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect(graphCalls(calls)).toEqual(["/api/projects/1/graph?kinds=task&hubs=milestone"]);
  expect((screen.getByRole("combobox", { name: "Вид" }) as HTMLSelectElement).value).toBe("Релизы");
  first.unmount();

  // зашли снова без параметра — тот же вид
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect((screen.getByRole("combobox", { name: "Вид" }) as HTMLSelectElement).value).toBe("Релизы");
  await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("view")).toBe("Релизы"));
  expect(graphCalls(calls).every((u) => u === "/api/projects/1/graph?kinds=task&hubs=milestone")).toBe(true);
});

test("виды: свой вид сохраняется под именем и переживает перезагрузку; изменить, сбросить, удалить", async () => {
  api(RELEASES);
  const user = userEvent.setup();
  const first = renderAt("/p/1/kb/graph?view=Релизы");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect(screen.queryByRole("button", { name: "Отменить изменения" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Удалить" })).toBeNull();
  await user.click(screen.getByRole("switch", { name: "Файлы" }));
  await user.type(screen.getByRole("textbox", { name: "Запрос фильтра" }), "-статус:done");
  expect(screen.getByText("Вид изменён и не сохранён.")).toBeTruthy();

  // имя готового вида занять нельзя
  await user.click(screen.getByRole("button", { name: "Сохранить как…" }));
  const dialog = await screen.findByRole("dialog", { name: "Сохранить вид" });
  await user.type(within(dialog).getByRole("textbox", { name: /Название вида/ }), "Знания");
  await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  expect(within(dialog).getByText(/Это имя готового вида/)).toBeTruthy();
  await user.clear(within(dialog).getByRole("textbox", { name: /Название вида/ }));
  await user.type(within(dialog).getByRole("textbox", { name: /Название вида/ }), "Мой релиз");
  await user.click(within(dialog).getByRole("button", { name: "Сохранить" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(new URLSearchParams(first.router.state.location.search).get("view")).toBe("Мой релиз"));
  expect((screen.getByRole("combobox", { name: "Вид" }) as HTMLSelectElement).value).toBe("Мой релиз");
  expect(screen.queryByText("Вид изменён и не сохранён.")).toBeNull();
  first.unmount();

  // «перезагрузка»: вид на месте со всеми настройками
  const { router } = renderAt("/p/1/kb/graph");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect((screen.getByRole("combobox", { name: "Вид" }) as HTMLSelectElement).value).toBe("Мой релиз");
  expect((screen.getByRole("textbox", { name: "Запрос фильтра" }) as HTMLInputElement).value).toBe("-статус:done");
  expect((screen.getByRole("switch", { name: "Файлы" }) as HTMLElement).getAttribute("aria-checked")).toBe("true");
  expect((screen.getByRole("switch", { name: "Вехи" }) as HTMLElement).getAttribute("aria-checked")).toBe("true");

  // правка: «Отменить изменения» возвращает сохранённое, «Сохранить» перезаписывает
  await user.click(screen.getByRole("switch", { name: "Несвязанные" }));
  await user.click(screen.getByRole("button", { name: "Отменить изменения" }));
  expect((screen.getByRole("switch", { name: "Несвязанные" }) as HTMLElement).getAttribute("aria-checked")).toBe("false");
  await user.click(screen.getByRole("switch", { name: "Несвязанные" }));
  await user.click(screen.getByRole("button", { name: "Сохранить" }));
  expect(screen.queryByText("Вид изменён и не сохранён.")).toBeNull();
  expect(loadStore(1).views[0]!.settings.orphans).toBe(true);

  await user.click(screen.getByRole("button", { name: "Удалить" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Удалить" }));
  await waitFor(() => expect((screen.getByRole("combobox", { name: "Вид" }) as HTMLSelectElement).value).toBe("Знания"));
  expect(new URLSearchParams(router.state.location.search).get("view")).toBe("Знания");
  expect(loadStore(1).views).toEqual([]);
});

test("виды: неизвестное имя в адресе — открывается «Знания»", async () => {
  const { calls } = api();
  const { router } = renderAt("/p/1/kb/graph?view=Чужой");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect(graphCalls(calls)).toEqual(["/api/projects/1/graph?kinds=page,task,agent,ghost"]);
  await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("view")).toBe("Знания"));
});

test("браузер без Canvas — понятная ошибка вместо пустого окна", async () => {
  api();
  FakeForceGraph.broken = true;
  renderAt("/p/1/kb/graph");
  expect(await screen.findByText("Не получилось нарисовать граф")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Список");
  expect((screen.getByRole("button", { name: "Вписать" }) as HTMLButtonElement).disabled).toBe(true);
});

// --- холст сам по себе: его берут и другие экраны

function renderCanvas(props: Partial<Parameters<typeof GraphCanvas>[0]> = {}) {
  const onSelect = vi.fn();
  const onOpen = vi.fn();
  const onHover = vi.fn();
  const view = render(
    <GraphCanvas graph={GRAPH} selected={null} onSelect={onSelect} onOpen={onOpen} onHover={onHover} toolbar={false} {...props} />,
  );
  return { ...view, onSelect, onOpen, onHover };
}

test("холст отдельно: обработчики клика и наведения, без панели и обозначений", () => {
  const { onSelect, onOpen, onHover } = renderCanvas({ legend: false });
  expect(screen.queryByRole("toolbar")).toBeNull();
  expect(screen.queryByRole("list", { name: "Обозначения" })).toBeNull();
  emit("onNodeHover", sim("agent:2"), null);
  expect(onHover).toHaveBeenLastCalledWith(GRAPH.nodes[4]);
  emit("onNodeHover", null, sim("agent:2"));
  expect(onHover).toHaveBeenLastCalledWith(null);
  vi.spyOn(Date, "now").mockReturnValue(500);
  emit("onNodeClick", sim("agent:2"));
  expect(onSelect).toHaveBeenLastCalledWith("agent:2");
  vi.mocked(Date.now).mockReturnValue(600);
  emit("onNodeClick", sim("agent:2"));
  expect(onOpen).toHaveBeenCalledWith(GRAPH.nodes[4]);
  emit("onLinkClick", link("agent:2", "page:4"));
  expect(onSelect).toHaveBeenLastCalledWith(null);
});

test("настройки отображения: стрелки, толщина линий, порог подписей", () => {
  const big: ProjectGraph = {
    nodes: Array.from({ length: 30 }, (_, i) => node({ key: `page:${i}`, kind: "page", id: String(i), label: `Стр ${i}`, degree: 1 })),
    edges: [{ kind: "link", from: "page:0", to: "page:1" }],
  };
  const { rerender, onSelect, onOpen } = renderCanvas({ graph: big });
  const arrow = () => fg().prop<() => number>("linkDirectionalArrowLength")();
  const width = () => fg().prop<(l: SimLink) => number>("linkWidth")(link("page:0", "page:1"));
  expect(arrow()).toBe(0);
  expect(width()).toBe(1);
  expect(labelOf("page:5", 0.6)).toBeUndefined();
  const calls = fg().called("nodeCanvasObject").length;

  rerender(
    <GraphCanvas
      graph={big}
      selected={null}
      onSelect={onSelect}
      onOpen={onOpen}
      toolbar={false}
      display={{ arrows: true, linkWidth: 2.5, textFadeThreshold: 0.5 }}
    />,
  );
  expect(arrow()).toBe(ARROW_LENGTH);
  expect(fg().prop("linkDirectionalArrowRelPos")).toBe(1);
  expect(width()).toBe(2.5);
  expect(labelOf("page:5", 0.6)!.alpha).toBe(1);
  // настройки меняют картинку, а не граф
  expect(fg().called("nodeCanvasObject").length).toBeGreaterThan(calls);
  expect(fg().called("graphData")).toHaveLength(1);
  expect(FakeForceGraph.instances).toHaveLength(1);
});

test("настройки сил применяются через d3Force и подогревают укладку", () => {
  const { rerender, onSelect, onOpen } = renderCanvas();
  expect(fg().force("charge").values.strength).toBe(-180);
  expect(fg().force("link").values.distance).toBe(60);
  expect(typeof fg().force("center")).toBe("function");
  const reheats = fg().called("d3ReheatSimulation").length;
  rerender(
    <GraphCanvas
      graph={GRAPH}
      selected={null}
      onSelect={onSelect}
      onOpen={onOpen}
      toolbar={false}
      forces={{ repel: 400, linkDistance: 120 }}
    />,
  );
  expect(fg().force("charge").values.strength).toBe(-400);
  expect(fg().force("link").values.distance).toBe(120);
  expect(fg().called("d3ReheatSimulation").length).toBe(reheats + 1);
  expect(fg().called("graphData")).toHaveLength(1);
});

test("смена темы: цвета читаются из CSS-переменных заново", async () => {
  renderCanvas();
  const el = box();
  const fill = () => paint("page:3").find((o) => o.op === "fill")!.fillStyle;
  el.style.setProperty("--color-primary", "#4493f8");
  const before = fg().called("nodeCanvasObject").length;
  act(() => {
    document.documentElement.dataset.theme = "dark";
  });
  await waitFor(() => expect(fill()).toBe("#4493f8"));
  expect(fg().called("nodeCanvasObject").length).toBeGreaterThan(before);
  el.style.setProperty("--color-primary", "#0969da");
  act(() => {
    document.documentElement.dataset.theme = "light";
  });
  await waitFor(() => expect(fill()).toBe("#0969da"));
});

test("размонтирование уничтожает граф; без анимации укладка считается сразу", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduce"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  const { unmount } = renderCanvas();
  const canvas = fg();
  expect(canvas.prop("cooldownTicks")).toBe(0);
  expect(canvas.prop<number>("warmupTicks")).toBeGreaterThan(0);
  unmount();
  expect(canvas.destroyed).toBe(true);
});

test("?node=<ключ> — узел выделен сразу, соседи подсвечены; клик по фону снимает выделение", async () => {
  const { calls } = api();
  renderAt("/p/1/kb/graph?node=page%3A4");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  expect(nodeEl(/страница «Требования»/).getAttribute("data-selected")).toBe("true");
  expect(shapeAlpha("agent:2")).toBe(1);
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(DIM_ALPHA);
  // обычный узел — запрос без хабов, как и без параметра
  expect(calls.find((c) => c.url.startsWith("/api/projects/1/graph"))!.url).toBe(
    "/api/projects/1/graph?kinds=page,task,agent,ghost",
  );
  emit("onBackgroundClick");
  expect(nodeEl(/страница «Требования»/).getAttribute("data-selected")).toBeNull();
});

test("?node= с узлом, которого нет в графе, — ничего не выделено, граф показан", async () => {
  api();
  renderAt("/p/1/kb/graph?node=task%3A%D0%9D%D0%95%D0%A2");
  await screen.findByRole("group", { name: /^Граф проекта:/ });
  await waitFor(() => expect(within(box()).queryByRole("button", { pressed: true })).toBeNull());
  expect(shapeAlpha("task:SPR-1-WEB-B")).toBe(1);
});

test("?node= с узлом-хабом (идея) — граф запрошен с хабами, идея выделена и открывается своей страницей", async () => {
  const full = {
    nodes: [
      ...GRAPH.nodes,
      { ...node({ key: "page:9", kind: "page", id: "9", label: "x" }), key: "idea:3", kind: "idea", id: "3", label: "Вход по коду", degree: 1 },
      { ...node({ key: "page:9", kind: "page", id: "9", label: "x" }), key: "plan:7", kind: "plan", id: "7", label: "План входа", degree: 2 },
    ],
    edges: [
      ...GRAPH.edges,
      { kind: "idea", from: "idea:3", to: "plan:7" },
      { kind: "plan", from: "plan:7", to: "task:SPR-1-WEB-B" },
    ],
  };
  const { calls } = mockApi({
    "GET /api/health": HEALTH,
    "GET /api/projects": [project({ id: 1, name: "alpha" })],
    "GET /api/projects/1/graph": full,
    "GET /api/ideas": [],
  });
  const { router } = renderAt("/p/1/kb/graph?node=idea%3A3");
  await screen.findByRole("group", { name: "Граф проекта: узлов 8, связей 7" });
  expect(calls.find((c) => c.url.startsWith("/api/projects/1/graph"))!.url).toBe(
    "/api/projects/1/graph?kinds=page,task,agent,ghost&hubs=idea,plan",
  );
  expect(nodeEl(/идея «Вход по коду»/).getAttribute("data-selected")).toBe("true");
  // сосед идеи — её план — подсвечен, остальное приглушено
  expect(shapeAlpha("plan:7")).toBe(1);
  expect(shapeAlpha("page:3")).toBe(DIM_ALPHA);
  // хаб — шестиугольник; связь идея → план — сплошная, как прочие связи из базы
  expect(paint("idea:3").filter((o) => o.op === "lineTo")).toHaveLength(5);
  expect(fg().prop<(l: SimLink) => number[] | null>("linkLineDash")(link("idea:3", "plan:7"))).toBeNull();
  fireEvent.keyDown(nodeEl(/идея «Вход по коду»/), { key: "Enter" });
  await waitFor(() => expect(router.state.location.pathname).toBe("/p/1/chats/3"));
});
