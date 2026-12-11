import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, CreateProjectSchema, DEFAULT_RELIABILITY_SETTINGS, EngineReliabilitySchema, ReliabilitySettingsSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { getReliabilitySettings } from "../src/db/fallback.ts";
import { insertProject } from "../src/db/projects.ts";
import { addEvent, insertTask } from "../src/db/tasks.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const T0 = "2026-11-25 10:00";
const ViewSchema = {
  parse(v: { settings: unknown; items: unknown[] }) {
    assert.deepEqual(Object.keys(v).sort(), ["items", "settings"]);
    return { settings: ReliabilitySettingsSchema.parse(v.settings), items: v.items.map((i) => EngineReliabilitySchema.parse(i)) };
  },
};

function mk() {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-rel-api" }), T0).id;
  // три запуска codex/gpt-a: два вышли, не закрыв задачу, один удачный
  for (let i = 0; i < 3; i++) {
    const id = `SPR-1-SERVER-T${i}`;
    insertTask(db, {
      id, project_id: pid, title: "Заголовок", sprint: 1, area: "SERVER", priority: "P1", status: "new",
      branch: `task/${id}`, scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
    }, "");
    const r = insertRun(db, { project_id: pid, task_id: id, agent: "auto-1", role: "worker", engine: "codex", model: "gpt-a", started: "2026-11-25 10:00:00" });
    finishRun(db, r.id, { finished: "2026-11-25 10:01:00", status: "ok", exit_code: 0, seconds: 60 });
    if (i < 2) addEvent(db, pid, id, "2026-11-25 10:01", "sheber", "auto-1 завершился, не закрыв задачу");
  }
  const app = buildApp({ db, token: TOKEN, version: "t", engines: { claude: createFakeAdapter() } });
  return { app, db };
}

test("GET /api/engines/reliability — настройки по умолчанию и строки по движку и паре", async () => {
  const { app } = mk();
  const res = await app.inject({ method: "GET", url: "/api/engines/reliability", headers: AUTH });
  assert.equal(res.statusCode, 200);
  const v = ViewSchema.parse(res.json());
  assert.deepEqual(v.settings, DEFAULT_RELIABILITY_SETTINGS);
  assert.deepEqual(v.items.map((r) => [r.engine, r.model, r.runs, r.failures, r.source]), [
    ["codex", "", 3, 2, "too_few"],
    ["codex", "gpt-a", 3, 2, "too_few"],
  ]);
  await app.close();
});

test("GET без токена — 401", async () => {
  const { app } = mk();
  const res = await app.inject({ method: "GET", url: "/api/engines/reliability" });
  assert.equal(res.statusCode, 401);
  await app.close();
});

test("PUT /api/engines/reliability/settings сохраняет и отдаёт пересчитанные строки", async () => {
  const { app, db } = mk();
  const payload = { window: 10, min_runs: 3, max_failure_share: 0.5, overrides: { "claude/opus": "unreliable" } };
  const res = await app.inject({ method: "PUT", url: "/api/engines/reliability/settings", headers: AUTH, payload });
  assert.equal(res.statusCode, 200);
  const v = ViewSchema.parse(res.json());
  assert.deepEqual(v.settings, payload);
  assert.deepEqual(getReliabilitySettings(db), payload);
  const pair = v.items.find((r) => r.engine === "codex" && r.model === "gpt-a")!;
  assert.deepEqual([pair.unreliable, pair.source], [true, "auto"], "2 из 3 > 0.5 при min_runs 3");
  const claude = v.items.find((r) => r.engine === "claude" && r.model === "opus")!;
  assert.deepEqual([claude.runs, claude.unreliable, claude.source], [0, true, "override"]);

  // поля по умолчанию дополняются схемой
  const res2 = await app.inject({ method: "PUT", url: "/api/engines/reliability/settings", headers: AUTH, payload: { window: 30 } });
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(getReliabilitySettings(db), { ...DEFAULT_RELIABILITY_SETTINGS, window: 30 });
  await app.close();
});

