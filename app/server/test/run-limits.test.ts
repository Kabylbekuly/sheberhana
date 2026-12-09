import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, RUN_MAX_MIN_MAX, RUN_SILENT_MIN_MAX, RunLimitsSchema } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { getRunLimitSetting, getRunMaxMin, getRunSilentLimitMin, getSetting, setRunLimit } from "../src/db/settings.ts";
import type { MachineProbe } from "../src/runner/capacity.ts";
import { phoneAllowed } from "../src/token.ts";

// Пределы сторожа запуска на сайте (GET/PUT /api/engines/run-limits) и состояние машины рядом с ними.

const GB = 2 ** 30;
const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function mkApp(over: Partial<MachineProbe> = {}) {
  const db = openDb(":memory:");
  const machine: MachineProbe = {
    availableBytes: () => 8 * GB,
    load1: () => 3.5,
    cores: () => 12,
    pressure: () => "normal",
    swap: () => ({ usedBytes: 3 * GB, totalBytes: 5 * GB }),
    ...over,
  };
  const app = buildApp({ db, token: TOKEN, version: "t", machine });
  return { db, app };
}

test("setRunLimit: свой предел, 0 — выключен, null снимает настройку", () => {
  const db = openDb(":memory:");
  assert.equal(getRunLimitSetting(db, "run_silent_min"), undefined);
  setRunLimit(db, "run_silent_min", 40);
  setRunLimit(db, "run_max_min", 0);
  assert.equal(getRunSilentLimitMin(db), 40);
  assert.equal(getRunMaxMin(db), 0);
  setRunLimit(db, "run_silent_min", null);
  assert.equal(getSetting(db, "run_silent_min"), undefined);
  assert.equal(getRunSilentLimitMin(db), 25);
});

test("GET /api/engines/run-limits: пределы, умолчания и состояние машины", async (t) => {
  const { app } = mkApp();
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/engines/run-limits", headers: AUTH });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(RunLimitsSchema.parse(res.json()), {
    run_silent_min: 25,
    run_max_min: 120,
    default_silent_min: 25,
    default_max_min: 120,
    custom_silent: false,
    custom_max: false,
    // живая сессия агента ждёт ответа владельца (окно «Терминал»): по умолчанию 30 мин
    live_wait_min: 30,
    default_live_wait_min: 30,
    custom_live_wait: false,
    machine: { load1: 3.5, cores: 12, load_limit: 24, pressure: "normal", swap_used_bytes: 3 * GB, swap_total_bytes: 5 * GB, overloaded: null },
  });
  assert.equal((await app.inject({ method: "GET", url: "/api/engines/run-limits" })).statusCode, 401);
});

test("GET /api/engines/run-limits: перегруженная машина — причина в ответе", async (t) => {
  const { app } = mkApp({ pressure: () => "critical" });
  t.after(() => app.close());
  const v = RunLimitsSchema.parse((await app.inject({ method: "GET", url: "/api/engines/run-limits", headers: AUTH })).json());
  assert.match(v.machine.overloaded ?? "", /^давление памяти критическое/);
});

test("PUT /api/engines/run-limits: каждый предел отдельно, null — по умолчанию, неверное тело — 400 без записи", async (t) => {
  const { db, app } = mkApp();
  t.after(() => app.close());
  const put = (payload: unknown) => app.inject({ method: "PUT", url: "/api/engines/run-limits", headers: AUTH, payload: payload as object });
  let res = await put({ run_silent_min: 45 });
  assert.equal(res.statusCode, 200);
  let v = RunLimitsSchema.parse(res.json());
  assert.deepEqual([v.run_silent_min, v.custom_silent, v.run_max_min, v.custom_max], [45, true, 120, false]);
  res = await put({ run_max_min: 0 });
  v = RunLimitsSchema.parse(res.json());
  assert.deepEqual([v.run_silent_min, v.run_max_min, v.custom_max], [45, 0, true], "0 — предел выключен, тишина не тронута");
  for (const bad of [
    { run_silent_min: -1 },
    { run_silent_min: RUN_SILENT_MIN_MAX + 1 },
    { run_max_min: RUN_MAX_MIN_MAX + 1 },
    { run_silent_min: 2.5 },
    { run_max_min: "60" },
    { run_silent_min: 30, extra: 1 },
  ]) {
    res = await put(bad);
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
    assert.equal(ApiErrorSchema.parse(res.json()).error, "bad_request");
  }
  assert.deepEqual([getRunSilentLimitMin(db), getRunMaxMin(db)], [45, 0], "неверные тела ничего не записали");
  res = await put({ run_silent_min: null, run_max_min: null });
  v = RunLimitsSchema.parse(res.json());
  assert.deepEqual([v.run_silent_min, v.custom_silent, v.run_max_min, v.custom_max], [25, false, 120, false]);
});

test("телефону пределы сторожа закрыты: ни чтение, ни запись", () => {
  assert.equal(phoneAllowed("GET", "/api/engines/run-limits"), false);
  assert.equal(phoneAllowed("PUT", "/api/engines/run-limits"), false);
});
