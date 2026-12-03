import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema, FeedPageSchema, FeedQuerySchema } from "@sheberhana/shared";
import type { FeedItem, FeedPage } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage } from "../src/db/runs.ts";
import { insertRunnerExit } from "../src/db/runner-exits.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { listFeed } from "../src/overview/feed.ts";

const DAY = "2026-11-25";

function setup() {
  const db = openDb(":memory:");
  const a = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha" }), `${DAY} 09:00`);
  const b = insertProject(db, CreateProjectSchema.parse({ name: "beta", path: "/tmp/beta" }), `${DAY} 09:00`);
  let clock = `${DAY} 10:00`;
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const at = (hm: string) => {
    clock = `${DAY} ${hm}`;
  };

  // alpha: журнал задачи
  at("10:00");
  board.create(a.id, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "Первая", complexity: "normal" }));
  at("10:01");
  board.take(a.id, "SPR-1-A-ONE", "dev-1");
  at("10:02");
  board.note(a.id, "SPR-1-A-ONE", "dev-1", "сделал половину");
  at("10:03");
  board.note(a.id, "SPR-1-A-ONE", "dev-1", "расход запуска: $0.50", "usage");
  at("10:04");
  board.hold(a.id, "SPR-1-A-ONE", "нужен ответ");

  // alpha: запуски
  const r1 = insertRun(db, {
    project_id: a.id,
    task_id: "SPR-1-A-ONE",
    agent: "dev-1",
    role: "worker",
    engine: "claude",
    model: "claude-opus-5-5",
    started: `${DAY} 10:01:30`,
  });
  finishRun(db, r1.id, { finished: `${DAY} 10:03:30`, status: "ok", exit_code: 0, seconds: 120 });
  insertUsage(db, {
    run_id: r1.id,
    status: "ok",
    turns: 3,
    input: 100,
    output: 50,
    cache_read: 10,
    cache_write: 5,
    cost_usd: 0.5,
    model: "claude-opus-5-5",
  });
  // в ту же секунду, что заметка 10:02, без задачи и модели, ещё идёт
  const r2 = insertRun(db, {
    project_id: a.id,
    task_id: null,
    agent: "dev-2",
    role: "worker",
    engine: "fake",
    started: `${DAY} 10:02:00`,
  });

  // alpha: выходы исполнителей — в ленту только потолок
  insertRunnerExit(db, { project_id: a.id, name: "dev-1", time: `${DAY} 10:04:30`, reason: "потолок расхода: $5" });
  insertRunnerExit(db, { project_id: a.id, name: "dev-2", time: `${DAY} 10:05:00`, reason: "задач больше нет" });

  // alpha: старая строка без вида — вид из текста
  db.prepare("INSERT INTO task_events (project_id, task_id, time, who, text, kind) VALUES (?, ?, ?, ?, ?, '')").run(
    a.id,
    "SPR-1-A-ONE",
    `${DAY} 10:06`,
    "rev-1",
    "ВОЗВРАЩЕНА С ПРОВЕРКИ: нет теста",
  );

  // beta: события, запуск и выход — проект отключён
  at("10:07");
  board.create(b.id, CreateTaskSchema.parse({ id: "SPR-1-B-ONE", title: "Бета", complexity: "normal" }));
  const rb = insertRun(db, { project_id: b.id, task_id: "SPR-1-B-ONE", agent: "dev-1", role: "worker", engine: "claude", started: `${DAY} 10:07:10` });
  finishRun(db, rb.id, { finished: `${DAY} 10:07:20`, status: "ok", exit_code: 0, seconds: 10 });
  insertRunnerExit(db, { project_id: b.id, name: "dev-1", time: `${DAY} 10:07:30`, reason: "потолок агента: $1" });
  updateProject(db, b.id, { archived: true });

  return { db, a, b, r1, r2 };
}