test("PUT с неверным телом — 400 с причиной, прежние настройки не меняются", async () => {
  const { app, db } = mk();
  const before = { window: 10, min_runs: 3, max_failure_share: 0.5, overrides: {} };
  assert.equal((await app.inject({ method: "PUT", url: "/api/engines/reliability/settings", headers: AUTH, payload: before })).statusCode, 200);

  const bad = await app.inject({ method: "PUT", url: "/api/engines/reliability/settings", headers: AUTH, payload: { max_failure_share: 2 } });
  assert.equal(bad.statusCode, 400);
  const e = ApiErrorSchema.parse(bad.json());
  assert.equal(e.error, "bad_request");
  assert.match(e.message, /^Неверные поля — max_failure_share: /);
  assert.deepEqual(getReliabilitySettings(db), before);

  const badKey = await app.inject({ method: "PUT", url: "/api/engines/reliability/settings", headers: AUTH, payload: { overrides: { "Bad Key": "unreliable" } } });
  assert.equal(badKey.statusCode, 400);
  assert.match(ApiErrorSchema.parse(badKey.json()).message, /^Неверные поля — overrides/);
  assert.deepEqual(getReliabilitySettings(db), before);
  await app.close();
});

test("GET отдаёт rule у каждого элемента; пара только с запусками техлида тоже в списке", async () => {
  const { app, db } = mk();
  const pid = 1;
  // свежие запуски: 20 у qwen/qwen4-max (5 вышли, не закрыв) и один запуск техлида у claude/opus
  const d = new Date(Date.now() - 2 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const started = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
  for (let i = 0; i < 20; i++) {
    const id = `SPR-1-SERVER-Q${i}`;
    insertTask(db, {
      id, project_id: pid, title: "Заголовок", sprint: 1, area: "SERVER", priority: "P1", status: "new",
      branch: `task/${id}`, scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0,
    }, "");
    const r = insertRun(db, { project_id: pid, task_id: id, agent: "auto-1", role: "worker", engine: "qwen", model: "qwen4-max", started });
    finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 0 });
    if (i < 5) addEvent(db, pid, id, started.slice(0, 16), "sheber", "auto-1 завершился, не закрыв задачу");
  }
  const lead = insertRun(db, { project_id: pid, task_id: null, agent: "lead", role: "lead", engine: "claude", model: "opus", started });
  finishRun(db, lead.id, { finished: started, status: "ok", exit_code: 0, seconds: 0 });
  insertUsage(db, { run_id: lead.id, status: "success", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0, model: "m" });

  const res = await app.inject({ method: "GET", url: "/api/engines/reliability", headers: AUTH });
  assert.equal(res.statusCode, 200);
  const v = ViewSchema.parse(res.json());
  assert.deepEqual(v.items.map((r) => `${r.engine}/${r.model}`), ["claude/opus", "codex/", "codex/gpt-a", "qwen/", "qwen/qwen4-max"]);
  for (const r of v.items) assert.ok(r.rule, `rule у ${r.engine}/${r.model}`);
  const rule = (engine: string, model: string) => v.items.find((r) => r.engine === engine && r.model === model)!.rule;
  assert.deepEqual(rule("qwen", "qwen4-max"), { days: 7, runs: 20, failures: 5, share: 0.25, off: true, probe_due: false });
  // запуски codex старше окна правила; строка движка целиком — не пара правила
  const none = { days: 7, runs: 0, failures: 0, share: 0, off: false, probe_due: false };
  assert.deepEqual([rule("codex", "gpt-a"), rule("qwen", "")], [none, none]);
  const opus = v.items.find((r) => r.engine === "claude")!;
  assert.deepEqual([opus.runs, opus.source, opus.rule], [0, "too_few", { ...none, runs: 1 }]);

  // настройки правила и ручная пометка «reliable» действуют на rule
  const payload = { overrides: { "qwen/qwen4-max": "reliable" }, fail_rule: { enabled: true, days: 3, min_runs: 20, max_failure_share: 0.2 } };
  const put = await app.inject({ method: "PUT", url: "/api/engines/reliability/settings", headers: AUTH, payload });
  assert.equal(put.statusCode, 200);
  const q = ViewSchema.parse(put.json()).items.find((r) => r.engine === "qwen" && r.model === "qwen4-max")!;
  assert.deepEqual(q.rule, { days: 3, runs: 20, failures: 5, share: 0.25, off: false, probe_due: false });
  await app.close();
});
