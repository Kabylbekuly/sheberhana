import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  ApiErrorSchema,
  AttentionListSchema,
  COST_DRIFT_MIN_USD,
  COST_DRIFT_PCT,
  CreateProjectSchema,
  CreateTaskSchema,
  UsageReconcileSchema,
} from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { USER_COOKIE } from "../src/auth/guard.ts";
import { issueLoginCode } from "../src/auth/sessions.ts";
import { createUser, ensureProjectMember } from "../src/db/users.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listAttention } from "../src/overview/attention.ts";
import { costDrift, costDriftItems } from "../src/quota/drift.ts";
import { reconcileState } from "../src/quota/reconcile.ts";

const TOKEN = "t".repeat(64);
const AUTH = { authorization: `Bearer ${TOKEN}` };
const USER_HOST = "mac.tail1234.ts.net";
const NOW = new Date(2026, 11, 1, 12, 0, 0); // 2026-12-01 12:00:00

function putReconcile(
  db: DatabaseSync,
  row: {
    day: string;
    engine?: string;
    ours_usd: number;
    ccusage_usd: number;
    diff_pct: number | null;
    checked?: string;
  },
): void {
  db.prepare(
    `INSERT INTO usage_reconcile (day, engine, ours_usd, ccusage_usd, diff_pct, checked)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (day, engine) DO UPDATE SET ours_usd = excluded.ours_usd, ccusage_usd = excluded.ccusage_usd,
       diff_pct = excluded.diff_pct, checked = excluded.checked`,
  ).run(
    row.day,
    row.engine ?? "claude",
    row.ours_usd,
    row.ccusage_usd,
    row.diff_pct,
    row.checked ?? "2026-12-01 09:30:00",
  );
}

function tmpBin(t: { after: (fn: () => void) => void }, script: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-drift-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (script !== null) {
    fs.writeFileSync(path.join(dir, "ccusage"), script, { mode: 0o755 });
  }
  return dir;
}

function localDayOffset(base: Date, deltaDays: number): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

test("константы порогов и вчера +15% при разнице $1.50 → drift и пункт cost_drift со всеми полями", () => {
  assert.equal(COST_DRIFT_PCT, 10);
  assert.equal(COST_DRIFT_MIN_USD, 0.5);

  const db = openDb(":memory:");
  putReconcile(db, {
    day: "2026-11-30",
    ours_usd: 11.5,
    ccusage_usd: 10,
    diff_pct: 15,
    checked: "2026-12-01 08:15:20",
  });

  const d = costDrift(db, NOW);
  assert.deepEqual(d, {
    day: "2026-11-30",
    engine: "claude",
    ours_usd: 11.5,
    ccusage_usd: 10,
    diff_pct: 15,
    checked: "2026-12-01 08:15:20",
  });

  const { items } = listAttention(db, { runners: [], now: NOW });
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    kind: "cost_drift",
    project_id: 0,
    project_name: "",
    task_id: null,
    title: null,
    text: "цена 30.11.2026 расходится с ccusage: у нас $11.50, ccusage $10.00 (+15%)",
    time: "2026-12-01 08:15:20",
    who: "ccusage",
    engine: "claude",
    cost_day: "2026-11-30",
    ours_usd: 11.5,
    ccusage_usd: 10,
    diff_pct: 15,
  });
});

test("отрицательное расхождение форматируется с минусом «−» и десятыми долями процента", () => {
  const db = openDb(":memory:");
  putReconcile(db, {
    day: "2026-11-30",
    ours_usd: 12.4,
    ccusage_usd: 15.1,
    diff_pct: -17.9,
    checked: "2026-12-01 09:00:00",
  });

  const items = costDriftItems(db, { now: NOW });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.text, "цена 30.11.2026 расходится с ccusage: у нас $12.40, ccusage $15.10 (−17.9%)");
});

test("порог процентов: 9% и ровно ±10% → нет; 10.1% → есть", () => {
  const db = openDb(":memory:");

  putReconcile(db, { day: "2026-11-30", ours_usd: 10.9, ccusage_usd: 10, diff_pct: 9 });
  assert.equal(costDrift(db, NOW), null);
  assert.deepEqual(costDriftItems(db, { now: NOW }), []);

  putReconcile(db, { day: "2026-11-30", ours_usd: 11, ccusage_usd: 10, diff_pct: 10 });
  assert.equal(costDrift(db, NOW), null);

  putReconcile(db, { day: "2026-11-30", ours_usd: 9, ccusage_usd: 10, diff_pct: -10 });
  assert.equal(costDrift(db, NOW), null);

  putReconcile(db, { day: "2026-11-30", ours_usd: 11.01, ccusage_usd: 10, diff_pct: 10.1 });
  assert.equal(costDrift(db, NOW)?.diff_pct, 10.1);
});