const q = (raw: Record<string, string> = {}) => FeedQuerySchema.parse(raw);
const short = (items: FeedItem[]) => items.map((i) => `${i.time.slice(11)} ${i.kind} ${i.who}`);

test("лента: новые сначала, usage скрыт, отключённый проект не виден, ответ проходит схему", () => {
  const { db, a, r1, r2 } = setup();
  const page = listFeed(db, q());
  assert.doesNotThrow(() => FeedPageSchema.parse(page));
  assert.equal(page.next_before, null);
  assert.deepEqual(short(page.items), [
    "10:06:00 reject rev-1",
    "10:04:30 budget_stop dev-1",
    "10:04:00 hold dev-1",
    "10:03:30 run_finished dev-1",
    "10:02:00 note dev-1",
    "10:02:00 run_started dev-2",
    "10:01:30 run_started dev-1",
    "10:01:00 take dev-1",
    "10:00:00 created lead",
  ]);
  assert.ok(page.items.every((i) => i.project_id === a.id && i.project_name === "alpha"));
  assert.equal(new Set(page.items.map((i) => i.id)).size, page.items.length);

  const byId = new Map(page.items.map((i) => [i.id, i]));
  const fin = byId.get(`rf:${r1.id}`)!;
  assert.equal(fin.text, "ok");
  assert.equal(fin.task_title, "Первая");
  assert.deepEqual(fin.run, {
    id: r1.id,
    role: "worker",
    engine: "claude",
    model: "claude-opus-5-5",
    status: "ok",
    seconds: 120,
    cost_usd: 0.5,
    tokens: 165,
  });
  const st = byId.get(`rs:${r1.id}`)!;
  assert.equal(st.text, "запуск: worker claude claude-opus-5-5");
  assert.deepEqual(st.run, { id: r1.id, role: "worker", engine: "claude", model: "claude-opus-5-5" });
  const st2 = byId.get(`rs:${r2.id}`)!;
  assert.equal(st2.text, "запуск: worker fake");
  assert.equal(st2.task_id, null);
  assert.equal(st2.task_title, null);
  assert.ok(!byId.has(`rf:${r2.id}`), "незаконченный запуск — только начало");
  const stop = page.items.find((i) => i.kind === "budget_stop")!;
  assert.match(stop.id, /^x:\d+$/);
  assert.equal(stop.text, "потолок расхода: $5");
  assert.equal(stop.task_id, null);
  const rej = page.items[0]!;
  assert.match(rej.id, /^e:\d+$/);
  assert.equal(rej.task_title, "Первая");
  db.close();
});

test("лента: usage виден при kind=usage; kind — ровно эти виды", () => {
  const { db } = setup();
  assert.deepEqual(short(listFeed(db, q({ kind: "usage" })).items), ["10:03:00 usage dev-1"]);
  assert.deepEqual(short(listFeed(db, q({ kind: "run_started,budget_stop,reject" })).items), [
    "10:06:00 reject rev-1",
    "10:04:30 budget_stop dev-1",
    "10:02:00 run_started dev-2",
    "10:01:30 run_started dev-1",
  ]);
  db.close();
});

test("лента: фильтры по проекту и агенту, вместе с видом", () => {
  const { db, a, b } = setup();
  assert.equal(listFeed(db, q({ project: String(b.id) })).items.length, 0);
  assert.equal(listFeed(db, q({ project: String(a.id) })).items.length, 9);
  assert.deepEqual(short(listFeed(db, q({ agent: "dev-2" })).items), ["10:02:00 run_started dev-2"]);
  assert.deepEqual(short(listFeed(db, q({ project: String(a.id), agent: "dev-1", kind: "note,run_finished,usage" })).items), [
    "10:03:30 run_finished dev-1",
    "10:03:00 usage dev-1",
    "10:02:00 note dev-1",
  ]);
  assert.equal(listFeed(db, q({ agent: "никто" })).items.length, 0);
  db.close();
});

