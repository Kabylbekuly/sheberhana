import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Complexity } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { nowSecond } from "../src/core/time.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { closerRun, listTaskRatings, upsertRating } from "../src/db/ratings.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { addEvent } from "../src/db/tasks.ts";
import { agentRating, periodStart, ratingRows, summaryOf, taskFacts } from "../src/ratings/compute.ts";

// Подготовленная история: задачи проходят через доску (take → done → слияние), запуски и расход пишутся в базу.

const SONNET = "claude-sonnet-5-5";
const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";

interface RunSpec {
  model?: string;
  engine?: string;
  agent_id?: number;
  role?: "worker" | "reviewer";
  status?: string;
  seconds?: number;
  cost?: number;
}

function world() {
  const db = openDb(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-ratings-"));
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: dir }), "2026-11-25 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const run = (id: string, r: RunSpec) => {
    const row = insertRun(db, {
      project_id: p.id,
      task_id: id,
      agent: "dev-1",
      ...(r.agent_id !== undefined ? { agent_id: r.agent_id } : {}),
      role: r.role ?? "worker",
      engine: r.engine ?? "claude",
      ...(r.model ? { model: r.model } : {}),
      started: nowSecond(),
    });
    finishRun(db, row.id, { finished: nowSecond(), status: r.status ?? "ok", exit_code: 0, seconds: r.seconds ?? 0 });
    if (r.cost !== undefined) {
      insertUsage(db, { run_id: row.id, status: "ok", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: r.cost, model: r.model ?? "" });
    }
    return row;
  };
  /** Задача от создания до слияния; events — события журнала между взятием и закрытием. */
  const task = async (
    id: string,
    runs: RunSpec[],
    o: { complexity?: Complexity; events?: ("reject" | "bounced" | "check_failed" | "hold")[]; merge?: boolean; body?: string } = {},
  ) => {
    board.create(p.id, { id, title: `Задача ${id}`, priority: "P2", ...(o.complexity ? { complexity: o.complexity } : {}), ...(o.body ? { body: o.body } : {}) });
    board.take(p.id, id, "dev-1");
    for (const r of runs) run(id, r);
    for (const k of o.events ?? []) addEvent(db, p.id, id, nowSecond().slice(0, 16), "sheber", `событие ${k}`, k);
    await board.done(p.id, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
    if (o.merge !== false) board.markMerged(p.id, id, "abc123", "main");
  };
  return { db, p, board, run, task };
}

test("цифры: с первого раза / с возвратом / с упавшей проверкой; анонимные группируются по модели", async () => {
  const w = world();
  await w.task("SPR-1-X-ONE", [{ model: SONNET, seconds: 100, cost: 0.5 }], { complexity: "easy" });
  await w.task("SPR-1-X-TWO", [{ model: SONNET, seconds: 300, cost: 1.5 }, { model: SONNET, role: "reviewer", cost: 0.25 }], {
    events: ["reject", "hold"],
  });
  await w.task("SPR-1-X-THREE", [{ model: OPUS, seconds: 60, cost: 2 }], { complexity: "hard", events: ["check_failed", "check_failed"] });
  await w.task("SPR-1-X-FOUR", [{ model: HAIKU, seconds: 10 }], { events: ["bounced"] });
  await w.task("SPR-1-X-OPEN", [{ model: HAIKU }], { merge: false });

  const rows = ratingRows(w.db, { days: 0 });
  assert.deepEqual(
    rows.map((r) => [r.label, r.tasks]),
    [
      ["Sonnet (без агента)", 2],
      ["Haiku (без агента)", 1],
      ["Opus (без агента)", 1],
    ],
  );
  const sonnet = rows[0]!;
  assert.equal(sonnet.kind, "model");
  assert.equal(sonnet.agent_id, null);
  assert.equal(sonnet.key, `model:claude:${SONNET}`);
  assert.equal(sonnet.first_time, 1);
  assert.equal(sonnet.avg_returns, 0.5);
  assert.equal(sonnet.holds, 1);
  assert.equal(sonnet.check_failed, 0);
  // время — только запуски исполнителя, цена — все запуски задачи (с проверкой)
  assert.equal(sonnet.avg_seconds, 200);
  assert.equal(sonnet.avg_cost_usd, 1.125);
  assert.equal(sonnet.owner_stars, null);
  assert.equal(sonnet.by_complexity.easy?.tasks, 1);
  assert.equal(sonnet.by_complexity.normal?.tasks, 1);
  assert.equal(sonnet.by_complexity.normal?.first_time, 0);
  assert.equal(sonnet.by_complexity.hard, undefined);

  const opus = rows.find((r) => r.model === OPUS)!;
  assert.equal(opus.first_time, 0);
  assert.equal(opus.avg_returns, 0);
  assert.equal(opus.check_failed, 2);

  const haiku = rows.find((r) => r.model === HAIKU)!;
  assert.equal(haiku.tasks, 1, "неслитая задача не считается");
  assert.equal(haiku.first_time, 0);
  assert.equal(haiku.avg_returns, 1);
  assert.equal(haiku.avg_cost_usd, 0);

  // фильтр по сложности
  const hard = ratingRows(w.db, { days: 0, complexity: "hard" });
  assert.deepEqual(hard.map((r) => r.label), ["Opus (без агента)"]);
});

