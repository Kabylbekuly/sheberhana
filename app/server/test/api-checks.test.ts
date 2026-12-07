import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CheckSlotStatsSchema, RunnerSchema } from "@sheberhana/shared";
import { z } from "zod";
import { openDb } from "../src/db/index.ts";
import { getCheckSlots, setSetting } from "../src/db/settings.ts";
import { buildApp } from "../src/api/app.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { runCheck } from "../src/runner/check.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

async function until(cond: () => Promise<boolean>, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error("не дождались условия");
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("GET /api/checks: токен, схема, пусто, идут и ждут по видам, лимиты из настроек", async (t) => {
  const db = openDb(":memory:");
  const fake = createFakeAdapter({ delayMs: 10 });
  const app = buildApp({ db, token: TOKEN, version: "1.0.0", engines: { fake, claude: fake }, pollMs: 20 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-api-checks-"));
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal((await app.inject({ method: "GET", url: "/api/checks" })).statusCode, 401);

  const get = async () => {
    const res = await app.inject({ method: "GET", url: "/api/checks", headers: auth });
    assert.equal(res.statusCode, 200);
    return CheckSlotStatsSchema.parse(res.json());
  };

  // пусто: умолчания лимитов — от числа ядер машины
  const fastDefault = Math.max(4, Math.floor(os.availableParallelism() / 2));
  assert.deepEqual(await get(), {
    full: { running: 0, waiting: 0, limit: Math.max(2, Math.floor(os.availableParallelism() / 5)) },
    fast: { running: 0, waiting: 0, limit: fastDefault },
    running: 0,
    waiting: 0,
  });

  // лимит меняется настройкой без перезапуска; повторный вызов отдаёт то же
  setSetting(db, "check_slots", "1");
  assert.equal((await get()).full.limit, 1);
  assert.deepEqual(await get(), await get());

  // одна полная идёт, вторая ждёт; быстрая идёт без очереди
  const limit = () => getCheckSlots(db, "full");
  const first = runCheck(dir, "sleep 0.4", { limit });
  const second = runCheck(dir, "true", { limit });
  const fast = runCheck(dir, "sleep 0.2", { kind: "fast", limit: () => getCheckSlots(db, "fast") });
  await until(async () => (await get()).fast.running === 1);
  const busy = await get();
  assert.deepEqual(busy.full, { running: 1, waiting: 1, limit: 1 });
  assert.deepEqual(busy.fast, { running: 1, waiting: 0, limit: fastDefault });
  assert.equal(busy.running, 2);
  assert.equal(busy.waiting, 1);

  assert.ok((await first).ok && (await second).ok && (await fast).ok);
  const idle = await get();
  assert.equal(idle.running, 0);
  assert.equal(idle.waiting, 0);

  // формат GET /api/runners не изменился — по-прежнему массив Runner
  const runners = await app.inject({ method: "GET", url: "/api/runners", headers: auth });
  assert.equal(runners.statusCode, 200);
  z.array(RunnerSchema).parse(runners.json());
  assert.ok(Array.isArray(runners.json()));
});
