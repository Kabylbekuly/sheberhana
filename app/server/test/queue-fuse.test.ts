import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Runner, Task, TaskEventKind } from "@sheberhana/shared";
import { registerFuse } from "../src/api/fuse.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { getFuse, tripFuse } from "../src/db/fuse.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { listAttention } from "../src/overview/attention.ts";
import { createAutoStart } from "../src/runner/autostart.ts";
import { FUSE_IDLE_REASON, createFuse, fuseCause } from "../src/runner/fuse.ts";
import { runWorker } from "../src/runner/worker.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";

// Предохранитель очереди (журнал помех № 11): две задачи подряд упали на одном техническом сбое — исполнители
// проекта не берут новых, автоплей стоит, владельцу — один пункт «Ждёт меня»; «Продолжить» снимает с паузы
// задачи этой причины и запускает очередь.

const WT = (id: string) => `не удалось создать worktree /Users/x/proj-wt/${id}: fatal: refusing to run, git config changed`;

function setup(name = "demo") {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name, path: `/sheber-fuse-${name}` }), "2026-12-06 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const make = (id: string, extra: Record<string, unknown> = {}) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`], ...extra }));
  const fail = (id: string, reason = WT(id)) => {
    make(id);
    board.take(pid, id, "auto-1");
    board.hold(pid, id, reason, "auto");
  };
  const progress = (id: string, kind: TaskEventKind) =>
    bus.emit({ type: "task.event", project_id: pid, task_id: id, event: { id: 0, task_id: id, time: "2026-12-06 10:05", who: "dev-1", text: kind, kind } });
  return { db, pid, bus, board, make, fail, progress };
}

const live = new Set<{ dispose(): void }>();
afterEach(() => {
  for (const x of live) x.dispose();
  live.clear();
});

function watch(s: ReturnType<typeof setup>) {
  const kicks: number[] = [];
  const fuse = createFuse({ db: s.db, bus: s.bus, board: s.board, kick: (pid) => kicks.push(pid) });
  live.add(fuse);
  return { fuse, kicks };
}

test("fuseCause: технические паузы сравниваются без задачи, исполнителя, оценки Jev и чисел; паузы по существу — null", () => {
  assert.equal(fuseCause(`HOLD: ${WT("SPR-1-T-A")}`, "SPR-1-T-A"), fuseCause(WT("SPR-1-T-B"), "SPR-1-T-B"));
  assert.equal(fuseCause(WT("SPR-1-T-A"), "SPR-1-T-A"), "не удалось создать worktree /Users/x/proj-wt/<задача>: fatal: refusing to run, git config changed");
  assert.equal(fuseCause("dev-2 завершился, не закрыв задачу", "A"), fuseCause("auto-1 завершился, не закрыв задачу", "B"));
  assert.equal(fuseCause("dev-2 завершился, не закрыв задачу", "A"), "<исполнитель> завершился, не закрыв задачу");
  assert.equal(fuseCause("проверяющий dev-1 завершился, не вынеся решения", "A"), "проверяющий <исполнитель> завершился, не вынеся решения");
  assert.equal(
    fuseCause("сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (оценка Jev, уверенность 99%)", "A"),
    fuseCause("сбой окружения, повтор на другом движке не поможет — проверь рабочую копию и инструменты (оценка Jev, уверенность 73%)", "B"),
  );
  assert.equal(fuseCause("молчал 25 мин", "A"), "молчал N мин");
  assert.notEqual(fuseCause("движок codex не запустился (код 1): model not supported", "A"), fuseCause("движок claude не запустился (код 1): model not supported", "B"));
  assert.notEqual(fuseCause(WT("A"), "A"), fuseCause("не удалось создать worktree /Users/x/proj-wt/B: fatal: disk full", "B"));
  assert.ok(fuseCause("хук before_run из WORKFLOW.md не прошёл — агент не запускался: exit 1", "A"));
  assert.ok(fuseCause("проверить нельзя: нет рабочей копии /x и ветки task/A", "A"));
  for (const text of [
    "проверка вернула 2 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека",
    "зацикливание: 3 раза подряд один и тот же вызов без правок файлов (Bash: npm test)",
    "ПОВЫШАТЬ НЕКУДА: 2 раза подряд не справилась модель уровня «сложная»",
    "Какой формат даты выбрать?",
  ]) {
    assert.equal(fuseCause(text, "A"), null, text);
  }
});

