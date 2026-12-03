import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { ApiErrorSchema, AuditPageSchema, CreateProjectSchema, IdeaListQuerySchema, IdeaSchema, PlanListItemSchema, PlanSchema } from "@sheberhana/shared";
import type { Idea } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { outcomeOf, registerIdeas } from "../src/api/ideas.ts";
import { openDb } from "../src/db/index.ts";
import { getIdeaArchive, listIdeaArchives } from "../src/db/ideas.ts";
import { insertOrchestra, insertOrchestraMessage, insertOrchestraRole, updateOrchestra, updateOrchestraBuild } from "../src/db/orchestra.ts";
import { insertPlan, updatePlan } from "../src/db/plans.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { finishRun, insertRun, insertUsage, usageSummary } from "../src/db/runs.ts";
import { ROLE_FAILED_TEXT, WAIT_OWNER_TEXT } from "../src/orchestra/rounds.ts";
import { setPlanApproved, swarmInfo } from "../src/planning/swarm-store.ts";

const TOKEN = "t";
const T = "2026-11-28 10:00:00";
/** Короткое имя → ID задачи по правилам доски. */
const tid = (name: string) => `SPR-1-SERVER-${name}`;

function setup() {
  const db = openDb(":memory:");
  const app = buildApp({ db, token: TOKEN, version: "test", afterClose: () => db.close() });
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-25 10:00").id;
  const get = async (url: string) => {
    const res = await app.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const post = async (url: string, payload?: Record<string, unknown>) => {
    const res = await app.inject({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${TOKEN}` },
      ...(payload !== undefined ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const ideas = async (query = ""): Promise<Idea[]> => {
    const r = await get(`/api/ideas${query}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return IdeaSchema.array().parse(r.body);
  };
  /** Запуск с расходом: возвращает id запуска. */
  const run = (pid: number, cost: number, taskId: string | null = null, role: "lead" | "worker" | "reviewer" = "lead") => {
    const r = insertRun(db, { project_id: pid, task_id: taskId, agent: "a", role, engine: "fake", started: T });
    insertUsage(db, { run_id: r.id, status: "success", turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: cost, model: "m" });
    // запуск с записанным расходом завершён: незавершённый запуск считался бы работающим агентом
    finishRun(db, r.id, { finished: T, status: "success", exit_code: 0, seconds: 1 });
    return r.id;
  };
  const task = (pid: number, id: string, planId: number, o: { status?: string; merged?: string | null; parent?: string; updated?: string } = {}) => {
    db.prepare(
      `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated, plan_id, merged, parent_id)
       VALUES (?, ?, ?, 1, 'SERVER', 'P1', ?, ?, '2026-11-28 09:00', ?, ?, ?, ?)`,
    ).run(pid, tid(id), id, o.status ?? "done", `task/${tid(id)}`, o.updated ?? "2026-11-28 11:00", planId, o.merged === undefined ? "abc123" : o.merged, o.parent ? tid(o.parent) : null);
  };
  const plan = (pid: number, goal: string, kind: "tasks" | "task" = "tasks") =>
    insertPlan(db, { project_id: pid, goal, kind, engine: "fake", max_turns: 50, created: T });
  const chat = (pid: number, goal: string, kind: "idea" | "build" = "idea", sourceId?: number) =>
    insertOrchestra(db, { project_id: pid, goal, kind, created: T, ...(sourceId !== undefined ? { source_id: sourceId } : {}) });
  const say = (buildId: number, text: string, o: { kind?: "system" | "message" | "question"; author?: string; run?: number; blocking?: boolean; to?: string[] } = {}) =>
    insertOrchestraMessage(db, {
      build_id: buildId,
      author: o.author ?? "orchestrator",
      kind: o.kind ?? "system",
      text,
      created: T,
      ...(o.run !== undefined ? { run_id: o.run } : {}),
      ...(o.blocking ? { blocking: true } : {}),
      ...(o.to ? { to: o.to } : {}),
    });
  return { db, app, mk, get, post, ideas, run, task, plan, chat, say };
}

test("пустая база и пустой проект — пустой список", async () => {
  const s = setup();
  assert.deepEqual(await s.ideas(), []);
  const pid = s.mk("empty");
  assert.deepEqual(await s.ideas(`?project=${pid}`), []);
  await s.app.close();
});

test("цепочка чат → оркестр → план — одна запись; цена складывается из чата, оркестра, lead, задач и проверок", async () => {
  const s = setup();
  const pid = s.mk("demo");
  const c = s.chat(pid, "Вход по коду\nподробности");
  s.say(c.build.id, "мнение", { kind: "message", author: "pm", run: s.run(pid, 0.5) });
  updateOrchestraBuild(s.db, c.build.id, { status: "summary", summary: "## Суть\nВход\n## Вывод\n- Делать, но сначала интервью\n", updated: T });
  updateOrchestra(s.db, c.orchestra.id, { status: "done", updated: T });

  const o = s.chat(pid, "Вход по коду", "build", c.orchestra.id);
  insertOrchestraRole(s.db, { build_id: o.build.id, key: "arch", title: "Архитектор", rights: "lead", phase: "build" });
  const shared = s.run(pid, 1);
  s.say(o.build.id, "план", { kind: "message", author: "arch", run: shared });
  s.say(o.build.id, "ещё", { kind: "message", author: "arch", run: shared }); // тот же запуск — не дважды
  const p = s.plan(pid, "Вход по коду");
  updatePlan(s.db, p.id, { status: "approved", run_id: s.run(pid, 2), updated: "2026-11-28 12:00:00" });
  updateOrchestraBuild(s.db, o.build.id, { plan_id: p.id, updated: T });
  updateOrchestra(s.db, o.orchestra.id, { status: "swarm", main_task_id: "M", updated: T });
  s.task(pid, "M", p.id, { status: "new", merged: null });
  s.task(pid, "M_A", p.id, { parent: "M" });
  s.run(pid, 3, tid("M_A"), "worker");
  s.run(pid, 0.25, tid("M_A"), "reviewer");
  // посторонний запуск без задачи плана в цену не входит
  s.run(pid, 100);

  const list = await s.ideas();
  assert.equal(list.length, 1, JSON.stringify(list));
  const idea = list[0]!;
  assert.equal(idea.key, `orchestra:${c.orchestra.id}`);
  assert.equal(idea.project_name, "demo");
  assert.equal(idea.title, "Вход по коду");
  assert.equal(idea.stage, "tasks");
  assert.equal(idea.waiting, null);
  assert.deepEqual(idea.links, { chat: c.orchestra.id, orchestra: o.orchestra.id, plan: p.id, main_task: "M" });
  assert.equal(idea.cost_total, 0.5 + 1 + 2 + 3 + 0.25);
  assert.equal(idea.tasks_total, 2);
  assert.equal(idea.tasks_merged, 1);
  assert.equal(idea.outcome, "Делать, но сначала интервью");
  assert.deepEqual(idea.roles, [{ key: "arch", title: "Архитектор" }]);
  assert.deepEqual(idea.last, { author: "arch", text: "ещё" });
  assert.equal(idea.updated, "2026-11-28 12:00:00");
  await s.app.close();
});

test("waiting из базы: вопрос владельцу, итог на одобрение, сбой роли, одобрение команды, план на утверждение, сбой", async () => {
  const s = setup();
  const pid = s.mk("demo");

  const q = s.chat(pid, "Вопрос владельцу");
  s.say(q.build.id, "Кто платит?", { kind: "question", author: "pm", blocking: true, to: ["owner"] });
  s.say(q.build.id, WAIT_OWNER_TEXT);
  updateOrchestra(s.db, q.orchestra.id, { status: "paused", updated: "2026-11-28 10:01:00" });

  // остановлен, пока ждал ответа (как чат qural №1 на живой базе): вопрос открыт, этап — stopped
  const st = s.chat(pid, "Остановлен с вопросом");
  s.say(st.build.id, "Где стартуем?", { kind: "question", author: "pm", blocking: true, to: ["owner"] });
  s.say(st.build.id, WAIT_OWNER_TEXT);
  updateOrchestra(s.db, st.orchestra.id, { status: "stopped", updated: "2026-11-28 10:00:30" });
  const stPlain = s.chat(pid, "Остановлен");
  updateOrchestra(s.db, stPlain.orchestra.id, { status: "stopped", updated: "2026-11-28 07:00:00" });

  const sum = s.chat(pid, "Итог готов");
  updateOrchestraBuild(s.db, sum.build.id, { status: "summary", summary: "## Вывод\nДелать", updated: T });
  updateOrchestra(s.db, sum.orchestra.id, { status: "summary", updated: "2026-11-28 10:02:00" });

  const rf = s.chat(pid, "Сбой роли");
  s.say(rf.build.id, `${ROLE_FAILED_TEXT} pm не ответил дважды. Устраните причину и нажмите «Продолжить».`);
  updateOrchestra(s.db, rf.orchestra.id, { status: "paused", updated: "2026-11-28 10:03:00" });

  const team = s.chat(pid, "Команда", "build");
  s.say(team.build.id, "Жду одобрения команды владельцем.");

  const manual = s.chat(pid, "Пауза владельцем");
  s.say(manual.build.id, "Пауза");
  updateOrchestra(s.db, manual.orchestra.id, { status: "paused", updated: "2026-11-28 10:05:00" });

  const ready = s.plan(pid, "План ждёт");
  updatePlan(s.db, ready.id, { status: "ready", updated: "2026-11-28 09:00:00" });

  const bad = s.chat(pid, "Упал", "build");
  s.say(bad.build.id, "Оркестр остановлен: модератор дважды не ответил");
  updateOrchestra(s.db, bad.orchestra.id, { status: "failed", updated: "2026-11-28 08:00:00" });

  const byTitle = new Map((await s.ideas()).map((i) => [i.title, i]));
  assert.deepEqual(byTitle.get("Вопрос владельцу")!.waiting, { kind: "owner_question", text: "Кто платит?" });
  assert.equal(byTitle.get("Вопрос владельцу")!.stage, "discuss");
  assert.deepEqual(byTitle.get("Остановлен с вопросом")!.waiting, { kind: "owner_question", text: "Где стартуем?" });
  assert.equal(byTitle.get("Остановлен с вопросом")!.stage, "stopped");
  assert.equal(byTitle.get("Остановлен")!.waiting, null);
  assert.equal(byTitle.get("Итог готов")!.waiting?.kind, "summary");
  assert.equal(byTitle.get("Итог готов")!.stage, "summary");
  assert.equal(byTitle.get("Итог готов")!.outcome, "Делать");
  assert.equal(byTitle.get("Сбой роли")!.waiting?.kind, "role_failed");
  assert.match(byTitle.get("Сбой роли")!.waiting!.text, /pm не ответил/);
  assert.equal(byTitle.get("Команда")!.waiting?.kind, "team_approval");
  assert.equal(byTitle.get("Пауза владельцем")!.waiting, null);
  assert.deepEqual(byTitle.get("План ждёт")!.waiting, { kind: "plan_approval", text: "План ждёт" });
  assert.equal(byTitle.get("План ждёт")!.stage, "plan");
  assert.equal(byTitle.get("Упал")!.waiting?.kind, "failed");
  assert.equal(byTitle.get("Упал")!.stage, "failed");

  // сортировка: сначала ждущие, внутри — по updated (свежие выше); пауза владельцем — в конце
  const list = await s.ideas();
  assert.deepEqual(list.slice(-2).map((i) => i.title), ["Пауза владельцем", "Остановлен"]);
  assert.ok(list.slice(0, -2).every((i) => i.waiting !== null));
  const waitingUpdated = list.slice(0, -2).map((i) => i.updated);
  assert.deepEqual(waitingUpdated, [...waitingUpdated].sort().reverse());

  // фильтры
  const idle = ["Пауза владельцем", "Остановлен"];
  assert.deepEqual((await s.ideas("?waiting=1")).map((i) => i.title).sort(), [...byTitle.keys()].filter((t) => !idle.includes(t)).sort());
  assert.deepEqual((await s.ideas("?stage=failed")).map((i) => i.title), ["Упал"]);
  await s.app.close();
});

test("итог оркестра уже собран в план: ждём утверждения плана, этап plan", async () => {
  const s = setup();
  const pid = s.mk("demo");
  const o = s.chat(pid, "Оркестр с итогом", "build");
  updateOrchestra(s.db, o.orchestra.id, { status: "summary", updated: T });
  const p = s.plan(pid, "План итога");
  updateOrchestraBuild(s.db, o.build.id, { plan_id: p.id, updated: T });
  let [idea] = await s.ideas();
  assert.equal(idea!.stage, "plan");
  assert.equal(idea!.waiting, null); // план ещё пишется
  updatePlan(s.db, p.id, { status: "ready", updated: T });
  [idea] = await s.ideas();
  assert.equal(idea!.waiting?.kind, "plan_approval");
  assert.equal((await s.ideas()).length, 1); // план итога — не отдельная запись
  await s.app.close();
});

test("по всем проектам и фильтр project; архивный проект — только по явному project; 404 и 400", async () => {
  const s = setup();
  const a = s.mk("alpha");
  const b = s.mk("beta");
  const arch = s.mk("old");
  s.chat(a, "Идея A");
  const pb = s.plan(b, "План B", "task");
  s.chat(arch, "Идея архива");
  updateProject(s.db, arch, { archived: true });
  assert.deepEqual((await s.ideas()).map((i) => i.project_name).sort(), ["alpha", "beta"]);
  assert.deepEqual((await s.ideas(`?project=${b}`)).map((i) => i.key), [`plan:${pb.id}`]);
  assert.equal((await s.ideas(`?project=${arch}`)).length, 1);
  assert.equal((await s.get("/api/ideas?project=999")).status, 404);
  assert.equal((await s.get("/api/ideas?stage=nope")).status, 400);
  assert.equal((await s.get("/api/ideas?waiting=yes")).status, 400);
  await s.app.close();
});

test("быстрая задача: main_task — главная задача плана; черновик базы знаний — не идея", async () => {
  const s = setup();
  const pid = s.mk("demo");
  const p = s.plan(pid, "Поправить кнопку", "task");
  updatePlan(s.db, p.id, { status: "approved", updated: T });
  s.task(pid, "MAIN", p.id, { status: "new", merged: null });
  s.task(pid, "MAIN_A", p.id, { status: "new", merged: null, parent: "MAIN" });
  const kb = insertPlan(s.db, { project_id: pid, goal: "БЗ", kind: "kb_draft", engine: "fake", max_turns: 50, created: T });
  const list = await s.ideas();
  assert.ok(!list.some((i) => i.links.plan === kb.id));
  const quick = list.find((i) => i.links.plan === p.id)!;
  assert.equal(quick.links.main_task, tid("MAIN"));
  assert.equal(quick.stage, "tasks");
  assert.equal(quick.tasks_total, 2);
  assert.equal(quick.tasks_merged, 0);
  await s.app.close();
});

test("старый выполненный план: «готово», swarm_finished заполняется при чтении, повторный вызов не меняет время", async () => {
  const s = setup();
  const pid = s.mk("demo");
  const p = s.plan(pid, "Старый план");
  updatePlan(s.db, p.id, { status: "approved", updated: T });
  s.task(pid, "A", p.id, { updated: "2026-11-28 11:00" });
  s.task(pid, "B", p.id, { updated: "2026-11-28 11:30" });
  s.task(pid, "X", p.id, { status: "old", merged: null }); // закрыта без выполнения — не мешает
  assert.equal(swarmInfo(s.db, p.id).swarm_finished, null);

  const [idea] = await s.ideas();
  assert.equal(idea!.stage, "done");
  assert.equal(idea!.tasks_total, 2);
  assert.equal(idea!.tasks_merged, 2);
  assert.equal(swarmInfo(s.db, p.id).swarm_finished, "2026-11-28 11:30:00");

  const res = await s.get(`/api/projects/${pid}/plans/${p.id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const view = PlanListItemSchema.parse(res.body);
  assert.equal(view.done, true);
  assert.equal(view.swarm_finished, "2026-11-28 11:30:00");
  s.db.prepare("UPDATE tasks SET updated = '2026-11-29 00:00' WHERE id = ?").run(tid("B"));
  await s.ideas();
  assert.equal(swarmInfo(s.db, p.id).swarm_finished, "2026-11-28 11:30:00");
  await s.app.close();
});

test("план не готов: не все влиты, нет задач или не утверждён — без done и swarm_finished", async () => {
  const s = setup();
  const pid = s.mk("demo");
  const half = s.plan(pid, "Половина");
  updatePlan(s.db, half.id, { status: "approved", updated: T });
  setPlanApproved(s.db, half.id, T);
  s.task(pid, "A", half.id);
  s.task(pid, "B", half.id, { status: "done", merged: null });
  const empty = s.plan(pid, "Пустой");
  updatePlan(s.db, empty.id, { status: "approved", updated: T });
  const ready = s.plan(pid, "Не утверждён");
  updatePlan(s.db, ready.id, { status: "ready", updated: T });
  s.task(pid, "C", ready.id);
  const list = await s.ideas();
  for (const p of [half, empty, ready]) {
    assert.equal(swarmInfo(s.db, p.id).swarm_finished, null);
    const view = PlanSchema.parse((await s.get(`/api/projects/${pid}/plans/${p.id}`)).body);
    assert.equal(view.done, undefined);
  }
  assert.equal(list.find((i) => i.links.plan === half.id)!.stage, "tasks");
  assert.equal(list.find((i) => i.links.plan === empty.id)!.stage, "tasks");
  await s.app.close();
});

test("outcomeOf и IdeaListQuerySchema", () => {
  assert.equal(outcomeOf("## Суть\nx\n## Вывод\n\n- Делать\n## Ещё\ny"), "Делать");
  assert.equal(outcomeOf("## Суть\nx"), null);
  assert.equal(outcomeOf("## Вывод\n## Дальше\nx"), null);
  assert.deepEqual(IdeaListQuerySchema.parse({ project: "3", waiting: "1", archived: "1" }), { project: 3, waiting: "1", archived: "1" });
  assert.ok(!IdeaListQuerySchema.safeParse({ stage: "x" }).success);
  assert.ok(!IdeaListQuerySchema.safeParse({ archived: "yes" }).success);
  assert.ok(!IdeaListQuerySchema.safeParse({ archived: ["1", "0"] }).success);
});

test("архив и возврат: пропадает из GET /api/ideas, видна с archived=1, строки чата/оркестра/плана/задач и расход не меняются, пишется аудит", async () => {
  const s = setup();
  const pid = s.mk("demo");
  // Цепочка чат → оркестр → план → задачи в состоянии сбоя роли / паузы + расход
  const c = s.chat(pid, "Чат с упавшей ролью");
  s.say(c.build.id, "мнение", { kind: "message", author: "pm", run: s.run(pid, 0.1) });
  updateOrchestra(s.db, c.orchestra.id, { status: "done", updated: T });

  const o = s.chat(pid, "Оркестр с планом", "build", c.orchestra.id);
  s.say(o.build.id, `${ROLE_FAILED_TEXT} pm не ответил дважды.`);
  updateOrchestra(s.db, o.orchestra.id, { status: "paused", updated: "2026-11-28 11:00:00" });

  const p = s.plan(pid, "План оркестра");
  updatePlan(s.db, p.id, { status: "approved", run_id: s.run(pid, 0.2), updated: "2026-11-28 12:00:00" });
  updateOrchestraBuild(s.db, o.build.id, { plan_id: p.id, updated: T });
  s.task(pid, "A", p.id, { status: "done", merged: "abc123" });
  s.run(pid, 0.3, tid("A"), "worker");

  // Отдельный план (упавший) — остаётся активным для проверки фильтрации
  const other = s.plan(pid, "Другой план");
  updatePlan(s.db, other.id, { status: "failed", error: "упал", updated: "2026-11-28 10:30:00" });

  const key = `orchestra:${c.orchestra.id}`;
  const snapshot = () => ({
    orchestras: s.db.prepare("SELECT * FROM orchestras ORDER BY id").all(),
    builds: s.db.prepare("SELECT * FROM orchestra_builds ORDER BY id").all(),
    messages: s.db.prepare("SELECT * FROM orchestra_messages ORDER BY id").all(),
    plans: s.db.prepare("SELECT * FROM plans ORDER BY id").all(),
    tasks: s.db.prepare("SELECT * FROM tasks ORDER BY id").all(),
    runs: s.db.prepare("SELECT * FROM runs ORDER BY id").all(),
    usage: s.db.prepare("SELECT * FROM usage ORDER BY run_id").all(),
  });
  const listBefore = await s.ideas(); // чтение само досинхронизирует отметку завершения плана — снимок после него
  const before = snapshot();
  const costBefore = usageSummary(s.db, "project", pid).total.cost_usd;

  assert.equal(listBefore.length, 2);
  const origIdea = listBefore.find((i) => i.key === key)!;
  assert.equal(origIdea.archived_at, null);
  assert.equal(origIdea.stage, "done");
  assert.equal(origIdea.waiting?.kind, "role_failed");

  // Подделанное тело archived_by/who игнорируется сервером — автор всегда из сессии/токена (owner)
  const arch = await s.post(`/api/ideas/${encodeURIComponent(key)}/archive`, { archived_by: "attacker", who: "attacker" });
  assert.equal(arch.status, 200, JSON.stringify(arch.body));
  const archivedIdea = IdeaSchema.parse(arch.body);
  assert.equal(archivedIdea.key, key);
  assert.match(archivedIdea.archived_at ?? "", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(getIdeaArchive(s.db, key)?.archived_by, "owner");
  assert.equal(listIdeaArchives(s.db).size, 1);

  // Повторная архивация идемпотентна и сохраняет исходное время
  const arch2 = await s.post(`/api/ideas/${key}/archive`);
  assert.equal(arch2.status, 200);
  assert.equal(IdeaSchema.parse(arch2.body).archived_at, archivedIdea.archived_at);

  // В основном списке нет архивной, в archived=1 — только архивная с archived_at
  const active = await s.ideas();
  assert.deepEqual(active.map((i) => i.key), [`plan:${other.id}`]);
  assert.equal(active[0]!.archived_at, null);
  assert.deepEqual((await s.ideas("?archived=0")).map((i) => i.key), [`plan:${other.id}`]);

  const archivedList = await s.ideas("?archived=1");
  assert.deepEqual(archivedList.map((i) => i.key), [key]);
  assert.equal(archivedList[0]!.archived_at, archivedIdea.archived_at);
  assert.equal(archivedList[0]!.cost_total, origIdea.cost_total);

  // Строки таблиц чата, оркестра, плана, задач, запусков и расхода не изменились
  assert.deepEqual(snapshot(), before);
  assert.equal(usageSummary(s.db, "project", pid).total.cost_usd, costBefore);
  const tasksRes = await s.get(`/api/projects/${pid}/tasks`);
  assert.equal(tasksRes.status, 200);
  assert.equal((tasksRes.body as unknown[]).length, 1);

  // Возврат из архива восстанавливает этап и ожидание
  const unarch = await s.post(`/api/ideas/${key}/unarchive`);
  assert.equal(unarch.status, 200, JSON.stringify(unarch.body));
  const restored = IdeaSchema.parse(unarch.body);
  assert.equal(restored.archived_at, null);
  assert.equal(restored.stage, origIdea.stage);
  assert.deepEqual(restored.waiting, origIdea.waiting);
  assert.equal(getIdeaArchive(s.db, key), undefined);
  assert.deepEqual(await s.ideas("?archived=1"), []);
  const back = (await s.ideas()).find((i) => i.key === key)!;
  assert.equal(back.stage, origIdea.stage);
  assert.deepEqual(back.waiting, origIdea.waiting);
  assert.equal(back.archived_at, null);

  // Оба действия записаны в журнал аудита
  const auditRes = await s.get("/api/audit");
  assert.equal(auditRes.status, 200);
  const entries = AuditPageSchema.parse(auditRes.body).items;
  const archiveAudit = entries.find((e) => e.action === "idea.archive" && e.target === key);
  const unarchiveAudit = entries.find((e) => e.action === "idea.unarchive" && e.target === key);
  assert.ok(archiveAudit, JSON.stringify(entries));
  assert.equal(archiveAudit.actor, "owner");
  assert.equal(archiveAudit.project_id, pid);
  assert.ok(unarchiveAudit, JSON.stringify(entries));
  assert.equal(unarchiveAudit.actor, "owner");
  assert.equal(unarchiveAudit.project_id, pid);
  await s.app.close();
});

test("архивация разрешена для паузы, сбоя, остановки, ожидания команды, готового и плана в ready/failed", async () => {
  const s = setup();
  const pid = s.mk("demo");

  const paused = s.chat(pid, "Пауза");
  updateOrchestra(s.db, paused.orchestra.id, { status: "paused", updated: T });

  const failed = s.chat(pid, "Сбой команды", "build");
  s.say(failed.build.id, "Не удалось собрать команду: ошибка");
  updateOrchestra(s.db, failed.orchestra.id, { status: "failed", updated: T });

  const teamWait = s.chat(pid, "Ждёт одобрения команды", "build");
  s.say(teamWait.build.id, "Жду одобрения команды владельцем.");

  const donePlan = s.plan(pid, "Готовый план");
  updatePlan(s.db, donePlan.id, { status: "approved", updated: T });
  s.task(pid, "D1", donePlan.id, { status: "done", merged: "sha1" });

  const readyPlan = s.plan(pid, "План на утверждение");
  updatePlan(s.db, readyPlan.id, { status: "ready", updated: T });

  for (const key of [
    `orchestra:${paused.orchestra.id}`,
    `orchestra:${failed.orchestra.id}`,
    `orchestra:${teamWait.orchestra.id}`,
    `plan:${donePlan.id}`,
    `plan:${readyPlan.id}`,
  ]) {
    const res = await s.post(`/api/ideas/${key}/archive`);
    assert.equal(res.status, 200, `${key}: ${JSON.stringify(res.body)}`);
    assert.ok(IdeaSchema.parse(res.body).archived_at);
  }
  assert.deepEqual(await s.ideas(), []);
  assert.equal((await s.ideas("?archived=1")).length, 5);
  await s.app.close();
});

test("архивация при работающем агенте — 409 с «сначала остановите», в архив и аудит ничего не пишется", async () => {
  const s = setup();
  const pid = s.mk("demo");

  // 1. Идёт чат идеи (running без ожидания команды)
  const runningChat = s.chat(pid, "Идущий чат");
  // 2. Чат завершён, но идёт переданный оркестр
  const doneChat = s.chat(pid, "Переданный чат");
  updateOrchestra(s.db, doneChat.orchestra.id, { status: "done", updated: T });
  s.chat(pid, "Идущий оркестр", "build", doneChat.orchestra.id);
  // 3. Оркестр в summary, но собирается план (plan.status = running)
  const thirdPid = s.mk("third");
  const sumOrch = s.chat(thirdPid, "Итог в план", "build");
  updateOrchestra(s.db, sumOrch.orchestra.id, { status: "summary", updated: T });
  const runningResultPlan = s.plan(thirdPid, "План итога");
  updateOrchestraBuild(s.db, sumOrch.build.id, { plan_id: runningResultPlan.id, updated: T });
  // 4. Отдельный план в running (в проекте только один running-план — берём другой проект)
  const runningPlan = s.plan(s.mk("other"), "Идёт планирование");
  // 5. Утверждённый план с задачей в work
  const workPlan = s.plan(pid, "План с задачей в работе");
  updatePlan(s.db, workPlan.id, { status: "approved", updated: T });
  s.task(pid, "W1", workPlan.id, { status: "work", merged: null });
  // 6. Утверждённый план с задачей в review и идущим запуском проверяющего
  const reviewPlan = s.plan(pid, "План с проверкой");
  updatePlan(s.db, reviewPlan.id, { status: "approved", updated: T });
  s.task(pid, "R1", reviewPlan.id, { status: "review", merged: null });
  insertRun(s.db, { project_id: pid, task_id: tid("R1"), agent: "rev-1", role: "reviewer", engine: "fake", started: T });

  const busyKeys = [
    `orchestra:${runningChat.orchestra.id}`,
    `orchestra:${doneChat.orchestra.id}`,
    `orchestra:${sumOrch.orchestra.id}`,
    `plan:${runningPlan.id}`,
    `plan:${workPlan.id}`,
    `plan:${reviewPlan.id}`,
  ];

  for (const key of busyKeys) {
    const res = await s.post(`/api/ideas/${key}/archive`);
    assert.equal(res.status, 409, `${key}: ${JSON.stringify(res.body)}`);
    const err = ApiErrorSchema.parse(res.body);
    assert.equal(err.error, "conflict");
    assert.match(err.message, /сначала остановите/i, `${key}: ${err.message}`);
    assert.equal(getIdeaArchive(s.db, key), undefined);
  }
  assert.equal(listIdeaArchives(s.db).size, 0);
  const audit = AuditPageSchema.parse((await s.get("/api/audit")).body).items;
  assert.equal(audit.filter((e) => e.action === "idea.archive").length, 0);
  await s.app.close();
});

test("архивация при живом исполнителе в pool или пишущей роли в orchestraRunner — 409", async () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true" }), "2026-11-25 10:00").id;
  const p = insertPlan(db, { project_id: pid, goal: "План", kind: "tasks", engine: "fake", max_turns: 50, created: T });
  updatePlan(db, p.id, { status: "approved", updated: T });
  db.prepare(
    `INSERT INTO tasks (project_id, id, title, sprint, area, priority, status, branch, created, updated, plan_id)
     VALUES (?, ?, 'T', 1, 'SERVER', 'P1', 'new', 'task/SPR-1-SERVER-LIVE', '2026-11-28 09:00', '2026-11-28 11:00', ?)`,
  ).run(pid, tid("LIVE"), p.id);

  const c = insertOrchestra(db, { project_id: pid, goal: "Пишущий чат", kind: "build", created: T });
  insertOrchestraMessage(db, { build_id: c.build.id, author: "orchestrator", kind: "system", text: "Жду одобрения команды владельцем.", created: T });

  const app = Fastify();
  registerErrorHandler(app);
  registerIdeas(app, {
    db,
    pool: { listAll: () => [{ project_id: pid, name: "dev-1", task_id: tid("LIVE"), alive: true, idle: false }] },
    orchestraRunner: { writing: (id) => (id === c.orchestra.id ? ["orchestrator"] : []) },
  });

  const r1 = await app.inject({ method: "POST", url: `/api/ideas/plan:${p.id}/archive` });
  assert.equal(r1.statusCode, 409);
  assert.equal(ApiErrorSchema.parse(r1.json()).error, "conflict");
  assert.match(ApiErrorSchema.parse(r1.json()).message, /сначала остановите/i);
  assert.equal(getIdeaArchive(db, `plan:${p.id}`), undefined);

  const r2 = await app.inject({ method: "POST", url: `/api/ideas/orchestra:${c.orchestra.id}/archive` });
  assert.equal(r2.statusCode, 409);
  assert.equal(ApiErrorSchema.parse(r2.json()).error, "conflict");
  assert.match(ApiErrorSchema.parse(r2.json()).message, /сначала остановите/i);
  assert.equal(getIdeaArchive(db, `orchestra:${c.orchestra.id}`), undefined);

  await app.close();
  db.close();
});

test("неизвестный или неверный ключ — 404; некорректный параметр archived (включая повтор) — 400; без токена — 401", async () => {
  const s = setup();
  const pid = s.mk("demo");
  const c = s.chat(pid, "Чат");
  updateOrchestra(s.db, c.orchestra.id, { status: "done", updated: T });
  const attached = s.chat(pid, "Привязанный оркестр", "build", c.orchestra.id);
  updateOrchestra(s.db, attached.orchestra.id, { status: "stopped", updated: T });
  const claimed = s.plan(pid, "План оркестра");
  updatePlan(s.db, claimed.id, { status: "ready", updated: T });
  updateOrchestraBuild(s.db, attached.build.id, { plan_id: claimed.id, updated: T });
  const kb = insertPlan(s.db, { project_id: pid, goal: "БЗ", kind: "kb_draft", engine: "fake", max_turns: 50, created: T });

  const unknownKeys = [
    "orchestra:999",
    "plan:999",
    "bad",
    "chat:1",
    "orchestra:0",
    "orchestra:abc",
    "plan:-1",
    `orchestra:${attached.orchestra.id}`, // не корень цепочки
    `plan:${claimed.id}`, // привязан к оркестру
    `plan:${kb.id}`, // черновик БЗ — не идея
  ];
  for (const key of unknownKeys) {
    for (const action of ["archive", "unarchive"] as const) {
      const res = await s.post(`/api/ideas/${encodeURIComponent(key)}/${action}`);
      assert.equal(res.status, 404, `${action} ${key}: ${JSON.stringify(res.body)}`);
      assert.equal(ApiErrorSchema.parse(res.body).error, "not_found");
    }
  }

  for (const q of ["?archived=yes", "?archived=1&archived=0"]) {
    const res = await s.get(`/api/ideas${q}`);
    assert.equal(res.status, 400, q);
    assert.equal(ApiErrorSchema.parse(res.body).error, "bad_request");
  }

  // Без токена — 401
  const noAuth = await s.app.inject({ method: "POST", url: `/api/ideas/orchestra:${c.orchestra.id}/archive` });
  assert.equal(noAuth.statusCode, 401);
  await s.app.close();
});
