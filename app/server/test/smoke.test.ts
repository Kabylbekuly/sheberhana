import { test } from "node:test";
import assert from "node:assert/strict";

test("server: @sheberhana/shared is importable as .ts at runtime", async () => {
  const shared = await import("@sheberhana/shared");
  assert.equal(shared.APP_NAME, "sheberhana");
});
