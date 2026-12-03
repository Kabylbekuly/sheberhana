import { expect, test } from "vitest";
import type { GraphFullEdge, GraphFullNode, ProjectGraphFull } from "@sheberhana/shared";
import {
  DEFAULT_GROUPS,
  LOCAL_GRAPH_PARAMS,
  localGraph,
  lockedGroups,
  pickGroups,
  reach,
  withLocked,
} from "./local.ts";

function node(key: string, kind: GraphFullNode["kind"] = "task", degree = 0): GraphFullNode {
  const id = key.slice(key.indexOf(":") + 1);
  return { key, kind, id, label: id, subtitle: null, status: null, page_kind: null, link_kind: null, with_links: false, degree };
}
const edge = (from: string, to: string, kind: GraphFullEdge["kind"] = "link"): GraphFullEdge => ({ kind, from, to });

// цепочка A — B — C — D — E, ветка B — X и отдельный остров Y — Z; узел S ни с кем не связан
const CHAIN: ProjectGraphFull = {
  nodes: ["A", "B", "C", "D", "E", "X", "Y", "Z", "S"].map((k) => node(`task:${k}`, "task", 9)),
  edges: [
    edge("task:A", "task:B"),
    edge("task:B", "task:C"),
    edge("task:C", "task:D"),
    edge("task:D", "task:E"),
    edge("task:X", "task:B"),
    edge("task:Y", "task:Z"),
  ],
};
const keys = (g: ProjectGraphFull) => g.nodes.map((n) => n.key.slice(5)).join("");
const pairs = (g: ProjectGraphFull) => g.edges.map((e) => `${e.from.slice(5)}${e.to.slice(5)}`);

test("глубина 1: центр и прямые соседи, рёбра в обе стороны", () => {
  const g = localGraph(CHAIN, "task:B", 1);
  // X → B — входящее ребро, B → C — исходящее: оба соседа в графе
  expect(keys(g)).toBe("ABCX");
  expect(pairs(g)).toEqual(["AB", "BC", "XB"]);
});

test("глубина 2 и 3 добавляют по одному шагу", () => {
  expect(keys(localGraph(CHAIN, "task:A", 1))).toBe("AB");
  expect(keys(localGraph(CHAIN, "task:A", 2))).toBe("ABCX");
  expect(keys(localGraph(CHAIN, "task:A", 3))).toBe("ABCDX");
  // дальше трёх шагов узел E не попадает, остров Y — Z не попадает никогда
  expect(keys(localGraph(CHAIN, "task:A", 3))).not.toContain("E");
  expect(keys(localGraph(CHAIN, "task:A", 99))).toBe("ABCDEX");
});

test("глубина 0 и меньше — только центр", () => {
  expect(keys(localGraph(CHAIN, "task:B", 0))).toBe("B");
  expect(keys(localGraph(CHAIN, "task:B", -1))).toBe("B");
  expect(localGraph(CHAIN, "task:B", 0).edges).toEqual([]);
});

test("петли и циклы обход не зацикливают", () => {
  const ring: ProjectGraphFull = {
    nodes: ["A", "B", "C", "D"].map((k) => node(`task:${k}`)),
    edges: [
      edge("task:A", "task:A"), // петля
      edge("task:A", "task:B"),
      edge("task:B", "task:A"), // встречное ребро
      edge("task:B", "task:C"),
      edge("task:C", "task:A"), // цикл A — B — C — A
      edge("task:C", "task:D"),
    ],
  };
  expect(keys(localGraph(ring, "task:A", 1))).toBe("ABC");
  expect(keys(localGraph(ring, "task:A", 3))).toBe("ABCD");
  expect([...reach(ring.edges, "task:A", 50)].sort()).toEqual(["task:A", "task:B", "task:C", "task:D"]);
  // ребро между двумя соседями центра остаётся; петля в число связей не входит
  const g = localGraph(ring, "task:A", 1);
  expect(pairs(g)).toEqual(["AA", "AB", "BA", "BC", "CA"]);
  expect(g.nodes.find((n) => n.key === "task:A")!.degree).toBe(3);
});

test("несвязанный узел — он один; узла нет в графе — пусто", () => {
  const alone = localGraph(CHAIN, "task:S", 3);
  expect(keys(alone)).toBe("S");
  expect(alone.edges).toEqual([]);
  expect(alone.nodes[0]!.degree).toBe(0);
  expect(localGraph(CHAIN, "task:НЕТ", 3)).toEqual({ nodes: [], edges: [] });
  expect(localGraph({ nodes: [], edges: [] }, "task:A", 1)).toEqual({ nodes: [], edges: [] });
});