test("две задачи подряд с одной причиной — предохранитель; третья с той же причиной — в его список; заметки в журналах", () => {
  const s = setup();
  watch(s);
  s.fail("SPR-1-T-A");
  assert.equal(getFuse(s.db, s.pid), null, "одна задача — ещё не подряд");
  s.fail("SPR-1-T-B");
  const f = getFuse(s.db, s.pid);
  assert.ok(f);
  assert.deepEqual(f.tasks, ["SPR-1-T-A", "SPR-1-T-B"]);
  assert.equal(f.reason, WT("SPR-1-T-B"));
  assert.match(listEvents(s.db, s.pid, "SPR-1-T-B").at(-1)!.text, /^предохранитель: вторая задача подряд упала так же, как SPR-1-T-A/);
  s.fail("SPR-1-T-C");
  assert.deepEqual(getFuse(s.db, s.pid)!.tasks, ["SPR-1-T-A", "SPR-1-T-B", "SPR-1-T-C"]);
  assert.equal(getFuse(s.db, s.pid)!.reason, WT("SPR-1-T-C"));
  assert.match(listEvents(s.db, s.pid, "SPR-1-T-C").at(-1)!.text, /^предохранитель уже стоит по этой причине/);
  s.fail("SPR-1-T-D", "молчал 25 мин");
  assert.deepEqual(getFuse(s.db, s.pid)!.tasks, ["SPR-1-T-A", "SPR-1-T-B", "SPR-1-T-C"], "другая причина в список не идёт");
});

test("не подряд: та же задача дважды, разные причины, итог работы между сбоями, нетехническая пауза между ними", () => {
  // та же задача дважды (владелец снял, упала снова) — это не общая поломка
  const a = setup("a");
  watch(a);
  a.fail("SPR-1-T-A");
  a.board.resume(a.pid, "SPR-1-T-A");
  a.board.take(a.pid, "SPR-1-T-A", "auto-1");
  a.board.hold(a.pid, "SPR-1-T-A", WT("SPR-1-T-A"), "auto");
  assert.equal(getFuse(a.db, a.pid), null);

  const b = setup("b");
  watch(b);
  b.fail("SPR-1-T-A");
  b.fail("SPR-1-T-B", "dev-1 завершился, не закрыв задачу");
  b.fail("SPR-1-T-C");
  assert.equal(getFuse(b.db, b.pid), null, "между одинаковыми — другая причина");

  for (const kind of ["done", "to_review", "approve", "reject", "merged", "check_failed", "hold", "bounced"] as const) {
    const c = setup(`c-${kind}`);
    watch(c);
    c.fail("SPR-1-T-A");
    c.progress("SPR-1-T-X", kind);
    c.fail("SPR-1-T-B");
    assert.equal(getFuse(c.db, c.pid), null, `итог работы между сбоями: ${kind}`);
  }
  const d = setup("d");
  watch(d);
  d.fail("SPR-1-T-A");
  d.progress("SPR-1-T-X", "note");
  d.progress("SPR-1-T-X", "usage");
  d.fail("SPR-1-T-B");
  assert.ok(getFuse(d.db, d.pid), "заметки и расход — не итог, подряд не обрывается");

  const e = setup("e");
  watch(e);
  e.fail("SPR-1-T-A");
  e.fail("SPR-1-T-X", "проверка вернула 2 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека");
  e.fail("SPR-1-T-B");
  assert.equal(getFuse(e.db, e.pid), null, "нетехническая пауза — система дошла до итога");

  // проекты считаются раздельно
  const f = setup("f");
  watch(f);
  const other = insertProject(f.db, CreateProjectSchema.parse({ name: "other", path: "/sheber-fuse-other" }), "2026-12-06 10:00").id;
  f.fail("SPR-1-T-A");
  f.board.create(other, CreateTaskSchema.parse({ id: "SPR-1-T-B", title: "b", scope: ["src/b/"] }));
  f.board.take(other, "SPR-1-T-B", "auto-1");
  f.board.hold(other, "SPR-1-T-B", WT("SPR-1-T-B"), "auto");
  assert.equal(getFuse(f.db, f.pid), null);
  assert.equal(getFuse(f.db, other), null);
});

