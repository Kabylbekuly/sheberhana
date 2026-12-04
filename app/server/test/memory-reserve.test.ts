import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiErrorSchema, MemorySettingsSchema, MIN_FREE_MB_MAX, MIN_FREE_MB_MIN } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { autoMinFreeMb, getMinFreeMb, getMinFreeSetting, getSetting, setMinFreeMb, setSetting } from "../src/db/settings.ts";
import { MEMORY_SETTINGS_PATH, admitBlocker, admitInput, memoryHint } from "../src/runner/capacity.ts";
import type { AdmitInput, MachineProbe } from "../src/runner/capacity.ts";
import { phoneAllowed } from "../src/token.ts";

// Запас памяти от объёма памяти машины, его настройка (GET/PUT /api/engines/memory) и подсказка в отказе.

const GB = 2 ** 30;
const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };

test("autoMinFreeMb: восьмая часть памяти кратно 256 МБ, от 1 до 4 ГБ", () => {
  assert.equal(autoMinFreeMb(4 * GB), 1024);
  assert.equal(autoMinFreeMb(8 * GB), 1024);
  assert.equal(autoMinFreeMb(16 * GB), 2048, "16 ГБ — прежние 2 ГБ");
  assert.equal(autoMinFreeMb(18 * GB), 2304);
  assert.equal(autoMinFreeMb(24 * GB), 3072);
  assert.equal(autoMinFreeMb(32 * GB), 4096);
  assert.equal(autoMinFreeMb(128 * GB), 4096);
});

test("getMinFreeMb: настройка владельца главнее; без неё и при неверной — от памяти машины; null снимает настройку", () => {
  const db = openDb(":memory:");
  assert.equal(getMinFreeMb(db, 8 * GB), 1024);
  assert.equal(getMinFreeMb(db, 32 * GB), 4096);
  assert.equal(getMinFreeSetting(db), undefined);
  setMinFreeMb(db, 1536);
  assert.equal(getMinFreeSetting(db), 1536);
  assert.equal(getMinFreeMb(db, 8 * GB), 1536);
  assert.equal(getMinFreeMb(db, 32 * GB), 1536);
  setMinFreeMb(db, null);
  assert.equal(getSetting(db, "min_free_mb"), undefined);
  assert.equal(getMinFreeMb(db, 8 * GB), 1024);
  setSetting(db, "min_free_mb", "-5");
  assert.equal(getMinFreeMb(db, 8 * GB), 1024, "неверное значение — по умолчанию");
});

test("отказ «ждёт памяти»: сколько памяти на машине, что делать и где поменять запас; без объёма — прежний текст", () => {
  const base: AdmitInput = { availableBytes: 2.3 * GB, load1: 0, cores: 8, minFreeMb: 2048, pendingAgents: 0, waitingFullChecks: 0 };
  const plain = admitBlocker(base);
  assert.equal(plain, "ждёт памяти: свободно 2.3 ГБ, нужно 2.5 ГБ (запас 2.0 ГБ)");
  const small = admitBlocker({ ...base, totalBytes: 8 * GB });
  assert.equal(small, `${plain}; на машине всего 8 ГБ памяти — закройте лишние программы или уменьшите запас: ${MEMORY_SETTINGS_PATH}`);
  const big = admitBlocker({ ...base, totalBytes: 16 * GB });
  assert.ok(big?.startsWith(`${plain}; на машине 16 ГБ памяти — закройте лишние программы`), String(big));
  assert.ok(!big?.includes("всего"));
  assert.ok(MEMORY_SETTINGS_PATH.includes("Настройки → Движки"));
  assert.equal(memoryHint(7.6 * GB), memoryHint(8 * GB), "объём округляется до гигабайта");
  // памяти хватает — отказа нет, подсказки тоже
  assert.equal(admitBlocker({ ...base, availableBytes: 4 * GB, totalBytes: 8 * GB }), null);
});

test("admitInput: запас по умолчанию — от памяти машины из показаний", () => {
  const db = openDb(":memory:");
  const probe = (total?: number): MachineProbe => ({
    availableBytes: () => 2 * GB,
    load1: () => 0,
    cores: () => 8,
    ...(total ? { totalBytes: () => total } : {}),
  });
  const counts = { pendingAgents: 0, waitingFullChecks: 0 };
  const small = admitInput(db, probe(8 * GB), counts);
  assert.equal(small.minFreeMb, 1024);
  assert.equal(small.totalBytes, 8 * GB);
  // 8 ГБ: 2 ГБ доступно, нужно 1 + 0.5 — пускает; на 16 ГБ запас 2 ГБ — нет
  assert.equal(admitBlocker(small), null);
  assert.ok(admitBlocker(admitInput(db, probe(16 * GB), counts))?.includes("на машине 16 ГБ памяти"));
  setMinFreeMb(db, 3072);
  assert.equal(admitInput(db, probe(8 * GB), counts).minFreeMb, 3072);
});

function mkApp(total = 8 * GB) {
  const db = openDb(":memory:");
  const machine: MachineProbe = { availableBytes: () => 2.3 * GB, load1: () => 0, cores: () => 8, totalBytes: () => total };
  const app = buildApp({ db, token: TOKEN, version: "t", machine });
  return { db, app };
}

test("GET /api/engines/memory: память машины, запас сейчас и по умолчанию, место агента", async (t) => {
  const { app } = mkApp();
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/engines/memory", headers: AUTH });
  assert.equal(res.statusCode, 200);
  const v = MemorySettingsSchema.parse(res.json());
  assert.deepEqual(v, {
    total_bytes: 8 * GB,
    available_bytes: Math.round(2.3 * GB),
    min_free_mb: 1024,
    auto_min_free_mb: 1024,
    custom: false,
    agent_mb: 512,
  });
  assert.equal((await app.inject({ method: "GET", url: "/api/engines/memory" })).statusCode, 401);
});

test("PUT /api/engines/memory: свой запас, возврат к умолчанию (null), неверное тело — 400 без записи", async (t) => {
  const { db, app } = mkApp(16 * GB);
  t.after(() => app.close());
  const put = (payload: unknown) => app.inject({ method: "PUT", url: "/api/engines/memory", headers: AUTH, payload: payload as object });
  let res = await put({ min_free_mb: 1536 });
  assert.equal(res.statusCode, 200);
  let v = MemorySettingsSchema.parse(res.json());
  assert.deepEqual([v.min_free_mb, v.auto_min_free_mb, v.custom], [1536, 2048, true]);
  assert.equal(getMinFreeMb(db, 16 * GB), 1536);
  for (const bad of [
    { min_free_mb: MIN_FREE_MB_MIN - 1 },
    { min_free_mb: MIN_FREE_MB_MAX + 1 },
    { min_free_mb: 1000.5 },
    { min_free_mb: "1024" },
    { min_free_mb: 1024, extra: 1 },
    {},
  ]) {
    res = await put(bad);
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
    assert.equal(ApiErrorSchema.parse(res.json()).error, "bad_request");
  }
  assert.equal(getMinFreeMb(db, 16 * GB), 1536, "неверные тела ничего не записали");
  res = await put({ min_free_mb: null });
  v = MemorySettingsSchema.parse(res.json());
  assert.deepEqual([v.min_free_mb, v.custom], [2048, false]);
  assert.equal(getMinFreeSetting(db), undefined);
});

test("телефону настройка памяти закрыта: ни чтение, ни запись", () => {
  assert.equal(phoneAllowed("GET", "/api/engines/memory"), false);
  assert.equal(phoneAllowed("PUT", "/api/engines/memory"), false);
});