test("задача засчитывается последнему удачному запуску исполнителя; агент с ролью — «Техлид · Fable»", async () => {
  const w = world();
  const role = getRoleByKey(w.db, "techlead")!;
  const a = insertAgent(w.db, { name: "techlead-fable", role: "worker", engine: "claude", model: "claude-fable-5-2", allowed_commands: [], role_id: role.id });
  const bare = insertAgent(w.db, { name: "solo", role: "worker", engine: "claude", allowed_commands: [] });
  await w.task("SPR-1-X-A", [
    { model: HAIKU, status: "error_max_turns", seconds: 50 },
    { model: "claude-fable-5-2", agent_id: a.id, seconds: 70 },
    { model: OPUS, role: "reviewer" },
  ]);
  await w.task("SPR-1-X-B", [{ agent_id: bare.id, seconds: 5 }]);
  // удачных нет — последний запуск исполнителя
  await w.task("SPR-1-X-C", [{ model: SONNET, status: "error" }, { model: OPUS, status: "error" }]);
  // запусков исполнителя нет — оценивать некого
  await w.task("SPR-1-X-D", []);

  assert.equal(closerRun(w.db, w.p.id, "SPR-1-X-A")?.agent_id, a.id);
  const rows = ratingRows(w.db, { days: 0 });
  const lead = rows.find((r) => r.agent_id === a.id)!;
  assert.equal(lead.label, `${role.title} · Fable`);
  assert.equal(lead.role, "techlead");
  assert.equal(lead.model, "claude-fable-5-2");
  assert.equal(lead.avg_seconds, 120);
  assert.equal(rows.find((r) => r.agent_id === bare.id)!.label, "solo");
  assert.ok(rows.some((r) => r.label === "Opus (без агента)"));
  assert.ok(!rows.some((r) => r.label === "Haiku (без агента)"));
  assert.equal(taskFacts(w.db, { days: 0 }).length, 3);

  // фильтр по роли: только агенты этой роли
  assert.deepEqual(ratingRows(w.db, { days: 0, role: "techlead" }).map((r) => r.agent_id), [a.id]);
});

test("звёзды владельца и проверяющего: средние, число, повторная оценка заменяет", async () => {
  const w = world();
  await w.task("SPR-1-X-A", [{ model: SONNET }]);
  await w.task("SPR-1-X-B", [{ model: SONNET }]);
  const now = nowSecond();
  upsertRating(w.db, { project_id: w.p.id, task_id: "SPR-1-X-A", by_kind: "owner", by_name: "owner", stars: 2, time: now });
  upsertRating(w.db, { project_id: w.p.id, task_id: "SPR-1-X-A", by_kind: "owner", by_name: "owner", stars: 5, text: "отлично", time: now });
  upsertRating(w.db, { project_id: w.p.id, task_id: "SPR-1-X-B", by_kind: "owner", by_name: "owner", stars: 4, time: now });
  upsertRating(w.db, { project_id: w.p.id, task_id: "SPR-1-X-B", by_kind: "reviewer", by_name: "rev-1", stars: 3, time: now });
  const list = listTaskRatings(w.db, w.p.id, "SPR-1-X-A");
  assert.equal(list.length, 1);
  assert.equal(list[0]!.stars, 5);
  assert.equal(list[0]!.text, "отлично");
  assert.equal(list[0]!.model, SONNET);
  assert.equal(list[0]!.engine, "claude");
  assert.equal(list[0]!.agent_id, null);
  const [row] = ratingRows(w.db, { days: 0 });
  assert.equal(row!.owner_stars, 4.5);
  assert.equal(row!.owner_count, 2);
  assert.equal(row!.reviewer_stars, 3);
  assert.equal(row!.reviewer_count, 1);
  assert.throws(() =>
    upsertRating(w.db, { project_id: w.p.id, task_id: "SPR-1-X-B", by_kind: "owner", by_name: "owner", stars: 6, time: now }),
  );
});