test("порог $0.50: 50% но разница $0.30 → нет; $0.49 → нет; ровно $0.50 (0.7 − 0.2 в binary float) → есть", () => {
  const db = openDb(":memory:");

  putReconcile(db, { day: "2026-11-30", ours_usd: 0.9, ccusage_usd: 0.6, diff_pct: 50 });
  assert.equal(costDrift(db, NOW), null);
  assert.deepEqual(costDriftItems(db, { now: NOW }), []);

  putReconcile(db, { day: "2026-11-30", ours_usd: 0.69, ccusage_usd: 0.2, diff_pct: 245 });
  assert.equal(costDrift(db, NOW), null);

  // 0.7 - 0.2 === 0.49999999999999994 в IEEE 754 — округление до 6 знаков не должно отбрасывать границу $0.50
  putReconcile(db, { day: "2026-11-30", ours_usd: 0.7, ccusage_usd: 0.2, diff_pct: 250 });
  const d = costDrift(db, NOW);
  assert.ok(d);
  assert.equal(d.ours_usd, 0.7);
  assert.equal(d.ccusage_usd, 0.2);
});

test("только сегодня → нет; вчера сошлось при позавчерашнем расхождении → нет; окно 7 дней", () => {
  const db = openDb(":memory:");

  // только сегодняшняя строка (неполный день)
  putReconcile(db, { day: "2026-12-01", ours_usd: 20, ccusage_usd: 5, diff_pct: 300 });
  assert.equal(costDrift(db, NOW), null);
  assert.deepEqual(listAttention(db, { runners: [], now: NOW }).items, []);

  // строка старше 7 дней (8 дней назад: 2026-11-23) → нет
  putReconcile(db, { day: "2026-11-23", ours_usd: 20, ccusage_usd: 5, diff_pct: 300 });
  assert.equal(costDrift(db, NOW), null);

  // строка ровно 7 дней назад (2026-11-24) → в окне, пока нет более свежего полного дня
  putReconcile(db, { day: "2026-11-24", ours_usd: 20, ccusage_usd: 5, diff_pct: 300 });
  assert.equal(costDrift(db, NOW)?.day, "2026-11-24");

  // более свежий полный день (вчера 2026-11-30) сходится → старое расхождение больше не поднимается
  putReconcile(db, { day: "2026-11-30", ours_usd: 10.5, ccusage_usd: 10, diff_pct: 5 });
  assert.equal(costDrift(db, NOW), null);
  assert.deepEqual(listAttention(db, { runners: [], now: NOW }).items, []);
});

test("два движка за один день: первый по engine сходится, второй расходится → drift второго; оба → первый", () => {
  const db = openDb(":memory:");

  putReconcile(db, { day: "2026-11-30", engine: "claude", ours_usd: 10.5, ccusage_usd: 10, diff_pct: 5 });
  putReconcile(db, {
    day: "2026-11-30",
    engine: "codex",
    ours_usd: 13,
    ccusage_usd: 10,
    diff_pct: 30,
    checked: "2026-12-01 09:45:00",
  });
  assert.deepEqual(costDrift(db, NOW), {
    day: "2026-11-30",
    engine: "codex",
    ours_usd: 13,
    ccusage_usd: 10,
    diff_pct: 30,
    checked: "2026-12-01 09:45:00",
  });
  const items = costDriftItems(db, { now: NOW });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.engine, "codex");

  // оба движка расходятся → берётся первый по engine (claude), а не последний вставленный
  putReconcile(db, { day: "2026-11-30", engine: "claude", ours_usd: 12, ccusage_usd: 10, diff_pct: 20 });
  assert.equal(costDrift(db, NOW)?.engine, "claude");
});

test("ccusage $0: наша $2 и $0.50 → drift с diff_pct: null и текстом без скобок; наша $0.49 → нет", () => {
  const db = openDb(":memory:");

  putReconcile(db, { day: "2026-11-30", ours_usd: 0.49, ccusage_usd: 0, diff_pct: null });
  assert.equal(costDrift(db, NOW), null);

  putReconcile(db, { day: "2026-11-30", ours_usd: 0.5, ccusage_usd: 0, diff_pct: null });
  assert.equal(costDrift(db, NOW)?.diff_pct, null);

  putReconcile(db, { day: "2026-11-30", ours_usd: 2, ccusage_usd: 0, diff_pct: null });
  const d = costDrift(db, NOW);
  assert.ok(d);
  assert.equal(d.diff_pct, null);
  assert.equal(d.ours_usd, 2);
  assert.equal(d.ccusage_usd, 0);

  const items = costDriftItems(db, { now: NOW });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.diff_pct, null);
  assert.equal(items[0]!.text, "цена 30.11.2026 расходится с ccusage: у нас $2.00, ccusage $0.00");
});

