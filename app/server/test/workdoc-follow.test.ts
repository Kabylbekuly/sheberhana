import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, CreateTaskSchema, KB_OWNER, OWNER_USER_ID, WORK_DOC_DRAFT_OVER } from "@sheberhana/shared";
import type { DocVariant, Plan, PlanKind, ServerEvent } from "@sheberhana/shared";
import { register } from "../src/api/work-doc-follow.ts";
import type { ApiContext } from "../src/api/context.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { Board } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { getPlan, insertPlan, listPlansByStatus, updatePlan } from "../src/db/plans.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { createUser, patchUser } from "../src/db/users.ts";
import { approvePlan, discardPlan } from "../src/planning/view.ts";
import { LAUNCH_INTERRUPTED, signatureText, startDocFollow } from "../src/workdoc/follow.ts";
import type { DocFollow } from "../src/workdoc/follow.ts";
import { getDocLink, insertDocLink } from "../src/workdoc/links.ts";
import { createWorkDoc } from "../src/workdoc/store.ts";

const T0 = "2026-12-02 10:00:00";
const VARIANT: DocVariant = { kind: "task", title: "Экспорт отчёта", summary: "Кнопка выгрузки CSV" };
const SIGN = "Задача заведена из рабочего документа";
const BODY = "## Цель\nВыгрузка отчёта.\n\n## Что сделать\n- [ ] кнопка\n\n## Критерии готовности\n- [ ] файл скачивается\n";

