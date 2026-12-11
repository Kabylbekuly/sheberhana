import { test } from "node:test";
import assert from "node:assert/strict";
import type { StallCase } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { addStall } from "../src/db/stall-journal.ts";
import { listStalls } from "../src/db/stall-journal.ts";
import { collectFacts } from "../src/look-around/facts.ts";
import type { LookFacts } from "../src/look-around/facts.ts";
import { slowRule } from "../src/look-around/rules.ts";

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const T = NOW.getTime();

function facts(over: Partial<LookFacts>): LookFacts {
  return {
    now: NOW, attention: [], unmerged: [], projects: [], plans: [], threshold: 90,
    stalls: [], stallCases: [], conflicts: [], altLink: () => null, pinned: [], ...over,
  } as LookFacts;
}

const snapshot = {
  active_requests: [{ method: "GET", route: "/api/tasks", running_ms: 4200.4 }],
  recent_handlers: [{ method: "POST", route: "/api/done", ms: 9100 }],
  queries: [{ sql: "SELECT * FROM tasks", ms: 3300.2, at: T }],
  checks: { full: { running: 2, waiting: 1, limit: 2 }, fast: { running: 0, waiting: 0, limit: 4 } },
  runners: [
    { project_id: 1, name: "auto-1", task_id: "A", idle: false },
    { project_id: 1, name: "auto-2", task_id: null, idle: true },
  ],
};
const mk = (id: number, at: number, ms: number, cause: string): StallCase => ({ id, at, ms, snapshot, cause });

test("с журналом: причина самого долгого случая в why, detail строками", () => {
  const s = slowRule(
    facts({
      stalls: [{ at: T - 60_000, ms: 12_300 }, { at: T - 120_000, ms: 6000 }],
      stallCases: [mk(1, T - 120_000, 6000, "короткая причина"), mk(2, T - 60_000, 12_300, "проверки заняли слоты")],
    }),
  )[0]!;
  assert.match(s.why, /Причина: проверки заняли слоты/);
  assert.doesNotMatch(s.why, /короткая/);
  assert.deepEqual(s.detail, [
    "Маршрут: POST /api/done — 9.1 с",
    "Запрос к БД: SELECT * FROM tasks — 3300 мс",
    "Проверки: полные 2/2 (ждут 1), быстрые 0/4 (ждут 0)",
    "Исполнители: работают 1 из 2",
  ]);
  assert.ok(s.detail!.length <= 5);
});

test("случай старше часа не берётся", () => {
  const s = slowRule(
    facts({ stalls: [{ at: T - 60_000, ms: 7000 }], stallCases: [mk(1, T - 2 * 3600_000, 30_000, "старая")] }),
  )[0]!;
  assert.doesNotMatch(s.why, /Причина/);
  assert.equal(s.detail, undefined);
});

test("без журнала: прежний текст, detail нет, fingerprint по часу", () => {
  const s = slowRule(facts({ stalls: [{ at: T - 60_000, ms: 12_300 }] }))[0]!;
  assert.equal(s.why, "За последний час сервис 1 раз стоял дольше 5 с, дольше всего — 12.3 с: в это время не отвечали ни сайт, ни исполнители.");
  assert.equal("detail" in s, false);
  const withCase = slowRule(facts({ stalls: [{ at: T - 60_000, ms: 12_300 }], stallCases: [mk(1, T - 60_000, 12_300, "x")] }))[0]!;
  assert.equal(withCase.fingerprint, s.fingerprint);
  assert.equal(s.fingerprint, new Date(T - 60_000).toISOString().slice(0, 13));
});

test("collectFacts: stallCases из зависимостей, по умолчанию пусто; журнал читается listStalls", () => {
  const db = openDb(":memory:");
  assert.deepEqual(collectFacts({ db, runners: [], stalls: [], now: NOW }).stallCases, []);
  addStall(db, { at: T - 1000, ms: 8000, snapshot, cause: "причина" });
  const cases = listStalls(db, 3600_000, T);
  assert.equal(collectFacts({ db, runners: [], stalls: [], stallCases: cases, now: NOW }).stallCases[0]!.cause, "причина");
});
