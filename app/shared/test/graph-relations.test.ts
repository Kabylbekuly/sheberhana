import { test } from "node:test";
import assert from "node:assert/strict";
import { GRAPH_HUB_KINDS, GraphFullNodeSchema, GraphNodeSchema, ProjectGraphFullSchema, ProjectGraphSchema, parseGraphQuery } from "@sheberhana/shared";

// SPR-42-SERVER-GRAPH_RELATIONS: параметры hubs и deps, широкие схемы графа.

test("parseGraphQuery: hubs через запятую без повторов, deps 1/true/yes; пустые не добавляют полей", () => {
  assert.deepEqual(GRAPH_HUB_KINDS, ["idea", "plan", "milestone", "file", "sprint", "area"]);
  const q = parseGraphQuery({ hubs: "milestone, file,milestone", deps: "1" });
  assert.ok(!("error" in q));
  assert.deepEqual(q.hubs, ["milestone", "file"]);
  assert.equal(q.deps, true);
  assert.deepEqual(parseGraphQuery({ hubs: "", deps: "0" }), { kinds: ["page", "task", "agent", "ghost"], orphans: false });
  assert.equal((parseGraphQuery({ deps: "YES" }) as { deps?: boolean }).deps, true);
});

test("parseGraphQuery: неизвестный хаб и повтор параметра — ошибка с текстом", () => {
  assert.deepEqual(parseGraphQuery({ hubs: "file,people" }), {
    error: "hubs: неизвестный хаб «people» — нужны idea, plan, milestone, file, sprint, area",
  });
  // вид узла не годится в хабы: page — не хаб
  assert.match((parseGraphQuery({ hubs: "page" }) as { error: string }).error, /«page»/);
  assert.match((parseGraphQuery({ hubs: ["file", "plan"] }) as { error: string }).error, /^hubs: укажите один раз/);
  assert.match((parseGraphQuery({ deps: ["1", "1"] }) as { error: string }).error, /^deps: укажите один раз/);
});

test("GraphFullNodeSchema: хабы и новые поля; базовая схема хабы не принимает", () => {
  const hub = {
    key: "milestone:3",
    kind: "milestone",
    id: "3",
    label: "Первая",
    subtitle: "0.1",
    status: null,
    page_kind: null,
    link_kind: null,
    with_links: false,
    degree: 2,
    area: null,
    sprint: null,
    created: "2026-12-01 10:00:00",
    merged: null,
    cost: null,
    roadmap_kind: "version",
  };
  assert.deepEqual(GraphFullNodeSchema.parse(hub), hub);
  assert.equal(GraphNodeSchema.safeParse(hub).success, false);
  assert.equal(GraphFullNodeSchema.safeParse({ ...hub, roadmap_kind: "epic" }).success, false);
  const task = { ...hub, key: "task:SPR-1-A-X", kind: "task", id: "SPR-1-A-X", subtitle: null, status: "done", roadmap_kind: null, area: "A", sprint: 1, cost: 0.3 };
  assert.deepEqual(GraphNodeSchema.parse(task), task);
  const g = { nodes: [hub, task], edges: [{ kind: "milestone", from: "milestone:3", to: "task:SPR-1-A-X" }] };
  assert.deepEqual(ProjectGraphFullSchema.parse(g), g);
  assert.equal(ProjectGraphSchema.safeParse({ nodes: [task], edges: g.edges }).success, false);
  assert.equal(ProjectGraphFullSchema.safeParse({ ...g, edges: [{ kind: "ref", from: "a", to: "b" }] }).success, false);
});