test("фильтр по проекту убирает cost_drift; в общем списке стоит по рангу между question и stalled", () => {
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-12-01 10:00" });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha" }), "2026-11-01 00:00").id;

  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-Q", title: "Вопрос", scope: ["a.ts"] }));
  board.take(pid, "SPR-1-A-Q", "auto-1");
  board.hold(pid, "SPR-1-A-Q", "как делать?", "agent");

  board.create(pid, CreateTaskSchema.parse({ id: "SPR-1-A-S", title: "Сбой", scope: ["b.ts"] }));
  board.take(pid, "SPR-1-A-S", "auto-2");
  board.hold(pid, "SPR-1-A-S", "auto-2 завершился, не закрыв задачу", "auto");

  putReconcile(db, { day: "2026-11-30", ours_usd: 15, ccusage_usd: 10, diff_pct: 50 });

  assert.deepEqual(costDriftItems(db, { project: pid, now: NOW }), []);

  const all = listAttention(db, { runners: [], now: NOW }).items;
  assert.deepEqual(
    all.map((i) => i.kind),
    ["question", "cost_drift", "stalled"],
  );

  const onlyProject = listAttention(db, { runners: [], project: pid, now: NOW }).items;
  assert.deepEqual(
    onlyProject.map((i) => i.kind),
    ["question", "stalled"],
  );
});

test("reconcileState отдаёт drift при available: true и не добавляет его при available: false", (t) => {
  const db = openDb(":memory:");
  putReconcile(db, { day: "2026-11-30", ours_usd: 12, ccusage_usd: 10, diff_pct: 20 });

  const noBin = tmpBin(t, null);
  assert.deepEqual(reconcileState(db, noBin, NOW), { available: false });

  const okBin = tmpBin(t, "#!/bin/sh\n");
  const state = UsageReconcileSchema.parse(reconcileState(db, okBin, NOW));
  assert.equal(state.available, true);
  assert.equal(state.drift?.day, "2026-11-30");
  assert.equal(state.drift?.diff_pct, 20);
});

test("API: GET /api/usage/reconcile и GET /api/dashboard/attention (общий и ?project=N)", async (t) => {
  // маршруты считают «сегодня» по часам сервера (now не передать) — у полуночи день сменится между записью и запросом
  const start = new Date();
  if (start.getHours() === 23 && start.getMinutes() === 59) {
    t.skip("последняя минута суток: день сменится во время теста");
    return;
  }
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
  });
  process.env.PATH = tmpBin(t, "#!/bin/sh\n");

  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p-drift" }), "2026-11-01 00:00").id;
  const app = buildApp({ db, token: TOKEN, version: "t" });
  t.after(() => app.close());

  const today = start;
  const todayStr = localDayOffset(today, 0);
  const yesterdayStr = localDayOffset(today, -1);

  // только сегодняшний неполный день — drift: null, в attention пусто
  putReconcile(db, { day: todayStr, ours_usd: 10, ccusage_usd: 1, diff_pct: 900, checked: `${todayStr} 10:00:00` });
  let recRes = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(recRes.statusCode, 200);
  assert.equal(UsageReconcileSchema.parse(recRes.json()).drift, null);

  let attRes = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(attRes.statusCode, 200);
  assert.equal(AttentionListSchema.parse(attRes.json()).items.some((i) => i.kind === "cost_drift"), false);

  // вчерашний день расходится > 10% и >= $0.50 → drift в reconcile, пункт cost_drift в общем attention, нет при ?project=pid
  putReconcile(db, { day: yesterdayStr, ours_usd: 11.5, ccusage_usd: 10, diff_pct: 15, checked: `${todayStr} 11:00:00` });
  recRes = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(recRes.statusCode, 200);
  const rec = UsageReconcileSchema.parse(recRes.json());
  assert.deepEqual(rec.drift, {
    day: yesterdayStr,
    engine: "claude",
    ours_usd: 11.5,
    ccusage_usd: 10,
    diff_pct: 15,
    checked: `${todayStr} 11:00:00`,
  });

  attRes = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(attRes.statusCode, 200);
  const att = AttentionListSchema.parse(attRes.json());
  const driftItem = att.items.find((i) => i.kind === "cost_drift");
  assert.ok(driftItem);
  assert.equal(driftItem.project_id, 0);
  assert.equal(driftItem.project_name, "");
  assert.equal(driftItem.cost_day, yesterdayStr);
  assert.equal(driftItem.ours_usd, 11.5);
  assert.equal(driftItem.ccusage_usd, 10);
  assert.equal(driftItem.diff_pct, 15);
  assert.equal(driftItem.who, "ccusage");
  assert.equal(driftItem.engine, "claude");

  const attProjRes = await app.inject({ method: "GET", url: `/api/dashboard/attention?project=${pid}`, headers: AUTH });
  assert.equal(attProjRes.statusCode, 200);
  assert.equal(AttentionListSchema.parse(attProjRes.json()).items.some((i) => i.kind === "cost_drift"), false);

  // вчерашний день сходится → drift: null, пункт пропадает
  putReconcile(db, { day: yesterdayStr, ours_usd: 10.5, ccusage_usd: 10, diff_pct: 5, checked: `${todayStr} 11:30:00` });
  recRes = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(UsageReconcileSchema.parse(recRes.json()).drift, null);
  attRes = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(AttentionListSchema.parse(attRes.json()).items.some((i) => i.kind === "cost_drift"), false);
});

