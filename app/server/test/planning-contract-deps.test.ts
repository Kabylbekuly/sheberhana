import { test } from "node:test";
import assert from "node:assert/strict";
import type { Task } from "@sheberhana/shared";
import { contractDeps, withContractDeps } from "../src/planning/contract-deps.ts";

type T = Pick<Task, "id" | "area" | "parent_id" | "status" | "depends_on">;
const t = (id: string, area: string, parent: string | undefined, over: Partial<T> = {}): T => ({
  id,
  area,
  status: "draft",
  depends_on: [],
  ...(parent !== undefined ? { parent_id: parent } : {}),
  ...over,
});

test("несколько SHARED одного эпика: WEB и SERVER получают все, по порядку ID", () => {
  const tasks = [t("W", "WEB", "E"), t("V", "SERVER", "E"), t("S2", "SHARED", "E"), t("S1", "SHARED", "E")];
  const m = contractDeps(tasks);
  assert.deepEqual(m.get("W"), ["S1", "S2"]);
  assert.deepEqual(m.get("V"), ["S1", "S2"]);
  assert.equal(m.size, 2);
});

test("явные связи сохраняются, дублей нет, WEB→SERVER не вводится", () => {
  const tasks = [t("W", "WEB", "E", { depends_on: ["X", "S1"] }), t("V", "SERVER", "E"), t("S1", "SHARED", "E"), t("S2", "SHARED", "E")];
  const m = contractDeps(tasks);
  assert.deepEqual(m.get("W"), ["X", "S1", "S2"]);
  assert.deepEqual(m.get("V"), ["S1", "S2"]);
});

test("нет SHARED, корень, чужой эпик и прочие области — без изменений", () => {
  const tasks = [
    t("W", "WEB", "E"),
    t("R", "WEB", undefined),
    t("S", "SHARED", "Q"),
    t("D", "DOCS", "Q"),
    t("SS", "SHARED", undefined),
    t("W2", "WEB", "Z"),
  ];
  assert.equal(contractDeps(tasks).size, 0);
  assert.equal(withContractDeps(tasks), tasks);
});

test("сам SHARED не получает связей, себя не добавляет; old не считается", () => {
  const tasks = [t("S1", "SHARED", "E"), t("S2", "SHARED", "E"), t("V", "SERVER", "E"), t("S3", "SHARED", "E", { status: "old" })];
  const m = contractDeps(tasks);
  assert.deepEqual([...m.keys()], ["V"]);
  assert.deepEqual(m.get("V"), ["S1", "S2"]);
});

test("опубликованные не переписываются, опубликованный SHARED учитывается; идемпотентность", () => {
  const tasks = [t("S1", "SHARED", "E", { status: "done" }), t("W", "WEB", "E"), t("V", "SERVER", "E", { status: "new" })];
  const m = contractDeps(tasks);
  assert.deepEqual(m.get("W"), ["S1"]);
  assert.ok(!m.has("V"));
  const once = withContractDeps(tasks);
  assert.equal(contractDeps(once).size, 0);
  assert.deepEqual(once.find((x) => x.id === "W")!.depends_on, ["S1"]);
});

test("область без учёта регистра; исходные объекты не мутируются", () => {
  const w = t("W", "web", "E");
  const out = withContractDeps([w, t("S", "shared", "E")]);
  assert.deepEqual(out[0]!.depends_on, ["S"]);
  assert.deepEqual(w.depends_on, []);
});
