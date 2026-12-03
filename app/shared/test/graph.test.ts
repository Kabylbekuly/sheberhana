import { test } from "node:test";
import assert from "node:assert/strict";
import { GRAPH_NODE_KINDS, GraphNodeSchema, ProjectGraphSchema, parseGraphQuery } from "@sheberhana/shared";

test("parseGraphQuery: по умолчанию все виды и без сирот", () => {
  assert.deepEqual(parseGraphQuery({}), { kinds: ["page", "task", "agent", "ghost"], orphans: false });
  assert.deepEqual(GRAPH_NODE_KINDS, ["page", "task", "agent", "ghost"]);
  assert.deepEqual(parseGraphQuery({ kinds: "" }), { kinds: [...GRAPH_NODE_KINDS], orphans: false });
});

test("parseGraphQuery: kinds через запятую без повторов, orphans 1/true/yes", () => {
  assert.deepEqual(parseGraphQuery({ kinds: "page, task,page", orphans: "1" }), { kinds: ["page", "task"], orphans: true });
  assert.equal((parseGraphQuery({ orphans: "true" }) as { orphans: boolean }).orphans, true);
  assert.equal((parseGraphQuery({ orphans: "YES" }) as { orphans: boolean }).orphans, true);
  assert.equal((parseGraphQuery({ orphans: "0" }) as { orphans: boolean }).orphans, false);
  const bad = parseGraphQuery({ kinds: "page,people" });
  assert.ok("error" in bad && /people/.test(bad.error));
});

test("ProjectGraphSchema: узлы и рёбра", () => {
  const node = {
    key: "page:1",
    kind: "page",
    id: "1",
    label: "Архитектура",
    subtitle: null,
    status: null,
    page_kind: "free",
    link_kind: null,
    with_links: false,
    degree: 1,
  };
  const ghost = { ...node, key: "ghost:page:нет", kind: "ghost", id: "Нет", label: "Нет", page_kind: null, link_kind: "page" };
  const g = { nodes: [node, ghost], edges: [{ kind: "link", from: "page:1", to: "ghost:page:нет" }] };
  assert.deepEqual(ProjectGraphSchema.parse(g), g);
  assert.equal(GraphNodeSchema.safeParse({ ...node, kind: "people" }).success, false);
  assert.equal(GraphNodeSchema.safeParse({ ...node, degree: -1 }).success, false);
  assert.equal(ProjectGraphSchema.safeParse({ ...g, edges: [{ kind: "ref", from: "a", to: "b" }] }).success, false);
});