function putRawReconcile(
  db: DatabaseSync,
  row: { day: string; engine: string; ours_usd: number | string; ccusage_usd: number; diff_pct: number | null; checked: string },
): void {
  db.prepare(
    `INSERT INTO usage_reconcile (day, engine, ours_usd, ccusage_usd, diff_pct, checked) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(row.day, row.engine, row.ours_usd, row.ccusage_usd, row.diff_pct, row.checked);
}

test("битые строки usage_reconcile пропускаются с одной записью в журнал: drift по остальным, «Ждёт меня» не падает", (t) => {
  const errors: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  const db = openDb(":memory:");
  // вчера: claude — текст вместо цены, codex — отрицательная цена, gemini — битое время; amp расходится
  putRawReconcile(db, { day: "2026-11-30", engine: "amp", ours_usd: 11.5, ccusage_usd: 10, diff_pct: 15, checked: "2026-12-01 09:30:00" });
  putRawReconcile(db, { day: "2026-11-30", engine: "claude", ours_usd: "abc", ccusage_usd: 10, diff_pct: 15, checked: "2026-12-01 09:30:00" });
  putRawReconcile(db, { day: "2026-11-30", engine: "codex", ours_usd: -1, ccusage_usd: 10, diff_pct: 15, checked: "2026-12-01 09:30:00" });
  putRawReconcile(db, { day: "2026-11-30", engine: "gemini", ours_usd: 20, ccusage_usd: 10, diff_pct: 100, checked: "вчера" });

  const d = costDrift(db, NOW);
  assert.equal(d?.engine, "amp");
  assert.equal(errors.length, 3, errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("2026-11-30 / claude") && e.includes("ours_usd")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("2026-11-30 / codex") && e.includes("ours_usd")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("2026-11-30 / gemini") && e.includes("checked")), errors.join("\n"));

  // повторные опросы не пишут в журнал снова
  costDrift(db, NOW);
  const items = listAttention(db, { runners: [], now: NOW }).items;
  assert.deepEqual(
    items.map((i) => `${i.kind}:${i.engine}`),
    ["cost_drift:amp"],
  );
  assert.equal(errors.length, 3, errors.join("\n"));

  // строки сверки — без битых; drift по прочитанным
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
  });
  const state = reconcileState(db, tmpBin(t, "#!/bin/sh\n"), NOW);
  assert.deepEqual(
    state.rows?.map((r) => r.engine),
    ["amp"],
  );
  assert.equal(state.drift?.engine, "amp");

  // последний день целиком битый — берём последний прочитанный день: позавчера сошлось → null, расходится → drift
  const db2 = openDb(":memory:");
  putRawReconcile(db2, { day: "2026-11-30", engine: "claude", ours_usd: "abc", ccusage_usd: 1, diff_pct: 900, checked: "2026-12-01 09:30:00" });
  putReconcile(db2, { day: "2026-11-29", ours_usd: 10.5, ccusage_usd: 10, diff_pct: 5 });
  assert.equal(costDrift(db2, NOW), null);
  putReconcile(db2, { day: "2026-11-29", ours_usd: 12, ccusage_usd: 10, diff_pct: 20 });
  assert.equal(costDrift(db2, NOW)?.day, "2026-11-29");
});

test("API: битая строка сверки — GET /api/usage/reconcile и /api/dashboard/attention отвечают 200", async (t) => {
  const start = new Date();
  if (start.getHours() === 23 && start.getMinutes() === 59) {
    t.skip("последняя минута суток: день сменится во время теста");
    return;
  }
  t.mock.method(console, "error", () => {});
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
  });
  process.env.PATH = tmpBin(t, "#!/bin/sh\n");

  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "t" });
  t.after(() => app.close());
  const todayStr = localDayOffset(start, 0);
  const yesterdayStr = localDayOffset(start, -1);
  putRawReconcile(db, { day: yesterdayStr, engine: "claude", ours_usd: "abc", ccusage_usd: 10, diff_pct: 15, checked: `${todayStr} 09:00:00` });
  putRawReconcile(db, { day: yesterdayStr, engine: "codex", ours_usd: 13, ccusage_usd: 10, diff_pct: 30, checked: `${todayStr} 09:00:00` });

  const rec = await app.inject({ method: "GET", url: "/api/usage/reconcile", headers: AUTH });
  assert.equal(rec.statusCode, 200, rec.body);
  const body = UsageReconcileSchema.parse(rec.json());
  assert.deepEqual(
    body.rows?.map((r) => r.engine),
    ["codex"],
  );
  assert.equal(body.drift?.engine, "codex");

  const att = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(att.statusCode, 200, att.body);
  assert.deepEqual(
    AttentionListSchema.parse(att.json())
      .items.filter((i) => i.kind === "cost_drift")
      .map((i) => i.engine),
    ["codex"],
  );
});

test("API: cost_drift только владельцу — человеку со входом /api/dashboard* закрыт, в /api/me/waiting пункта нет", async (t) => {
  const start = new Date();
  if (start.getHours() === 23 && start.getMinutes() === 59) {
    t.skip("последняя минута суток: день сменится во время теста");
    return;
  }
  const saved = process.env.PATH;
  t.after(() => {
    process.env.PATH = saved;
  });
  process.env.PATH = tmpBin(t, "#!/bin/sh\n");

  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/p-drift-user" }), "2026-11-01 00:00").id;
  const app = buildApp({ db, token: TOKEN, version: "t" });
  t.after(() => app.close());
  const todayStr = localDayOffset(start, 0);
  putReconcile(db, { day: localDayOffset(start, -1), ours_usd: 11.5, ccusage_usd: 10, diff_pct: 15, checked: `${todayStr} 09:00:00` });

  // владелец по токену: пункт есть и в «Ждёт меня» главной, и в /api/me/waiting
  const ownerAtt = await app.inject({ method: "GET", url: "/api/dashboard/attention", headers: AUTH });
  assert.equal(ownerAtt.statusCode, 200, ownerAtt.body);
  assert.ok(AttentionListSchema.parse(ownerAtt.json()).items.some((i) => i.kind === "cost_drift"));
  const ownerMine = await app.inject({ method: "GET", url: "/api/me/waiting", headers: AUTH });
  assert.equal(ownerMine.statusCode, 200, ownerMine.body);
  assert.ok(ownerMine.body.includes("cost_drift"), ownerMine.body);

  // участник проекта со входом по ссылке
  const T0 = "2026-12-01 09:00:00";
  const member = createUser(db, { name: "Свой", time: T0 }).id;
  ensureProjectMember(db, { project_id: pid, user_id: member, role: "member", time: T0, added_by: 1 });
  const login = await app.inject({
    url: `/login/${issueLoginCode(db, member, Date.now()).code}`,
    headers: { host: USER_HOST, "user-agent": "Firefox" },
  });
  assert.equal(login.statusCode, 302, login.body);
  const secret = new RegExp(`${USER_COOKIE}=([^;]+)`).exec(String(login.headers["set-cookie"]))![1]!;
  const headers = { host: USER_HOST, origin: `https://${USER_HOST}`, cookie: `${USER_COOKIE}=${secret}` };

  for (const url of ["/api/dashboard/attention", "/api/dashboard"]) {
    const denied = await app.inject({ method: "GET", url, headers });
    assert.equal(denied.statusCode, 403, `${url}: ${denied.body}`);
    assert.equal(ApiErrorSchema.parse(denied.json()).error, "forbidden");
    assert.ok(!denied.body.includes("cost_drift"), denied.body);
  }
  const mine = await app.inject({ method: "GET", url: "/api/me/waiting", headers });
  assert.equal(mine.statusCode, 200, mine.body);
  assert.equal((mine.json() as { attention?: unknown }).attention, undefined);
  assert.ok(!mine.body.includes("cost_drift"), mine.body);
  assert.ok(!mine.body.includes("ccusage"), mine.body);
});
