import { test } from "node:test";
import assert from "node:assert/strict";
import { NESTED_SKIP_REASON, nestedSkip } from "./nested.ts";

test("nestedSkip: внутри песочницы — пропуск с причиной; снаружи и с SHEBER_RUN_NESTED=1 — запуск", () => {
  assert.equal(nestedSkip({ SHEBERHANA_SANDBOXED: "1" }), NESTED_SKIP_REASON);
  assert.equal(nestedSkip({}), false);
  assert.equal(nestedSkip({ SHEBERHANA_SANDBOXED: "0" }), false);
  assert.equal(nestedSkip({ SHEBERHANA_SANDBOXED: "1", SHEBER_RUN_NESTED: "1" }), false);
  assert.equal(nestedSkip({ SHEBERHANA_SANDBOXED: "1", SHEBER_RUN_NESTED: "0" }), NESTED_SKIP_REASON);
});
