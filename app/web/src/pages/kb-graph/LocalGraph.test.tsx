import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import type { GraphFullEdge, GraphFullNode, ProjectGraphFull } from "@sheberhana/shared";
import { json, mockApi, newClient, sent } from "../../test/helpers.tsx";
import { FakeForceGraph, fakeCtx } from "../../test/force-graph-mock.ts";
import { LocalGraph } from "./LocalGraph.tsx";
import type { SimData, SimNode } from "./engine.ts";

// в jsdom нет Canvas: библиотека подменена заглушкой
vi.mock("force-graph", async () => ({ default: (await import("../../test/force-graph-mock.ts")).FakeForceGraph }));

beforeEach(() => FakeForceGraph.reset());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function node(key: string, kind: GraphFullNode["kind"], label: string, over: Partial<GraphFullNode> = {}): GraphFullNode {
  const id = key.slice(key.indexOf(":") + 1);
  return { key, kind, id, label, subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree: 1, ...over };
}
const edge = (kind: GraphFullEdge["kind"], from: string, to: string): GraphFullEdge => ({ kind, from, to });

// задача A: ссылка со страницы 1, зависит от B, B зависит от C, C — от D; план 7 идеи 3; веха 2; каталог app/web
const GRAPH: ProjectGraphFull = {
  nodes: [
    node("task:A", "task", "Задача A", { status: "work" }),
    node("task:B", "task", "Задача B", { status: "done" }),
    node("task:C", "task", "Задача C", { status: "new" }),
    node("task:D", "task", "Задача D", { status: "new" }),
    node("page:1", "page", "Что строим"),
    node("plan:7", "plan", "План входа"),
    node("idea:3", "idea", "Вход по коду"),
    node("milestone:2", "milestone", "v0.1"),
    node("file:app/web", "file", "app/web"),
  ],
  edges: [
    edge("link", "page:1", "task:A"),
    edge("depends", "task:A", "task:B"),
    edge("depends", "task:B", "task:C"),
    edge("depends", "task:C", "task:D"),
    edge("plan", "plan:7", "task:A"),
    edge("idea", "idea:3", "plan:7"),
    edge("milestone", "milestone:2", "task:A"),
    edge("touches", "task:A", "file:app/web"),
  ],
};

const GRAPH_URL = "/api/projects/1/graph";

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

