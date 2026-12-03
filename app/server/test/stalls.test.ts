import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DashboardSchema } from "@sheberhana/shared";
import type { Runner } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { setLimitHit } from "../src/db/quota.ts";
import { buildStalls } from "../src/overview/attention.ts";

const NOW = new Date(2026, 10, 26, 12, 0);

function world() {
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "kelisti", path: "/tmp/sheber-stalls" }), "2026-11-01 09:00");
  const board = createBoard({ db, bus: new EventBus(), now: () => "2026-11-26 09:00" });
  const add = (id: string, o: { scope?: string[]; depends_on?: string[] } = {}) =>
    board.create(project.id, { id, title: `Задача ${id}`, priority: "P2", scope: o.scope ?? [`src/${id}/`], depends_on: o.depends_on ?? [] });
  return { db, project, board, add };
}

test("все новые ждут одной задачи на паузе с вопросом — причина question, задача и число ждущих", () => {
  const w = world();
  w.add("SPR-4-API-ADD_SERVICE_ORDER_PHOTOS");
  w.board.hold(w.project.id, "SPR-4-API-ADD_SERVICE_ORDER_PHOTOS", "Какой формат фото нужен?");
  w.add("SPR-5-A-ONE", { depends_on: ["SPR-4-API-ADD_SERVICE_ORDER_PHOTOS"] });
  w.add("SPR-5-A-TWO", { depends_on: ["SPR-5-A-ONE"] }); // цепочка: ждёт через первую
  w.add("SPR-5-A-THREE", { depends_on: ["SPR-4-API-ADD_SERVICE_ORDER_PHOTOS"] });
  const stalls = buildStalls(w.db, { runners: [], now: NOW });
  assert.deepEqual(stalls, [
    {
      project_id: w.project.id,
      project_name: "kelisti",
      waiting: 3,
      reason: "question",
      task_id: "SPR-4-API-ADD_SERVICE_ORDER_PHOTOS",
      text: "3 новых ждут ответа на вопрос в SPR-4-API-ADD_SERVICE_ORDER_PHOTOS",
    },
  ]);
  assert.doesNotThrow(() => DashboardSchema.shape.stalls.parse(stalls));
});

test("новые стоят за лимитом движка — причина limit", () => {
  const w = world();
  w.add("SPR-1-A-ONE");
  setLimitHit(w.db, {
    engine: "claude",
    text: "limit reached",
    time: "2026-11-26 11:00:00",
    until: "2026-11-26 15:00:00",
    until_known: true,
    project_id: w.project.id,
    task_id: null,
    run_id: null,
    agent: "dev-1",
  });
  const stalls = buildStalls(w.db, { runners: [], now: NOW });
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0]!.reason, "limit");
  assert.equal(stalls[0]!.waiting, 1);
});

test("есть задача, которая может стартовать, — записи нет", () => {
  const w = world();
  w.add("SPR-4-A-ASK");
  w.board.hold(w.project.id, "SPR-4-A-ASK", "Вопрос?");
  w.add("SPR-5-A-WAIT", { depends_on: ["SPR-4-A-ASK"] });
  w.add("SPR-5-A-FREE");
  assert.deepEqual(buildStalls(w.db, { runners: [], now: NOW }), []);
});

test("живой исполнитель или нет новых задач — записи нет", () => {
  const w = world();
  w.add("SPR-4-A-ASK");
  w.board.hold(w.project.id, "SPR-4-A-ASK", "Вопрос?");
  w.add("SPR-5-A-WAIT", { depends_on: ["SPR-4-A-ASK"] });
  const alive: Runner = { project_id: w.project.id, name: "dev-1", task_id: null, alive: true, idle: true, since: "2026-11-26 09:00:00" };
  assert.deepEqual(buildStalls(w.db, { runners: [alive], now: NOW }), []);
  assert.equal(buildStalls(w.db, { runners: [], now: NOW }).length, 1);
  assert.deepEqual(buildStalls(openDb(":memory:"), { runners: [], now: NOW }), []);
});

test("пересечение scope с задачей в работе — причина scope; зависимость от незавершённой — depends", () => {
  const w = world();
  w.add("SPR-1-A-WORK", { scope: ["src/x/"] });
  w.board.take(w.project.id, "SPR-1-A-WORK", "dev-1");
  w.add("SPR-1-A-CLASH", { scope: ["src/x/"] });
  assert.equal(buildStalls(w.db, { runners: [], now: NOW })[0]!.reason, "scope");

  const v = world();
  v.add("SPR-1-A-BASE");
  v.board.take(v.project.id, "SPR-1-A-BASE", "dev-1");
  v.add("SPR-1-A-NEXT", { depends_on: ["SPR-1-A-BASE"] });
  assert.equal(buildStalls(v.db, { runners: [], now: NOW })[0]!.reason, "depends");
});