function setup(opts: { board?: (b: Board) => Board; author?: string } = {}) {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const realBoard = createBoard({ db, bus });
  const board = opts.board ? opts.board(realBoard) : realBoard;
  const project = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/Users/owner/${name}`, check: "npm test", review: false }), "2026-12-02 10:00").id;
  const pa = project("alpha");
  const pb = project("beta");
  const anya = createUser(db, { name: "Аня", time: T0 });
  patchUser(db, OWNER_USER_ID, { name: "Аня" });
  const doc = createWorkDoc(db, pa, "План релиза", { name: KB_OWNER, kind: "owner" });
  const docB = createWorkDoc(db, pb, "Заметки", { name: KB_OWNER, kind: "owner" });
  const who = opts.author ?? `user:${OWNER_USER_ID}`;
  const memberWho = `user:${anya.id}`;

  /** План в базе; status — сразу записать конец (в проекте может идти только один план). */
  const newPlan = (pid: number, kind: PlanKind = "task", status?: Plan["status"], error = "") => {
    const plan = insertPlan(db, { project_id: pid, goal: "быстрая задача", kind, engine: "claude", max_turns: 50, created: nowSecond() });
    return status === undefined ? plan : updatePlan(db, plan.id, { status, error, updated: nowSecond() });
  };
  const calls: number[] = [];
  const planner = {
    startQuickTask: async (projectId: number) => {
      calls.push(projectId);
      if (listPlansByStatus(db, ["running"], projectId).length > 0) throw new BoardError("conflict", "план уже идёт");
      return newPlan(projectId);
    },
  };
  const link = (pid: number, pageId: number, status: "queued" | "planning", planId?: number, author = who) =>
    insertDocLink(db, {
      project_id: pid,
      page_id: pageId,
      kind: "task",
      status,
      ...(planId !== undefined ? { plan_id: planId } : {}),
      author,
      excerpt: "Нужна выгрузка отчёта",
      variant: VARIANT,
    });
  /** Черновики плана: главная и n−1 подзадач с разными scope. */
  const drafts = (pid: number, planId: number, n: number, sprint = 1, extra: Record<string, unknown> = {}) => {
    const main = `SPR-${sprint}-SERVER-MAIN${planId}`;
    for (let i = 0; i < n; i++) {
      const id = i === 0 ? main : `SPR-${sprint}-SERVER-SUB${planId}X${i}`;
      board.create(
        pid,
        CreateTaskSchema.parse({
          id,
          title: `Задача ${id}`,
          area: "SERVER",
          priority: "P2",
          scope: [`app/${id}.ts`],
          body: BODY,
          draft: true,
          ...(i === 0 ? {} : { parent_id: main }),
          ...(i === 0 ? extra : {}),
        }),
        { planId },
      );
    }
    return main;
  };
  /** Конец плана, как его записывает планировщик: статус в базе и plan.changed. */
  const finish = (planId: number, status: Plan["status"], error = ""): Plan => {
    const plan = updatePlan(db, planId, { status, error, updated: nowSecond() });
    bus.emit({ type: "plan.changed", project_id: plan.project_id, plan });
    return plan;
  };
  const signs = (pid: number, taskId: string) =>
    db
      .prepare("SELECT who, text FROM task_events WHERE project_id = ? AND task_id = ? AND kind = 'note' AND text LIKE ? ORDER BY id")
      .all(pid, taskId, `${SIGN}%`)
      .map((r) => ({ who: String(r.who), text: String(r.text) }));
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const kbChanged = () => seen.filter((e) => e.type === "kb.changed");
  const follows: DocFollow[] = [];
  const follow = () => {
    const f = startDocFollow({ db, bus, board, planner });
    follows.push(f);
    return f;
  };
  return { db, bus, board, pa, pb, doc, docB, who, memberWho, newPlan, planner, calls, link, drafts, finish, signs, kbChanged, follow, follows };
}

for (const author of ["owner", "owner@phone", `user:${OWNER_USER_ID}`]) {
  test(`выбор ${author}: до порога автоутверждается, выше — черновик`, async (t) => {
    const s = setup({ author });
    const f = s.follow();
    t.after(() => f.stop());
    for (const count of [1, WORK_DOC_DRAFT_OVER, WORK_DOC_DRAFT_OVER + 1]) {
      const plan = s.newPlan(s.pa);
      const link = s.link(s.pa, s.doc.id, "planning", plan.id);
      const main = s.drafts(s.pa, plan.id, count);
      s.finish(plan.id, "ready");
      await f.idle();
      const auto = count <= WORK_DOC_DRAFT_OVER;
      assert.equal(getPlan(s.db, plan.id)?.status, auto ? "approved" : "ready");
      assert.equal(getTask(s.db, s.pa, main)?.status, auto ? "new" : "draft");
      assert.equal(getDocLink(s.db, s.pa, link.id).status, auto ? "created" : "draft");
    }
  });
}

for (const restore of [false, true]) {
  for (const count of [1, WORK_DOC_DRAFT_OVER, WORK_DOC_DRAFT_OVER + 1]) {
    test(`выбор участника: ${count} задач остаются черновиком (${restore ? "перезапуск" : "событие"}) до утверждения владельцем`, async (t) => {
      const s = setup();
      const plan = s.newPlan(s.pa);
      const link = s.link(s.pa, s.doc.id, "planning", plan.id, s.memberWho);
      const main = s.drafts(s.pa, plan.id, count);
      const f = restore ? undefined : s.follow();
      const ready = s.finish(plan.id, "ready");
      const follower = f ?? s.follow();
      t.after(() => follower.stop());
      if (restore) await follower.resolveAll();
      await follower.idle();
      assert.equal(getPlan(s.db, plan.id)?.status, "ready");
      assert.equal(getTask(s.db, s.pa, main)?.status, "draft");
      const draft = getDocLink(s.db, s.pa, link.id);
      assert.equal(draft.status, "draft");
      assert.equal(draft.task_id, main);
      assert.deepEqual(s.signs(s.pa, main), [{ who: s.memberWho, text: signatureText("План релиза", s.pa, s.doc.id, "Аня") }]);
      s.bus.emit({ type: "plan.changed", project_id: s.pa, plan: ready });
      await follower.resolveAll();
      await follower.idle();
      assert.equal(getPlan(s.db, plan.id)?.status, "ready");
      assert.equal(s.signs(s.pa, main).length, 1);
      approvePlan({ db: s.db, board: s.board, bus: s.bus }, getPlan(s.db, plan.id)!);
      await follower.idle();
      assert.equal(getDocLink(s.db, s.pa, link.id).status, "created");
      assert.equal(getTask(s.db, s.pa, main)?.status, "new");
      assert.equal(s.signs(s.pa, main).length, 1);
    });
  }
}

test("план из 2 задач → утверждён сам: задачи new, связь created с ID главной, одна подпись автора", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  const main = s.drafts(s.pa, plan.id, 2);
  s.finish(plan.id, "ready");
  await f.idle();

  assert.equal(getPlan(s.db, plan.id)?.status, "approved");
  assert.equal(getTask(s.db, s.pa, main)?.status, "new");
  assert.equal(getTask(s.db, s.pa, `SPR-1-SERVER-SUB${plan.id}X1`)?.status, "new");
  const got = getDocLink(s.db, s.pa, l.id);
  assert.equal(got.status, "created");
  assert.equal(got.task_id, main);
  assert.equal(got.error, null);
  assert.deepEqual(s.signs(s.pa, main), [{ who: s.who, text: signatureText("План релиза", s.pa, s.doc.id, "Аня") }]);
  assert.match(s.signs(s.pa, main)[0]!.text, new RegExp(`«План релиза» \\(/p/${s.pa}/docs/${s.doc.id}\\) — автор: Аня$`));
  assert.ok(s.kbChanged().some((e) => e.type === "kb.changed" && e.page_id === s.doc.id && e.project_id === s.pa));
  // подзадача подписи не получает
  assert.deepEqual(s.signs(s.pa, `SPR-1-SERVER-SUB${plan.id}X1`), []);
});

test("повторные plan.changed (ready и approved) по тому же плану не дают второй подписи и не меняют created", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  const main = s.drafts(s.pa, plan.id, 1);
  const ready = s.finish(plan.id, "ready");
  await f.idle();
  const before = getDocLink(s.db, s.pa, l.id);
  // устаревший снимок ready и повтор approved
  s.bus.emit({ type: "plan.changed", project_id: s.pa, plan: ready });
  s.bus.emit({ type: "plan.changed", project_id: s.pa, plan: getPlan(s.db, plan.id)! });
  await f.idle();
  const after = getDocLink(s.db, s.pa, l.id);
  assert.equal(after.status, "created");
  assert.equal(after.task_id, main);
  assert.equal(after.updated, before.updated);
  assert.equal(s.signs(s.pa, main).length, 1);
});

test(`ровно ${WORK_DOC_DRAFT_OVER} задачи — ещё утверждается сам`, async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  s.drafts(s.pa, plan.id, WORK_DOC_DRAFT_OVER);
  s.finish(plan.id, "ready");
  await f.idle();
  assert.equal(getPlan(s.db, plan.id)?.status, "approved");
  assert.equal(getDocLink(s.db, s.pa, l.id).status, "created");
});

test("план из 4 задач → черновик с подписью; утверждение владельцем позже → created без второй подписи", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  const main = s.drafts(s.pa, plan.id, 4);
  s.finish(plan.id, "ready");
  await f.idle();

  assert.equal(getPlan(s.db, plan.id)?.status, "ready");
  assert.equal(getTask(s.db, s.pa, main)?.status, "draft");
  const draft = getDocLink(s.db, s.pa, l.id);
  assert.equal(draft.status, "draft");
  assert.equal(draft.task_id, main);
  assert.equal(s.signs(s.pa, main).length, 1);

  // повтор ready не меняет черновик
  s.bus.emit({ type: "plan.changed", project_id: s.pa, plan: getPlan(s.db, plan.id)! });
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, l.id).updated, draft.updated);

  approvePlan({ db: s.db, board: s.board, bus: s.bus }, getPlan(s.db, plan.id)!);
  await f.idle();
  const created = getDocLink(s.db, s.pa, l.id);
  assert.equal(created.status, "created");
  assert.equal(created.task_id, main);
  assert.equal(getTask(s.db, s.pa, main)?.status, "new");
  assert.equal(s.signs(s.pa, main).length, 1);
});

test("черновик отклонён владельцем → связь failed", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  s.drafts(s.pa, plan.id, 5);
  s.finish(plan.id, "ready");
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, l.id).status, "draft");
  discardPlan({ db: s.db, board: s.board, bus: s.bus }, getPlan(s.db, plan.id)!);
  await f.idle();
  const got = getDocLink(s.db, s.pa, l.id);
  assert.equal(got.status, "failed");
  assert.match(got.error ?? "", /отклон|discarded|план №/);
});

test("утверждение не целиком (задача заблокирована проверкой) → связь draft с подписью", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  const main = s.drafts(s.pa, plan.id, 2, 1, { depends_on: ["SPR-9-SERVER-NOPE"] });
  s.finish(plan.id, "ready");
  await f.idle();
  assert.equal(getPlan(s.db, plan.id)?.status, "ready");
  assert.equal(getTask(s.db, s.pa, main)?.status, "draft");
  const got = getDocLink(s.db, s.pa, l.id);
  assert.equal(got.status, "draft");
  assert.equal(got.task_id, main);
  assert.equal(s.signs(s.pa, main).length, 1);
});

test("failed → связь failed с ошибкой плана; stopped без текста — подпись статуса; план без задач — failed", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const p1 = s.newPlan(s.pa);
  const l1 = s.link(s.pa, s.doc.id, "planning", p1.id);
  s.finish(p1.id, "failed", "lead вышел с кодом 1");
  await f.idle();
  assert.deepEqual([getDocLink(s.db, s.pa, l1.id).status, getDocLink(s.db, s.pa, l1.id).error], ["failed", "lead вышел с кодом 1"]);

  const p2 = s.newPlan(s.pa);
  const l2 = s.link(s.pa, s.doc.id, "planning", p2.id);
  s.finish(p2.id, "stopped");
  await f.idle();
  const g2 = getDocLink(s.db, s.pa, l2.id);
  assert.equal(g2.status, "failed");
  assert.match(g2.error ?? "", new RegExp(`план №${p2.id}`));

  const p3 = s.newPlan(s.pa);
  const l3 = s.link(s.pa, s.doc.id, "planning", p3.id);
  s.finish(p3.id, "ready");
  await f.idle();
  assert.deepEqual([getDocLink(s.db, s.pa, l3.id).status, getDocLink(s.db, s.pa, l3.id).error], ["failed", "план не предложил задач"]);
});

test("конец чужого плана проекта запускает связь queued; running и другой проект — не запускают", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const other = s.newPlan(s.pa, "tasks");
  const q = s.link(s.pa, s.doc.id, "queued");
  // план идёт — очередь стоит
  s.bus.emit({ type: "plan.changed", project_id: s.pa, plan: other });
  await f.idle();
  assert.deepEqual(s.calls, []);
  // конец плана другого проекта — не трогает очередь alpha
  const foreign = s.newPlan(s.pb, "tasks");
  s.finish(foreign.id, "approved");
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, q.id).status, "queued");

  s.finish(other.id, "approved");
  await f.idle();
  assert.deepEqual(s.calls, [s.pa]);
  const got = getDocLink(s.db, s.pa, q.id);
  assert.equal(got.status, "planning");
  assert.ok(got.plan_id !== null);
  assert.equal(getPlan(s.db, got.plan_id!)?.status, "running");
});

test("быстрая задача из очереди доходит до конца: следующая в очереди стартует после утверждения первой", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const a = s.link(s.pa, s.doc.id, "queued");
  const b = s.link(s.pa, s.doc.id, "queued");
  await f.resolveAll();
  await f.idle();
  const first = getDocLink(s.db, s.pa, a.id);
  assert.equal(first.status, "planning");
  assert.equal(getDocLink(s.db, s.pa, b.id).status, "queued");

  s.drafts(s.pa, first.plan_id!, 1);
  s.finish(first.plan_id!, "ready");
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, a.id).status, "created");
  const second = getDocLink(s.db, s.pa, b.id);
  assert.equal(second.status, "planning");
  assert.notEqual(second.plan_id, first.plan_id);
  // один план за раз: запусков ровно два, без конфликтов
  assert.deepEqual(s.calls, [s.pa, s.pa]);
});

test("resolveAll после перезапуска: связи по статусу плана, planning без plan_id — failed «запуск прерван», очереди проектов запущены", async (t) => {
  const s = setup();
  // пока сервис стоял: планировщик пометил прерванный план, план ready уже лежит, черновик утверждён
  const pFailed = s.newPlan(s.pa, "task", "failed", "сервис перезапущен");
  const lFailed = s.link(s.pa, s.doc.id, "planning", pFailed.id);
  const pReady = s.newPlan(s.pa, "task", "ready");
  const lReady = s.link(s.pa, s.doc.id, "planning", pReady.id);
  const main = s.drafts(s.pa, pReady.id, 2);
  const lLost = s.link(s.pa, s.doc.id, "planning");
  const pApproved = s.newPlan(s.pa, "task", "ready");
  const lDraft = s.link(s.pa, s.doc.id, "planning", pApproved.id);
  const mainApproved = s.drafts(s.pa, pApproved.id, 4, 2);
  const lB = s.link(s.pb, s.docB.id, "queued");
  const f0 = s.follow();
  s.bus.emit({ type: "plan.changed", project_id: s.pa, plan: getPlan(s.db, pApproved.id)! });
  await f0.idle();
  f0.stop();
  assert.equal(getDocLink(s.db, s.pa, lDraft.id).status, "draft");
  approvePlan({ db: s.db, board: s.board, bus: s.bus }, getPlan(s.db, pApproved.id)!);
  assert.equal(getDocLink(s.db, s.pa, lDraft.id).status, "draft", "остановленный наблюдатель не реагирует");
  s.calls.length = 0;

  const f = s.follow();
  t.after(() => f.stop());
  await f.resolveAll();
  await f.idle();
  assert.deepEqual([getDocLink(s.db, s.pa, lFailed.id).status, getDocLink(s.db, s.pa, lFailed.id).error], ["failed", "сервис перезапущен"]);
  const ready = getDocLink(s.db, s.pa, lReady.id);
  assert.deepEqual([ready.status, ready.task_id], ["created", main]);
  assert.equal(getPlan(s.db, pReady.id)?.status, "approved");
  assert.equal(s.signs(s.pa, main).length, 1);
  assert.deepEqual([getDocLink(s.db, s.pa, lDraft.id).status, getDocLink(s.db, s.pa, lDraft.id).task_id], ["created", mainApproved]);
  assert.equal(s.signs(s.pa, mainApproved).length, 1);
  // связь planning без plan_id в очередь не возвращается (план мог уже идти без связи — был бы дубль): failed с причиной
  const lost = getDocLink(s.db, s.pa, lLost.id);
  assert.deepEqual([lost.status, lost.plan_id, lost.error], ["failed", null, LAUNCH_INTERRUPTED]);
  // очередь beta запущена, alpha запускать нечего
  assert.equal(getDocLink(s.db, s.pb, lB.id).status, "planning");
  assert.deepEqual(s.calls, [s.pb]);

  // повторный проход ничего не меняет
  await f.resolveAll();
  await f.idle();
  assert.equal(s.signs(s.pa, main).length, 1);
  assert.equal(getDocLink(s.db, s.pa, lReady.id).status, "created");
});

test("resolveAll: ошибка одной связи не мешает остальным и пишется в лог", async (t) => {
  const s = setup();
  const errors: string[] = [];
  t.mock.method(console, "error", (msg: string) => errors.push(msg));
  const pBad = s.newPlan(s.pa, "task", "ready");
  const lBad = s.link(s.pa, s.doc.id, "planning", pBad.id);
  s.drafts(s.pa, pBad.id, 4, 1);
  const pGood = s.newPlan(s.pa, "task", "ready");
  const lGood = s.link(s.pa, s.doc.id, "planning", pGood.id);
  s.drafts(s.pa, pGood.id, 4, 2);
  // запись первой связи падает в базе
  s.db.exec(
    `CREATE TRIGGER doc_links_fail BEFORE UPDATE ON doc_links WHEN OLD.id = ${lBad.id} BEGIN SELECT RAISE(ABORT, 'диск недоступен'); END`,
  );

  const f = s.follow();
  t.after(() => f.stop());
  await f.resolveAll();
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, lBad.id).status, "planning");
  assert.equal(getDocLink(s.db, s.pa, lGood.id).status, "draft");
  assert.ok(errors.some((e) => e.includes(`№${lBad.id}`) && e.includes("диск недоступен")), errors.join("\n"));
});

test("сбой подписи не откатывает переход связи и пишется в лог", async (t) => {
  const s = setup({
    board: (b) => ({
      ...b,
      note: (pid, id, who, text, kind) => {
        if (text.startsWith(SIGN)) throw new Error("журнал недоступен");
        return b.note(pid, id, who, text, kind);
      },
    }),
  });
  const errors: string[] = [];
  t.mock.method(console, "error", (msg: string) => errors.push(msg));
  const f = s.follow();
  t.after(() => f.stop());
  const p1 = s.newPlan(s.pa);
  const l1 = s.link(s.pa, s.doc.id, "planning", p1.id);
  const main1 = s.drafts(s.pa, p1.id, 2, 1);
  s.finish(p1.id, "ready");
  await f.idle();
  assert.deepEqual([getDocLink(s.db, s.pa, l1.id).status, getDocLink(s.db, s.pa, l1.id).task_id], ["created", main1]);
  assert.equal(getTask(s.db, s.pa, main1)?.status, "new");

  const p2 = s.newPlan(s.pa);
  const l2 = s.link(s.pa, s.doc.id, "planning", p2.id);
  const main2 = s.drafts(s.pa, p2.id, 4, 2);
  s.finish(p2.id, "ready");
  await f.idle();
  assert.deepEqual([getDocLink(s.db, s.pa, l2.id).status, getDocLink(s.db, s.pa, l2.id).task_id], ["draft", main2]);
  assert.deepEqual(s.signs(s.pa, main1), []);
  assert.ok(errors.some((e) => e.includes(`№${l1.id}`) && e.includes(main1) && e.includes("журнал недоступен")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes(`№${l2.id}`) && e.includes("журнал недоступен")), errors.join("\n"));
});

test("resolveAll: план связи не найден → связь failed без plan_id, остальные разрешаются", async (t) => {
  const s = setup();
  const errors: string[] = [];
  t.mock.method(console, "error", (msg: string) => errors.push(msg));
  const pGone = s.newPlan(s.pa, "task", "ready");
  const lGone = s.link(s.pa, s.doc.id, "planning", pGone.id);
  const pDraft = s.newPlan(s.pa, "task", "ready");
  const lDraft = s.link(s.pa, s.doc.id, "planning", pDraft.id);
  s.drafts(s.pa, pDraft.id, 4, 2);
  // план пропал из базы, а ссылка осталась (как в старой базе без каскада)
  s.db.exec("PRAGMA foreign_keys = OFF");
  s.db.prepare("DELETE FROM plans WHERE id = ?").run(pGone.id);
  s.db.exec("PRAGMA foreign_keys = ON");
  assert.equal(getDocLink(s.db, s.pa, lGone.id).plan_id, pGone.id);

  const f = s.follow();
  t.after(() => f.stop());
  await f.resolveAll();
  await f.idle();
  const gone = getDocLink(s.db, s.pa, lGone.id);
  assert.deepEqual([gone.status, gone.plan_id, gone.error], ["failed", null, `план №${pGone.id} не найден`]);
  assert.ok(s.kbChanged().some((e) => e.type === "kb.changed" && e.page_id === s.doc.id));
  assert.equal(getDocLink(s.db, s.pa, lDraft.id).status, "draft");
  assert.deepEqual(errors, []);

  // повторный проход не трогает failed
  await f.resolveAll();
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, lGone.id).updated, gone.updated);
});

test("resolveAll: план связи из другого проекта → связь failed без plan_id, чужой план не трогается", async (t) => {
  const s = setup();
  const pForeign = s.newPlan(s.pb, "task", "ready");
  s.drafts(s.pb, pForeign.id, 2);
  const l = s.link(s.pa, s.doc.id, "planning");
  // запись связи не пропустит чужой план — ссылка, как в битой базе, ставится напрямую
  s.db.prepare("UPDATE doc_links SET plan_id = ? WHERE id = ?").run(pForeign.id, l.id);
  assert.equal(getDocLink(s.db, s.pa, l.id).plan_id, pForeign.id);

  const f = s.follow();
  t.after(() => f.stop());
  await f.resolveAll();
  await f.idle();
  const got = getDocLink(s.db, s.pa, l.id);
  assert.deepEqual([got.status, got.plan_id, got.error], ["failed", null, `план №${pForeign.id} не найден`]);
  assert.equal(getPlan(s.db, pForeign.id)?.status, "ready", "чужой план не утверждён");
});

test("план утверждён (approved) без задач при связи planning → failed «план не предложил задач»", async (t) => {
  const s = setup();
  const f = s.follow();
  t.after(() => f.stop());
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  s.finish(plan.id, "approved");
  await f.idle();
  const got = getDocLink(s.db, s.pa, l.id);
  assert.deepEqual([got.status, got.task_id, got.error], ["failed", null, "план не предложил задач"]);
});

test("stop: после остановки события плана не обрабатываются и очередь не запускается", async () => {
  const s = setup();
  const f = s.follow();
  const plan = s.newPlan(s.pa);
  const l = s.link(s.pa, s.doc.id, "planning", plan.id);
  s.link(s.pa, s.doc.id, "queued");
  f.stop();
  s.finish(plan.id, "failed", "ошибка");
  await f.idle();
  assert.equal(getDocLink(s.db, s.pa, l.id).status, "planning");
  assert.deepEqual(s.calls, []);
});

test("api/work-doc-follow: без планировщика не запускается; с ним — слушает шину до закрытия приложения", async () => {
  const s = setup();
  const none = Fastify();
  register(none, { db: s.db, bus: s.bus, board: s.board } as ApiContext);
  await none.ready();
  const p0 = s.newPlan(s.pa);
  const l0 = s.link(s.pa, s.doc.id, "planning", p0.id);
  s.finish(p0.id, "failed", "x");
  await none.close();
  assert.equal(getDocLink(s.db, s.pa, l0.id).status, "planning");

  const app = Fastify();
  register(app, { db: s.db, bus: s.bus, board: s.board, planner: s.planner } as unknown as ApiContext);
  await app.ready();
  // при старте resolveAll уже разрешил связь по failed-плану
  await new Promise((r) => setImmediate(r));
  assert.equal(getDocLink(s.db, s.pa, l0.id).status, "failed");
  const p1 = s.newPlan(s.pa);
  const l1 = s.link(s.pa, s.doc.id, "planning", p1.id);
  s.finish(p1.id, "failed", "y");
  assert.equal(getDocLink(s.db, s.pa, l1.id).status, "failed");
  await app.close();
  const p2 = s.newPlan(s.pa);
  const l2 = s.link(s.pa, s.doc.id, "planning", p2.id);
  s.finish(p2.id, "failed", "z");
  assert.equal(getDocLink(s.db, s.pa, l2.id).status, "planning");
});
