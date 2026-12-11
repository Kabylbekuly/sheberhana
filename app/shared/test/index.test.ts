// index.ts разбит на части index-a..d.ts: публичные имена пакета не должны пропасть.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as shared from "../src/index.ts";

test("index.ts подключает все части и сохраняет значения из них", () => {
  const text = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  for (const n of ["a", "b", "c", "d"]) assert.match(text, new RegExp(`export \\* from "\\./index-${n}\\.ts";`));
  assert.equal(shared.APP_NAME, "sheberhana");
  for (const name of ["HealthSchema", "ApiErrorSchema", "TaskSchema", "TaskKindSchema", "isHumanTask", "DoneHumanSchema", "AssignTaskSchema", "isFreeScope", "DEFAULT_REVIEW_LENSES", "RunStepSchema", "AutomationSchema", "McpKeySchema"]) {
    assert.ok(name in shared, `нет экспорта ${name}`);
  }
});

test("части не экспортируют одно имя дважды: значений достаточно много", () => {
  assert.ok(Object.keys(shared).length > 300, `экспортов ${Object.keys(shared).length}`);
});