test("период: days по времени слияния, 0 — всё время, по умолчанию 30", async () => {
  const w = world();
  await w.task("SPR-1-X-OLD", [{ model: SONNET }]);
  await w.task("SPR-1-X-NEW", [{ model: SONNET }]);
  const old = periodStart(40)!;
  w.db.prepare("UPDATE task_events SET time = ? WHERE task_id = 'SPR-1-X-OLD'").run(old);
  w.db.prepare("UPDATE runs SET started = ? WHERE task_id = 'SPR-1-X-OLD'").run(`${old}:00`);
  assert.equal(ratingRows(w.db)[0]!.tasks, 1);
  assert.equal(ratingRows(w.db, { days: 30 })[0]!.tasks, 1);
  assert.equal(ratingRows(w.db, { days: 0 })[0]!.tasks, 2);
  assert.equal(ratingRows(w.db, { days: 60 })[0]!.tasks, 2);
  assert.equal(periodStart(0), null);
});

test("карточка агента: строка и последние задачи с итогом и звёздами; нет агента — undefined", async () => {
  const w = world();
  const a = insertAgent(w.db, { name: "dev-a", role: "worker", engine: "claude", model: SONNET, allowed_commands: [] });
  const body = "## Цель\nx\n\n## Итог\n<!-- шаблон -->\nСделал API.\n\n## Журнал\n- …";
  await w.task("SPR-1-X-A", [{ agent_id: a.id, model: SONNET }], { body });
  await w.task("SPR-1-X-B", [{ agent_id: a.id, model: SONNET }], { events: ["reject"] });
  await w.task("SPR-1-X-C", [{ model: SONNET }]);
  upsertRating(w.db, { project_id: w.p.id, task_id: "SPR-1-X-A", by_kind: "reviewer", by_name: "rev", stars: 4, time: nowSecond() });
  const r = agentRating(w.db, a.id, { days: 0 })!;
  assert.equal(r.row.tasks, 2);
  assert.equal(r.row.label, "dev-a");
  assert.deepEqual(r.tasks.map((t) => t.task_id), ["SPR-1-X-B", "SPR-1-X-A"]);
  const ta = r.tasks.find((t) => t.task_id === "SPR-1-X-A")!;
  assert.equal(ta.summary, "Сделал API.");
  assert.equal(ta.reviewer_stars, 4);
  assert.equal(ta.owner_stars, null);
  assert.equal(r.tasks[0]!.first_time, false);
  assert.equal(r.tasks[0]!.returns, 1);
  assert.equal(agentRating(w.db, 999), undefined);
  // агент без задач — пустая строка
  const idle = insertAgent(w.db, { name: "idle", role: "worker", engine: "claude", allowed_commands: [] });
  const ir = agentRating(w.db, idle.id)!;
  assert.equal(ir.row.tasks, 0);
  assert.deepEqual(ir.tasks, []);
  assert.equal(summaryOf("## Итог\n" + "я".repeat(400)).length, 300);
});

test("closerRun: последний удачный запуск исполнителя не позже слияния; удачных нет — последний; запросы общие на базу", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "c", path: "/tmp/sheber-closer" }), "2026-11-01 09:00").id;
  const run = (taskId: string, started: string, status: string, model: string) => {
    const r = insertRun(db, { project_id: pid, task_id: taskId, agent: "dev", role: "worker", engine: "claude", model, started });
    finishRun(db, r.id, { finished: started, status, exit_code: status === "ok" ? 0 : 1, seconds: 1 });
  };
  run("SPR-1-X-A", "2026-11-02 10:00:00", "ok", "m-ok");
  run("SPR-1-X-A", "2026-11-02 11:00:00", "error", "m-fail");
  run("SPR-1-X-A", "2026-11-03 10:00:00", "ok", "m-later");
  run("SPR-1-X-B", "2026-11-02 10:00:00", "error", "m-only-fail");
  assert.equal(closerRun(db, pid, "SPR-1-X-A", "2026-11-02 12:00")?.model, "m-ok", "удачный раньше неудачного");
  assert.equal(closerRun(db, pid, "SPR-1-X-A")?.model, "m-later");
  assert.equal(closerRun(db, pid, "SPR-1-X-B")?.model, "m-only-fail", "удачных нет — последний");
  assert.equal(closerRun(db, pid, "SPR-1-X-A", "2026-11-01 00:00"), undefined);
  assert.equal(closerRun(db, pid, "SPR-1-X-NONE"), undefined);
  // вторая база — свои запросы, не чужие
  const other = openDb(":memory:");
  const pid2 = insertProject(other, CreateProjectSchema.parse({ name: "c", path: "/tmp/sheber-closer" }), "2026-11-01 09:00").id;
  assert.equal(closerRun(other, pid2, "SPR-1-X-A"), undefined);
  other.close();
  db.close();
});
