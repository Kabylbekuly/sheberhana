import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/index.ts";
import {
  activeLimitHits,
  clearLimitHit,
  engineRunStarts,
  engineWeekSnapshots,
  getLimitHit,
  latestWindowSnapshot,
  listLimitHits,
  saveLimitSnapshots,
  setLimitHit,
} from "../src/db/quota.ts";
import { sql as migrationSql } from "../src/db/migrations/20261210-spr-81-server-store_accounts.ts";
import { getRun, insertRun } from "../src/db/runs.ts";

const hit = (account_id?: string) => ({
  engine: "claude",
  ...(account_id ? { account_id } : {}),
  text: "лимит",
  time: "2026-12-10 10:00:00",
  until: "2026-12-10 15:00:00",
  until_known: true,
  project_id: 1,
  task_id: null,
  run_id: null,
  agent: "a",
});
const NOW = new Date(2026, 11, 10, 12, 0, 0);

test("отказы аккаунтов независимы; старый ключ — default", () => {
  const db = openDb(":memory:");
  setLimitHit(db, hit());
  setLimitHit(db, hit("work"));
  assert.equal(listLimitHits(db).length, 2);
  assert.ok(db.prepare("SELECT 1 FROM settings WHERE key = 'engine_limit_hit.claude'").get());
  clearLimitHit(db, "claude");
  assert.equal(getLimitHit(db, "claude"), undefined);
  assert.equal(getLimitHit(db, "claude", "work")?.account_id, "work");
  setLimitHit(db, hit());
  clearLimitHit(db, "claude", "work");
  assert.ok(getLimitHit(db, "claude"));
  assert.equal(getLimitHit(db, "claude", "work"), undefined);
  assert.equal(activeLimitHits(db, NOW).length, 1);
});

test("снимки и запуски раздельны по аккаунтам", () => {
  const db = openDb(":memory:");
  const w = [{ window: "seven_day", utilization: 0.9, resets_at: "2026-12-14 00:00:00" }];
  saveLimitSnapshots(db, "claude", null, w, "2026-12-10 09:00:00");
  saveLimitSnapshots(db, "claude", null, [{ ...w[0]!, utilization: 0.2 }], "2026-12-10 10:00:00", "work");
  assert.equal(latestWindowSnapshot(db, "claude", "seven_day", "2026-12-10 11:00:00")?.utilization, 0.9);
  assert.equal(latestWindowSnapshot(db, "claude", "seven_day", "2026-12-10 11:00:00", "work")?.utilization, 0.2);
  assert.equal(engineWeekSnapshots(db, "claude", "work").length, 1);
  assert.equal(engineWeekSnapshots(db, "claude", "other").length, 0);
});

test("account_id запуска переживает переоткрытие БД, у старых строк — default", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sh-accdb-"));
  const file = path.join(dir, "t.db");
  try {
    let db = openDb(file);
    db.prepare("INSERT INTO projects (name, path, created) VALUES ('p', '/tmp/p', '2026-12-10 10:00:00')").run();
    const base = { project_id: 1, task_id: "T", agent: "a", role: "worker" as const, engine: "claude", started: "2026-12-10 10:00:00" };
    const a = insertRun(db, base);
    const b = insertRun(db, { ...base, account_id: "work" });
    assert.equal(a.account_id, undefined);
    db.close();
    db = openDb(file);
    assert.equal(getRun(db, a.id)?.account_id, undefined);
    assert.equal(getRun(db, b.id)?.account_id, "work");
    assert.deepEqual(engineRunStarts(db, "claude", "2026-12-10 00:00:00"), ["2026-12-10 10:00:00"]);
    assert.deepEqual(engineRunStarts(db, "claude", "2026-12-10 00:00:00", "work"), ["2026-12-10 10:00:00"]);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("миграция добавляет account_id с default", () => {
  assert.match(migrationSql, /runs ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'/);
  assert.match(migrationSql, /limit_snapshots ADD COLUMN account_id TEXT NOT NULL DEFAULT 'default'/);
});
