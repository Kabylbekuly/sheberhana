import { test } from "node:test";
import assert from "node:assert/strict";
import { RUN_FEED_TITLE_MAX, RunFeedItemSchema, RunFeedKindSchema, RunFeedSchema } from "../src/index.ts";

const item = { kind: "read", at: "2026-12-01 10:00:00", title: "прочитал 2 файла", text: "a.ts\nb.ts", count: 2, until: "2026-12-01 10:00:05", tool: "Read" };

test("RunFeedKindSchema: все виды ленты", () => {
  assert.deepEqual(RunFeedKindSchema.options, ["start", "think", "read", "search", "edit", "run", "ask", "note", "owner", "other", "end"]);
  assert.equal(RunFeedKindSchema.safeParse("step").success, false);
  assert.equal(RunFeedKindSchema.safeParse("owner").success, true);
});

test("RunFeedItemSchema: пункт с until и tool; без них — тоже; пустой text допустим", () => {
  assert.deepEqual(RunFeedItemSchema.parse(item), item);
  const { until: _u, tool: _t, ...bare } = item;
  assert.deepEqual(RunFeedItemSchema.parse({ ...bare, text: "" }), { ...bare, text: "" });
});

test("RunFeedItemSchema: отказ на перевод строки и длину заголовка, count < 1, время без секунд", () => {
  assert.equal(RunFeedItemSchema.safeParse({ ...item, title: "a\nb" }).success, false);
  assert.equal(RunFeedItemSchema.safeParse({ ...item, title: "" }).success, false);
  assert.equal(RunFeedItemSchema.safeParse({ ...item, title: "x".repeat(RUN_FEED_TITLE_MAX) }).success, true);
  assert.equal(RunFeedItemSchema.safeParse({ ...item, title: "x".repeat(RUN_FEED_TITLE_MAX + 1) }).success, false);
  assert.equal(RunFeedItemSchema.safeParse({ ...item, count: 0 }).success, false);
  assert.equal(RunFeedItemSchema.safeParse({ ...item, at: "2026-12-01 10:00" }).success, false);
  assert.equal(RunFeedItemSchema.safeParse({ ...item, until: "вчера" }).success, false);
});

test("RunFeedSchema: лента и пустая лента; bytes не отрицателен", () => {
  assert.deepEqual(RunFeedSchema.parse({ run_id: 1, items: [], truncated: false, bytes: 0 }), { run_id: 1, items: [], truncated: false, bytes: 0 });
  assert.equal(RunFeedSchema.parse({ run_id: 2, items: [item], truncated: true, bytes: 10 }).items.length, 1);
  assert.equal(RunFeedSchema.safeParse({ run_id: 1, items: [], truncated: false, bytes: -1 }).success, false);
  assert.equal(RunFeedSchema.safeParse({ run_id: 1, items: [] , bytes: 0 }).success, false);
});
