import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, CreateProjectSchema, DEFAULT_ENGINE_LIMIT, QuotaSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { parseSecond } from "../src/quota/compute.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function mk() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "t", engines: { fake: createFakeAdapter() } });
  return { db, app };
}

type App = ReturnType<typeof mk>["app"];

const get = (app: App, url: string) => app.inject({ method: "GET", url, headers: AUTH });
const put = (app: App, url: string, payload: unknown) =>
  app.inject({ method: "PUT", url, headers: AUTH, payload: payload as Record<string, unknown> });

const CLAUDE = { ...DEFAULT_ENGINE_LIMIT, window_hours: 5, window_tokens: 1000 };

test("лимиты: пусто, запись и чтение", async () => {
  const { app } = mk();
  const res = await get(app, "/api/limits");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { engines: {} });
  const saved = await put(app, "/api/limits", { engines: { claude: CLAUDE } });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.json(), { engines: { claude: CLAUDE } });
  assert.deepEqual((await get(app, "/api/limits")).json(), { engines: { claude: CLAUDE } });
});

test("лимиты: чужой движок и неверное окно — 400, ничего не сохраняется", async () => {
  const { app } = mk();
  let res = await put(app, "/api/limits", { engines: { nope: CLAUDE } });
  assert.equal(res.statusCode, 400);
  assert.match(ApiErrorSchema.parse(res.json()).message, /Движка nope нет в сервисе/);
  res = await put(app, "/api/limits", { engines: { claude: { ...CLAUDE, window_hours: 0 } } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual((await get(app, "/api/limits")).json(), { engines: {} });
});

test("лимиты: движок сервиса принимается", async () => {
  const { app } = mk();
  const res = await put(app, "/api/limits", { engines: { fake: CLAUDE } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { engines: { fake: CLAUDE } });
});

test("запас: три движка по порядку и расход claude", async () => {
  const { db, app } = mk();
  const empty = QuotaSchema.parse((await get(app, "/api/quota")).json());
  assert.deepEqual(empty.engines.map((e) => e.engine), ["claude", "codex", "antigravity"]);

  await put(app, "/api/limits", { engines: { claude: CLAUDE } });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-quota-p" }), "2026-01-01 00:00").id;
  const started = nowSecond(new Date(Date.now() - 3600_000));
  const r = insertRun(db, { project_id: pid, task_id: "T-1", agent: "dev-1", role: "worker", engine: "claude", started });
  finishRun(db, r.id, { finished: started, status: "done", exit_code: 0, seconds: 1 });
  insertUsage(db, {
    run_id: r.id, status: "ok", turns: 1, input: 400, output: 500, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m",
  });

  const q = QuotaSchema.parse((await get(app, "/api/quota")).json());
  assert.deepEqual(q.engines.map((e) => e.engine), ["claude", "codex", "antigravity"]);
  const w = q.engines[0]!.window;
  assert.equal(w.spent_tokens, 900);
  assert.equal(w.left_tokens, 100);
  assert.equal(w.level, "warn");
  assert.equal(w.resets_at, nowSecond(new Date(parseSecond(started).getTime() + 5 * 3600_000)));
});

test("без токена — 401", async () => {
  const { app } = mk();
  for (const url of ["/api/limits", "/api/quota"]) assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ method: "PUT", url: "/api/limits", payload: { engines: {} } })).statusCode, 401);
});