test("число связей пересчитано по вырезанному графу; исходный граф не меняется", () => {
  const g = localGraph(CHAIN, "task:A", 1);
  expect(g.nodes.map((n) => n.degree)).toEqual([1, 1]);
  expect(CHAIN.nodes.every((n) => n.degree === 9)).toBe(true);
});

test("ребро к узлу, которого нет в графе, не ведёт обход дальше", () => {
  const g: ProjectGraphFull = {
    nodes: [node("task:A"), node("task:C")],
    edges: [edge("task:A", "task:B"), edge("task:B", "task:C")],
  };
  expect(keys(localGraph(g, "task:A", 3))).toBe("A");
});

test("ключи вроде constructor и __proto__ — обычные узлы", () => {
  const g: ProjectGraphFull = {
    nodes: [node("ghost:constructor", "ghost"), node("ghost:__proto__", "ghost"), node("page:1", "page")],
    edges: [edge("page:1", "ghost:constructor"), edge("ghost:constructor", "ghost:__proto__")],
  };
  expect(localGraph(g, "page:1", 1).nodes.map((n) => n.key)).toEqual(["ghost:constructor", "page:1"]);
  expect(localGraph(g, "constructor", 2)).toEqual({ nodes: [], edges: [] });
  expect([...reach(g.edges, "toString", 3)]).toEqual(["toString"]);
});

const FULL: ProjectGraphFull = {
  nodes: [
    node("task:A"),
    node("task:B"),
    node("page:1", "page"),
    node("idea:3", "idea"),
    node("plan:7", "plan"),
    node("milestone:2", "milestone"),
    node("file:app/web", "file"),
  ],
  edges: [
    edge("page:1", "task:A"),
    edge("task:A", "task:B", "depends"),
    edge("idea:3", "plan:7", "idea"),
    edge("plan:7", "task:A", "plan"),
    edge("milestone:2", "task:A", "milestone"),
    edge("task:A", "file:app/web", "touches"),
  ],
};

test("«Собрать по»: выключенные группы убирают свои хабы и рёбра, зависимости — по флагу", () => {
  const base = pickGroups(FULL, { deps: false, milestones: false, files: false, ideas: false });
  expect(base.nodes.map((n) => n.key)).toEqual(["task:A", "task:B", "page:1"]);
  expect(base.edges.map((e) => e.kind)).toEqual(["link"]);
  expect(pickGroups(FULL, DEFAULT_GROUPS).edges.map((e) => e.kind)).toEqual(["link", "depends"]);
  const ideas = pickGroups(FULL, { deps: false, milestones: false, files: false, ideas: true });
  expect(ideas.edges.map((e) => e.kind)).toEqual(["link", "idea", "plan"]);
  const all = pickGroups(FULL, { deps: true, milestones: true, files: true, ideas: true });
  expect(all).toEqual(FULL);
  // один запрос отдаёт всё, что нужно любому переключателю
  expect(LOCAL_GRAPH_PARAMS).toEqual({ hubs: ["idea", "plan", "milestone", "file"], deps: true });
});

test("группа центра закреплена: у идеи и плана — «идеи», у задачи и страницы — ничего", () => {
  expect(lockedGroups("idea:3")).toEqual(["ideas"]);
  expect(lockedGroups("plan:7")).toEqual(["ideas"]);
  expect(lockedGroups("milestone:2")).toEqual(["milestones"]);
  expect(lockedGroups("file:app/web")).toEqual(["files"]);
  expect(lockedGroups("task:A")).toEqual([]);
  expect(lockedGroups("page:1")).toEqual([]);
  expect(lockedGroups("constructor")).toEqual([]);
  expect(withLocked(DEFAULT_GROUPS, "idea:3")).toEqual({ ...DEFAULT_GROUPS, ideas: true });
  expect(withLocked(DEFAULT_GROUPS, "task:A")).toEqual(DEFAULT_GROUPS);
  // идея на глубине 2 видит задачи своего плана
  const g = localGraph(pickGroups(FULL, withLocked(DEFAULT_GROUPS, "idea:3")), "idea:3", 2);
  expect(g.nodes.map((n) => n.key)).toEqual(["task:A", "idea:3", "plan:7"]);
});
