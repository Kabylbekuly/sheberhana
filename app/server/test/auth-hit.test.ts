import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db/index.ts";
import { getLimitHit } from "../src/db/quota.ts";
import { authHit } from "../src/runner/auth-hit.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";
import type { Launch } from "../src/runner/worker-execute.ts";

// Слетевший вход: запуск записывает отказ движка kind "auth", удачный запуск того же движка его снимает.

const LOST = "session_changed: Your login credentials are no longer valid. Run /auth to sign in again.";
const run = (endError: string, usage?: Launch["usage"]): Launch => ({ exitCode: 1, usage, seconds: 3, endError, runId: 7 }) as Launch;

test("authHit: слетевший вход — отказ kind auth с причиной; удачный запуск снимает; лимит и прочие ошибки не трогает", () => {
  const db = openDb(":memory:");
  const ctx = { db, pid: 1, name: "dev-1" } as unknown as WorkerCtx;

  assert.equal(authHit(ctx, "qwen", run("какая-то ошибка"), "SPR-1-X-A"), null);
  assert.equal(getLimitHit(db, "qwen"), undefined);

  const why = authHit(ctx, "qwen", run(LOST), "SPR-1-X-A");
  assert.match(why ?? "", /вход в подписку qwen слетел.*отложены до входа/);
  const hit = getLimitHit(db, "qwen");
  assert.equal(hit?.kind, "auth");
  assert.equal(hit?.text, LOST);
  assert.equal(hit?.task_id, "SPR-1-X-A");
  assert.equal(hit?.until_known, false);

  // запуск без расхода (снова упал по-другому) отказ не снимает
  authHit(ctx, "qwen", run("timeout"), "SPR-1-X-B");
  assert.equal(getLimitHit(db, "qwen")?.kind, "auth");

  // запуск с расходом — вход жив, отказ снят
  const usage = { type: "usage", input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0 } as unknown as Launch["usage"];
  authHit(ctx, "qwen", { ...run(""), exitCode: 0, usage }, "SPR-1-X-B");
  assert.equal(getLimitHit(db, "qwen"), undefined);
});