test("«Продолжить»: снимает предохранитель и с паузы только задачи, всё ещё стоящие на его причине; повтор — conflict", () => {
  const s = setup();
  const { fuse, kicks } = watch(s);
  s.fail("SPR-1-T-A");
  s.fail("SPR-1-T-B");
  s.fail("SPR-1-T-C");
  s.fail("SPR-1-T-D");
  // владелец уже снял A сам; C поставил на паузу со своей причиной
  s.board.resume(s.pid, "SPR-1-T-A");
  s.board.hold(s.pid, "SPR-1-T-C", "жду ответа заказчика", "owner");
  assert.deepEqual(fuse.reset(s.pid), { resumed: ["SPR-1-T-B", "SPR-1-T-D"] });
  assert.equal(getFuse(s.db, s.pid), null);
  assert.equal(getTask(s.db, s.pid, "SPR-1-T-B")?.status, "new");
  assert.equal(getTask(s.db, s.pid, "SPR-1-T-C")?.status, "hold");
  assert.deepEqual(kicks, [s.pid], "очередь запущена");
  assert.throws(() => fuse.reset(s.pid), (e: unknown) => e instanceof BoardError && e.code === "conflict");
  // после снятия счёт заново: одна упавшая задача предохранитель не включает
  s.fail("SPR-1-T-E");
  assert.equal(getFuse(s.db, s.pid), null);
});

// пул подменён: кого запустил автоплей
function fakePool() {
  const runners: Runner[] = [];
  const calls: string[] = [];
  return {
    calls,
    onKick: () => () => {},
    list: (pid: number) => runners.filter((r) => r.project_id === pid),
    startOnly(pid: number, req: { only: (t: Task) => boolean; prefix?: string }) {
      const name = `${req.prefix ?? "day"}-${calls.length + 1}`;
      calls.push(name);
      runners.push({ project_id: pid, name, task_id: null, alive: true, idle: false, since: "2026-12-06 10:00:00" });
      return { name, finished: Promise.resolve("") };
    },
  };
}

test("автоплей: при сработавшем предохранителе не запускает исполнителей, запуск задачи отказывает с причиной; resetFuse — снова идёт", () => {
  const s = setup();
  updateProject(s.db, s.pid, { auto_start: true });
  const pool = fakePool();
  const auto = createAutoStart({ db: s.db, bus: s.bus, board: s.board, pool });
  live.add(auto);
  s.make("SPR-1-T-A");
  assert.equal(pool.calls.length, 1, "без предохранителя автоплей запускает");
  pool.list(s.pid)[0]!.alive = false;
  // два сбоя подряд — через тот же автоплей (его предохранитель подписан на шину)
  s.board.take(s.pid, "SPR-1-T-A", "auto-1");
  s.board.hold(s.pid, "SPR-1-T-A", WT("SPR-1-T-A"), "auto");
  s.make("SPR-1-T-B");
  s.board.take(s.pid, "SPR-1-T-B", "auto-1");
  s.board.hold(s.pid, "SPR-1-T-B", WT("SPR-1-T-B"), "auto");
  assert.ok(getFuse(s.db, s.pid));
  // прежние исполнители вышли: свободных мест полно, держит только предохранитель
  for (const r of pool.list(s.pid)) r.alive = false;
  const before = pool.calls.length;
  s.make("SPR-1-T-C");
  assert.equal(auto.kick(s.pid), 0);
  assert.equal(pool.calls.length, before, "новая задача исполнителя не подняла");
  assert.throws(
    () => auto.startTask(s.pid, "SPR-1-T-C"),
    (e: unknown) => e instanceof BoardError && e.code === "conflict" && /предохранитель/.test(e.message) && /«Продолжить»/.test(e.message),
  );
  assert.deepEqual(auto.resetFuse(s.pid), { resumed: ["SPR-1-T-A", "SPR-1-T-B"] });
  assert.ok(pool.calls.length > before, "после «Продолжить» автоплей запускает исполнителя");
});