function show(center = "task:A", graph: unknown = GRAPH) {
  const api = mockApi({ [`GET ${GRAPH_URL}`]: graph });
  render(
    <QueryClientProvider client={newClient()}>
      <MemoryRouter initialEntries={["/here"]}>
        <LocalGraph pid={1} center={center} />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return api;
}

const block = () => screen.getByRole("region", { name: "Граф" });
const toggle = () => within(block()).getByRole("button", { name: "Граф" });
const canvas = () => within(block()).findByRole("group", { name: /^Граф вокруг объекта:/ });
const data = () => FakeForceGraph.last().prop<SimData>("graphData");
const shownKeys = () => data().nodes.map((n) => n.id).sort();
const depthBtn = (d: number) => within(block()).getByRole("button", { name: `Глубина ${d}` });
const groupBtn = (name: string) =>
  within(within(block()).getByRole("group", { name: "Собрать по" })).getByRole("button", { name });

test("блок свёрнут и граф не запрашивается, пока его не раскроют", async () => {
  const { calls } = show();
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(within(block()).queryByRole("group", { name: "Глубина" })).toBeNull();
  // даём запросам шанс уйти — их нет
  await act(async () => {
    await Promise.resolve();
  });
  expect(sent(calls, "GET", GRAPH_URL)).toHaveLength(0);
  expect(FakeForceGraph.instances).toHaveLength(0);

  await userEvent.click(toggle());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  await canvas();
  // один запрос: хабы всех групп и зависимости
  expect(sent(calls, "GET", GRAPH_URL).map((c) => c.url)).toEqual([`${GRAPH_URL}?hubs=idea,plan,milestone,file&deps=1`]);

  // свернули — холста нет; раскрыли снова — граф сразу из кэша, без «загрузки» (обновление идёт в фоне)
  await userEvent.click(toggle());
  expect(within(block()).queryByRole("group", { name: /^Граф вокруг объекта:/ })).toBeNull();
  await userEvent.click(toggle());
  expect(within(block()).queryByRole("status")).toBeNull();
  expect(within(block()).getByRole("group", { name: /^Граф вокруг объекта:/ })).toBeTruthy();
  await canvas();
});

test("глубина 1 по умолчанию: центр и соседи; смена глубины перестраивает граф без запроса", async () => {
  const { calls } = show();
  await userEvent.click(toggle());
  const box = await canvas();
  // ссылки и зависимости включены, хабы — нет
  expect(shownKeys()).toEqual(["page:1", "task:A", "task:B"]);
  expect(box.getAttribute("aria-label")).toBe("Граф вокруг объекта: узлов 3, связей 2");
  expect(depthBtn(1).getAttribute("aria-pressed")).toBe("true");
  expect(depthBtn(2).getAttribute("aria-pressed")).toBe("false");
  // высота блока — 280 px
  expect(box.className).toContain("h-[280px]");

  await userEvent.click(depthBtn(2));
  expect(shownKeys()).toEqual(["page:1", "task:A", "task:B", "task:C"]);
  expect(depthBtn(2).getAttribute("aria-pressed")).toBe("true");
  await userEvent.click(depthBtn(3));
  expect(shownKeys()).toEqual(["page:1", "task:A", "task:B", "task:C", "task:D"]);
  expect((await canvas()).getAttribute("aria-label")).toBe("Граф вокруг объекта: узлов 5, связей 4");
  await userEvent.click(depthBtn(1));
  expect(shownKeys()).toEqual(["page:1", "task:A", "task:B"]);
  expect(sent(calls, "GET", GRAPH_URL)).toHaveLength(1);
  // холст один и тот же: граф перестраивается, а не создаётся заново
  expect(FakeForceGraph.instances).toHaveLength(1);
});

test("«Собрать по»: зависимости, вехи, файлы, идеи включаются и выключаются", async () => {
  show();
  await userEvent.click(toggle());
  await canvas();
  expect(["зависимости", "вехи", "файлы", "идеи"].map((n) => groupBtn(n).getAttribute("aria-pressed"))).toEqual([
    "true",
    "false",
    "false",
    "false",
  ]);
  await userEvent.click(groupBtn("зависимости"));
  expect(shownKeys()).toEqual(["page:1", "task:A"]);
  await userEvent.click(groupBtn("вехи"));
  expect(shownKeys()).toEqual(["milestone:2", "page:1", "task:A"]);
  await userEvent.click(groupBtn("файлы"));
  expect(shownKeys()).toEqual(["file:app/web", "milestone:2", "page:1", "task:A"]);
  await userEvent.click(groupBtn("идеи"));
  expect(shownKeys()).toEqual(["file:app/web", "milestone:2", "page:1", "plan:7", "task:A"]);
  // идея — через план, на втором шаге
  await userEvent.click(depthBtn(2));
  expect(shownKeys()).toContain("idea:3");
  await userEvent.click(groupBtn("идеи"));
  expect(shownKeys()).not.toContain("plan:7");
  expect(shownKeys()).not.toContain("idea:3");
});

test("центральный узел выделен кольцом; клик выделяет узел, Enter открывает его", async () => {
  show();
  await userEvent.click(toggle());
  const box = await canvas();
  const btn = (name: RegExp) => within(box).getByRole("button", { name });
  expect(btn(/задача «Задача A»/).getAttribute("data-match")).toBe("true");
  expect(btn(/задача «Задача B»/).getAttribute("data-match")).toBeNull();
  // кольцо вокруг центра рисуется на холсте
  const paint = (key: string) => {
    const { ctx, ops } = fakeCtx();
    const sim = data().nodes.find((n) => n.id === key)!;
    FakeForceGraph.last().prop<(n: SimNode, c: CanvasRenderingContext2D, s: number) => void>("nodeCanvasObject")(sim, ctx, 1);
    return ops;
  };
  expect(paint("task:A").some((o) => o.op === "stroke")).toBe(true);
  expect(paint("task:B").some((o) => o.op === "stroke")).toBe(false);

  // клик — как в полном графе: узел выделен
  act(() => {
    FakeForceGraph.last().prop<(n: SimNode) => void>("onNodeClick")(data().nodes.find((n) => n.id === "task:B")!);
  });
  expect(btn(/задача «Задача B»/).getAttribute("data-selected")).toBe("true");
  // выделенный узел ушёл из графа (выключили зависимости) — выделение снято, блок не падает
  await userEvent.click(groupBtn("зависимости"));
  expect(within(box).queryByRole("button", { name: /Задача B/ })).toBeNull();

  fireEvent.keyDown(btn(/страница «Что строим»/), { key: "Enter" });
  expect(screen.getByTestId("where").textContent).toBe("/p/1/kb/1");
});

test("«Открыть в полном графе» ведёт на граф проекта с выделенным узлом", async () => {
  show("task:SPR-1-WEB/A");
  await userEvent.click(toggle());
  const link = await within(block()).findByRole("link", { name: "Открыть в полном графе" });
  expect(link.getAttribute("href")).toBe("/p/1/kb/graph?node=task%3ASPR-1-WEB%2FA");
});

test("центр — идея: «идеи» включены и не снимаются; хабы рисуются шестиугольником", async () => {
  show("idea:3");
  await userEvent.click(toggle());
  await canvas();
  expect(groupBtn("идеи").getAttribute("aria-pressed")).toBe("true");
  expect((groupBtn("идеи") as HTMLButtonElement).disabled).toBe(true);
  expect(shownKeys()).toEqual(["idea:3", "plan:7"]);
  await userEvent.click(depthBtn(2));
  expect(shownKeys()).toEqual(["idea:3", "plan:7", "task:A"]);
  const { ctx, ops } = fakeCtx();
  const sim = data().nodes.find((n) => n.id === "idea:3")!;
  FakeForceGraph.last().prop<(n: SimNode, c: CanvasRenderingContext2D, s: number) => void>("nodeCanvasObject")(sim, ctx, 1);
  expect(ops.filter((o) => o.op === "lineTo")).toHaveLength(5);
  // идея открывается своей страницей
  fireEvent.keyDown(within(await canvas()).getByRole("button", { name: /идея «Вход по коду»/ }), { key: "Enter" });
  expect(screen.getByTestId("where").textContent).toBe("/p/1/chats/3");
});

test("объекта нет в графе или у него нет связей — «Связей пока нет», элементы управления остаются", async () => {
  show("task:НЕТ");
  await userEvent.click(toggle());
  expect(await within(block()).findByText("Связей пока нет")).toBeTruthy();
  expect(within(block()).getByRole("group", { name: "Глубина" })).toBeTruthy();
  expect(within(block()).getByRole("link", { name: "Открыть в полном графе" })).toBeTruthy();
  expect(FakeForceGraph.instances).toHaveLength(0);
  cleanup();

  // центр — каталог: его группа «файлы» включена сама, иначе его не было бы в графе
  show("file:app/web", { nodes: [GRAPH.nodes[0], GRAPH.nodes[8]], edges: [GRAPH.edges[7]] });
  await userEvent.click(toggle());
  await canvas();
  expect(shownKeys()).toEqual(["file:app/web", "task:A"]);
});

test("загрузка и ошибка с «Повторить»", async () => {
  let fail = true;
  let release: (() => void) | undefined;
  const { calls } = show("task:A", async () => {
    await new Promise<void>((r) => (release = r));
    return fail ? json({ error: "boom", message: "сервис недоступен" }, 500) : json(GRAPH);
  });
  await userEvent.click(toggle());
  // пока ответа нет — загрузка, а не пустой блок
  expect(await within(block()).findByRole("status")).toBeTruthy();
  await act(async () => release?.());
  expect(await within(block()).findByText("Граф не загрузился")).toBeTruthy();
  expect(within(block()).getByText(/сервис недоступен/)).toBeTruthy();
  fail = false;
  await userEvent.click(within(block()).getByRole("button", { name: "Повторить" }));
  await act(async () => release?.());
  await canvas();
  expect(sent(calls, "GET", GRAPH_URL)).toHaveLength(2);
});
