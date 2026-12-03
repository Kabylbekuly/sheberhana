import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, UsageReconcileSchema } from "@sheberhana/shared";
import type { DatabaseSync } from "node:sqlite";
import { buildApp } from "../src/api/app.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import {
  diffPct,
  findCcusage,
  listReconcile,
  parseCcusageDaily,
  reconcileDue,
  reconcileUsage,
} from "../src/quota/reconcile.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const NOW = new Date(2026, 10, 29, 12, 0, 0);

// образец вывода `ccusage daily --json` (поля, которые сервис читает, плюс прочие для правдоподобия)
const SAMPLE = JSON.stringify({
  daily: [
    {
      date: "2026-11-27",
      inputTokens: 1200,
      outputTokens: 3400,
      cacheCreationTokens: 10,
      cacheReadTokens: 50000,
      totalTokens: 54610,
      totalCost: 2,
      modelsUsed: ["claude-opus-5-5"],
      modelBreakdowns: [{ modelName: "claude-opus-5-5", cost: 2 }],
    },
    { date: "2026-11-28", totalCost: 0, totalTokens: 0 },
    { date: "2026-11-29", totalCost: 4.5, totalTokens: 9000 },
    { date: "2026-11-01", totalCost: 99 },
  ],
  totals: { totalCost: 105.5 },
});

function tmpBin(t: { after: (fn: () => void) => void }, script: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-ccusage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (script !== null) {
    const file = path.join(dir, "ccusage");
    fs.writeFileSync(file, script, { mode: 0o755 });
  }
  return dir;
}

function addRun(db: DatabaseSync, pid: number, engine: string, started: string, cost: number): void {
  const r = insertRun(db, { project_id: pid, task_id: "T-1", agent: "dev-1", role: "worker", engine, started });
  finishRun(db, r.id, { finished: started, status: "done", exit_code: 0, seconds: 1 });
  insertUsage(db, {
    run_id: r.id, status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "m",
  });
}

function seeded(): DatabaseSync {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-reconcile" }), "2026-11-01 00:00").id;
  addRun(db, pid, "claude", "2026-11-27 10:00:00", 1.5);
  addRun(db, pid, "claude", "2026-11-27 23:59:59", 0.7);
  addRun(db, pid, "codex", "2026-11-27 11:00:00", 50); // другой движок — не в сверке claude
  addRun(db, pid, "claude", "2026-11-28 09:00:00", 0.3);
  addRun(db, pid, "claude", "2026-11-10 09:00:00", 8); // за пределами недели
  return db;
}

test("разбор ccusage daily --json: дни и цена, мусор пропускается", () => {
  const m = parseCcusageDaily(SAMPLE);
  assert.equal(m.get("2026-11-27"), 2);
  assert.equal(m.get("2026-11-29"), 4.5);
  assert.equal(m.size, 4);
  assert.equal(parseCcusageDaily(JSON.stringify({ daily: [{ date: "вчера", totalCost: 1 }, { date: "2026-11-02" }] })).size, 0);
  assert.deepEqual([...parseCcusageDaily('{"daily":[]}')], []);
  assert.throws(() => parseCcusageDaily("Error: no data"), /не JSON/);
  assert.throws(() => parseCcusageDaily("{}"), /нет массива daily/);
});

test("расхождение: проценты от ccusage, у ccusage 0 — null", () => {
  assert.equal(diffPct(2.2, 2), 10);
  assert.equal(diffPct(0, 4.5), -100);
  assert.equal(diffPct(0.3, 0), null);
});

test("поиск ccusage только в PATH: нет файла или не исполняемый — null", (t) => {
  const none = tmpBin(t, null);
  assert.equal(findCcusage(none), null);
  assert.equal(findCcusage(""), null);
  assert.equal(findCcusage(undefined), null);
  const dir = tmpBin(t, "#!/bin/sh\n");
  fs.chmodSync(path.join(dir, "ccusage"), 0o644);
  assert.equal(findCcusage(dir), null);
  const ok = tmpBin(t, "#!/bin/sh\n");
  assert.equal(findCcusage([none, ok].join(path.delimiter)), path.join(ok, "ccusage"));
});

test("сверка с поддельным выводом: строки по дням claude за неделю, повтор перезаписывает", async (t) => {
  const db = seeded();
  const dir = tmpBin(t, "#!/bin/sh\n");
  const calls: string[][] = [];
  const run = async (_bin: string, args: string[]) => {
    calls.push(args);
    return SAMPLE;
  };
  assert.equal(reconcileDue(db, NOW), true);
  const res = UsageReconcileSchema.parse(await reconcileUsage(db, { now: NOW, envPath: dir, run }));
  assert.deepEqual(calls, [["daily", "--json", "--since", "20261123"]]);
  assert.equal(res.available, true);
  assert.equal(res.drift, null);
  const rows = res.rows!.map(({ checked, ...r }) => r);
  assert.deepEqual(rows, [
    { day: "2026-11-29", engine: "claude", ours_usd: 0, ccusage_usd: 4.5, diff_pct: -100 },
    { day: "2026-11-28", engine: "claude", ours_usd: 0.3, ccusage_usd: 0, diff_pct: null },
    { day: "2026-11-27", engine: "claude", ours_usd: 2.2, ccusage_usd: 2, diff_pct: 10 },
  ]);
  assert.ok(res.rows!.every((r) => r.checked === "2026-11-29 12:00:00"));
  assert.equal(reconcileDue(db, NOW), false);
  assert.equal(reconcileDue(db, new Date(2026, 10, 30, 0, 5)), true);

  // повторный вызов: те же дни не дублируются, цена обновляется
  const later = new Date(2026, 10, 29, 18, 0, 0);
  const again = await reconcileUsage(db, {
    now: later,
    envPath: dir,
    run: async () => JSON.stringify({ daily: [{ date: "2026-11-27", totalCost: 2.2 }] }),
  });
  assert.equal(again.rows!.length, 3);
  const d27 = listReconcile(db).find((r) => r.day === "2026-11-27")!;
  assert.equal(d27.diff_pct, 0);
  assert.equal(d27.checked, "2026-11-29 18:00:00");
});