test("лента: три страницы по 2 — без пропусков и повторов", () => {
  const { db } = setup();
  const pages: FeedPage[] = [];
  let before: string | undefined;
  for (;;) {
    const page = listFeed(db, q({ agent: "dev-1", limit: "2", ...(before ? { before } : {}) }));
    pages.push(page);
    if (page.next_before === null) break;
    before = page.next_before;
    assert.ok(pages.length < 10);
  }
  assert.equal(pages.length, 3);
  assert.deepEqual(
    pages.map((p) => p.items.length),
    [2, 2, 2],
  );
  const all = listFeed(db, q({ agent: "dev-1" })).items;
  assert.equal(all.length, 6);
  assert.deepEqual(
    pages.flatMap((p) => p.items),
    all,
  );
  db.close();
});

test("лента: обход по одному с совпадением времени внутри секунды", () => {
  const { db } = setup();
  const all = listFeed(db, q({ kind: "note,run_started,run_finished,budget_stop,take,created,hold,reject,usage" })).items;
  const seen: FeedItem[] = [];
  let before: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = listFeed(db, FeedQuerySchema.parse({ kind: "note,run_started,run_finished,budget_stop,take,created,hold,reject,usage", limit: "1", ...(before ? { before } : {}) }));
    seen.push(...page.items);
    if (page.next_before === null) break;
    before = page.next_before;
  }
  assert.equal(all.length, 10);
  assert.deepEqual(seen, all);
  db.close();
});

test("лента: один запрос к базе на страницу", () => {
  const { db } = setup();
  const orig = db.prepare.bind(db);
  let calls = 0;
  db.prepare = ((sql: string) => {
    calls++;
    return orig(sql);
  }) as typeof db.prepare;
  listFeed(db, q());
  assert.equal(calls, 1);
  calls = 0;
  const p1 = listFeed(db, q({ limit: "3" }));
  listFeed(db, q({ limit: "3", before: p1.next_before! }));
  assert.equal(calls, 2);
  db.prepare = orig;
  db.close();
});

test("лента: неверный курсор — bad_request", () => {
  const { db } = setup();
  const bad = (c: string) =>
    assert.throws(
      () => listFeed(db, q({ before: c })),
      (e: unknown) => e instanceof BoardError && e.code === "bad_request" && e.message === "Неверный курсор ленты",
    );
  bad("мусор");
  bad("abc");
  bad(Buffer.from("{}").toString("base64url"));
  bad(Buffer.from(JSON.stringify(["2026-11-25 10:00", 0, 1])).toString("base64url"));
  bad(Buffer.from(JSON.stringify(["2026-11-25 10:00:00", 9, 1])).toString("base64url"));
  bad(Buffer.from(JSON.stringify(["2026-11-25 10:00:00", 0, -1])).toString("base64url"));
  db.close();
});

test("лента important=1: без note, resume, run_finished; с kind вместе; important=0 — как без параметра", () => {
  const { db, a } = setup();
  const all = listFeed(db, q());
  const noise = ["note", "resume", "run_finished"];
  const important = listFeed(db, q({ important: "1" }));
  assert.doesNotThrow(() => FeedPageSchema.parse(important));
  assert.ok(important.items.every((i) => !noise.includes(i.kind)));
  assert.deepEqual(
    important.items.map((i) => i.id),
    all.items.filter((i) => !noise.includes(i.kind)).map((i) => i.id),
  );
  assert.ok(important.items.length > 0 && important.items.length < all.items.length);
  const kinds = new Set(important.items.map((i) => i.kind));
  assert.ok(kinds.has("hold") && kinds.has("run_started") && kinds.has("budget_stop"));
  const both = listFeed(db, q({ important: "1", kind: "note,hold", project: String(a.id) }));
  assert.deepEqual([...new Set(both.items.map((i) => i.kind))], ["hold"]);
  assert.deepEqual(listFeed(db, q({ important: "0" })), all);
  assert.throws(() => q({ important: "yes" }));
});
