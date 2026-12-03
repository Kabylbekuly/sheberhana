import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan } from "../src/db/plans.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard } from "../src/core/board.ts";

const T0 = "2026-11-25 10:00";
const READY_TEXT = "черновик снят, задача доступна исполнителям";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus, now: () => T0 });
  const pid = p.id;
  const plan = () => (db.prepare("UPDATE plans SET status = 'stopped'").run(), insertPlan(db, { project_id: pid, goal: "цель", engine: "claude", max_turns: 10, created: `${T0}:00` }).id);
  const mk = (id: string, planId?: number, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача", scope: [`src/${id}.ts`], draft: true, ...extra }), planId === undefined ? undefined : { planId });
  return { db, pid, board, seen, mk, plan };
}

const texts = (s: ReturnType<typeof setup>, id: string) => listEvents(s.db, s.pid, id).map((e) => `${e.who} · ${e.text}`);

test("create с planId: plan_id записан, журнал как обычно", () => {
  const s = setup();
  const p = s.plan();
  const t = s.mk("SPR-1-A-ONE", p);
  assert.equal(t.plan_id, p);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")?.plan_id, p);
  assert.equal(t.status, "draft");
  assert.equal(texts(s, "SPR-1-A-ONE")[0], "lead · создана");
});

test("create без opts: plan_id нет", () => {
  const s = setup();
  const t = s.mk("SPR-1-A-ONE");
  assert.equal(t.plan_id, undefined);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")?.plan_id, undefined);
});

test("publishPlanDrafts: публикует все черновики плана по порядку ID", () => {
  const s = setup();
  const p = s.plan();
  s.mk("SPR-1-A-TWO", p);
  s.mk("SPR-1-A-ONE", p);
  s.seen.length = 0;
  const r = s.board.publishPlanDrafts(s.pid, p);
  assert.deepEqual(r, { published: ["SPR-1-A-ONE", "SPR-1-A-TWO"], left: [] });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")?.status, "new");
  assert.equal(texts(s, "SPR-1-A-ONE").at(-1), `lead · ${READY_TEXT}`);
  assert.equal(listEvents(s.db, s.pid, "SPR-1-A-ONE").at(-1)?.kind, "ready");
  const changed = s.seen.filter((e) => e.type === "task.changed").map((e) => (e.type === "task.changed" ? e.task.id : ""));
  assert.deepEqual(changed.sort(), ["SPR-1-A-ONE", "SPR-1-A-TWO"]);
});

test("publishPlanDrafts: skip оставляет черновик и возвращает причину", () => {
  const s = setup();
  const p = s.plan();
  s.mk("SPR-1-A-ONE", p);
  s.mk("SPR-1-A-TWO", p);
  const r = s.board.publishPlanDrafts(s.pid, p, new Map([["SPR-1-A-TWO", "нет scope"]]));
  assert.deepEqual(r, { published: ["SPR-1-A-ONE"], left: [{ id: "SPR-1-A-TWO", text: "нет scope" }] });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")?.status, "draft");
  assert.ok(!texts(s, "SPR-1-A-TWO").some((x) => x.endsWith(READY_TEXT)));
});

test("publishPlanDrafts: опубликованная задача плана и черновик другого плана не затронуты", () => {
  const s = setup();
  const p = s.plan();
  const q = s.plan();
  s.mk("SPR-1-A-ONE", p);
  s.mk("SPR-1-A-TWO", p);
  s.mk("SPR-1-A-OTHER", q);
  s.board.ready(s.pid, ["SPR-1-A-ONE"]);
  const before = texts(s, "SPR-1-A-ONE");
  const r = s.board.publishPlanDrafts(s.pid, p);
  assert.deepEqual(r, { published: ["SPR-1-A-TWO"], left: [] });
  assert.deepEqual(texts(s, "SPR-1-A-ONE"), before);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-OTHER")?.status, "draft");
});

test("publishPlanDrafts: нет проекта — not_found; после публикации можно взять задачу", () => {
  const s = setup();
  assert.throws(() => s.board.publishPlanDrafts(999, 1), (e) => e instanceof BoardError && e.code === "not_found");
  const p = s.plan();
  s.mk("SPR-1-A-ONE", p);
  s.board.publishPlanDrafts(s.pid, p);
  assert.equal(s.board.next(s.pid, "dev-1")?.id, "SPR-1-A-ONE");
});

test("removePlanDrafts: удаляет только черновики этого плана, журнал исчезает", () => {
  const s = setup();
  const p = s.plan();
  const q = s.plan();
  s.mk("SPR-1-A-ONE", p);
  s.mk("SPR-1-A-TWO", p);
  s.mk("SPR-1-A-OTHER", q);
  s.mk("SPR-1-A-PUB", p);
  s.board.ready(s.pid, ["SPR-1-A-PUB"]);
  s.seen.length = 0;
  assert.deepEqual(s.board.removePlanDrafts(s.pid, p), ["SPR-1-A-ONE", "SPR-1-A-TWO"]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE"), undefined);
  assert.deepEqual(listEvents(s.db, s.pid, "SPR-1-A-ONE"), []);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-OTHER")?.status, "draft");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-PUB")?.status, "new");
  assert.equal(s.seen.filter((e) => e.type === "task.changed").length, 0);
  assert.throws(() => s.board.removePlanDrafts(999, p), (e) => e instanceof BoardError && e.code === "not_found");
});
