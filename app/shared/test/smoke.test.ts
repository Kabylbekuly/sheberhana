import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_NAME } from "../src/index.ts";

test("shared: APP_NAME", () => {
  assert.equal(APP_NAME, "sheberhana");
});
