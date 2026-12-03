import { expect, test } from "vitest";
import type { GraphFullNodeKind, GraphNode, ProjectGraph } from "@sheberhana/shared";
import {
  HUB_MIN_RADIUS,
  hubsForKey,
  isBig,
  isHub,
  isHubKind,
  neighbours,
  nodeAriaLabel,
  nodeRadius,
  nodeUrl,
  searchNodes,
  sizedRadius,
} from "./model.ts";
import { kbGraphUrl } from "./url.ts";

function node(over: Partial<GraphNode> & Pick<GraphNode, "key" | "kind" | "id" | "label">): GraphNode {
  return { subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree: 0, ...over };
}

const G: ProjectGraph = {
  nodes: [
    node({ key: "page:1", kind: "page", id: "1", label: "Что строим", degree: 3, page_kind: "overview" }),
    node({ key: "task:A", kind: "task", id: "SPR-1-WEB-A", label: "Ёлка на главной", status: "done", degree: 1 }),
    node({ key: "task:B", kind: "task", id: "SPR-1-WEB-B", label: "Кнопка", status: "work", degree: 1 }),
    node({ key: "ghost:page:Нет", kind: "ghost", id: "Нет такой", label: "Нет такой", link_kind: "page", degree: 1 }),
  ],
  edges: [
    { kind: "link", from: "page:1", to: "task:A" },
    { kind: "link", from: "page:1", to: "task:B" },
    { kind: "link", from: "page:1", to: "ghost:page:Нет" },
  ],
};

test("хабы: шестёрка видов, всегда крупные и не мельче своего наименьшего размера", () => {
  expect(["idea", "plan", "milestone", "file", "sprint", "area"].every((k) => isHub(k as GraphFullNodeKind))).toBe(true);
  expect(["page", "task", "agent", "ghost"].some((k) => isHub(k as GraphFullNodeKind))).toBe(false);
  expect(isBig({ kind: "sprint", degree: 1 }, 500)).toBe(true);
  expect(sizedRadius({ kind: "area", degree: 0, cost: null }, "links", 0)).toBe(HUB_MIN_RADIUS);
  expect(sizedRadius({ kind: "area", degree: 25, cost: null }, "cost", 10)).toBe(nodeRadius(25));
});

test("размер по расходу: дорогая задача крупнее, без расхода и не задачи — наименьшие", () => {
  const cheap = sizedRadius({ kind: "task", degree: 9, cost: 1 }, "cost", 16);
  const dear = sizedRadius({ kind: "task", degree: 0, cost: 16 }, "cost", 16);
  expect(dear).toBe(22);
  expect(cheap).toBe(10);
  expect(sizedRadius({ kind: "task", degree: 9, cost: null }, "cost", 16)).toBe(6);
  expect(sizedRadius({ kind: "page", degree: 9, cost: null }, "cost", 16)).toBe(6);
  expect(sizedRadius({ kind: "task", degree: 9, cost: 3 }, "cost", 0)).toBe(6);
  // по связям расход не влияет
  expect(sizedRadius({ kind: "task", degree: 4, cost: 16 }, "links", 16)).toBe(nodeRadius(4));
});

test("соседи — в обе стороны, без повторов", () => {
  const n = neighbours([...G.edges, { kind: "parent", from: "task:A", to: "page:1" }]);
  expect([...n.get("page:1")!]).toEqual(["task:A", "task:B", "ghost:page:Нет"]);
  expect([...n.get("task:A")!]).toEqual(["page:1"]);
});

test("поиск по подписи и ID без учёта регистра и ё; порядок — по числу связей", () => {
  expect(searchNodes(G.nodes, "елка").map((n) => n.key)).toEqual(["task:A"]);
  expect(searchNodes(G.nodes, "web-b").map((n) => n.key)).toEqual(["task:B"]);
  expect(searchNodes(G.nodes, "о").map((n) => n.key)[0]).toBe("page:1");
  expect(searchNodes(G.nodes, "  ")).toEqual([]);
});

test("размер растёт с числом связей, но ограничен; крупные узлы", () => {
  expect(nodeRadius(0)).toBeLessThan(nodeRadius(4));
  expect(nodeRadius(10000)).toBe(22);
  const n = G.nodes[0]!;
  expect(isBig(G.nodes[1]!, 5)).toBe(true);
  expect(isBig(G.nodes[1]!, 100)).toBe(false);
  expect(isBig(n, 100)).toBe(true);
});

test("адреса узлов: страница, задача, агент, призрак — новая страница с заголовком", () => {
  expect(nodeUrl(1, G.nodes[0]!)).toBe("/p/1/kb/1");
  expect(nodeUrl(1, G.nodes[1]!)).toBe("/p/1/tasks/SPR-1-WEB-A");
  expect(nodeUrl(1, node({ key: "agent:3", kind: "agent", id: "3", label: "dev-2" }))).toBe("/agents/3");
  expect(nodeUrl(1, G.nodes[3]!)).toBe("/p/1/kb/new?title=%D0%9D%D0%B5%D1%82%20%D1%82%D0%B0%D0%BA%D0%BE%D0%B9");
});

test("хабы по ключу узла: у идеи — ещё и планы; у обычного узла и чужого слова — ничего", () => {
  expect(hubsForKey("idea:3")).toEqual(["idea", "plan"]);
  expect(hubsForKey("plan:7")).toEqual(["plan"]);
  expect(hubsForKey("milestone:2")).toEqual(["milestone"]);
  expect(hubsForKey("file:app/web")).toEqual(["file"]);
  expect(hubsForKey("task:SPR-1-WEB-A")).toEqual([]);
  expect(hubsForKey("page:12")).toEqual([]);
  expect(hubsForKey("ghost:page:idea:3")).toEqual([]);
  expect(hubsForKey("")).toEqual([]);
  // имена из прототипа объекта — не виды узлов
  expect(hubsForKey("constructor:1")).toEqual([]);
  expect(hubsForKey("__proto__:1")).toEqual([]);
  expect(isHubKind("toString")).toBe(false);
  expect(isHubKind("idea")).toBe(true);
  expect(isHubKind("task")).toBe(false);
});

test("адрес графа: без узла — как раньше, с узлом — параметр node", () => {
  expect(kbGraphUrl(1)).toBe("/p/1/kb/graph");
  expect(kbGraphUrl(1, "task:SPR-1-WEB-A")).toBe("/p/1/kb/graph?node=task%3ASPR-1-WEB-A");
  expect(kbGraphUrl(1, "")).toBe("/p/1/kb/graph");
});

test("адреса и подписи хабов", () => {
  expect(nodeUrl(1, { kind: "idea", id: "7" })).toBe("/p/1/chats/7");
  expect(nodeUrl(1, { kind: "plan", id: "9" })).toBe("/p/1/plans/9");
  expect(nodeUrl(1, { kind: "milestone", id: "4" })).toBe("/p/1/overview?tab=roadmap");
  expect(nodeUrl(1, { kind: "file", id: "app/web" })).toBe("/p/1/overview?tab=tree");
  expect(nodeUrl(1, { kind: "sprint", id: "42" })).toBe("/p/1");
  expect(nodeUrl(1, { kind: "area", id: "WEB" })).toBe("/p/1");
  expect(nodeAriaLabel({ kind: "milestone", label: "Первый релиз", degree: 3 })).toBe("веха «Первый релиз», связей: 3");
});