test("исполнитель: случай 04.12 — копия не создаётся ни для одной задачи; упали две, остальные ждут в new, после «Продолжить» очередь идёт", async (t) => {
  // папка проекта — не git: каждая задача падает на «не удалось создать worktree» с одной и той же причиной
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fuse-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-06 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const ids = ["SPR-1-T-A", "SPR-1-T-B", "SPR-1-T-C", "SPR-1-T-D", "SPR-1-T-E", "SPR-1-T-F"];
  for (const id of ids) board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const fuse = createFuse({ db, bus, board, kick: () => {} });
  live.add(fuse);
  const waits: (string | null)[] = [];
  const ac = new AbortController();
  t.after(() => ac.abort());
  const done = runWorker({
    db,
    board,
    bus,
    projectId: pid,
    name: "auto-1",
    engine: "fake",
    engines: { fake: createFakeAdapter({}) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: ac.signal,
    peers: () => [],
    setIdle: () => {},
    setWaiting: (why) => waits.push(why),
    log: () => {},
  });
  const until = async (cond: () => boolean) => {
    const end = Date.now() + 5000;
    while (!cond()) {
      if (Date.now() > end) throw new Error("не дождался");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const status = () => ids.map((id) => getTask(db, pid, id)?.status);
  await until(() => waits.some((w) => w !== null));
  await new Promise((r) => setTimeout(r, 150)); // несколько кругов ожидания: ничего нового не берёт
  assert.deepEqual(status(), ["hold", "hold", "new", "new", "new", "new"]);
  assert.match(waits.find((w) => w !== null)!, /^предохранитель: задачи подряд упали одинаково \(не удалось создать worktree .*\) — новых не беру/);
  assert.equal(waits.filter((w) => w !== null).length, 1, "причина ожидания выставлена один раз, без мигания");

  assert.deepEqual(fuse.reset(pid), { resumed: ["SPR-1-T-A", "SPR-1-T-B"] });
  await until(() => waits.at(-1) === null);
  // поломка не исправлена: очередь снова идёт, снова упали две — и снова стоп
  await until(() => getFuse(db, pid) !== null);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(status().filter((x) => x === "hold").length, 2);
  assert.equal(status().filter((x) => x === "new").length, 4);
  ac.abort();
  assert.equal((await done).reason, "остановлен");
});

test("исполнитель: предохранитель сработал, а брать нечего (ни new, ни review) — выходит, а не ждёт вечно", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fuse-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-06 10:00").id;
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  for (const id of ["SPR-1-T-A", "SPR-1-T-B"]) board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  live.add(createFuse({ db, bus, board, kick: () => {} }));
  const waits: (string | null)[] = [];
  const ac = new AbortController();
  t.after(() => ac.abort());
  const timer = setTimeout(() => ac.abort(), 5000);
  t.after(() => clearTimeout(timer));
  const { reason } = await runWorker({
    db,
    board,
    bus,
    projectId: pid,
    name: "auto-1",
    engine: "fake",
    engines: { fake: createFakeAdapter({}) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: ac.signal,
    peers: () => [],
    setIdle: () => {},
    setWaiting: (why) => waits.push(why),
    log: () => {},
  });
  assert.equal(reason, FUSE_IDLE_REASON);
  assert.notEqual(getFuse(db, pid), null, "предохранитель стоит до решения владельца");
  assert.ok(waits.every((w) => w === null), "причины ожидания не выставлено: ждать нечего");
  assert.deepEqual(["SPR-1-T-A", "SPR-1-T-B"].map((id) => getTask(db, pid, id)?.status), ["hold", "hold"]);
});

test("«Ждёт меня»: один пункт предохранителя вместо пауз его задач; чужие паузы остаются; после «Продолжить» пункта нет", () => {
  const s = setup();
  const { fuse } = watch(s);
  s.fail("SPR-1-T-A");
  s.fail("SPR-1-T-B");
  s.fail("SPR-1-T-C");
  s.fail("SPR-1-T-X", "движок codex не запустился (код 1): model not supported"); // другая причина — свой пункт
  s.make("SPR-1-T-Q");
  s.board.hold(s.pid, "SPR-1-T-Q", "Какой формат даты выбрать?", "agent");
  const items = listAttention(s.db, { runners: [] }).items;
  const fuseItems = items.filter((i) => i.kind === "fuse");
  assert.equal(fuseItems.length, 1);
  assert.equal(fuseItems[0]!.project_id, s.pid);
  assert.equal(fuseItems[0]!.who, "fuse");
  assert.equal(fuseItems[0]!.task_id, null);
  assert.match(fuseItems[0]!.text, /^предохранитель: задачи подряд упали одинаково \(SPR-1-T-A, SPR-1-T-B, SPR-1-T-C\) — не удалось создать worktree/);
  assert.match(fuseItems[0]!.text, /«Продолжить»/);
  const byTask = new Set(items.map((i) => i.task_id));
  for (const id of ["SPR-1-T-A", "SPR-1-T-B", "SPR-1-T-C"]) assert.ok(!byTask.has(id), `${id} свёрнута в пункт предохранителя`);
  assert.ok(byTask.has("SPR-1-T-X"), "пауза с другой причиной — своим пунктом");
  assert.ok(byTask.has("SPR-1-T-Q"), "вопрос агента — своим пунктом");
  assert.equal(listAttention(s.db, { runners: [], project: s.pid }).items.filter((i) => i.kind === "fuse").length, 1);
  assert.equal(listAttention(s.db, { runners: [], project: s.pid + 100 }).items.filter((i) => i.kind === "fuse").length, 0);

  fuse.reset(s.pid);
  const after = listAttention(s.db, { runners: [] }).items;
  assert.equal(after.filter((i) => i.kind === "fuse").length, 0);
  // испорченный список задач не роняет «Ждёт меня»: предохранитель стоит — пункт с «Продолжить» есть, без списка
  tripFuse(s.db, { project_id: s.pid, cause: "c", reason: "r", tasks: [], tripped: "2026-12-06 11:00:00" });
  s.db.prepare("UPDATE project_fuse SET tasks = 'не json' WHERE project_id = ?").run(s.pid);
  const broken = listAttention(s.db, { runners: [] }).items.filter((i) => i.kind === "fuse");
  assert.equal(broken.length, 1);
  assert.equal(broken[0]!.text.startsWith("предохранитель: задачи подряд упали одинаково — r. "), true, broken[0]!.text);
});

test("POST /api/projects/:pid/fuse/reset: снятые задачи; не срабатывал — 409; нет проекта — 404", async (t) => {
  const s = setup();
  const { fuse } = watch(s);
  const app = Fastify();
  registerErrorHandler(app);
  registerFuse(app, { db: s.db, autoStart: { resetFuse: fuse.reset } });
  t.after(() => app.close());
  s.fail("SPR-1-T-A");
  s.fail("SPR-1-T-B");
  const ok = await app.inject({ method: "POST", url: `/api/projects/${s.pid}/fuse/reset` });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { resumed: ["SPR-1-T-A", "SPR-1-T-B"] });
  const again = await app.inject({ method: "POST", url: `/api/projects/${s.pid}/fuse/reset` });
  assert.equal(again.statusCode, 409);
  assert.match(again.json().message, /не срабатывал/);
  const none = await app.inject({ method: "POST", url: "/api/projects/999/fuse/reset" });
  assert.equal(none.statusCode, 404);
});