test("сверка: пустой расход и пустой вывод — строк нет", async (t) => {
  const db = openDb(":memory:");
  const res = await reconcileUsage(db, { now: NOW, envPath: tmpBin(t, "#!/bin/sh\n"), run: async () => '{"daily":[]}' });
  assert.deepEqual(res, { available: true, rows: [], drift: null });
});

test("сверка без ccusage в PATH — available: false, ccusage не вызывается, база не меняется", async (t) => {
  const db = seeded();
  let called = false;
  const res = await reconcileUsage(db, {
    now: NOW,
    envPath: tmpBin(t, null),
    run: async () => {
      called = true;
      return SAMPLE;
    },
  });
  assert.deepEqual(res, { available: false });
  assert.equal(called, false);
  assert.deepEqual(listReconcile(db), []);
});

test("сверка: ошибка разбора — исключение, прежние строки целы", async (t) => {
  const db = seeded();
  const dir = tmpBin(t, "#!/bin/sh\n");
  await reconcileUsage(db, { now: NOW, envPath: dir, run: async () => SAMPLE });
  await assert.rejects(reconcileUsage(db, { now: NOW, envPath: dir, run: async () => "oops" }), /не JSON/);
  assert.equal(listReconcile(db).length, 3);
});

test("сверка: два одновременных вызова запускают ccusage один раз", async (t) => {
  const db = seeded();
  const dir = tmpBin(t, "#!/bin/sh\n");
  let n = 0;
  const run = async () => {
    n += 1;
    await new Promise((r) => setTimeout(r, 10));
    return SAMPLE;
  };
  const [a, b] = await Promise.all([
    reconcileUsage(db, { now: NOW, envPath: dir, run }),
    reconcileUsage(db, { now: NOW, envPath: dir, run }),
  ]);
  assert.equal(n, 1);
  assert.deepEqual(a, b);
});

test("API: GET и POST /api/usage/reconcile с настоящим запуском поддельного ccusage из PATH", async (t) => {
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
  });
  // пустая база: дни запросов зависят от сегодняшней даты, свои запуски проверены выше с фиксированным now
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "t" });
  t.after(() => app.close());

  // без ccusage
  process.env.PATH = tmpBin(t, null);
  let res = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { available: false });
  res = await app.inject({ method: "POST", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { available: false });

  // поддельный ccusage печатает образец; дни берутся относительно сегодняшнего числа
  const today = new Date();
  const day = (back: number) => {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const out = JSON.stringify({ daily: [{ date: day(1), totalCost: 1.25 }] });
  const bin = tmpBin(t, `#!/bin/sh\n[ "$1 $2" = "daily --json" ] || exit 3\nprintf '%s' '${out}'\n`);
  process.env.PATH = `${bin}${path.delimiter}/bin${path.delimiter}/usr/bin`;
  res = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.deepEqual(res.json(), { available: true, rows: [], drift: null });
  res = await app.inject({ method: "POST", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(res.statusCode, 200);
  const body = UsageReconcileSchema.parse(res.json());
  assert.deepEqual(
    body.rows!.map((r) => [r.day, r.engine, r.ours_usd, r.ccusage_usd, r.diff_pct]),
    [[day(1), "claude", 0, 1.25, -100]],
  );
  assert.deepEqual(body.drift, {
    day: day(1),
    engine: "claude",
    ours_usd: 0,
    ccusage_usd: 1.25,
    diff_pct: -100,
    checked: body.rows![0]!.checked,
  });
  res = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.deepEqual(UsageReconcileSchema.parse(res.json()), body);

  // ccusage упал — 502 с текстом ошибки, прежние строки на месте
  const broken = tmpBin(t, "#!/bin/sh\necho 'нет логов' >&2\nexit 1\n");
  process.env.PATH = `${broken}${path.delimiter}/bin${path.delimiter}/usr/bin`;
  res = await app.inject({ method: "POST", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().error, "ccusage_failed");
  assert.match(res.json().message, /нет логов/);
  assert.equal(listReconcile(db).length, 1);
});

test("API: без токена — 401", async (t) => {
  const app = buildApp({ db: openDb(":memory:"), token: TOKEN, version: "t" });
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/usage/reconcile" });
  assert.equal(res.statusCode, 401);
});
