import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import {
  CreateProjectSchema,
  KbAcceptAllResultSchema,
  KbFillEstimateSchema,
  KbPageSchema,
  KbProposalDecisionSchema,
  KbProposalViewSchema,
  KbQuestionSchema,
  KbSearchResultSchema,
  KbTreeItemSchema,
  KbTreeSchema,
  KbVersionListItemSchema,
  KbVersionSchema,
  PlanSchema,
} from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan } from "../src/db/plans.ts";
import { insertProposal } from "../src/db/kb.ts";
import { EventBus } from "../src/core/bus.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerKb } from "../src/api/kb.ts";
import { createBoard } from "../src/core/board.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import { createPlanner } from "../src/planning/planner.ts";
import type { Planner } from "../src/planning/planner.ts";

function setup(opts: { planner?: (db: DatabaseSync, bus: EventBus) => Planner } = {}) {
  const db = openDb(":memory:");
  const mk = (name: string) =>
    insertProject(db, CreateProjectSchema.parse({ name, path: `/tmp/${name}`, check: "true", review: false }), "2026-11-25 10:00");
  const p = mk("demo");
  const other = mk("other");
  const bus = new EventBus();
  const events: ServerEvent[] = [];
  bus.on((e) => events.push(e));
  const app = Fastify();
  registerErrorHandler(app);
  const planner = opts.planner?.(db, bus);
  registerKb(app, { db, bus, ...(planner ? { planner } : {}) });
  const base = `/api/projects/${p.id}/kb`;
  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
    app.inject({ method, url, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const starter = async () => {
    const res = await call("POST", `${base}/starter`);
    assert.equal(res.statusCode, 200);
    return KbTreeItemSchema.array().parse(res.json().created);
  };
  const create = async (title: string, body = "текст", extra: object = {}) => {
    const res = await call("POST", `${base}/pages`, { title, body, ...extra });
    assert.equal(res.statusCode, 201);
    return KbPageSchema.parse(res.json());
  };
  return { db, bus, events, app, planner, p, other, base, otherBase: `/api/projects/${other.id}/kb`, call, starter, create };
}

test("стартовый набор: четыре страницы, blank, повтор ничего не дублирует", async () => {
  const s = setup();
  assert.equal((await s.starter()).length, 4);
  assert.equal((await s.starter()).length, 0);
  const tree = KbTreeSchema.parse((await s.call("GET", s.base)).json());
  assert.equal(tree.pages.length, 4);
  assert.equal(tree.blank, true);
  assert.equal(tree.open_questions, 0);
  assert.deepEqual(s.events, [{ type: "kb.changed", project_id: s.p.id, page_id: null }]);
});

test("404: нет проекта и нечисловой id", async () => {
  const s = setup();
  assert.equal((await s.call("GET", "/api/projects/9999/kb")).statusCode, 404);
  assert.equal((await s.call("GET", "/api/projects/abc/kb")).statusCode, 404);
  assert.equal((await s.call("GET", `${s.base}/pages/abc`)).statusCode, 404);
  assert.equal((await s.call("GET", `${s.base}/pages/9999`)).statusCode, 404);
});

test("страницы: создание, чужой проект, неверное тело", async () => {
  const s = setup();
  const page = await s.create("Первая");
  assert.equal(page.version, 1);
  assert.deepEqual(s.events.at(-1), { type: "kb.changed", project_id: s.p.id, page_id: page.id });
  assert.equal((await s.call("POST", `${s.base}/pages`, { title: "" })).statusCode, 400);
  assert.equal((await s.call("GET", `${s.otherBase}/pages/${page.id}`)).statusCode, 404);
  assert.equal((await s.call("PATCH", `${s.otherBase}/pages/${page.id}`, { body: "x" })).statusCode, 404);
  assert.equal((await s.call("GET", `${s.base}/pages/${page.id}`)).statusCode, 200);
});

test("правка, версии, возврат, устаревший base_version — 409", async () => {
  const s = setup();
  const page = await s.create("Страница", "один");
  const upd = await s.call("PATCH", `${s.base}/pages/${page.id}`, { body: "два", base_version: 1 });
  assert.equal(upd.statusCode, 200);
  assert.equal(KbPageSchema.parse(upd.json()).version, 2);

  assert.equal((await s.call("PATCH", `${s.base}/pages/${page.id}`, { body: "три", base_version: 1 })).statusCode, 409);
  assert.equal((await s.call("PATCH", `${s.base}/pages/${page.id}`, {})).statusCode, 400);

  const list = KbVersionListItemSchema.array().parse((await s.call("GET", `${s.base}/pages/${page.id}/versions`)).json());
  assert.deepEqual(list.map((v) => v.version), [2, 1]);

  const v1 = KbVersionSchema.parse((await s.call("GET", `${s.base}/pages/${page.id}/versions/1`)).json());
  assert.equal(v1.body, "один");
  assert.equal((await s.call("GET", `${s.base}/pages/${page.id}/versions/9`)).statusCode, 404);
  assert.equal((await s.call("GET", `${s.base}/pages/${page.id}/versions/x`)).statusCode, 404);
  assert.equal((await s.call("GET", `${s.otherBase}/pages/${page.id}/versions`)).statusCode, 404);

  const before = s.events.length;
  const rev = await s.call("POST", `${s.base}/pages/${page.id}/versions/1/revert`);
  assert.equal(rev.statusCode, 200);
  const reverted = KbPageSchema.parse(rev.json());
  assert.equal(reverted.version, 3);
  assert.equal(reverted.body, "один");
  assert.equal(s.events.length, before + 1);
  assert.equal((await s.call("POST", `${s.base}/pages/${page.id}/versions/9/revert`)).statusCode, 404);
});

test("корзина: удаление, список, восстановление, повторы — 409", async () => {
  const s = setup();
  const page = await s.create("Удаляемая");
  const del = await s.call("DELETE", `${s.base}/pages/${page.id}`);
  assert.equal(del.statusCode, 200);
  assert.notEqual(KbPageSchema.parse(del.json()).deleted, null);
  assert.deepEqual(s.events.at(-1), { type: "kb.changed", project_id: s.p.id, page_id: page.id });

  assert.equal(KbTreeSchema.parse((await s.call("GET", s.base)).json()).pages.length, 0);
  const trash = KbTreeItemSchema.array().parse((await s.call("GET", `${s.base}/trash`)).json());
  assert.deepEqual(trash.map((p) => p.id), [page.id]);
  assert.equal(KbPageSchema.parse((await s.call("GET", `${s.base}/pages/${page.id}`)).json()).deleted !== null, true);
  assert.equal((await s.call("DELETE", `${s.base}/pages/${page.id}`)).statusCode, 409);
  assert.equal((await s.call("DELETE", `${s.otherBase}/pages/${page.id}`)).statusCode, 404);

  const res = await s.call("POST", `${s.base}/pages/${page.id}/restore`);
  assert.equal(res.statusCode, 200);
  assert.equal(KbPageSchema.parse(res.json()).deleted, null);
  assert.equal(KbTreeSchema.parse((await s.call("GET", s.base)).json()).pages.length, 1);
  assert.equal((await s.call("POST", `${s.base}/pages/${page.id}/restore`)).statusCode, 409);
});

test("поиск: «треб» находит «Требования»; чужой проект не видит", async () => {
  const s = setup();
  await s.starter();
  const res = KbSearchResultSchema.array().parse((await s.call("GET", `${s.base}/search?q=${encodeURIComponent("треб")}`)).json());
  assert.ok(res.some((r) => r.title === "Требования"));
  assert.deepEqual((await s.call("GET", `${s.base}/search`)).json(), []);
  assert.deepEqual((await s.call("GET", `${s.otherBase}/search?q=${encodeURIComponent("треб")}`)).json(), []);
  assert.equal((await s.call("GET", "/api/projects/9999/kb/search?q=a")).statusCode, 404);
});

test("вопросы: создать, ответить, фильтр по статусу, ошибки", async () => {
  const s = setup();
  const res = await s.call("POST", `${s.base}/questions`, { text: "Какая база?" });
  assert.equal(res.statusCode, 201);
  const q = KbQuestionSchema.parse(res.json());
  assert.equal(q.asked_by, "owner");
  assert.deepEqual(s.events.at(-1), { type: "kb.changed", project_id: s.p.id, page_id: null });

  const open = KbQuestionSchema.array().parse((await s.call("GET", `${s.base}/questions?status=open`)).json());
  assert.deepEqual(open.map((x) => x.id), [q.id]);
  assert.equal(KbTreeSchema.parse((await s.call("GET", s.base)).json()).open_questions, 1);

  assert.equal((await s.call("POST", `${s.base}/questions`, { text: " " })).statusCode, 400);
  assert.equal((await s.call("GET", `${s.base}/questions?status=bad`)).statusCode, 400);
  assert.equal((await s.call("POST", `${s.base}/questions/${q.id}/answer`, {})).statusCode, 400);
  assert.equal((await s.call("POST", `${s.otherBase}/questions/${q.id}/answer`, { answer: "x" })).statusCode, 404);

  const ans = await s.call("POST", `${s.base}/questions/${q.id}/answer`, { answer: "SQLite" });
  assert.equal(ans.statusCode, 200);
  assert.equal(KbQuestionSchema.parse(ans.json()).answer, "SQLite");
  assert.deepEqual(
    (await s.call("GET", `${s.base}/questions?status=open`)).json(),
    [],
  );
  const answered = KbQuestionSchema.array().parse((await s.call("GET", `${s.base}/questions?status=answered`)).json());
  assert.equal(answered[0]!.answer, "SQLite");
});

test("предложения плана: diff, accept, повтор — 409, reject, чужие — 404", async () => {
  const s = setup();
  const page = await s.create("Требования", "старое");
  const plan = insertPlan(s.db, { project_id: s.p.id, goal: "g", engine: "fake", max_turns: 5, created: "2026-11-26 10:00:00" });
  const mkProp = (title: string, body: string, pageId: number | null) =>
    insertProposal(s.db, {
      project_id: s.p.id,
      plan_id: plan.id,
      page_id: pageId,
      file: "kb/x.md",
      title,
      kind: "free",
      parent_id: null,
      body,
      base_version: pageId === null ? null : 1,
      created: "2026-11-26 10:00:00",
    });
  const edit = mkProp("Требования", "новое", page.id);
  const fresh = mkProp("Новая", "тело", null);

  const list = KbProposalViewSchema.array().parse((await s.call("GET", `/api/projects/${s.p.id}/plans/${plan.id}/kb`)).json());
  assert.equal(list.length, 2);
  assert.ok(list[0]!.diff.some((d) => d.op === "add"));
  assert.equal((await s.call("GET", `/api/projects/${s.other.id}/plans/${plan.id}/kb`)).statusCode, 404);
  assert.equal((await s.call("POST", `${s.otherBase}/proposals/${edit.id}/accept`)).statusCode, 404);
  assert.equal((await s.call("POST", `${s.base}/proposals/999/accept`)).statusCode, 404);

  const before = s.events.length;
  const acc = await s.call("POST", `${s.base}/proposals/${edit.id}/accept`);
  assert.equal(acc.statusCode, 200);
  const decision = KbProposalDecisionSchema.parse(acc.json());
  assert.equal(decision.proposal.status, "accepted");
  assert.equal(decision.page?.body, "новое");
  assert.equal(decision.page?.version, 2);
  const added = s.events.slice(before);
  assert.deepEqual(added.map((e) => e.type), ["kb.changed", "plan.changed"]);
  assert.ok(added.every((e) => e.type === "kb.changed" || e.type === "plan.changed" ? e.project_id === s.p.id : true));
  assert.equal((await s.call("POST", `${s.base}/proposals/${edit.id}/accept`)).statusCode, 409);
  assert.equal((await s.call("POST", `${s.base}/proposals/${edit.id}/reject`)).statusCode, 409);

  const rej = await s.call("POST", `${s.base}/proposals/${fresh.id}/reject`);
  assert.equal(rej.statusCode, 200);
  const rd = KbProposalDecisionSchema.parse(rej.json());
  assert.equal(rd.proposal.status, "rejected");
  assert.equal(rd.page, null);
  assert.equal((await s.call("POST", `${s.base}/proposals/${fresh.id}/accept`)).statusCode, 409);
});

test("черновик базы знаний: без планировщика — 409; 201 план kb_draft running; три идут, четвёртый — 409; пустая идея — 400", async (t) => {
  const bare = setup();
  const no = await bare.call("POST", `${bare.base}/draft`, { idea: "идея" });
  assert.equal(no.statusCode, 409);
  assert.match(no.body, /планирование не настроено: не задана папка планов/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-apikb-"));
  const s = setup({
    planner: (db, bus) =>
      createPlanner({ db, bus, board: createBoard({ db, bus }), engines: { fake: createFakeAdapter({ delayMs: 5 }) }, plansDir: root }),
  });
  t.after(async () => {
    await s.planner!.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(s.base, "/api/projects/1/kb");
  assert.equal((await s.call("POST", `${s.base}/draft`, { idea: "  " })).statusCode, 400);
  assert.equal((await s.call("POST", "/api/projects/9999/kb/draft", { idea: "идея" })).statusCode, 404);

  const res = await s.call("POST", `${s.base}/draft`, { idea: "FAKE_PLAN_SLOW" });
  assert.equal(res.statusCode, 201);
  const plan = PlanSchema.parse(res.json());
  assert.equal(plan.kind, "kb_draft");
  assert.equal(plan.status, "running");
  assert.equal(plan.goal, "FAKE_PLAN_SLOW");
  // второй и третий черновики идут параллельно, четвёртый — отказ по пределу
  assert.equal((await s.call("POST", `${s.base}/draft`, { idea: "FAKE_PLAN_SLOW b" })).statusCode, 201);
  assert.equal((await s.call("POST", `${s.base}/draft`, { idea: "FAKE_PLAN_SLOW c" })).statusCode, 201);
  const full = await s.call("POST", `${s.base}/draft`, { idea: "ещё" });
  assert.equal(full.statusCode, 409);
  assert.match(full.body, /в проекте уже идут 3 плана/);
});

/** Роль раздела: пишет одну страницу в `<outDir>/kb/`. */
const fillEngine = {
  name: "role",
  async *run(job: { outDir?: string; prompt: string }) {
    const title = /Твой раздел — «([^»]+)»/.exec(job.prompt)![1]!;
    fs.writeFileSync(path.join(job.outDir!, "kb", "page.md"), `---\ntitle: ${title}\nsources: README.md\n---\nтекст\n`);
    yield { type: "usage" as const, status: "ok" as const, turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.1, model: "m" };
    yield { type: "end" as const, exit_code: 0 };
  },
};

test("«Наполнить базу»: 201 план kb_fill; предложения с ролью в GET plans/:id/kb; «Принять всё» создаёт страницы; проверка входа", async (t) => {
  const bare = setup();
  assert.equal((await bare.call("POST", `${bare.base}/fill`, { sections: ["api"] })).statusCode, 409);
  assert.equal((await bare.call("GET", `${bare.base}/fill/estimate`)).statusCode, 409);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-apikbfill-"));
  const s = setup({
    planner: (db, bus) =>
      createPlanner({ db, bus, board: createBoard({ db, bus }), engines: { claude: fillEngine as never }, plansDir: root }),
  });
  t.after(async () => {
    await s.planner!.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const bad of [{}, { sections: [] }, { sections: ["api", "api"] }, { sections: ["нет"] }, { sections: ["api"], budget_usd: 0 }]) {
    assert.equal((await s.call("POST", `${s.base}/fill`, bad)).statusCode, 400, JSON.stringify(bad));
  }
  const res = await s.call("POST", `${s.base}/fill`, { sections: ["architecture", "api"], budget_usd: 5 });
  assert.equal(res.statusCode, 201, res.body);
  const plan = PlanSchema.parse(res.json());
  assert.equal(plan.kind, "kb_fill");
  assert.equal(plan.budget_usd, 5);
  // оба раздела стартуют сразу: не больше двух одновременно
  assert.deepEqual(plan.fill!.map((f) => [f.key, f.role, f.status]), [
    ["architecture", "architect", "running"],
    ["api", "backend", "running"],
  ]);
  // предел идущих планов проекта: три чужих идущих плана в базе — новый fill отказан
  for (let i = 0; i < 3; i++) {
    insertPlan(s.db, { project_id: s.p.id, goal: "чужой", kind: "tasks", engine: "claude", max_turns: 10, created: "2026-11-25 10:00:00" });
  }
  const full = await s.call("POST", `${s.base}/fill`, { sections: ["web"] });
  assert.equal(full.statusCode, 409);
  assert.match(full.body, /в проекте уже идут/);
  s.db.prepare("UPDATE plans SET status = 'stopped' WHERE goal = 'чужой'").run();
  await s.planner!.idle();

  const props = KbProposalViewSchema.array().parse((await s.call("GET", `/api/projects/${s.p.id}/plans/${plan.id}/kb`)).json());
  assert.deepEqual(props.map((p) => [p.title, p.role, p.sources]).sort(), [
    ["API", "backend", ["README.md"]],
    ["Архитектура", "architect", ["README.md"]],
  ]);

  assert.equal((await s.call("POST", `${s.base}/proposals/accept-all`, {})).statusCode, 400);
  assert.equal((await s.call("POST", `${s.base}/proposals/accept-all`, { plan_id: 9999 })).statusCode, 404);
  assert.equal((await s.call("POST", `${s.otherBase}/proposals/accept-all`, { plan_id: plan.id })).statusCode, 404);
  s.events.length = 0;
  const all = await s.call("POST", `${s.base}/proposals/accept-all`, { plan_id: plan.id });
  assert.equal(all.statusCode, 200, all.body);
  const result = KbAcceptAllResultSchema.parse(all.json());
  assert.equal(result.accepted.length, 2);
  assert.deepEqual(result.failed, []);
  assert.ok(s.events.some((e) => e.type === "kb.changed"));
  assert.ok(s.events.some((e) => e.type === "plan.changed"));
  const tree = KbTreeSchema.parse((await s.call("GET", s.base)).json());
  assert.deepEqual(tree.pages.map((p) => [p.title, p.role]).sort(), [
    ["API", "backend"],
    ["Архитектура", "architect"],
  ]);
  const again = KbAcceptAllResultSchema.parse((await s.call("POST", `${s.base}/proposals/accept-all`, { plan_id: plan.id })).json());
  assert.deepEqual(again, { accepted: [], failed: [] });
});

test("оценка «Наполнить базу»: все разделы по умолчанию, список через запятую, неверные разделы — 400", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-apikbest-"));
  const s = setup({
    planner: (db, bus) =>
      createPlanner({ db, bus, board: createBoard({ db, bus }), engines: { claude: fillEngine as never }, plansDir: root }),
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const all = KbFillEstimateSchema.parse((await s.call("GET", `${s.base}/fill/estimate?model=claude-opus-5-5`)).json());
  assert.equal(all.sections, 7);
  assert.equal(all.engine, "claude");
  assert.equal(all.model, "claude-opus-5-5");
  assert.equal(all.source, "catalog");
  assert.ok(all.total_usd! > 0);
  const two = KbFillEstimateSchema.parse((await s.call("GET", `${s.base}/fill/estimate?sections=api,web&model=claude-opus-5-5`)).json());
  assert.equal(two.sections, 2);
  assert.equal(two.total_usd, Math.round(two.per_section_usd! * 2 * 10000) / 10000);
  assert.equal((await s.call("GET", `${s.base}/fill/estimate?sections=api,api`)).statusCode, 400);
  assert.equal((await s.call("GET", `${s.base}/fill/estimate?sections=нет`)).statusCode, 400);
  assert.equal((await s.call("GET", `${s.base}/fill/estimate?model=нет-такой`)).statusCode, 400);
  assert.equal((await s.call("GET", "/api/projects/9999/kb/fill/estimate")).statusCode, 404);
});

test("role и sources страницы: создание, чтение, правка без новой версии, проверка входа", async () => {
  const s = setup();
  const created = await s.create("Архитектура", "текст", { role: "architect", sources: ["app/server/src", "README.md"] });
  assert.equal(created.role, "architect");
  assert.deepEqual(created.sources, ["app/server/src", "README.md"]);
  const plain = await s.create("Без роли");
  assert.equal(plain.role, null);
  assert.deepEqual(plain.sources, []);

  const tree = KbTreeSchema.parse((await s.call("GET", s.base)).json());
  assert.equal(tree.pages.find((p) => p.id === created.id)!.role, "architect");

  const patched = await s.call("PATCH", `${s.base}/pages/${created.id}`, { role: "backend", sources: ["app/shared/src"] });
  assert.equal(patched.statusCode, 200, patched.body);
  const page = KbPageSchema.parse(patched.json());
  assert.equal(page.role, "backend");
  assert.deepEqual(page.sources, ["app/shared/src"]);
  assert.equal(page.version, 1);
  // повтор того же запроса ничего не меняет
  const again = await s.call("PATCH", `${s.base}/pages/${created.id}`, { role: "backend" });
  assert.equal(KbPageSchema.parse(again.json()).version, 1);

  const cleared = KbPageSchema.parse((await s.call("PATCH", `${s.base}/pages/${created.id}`, { role: null, sources: [] })).json());
  assert.equal(cleared.role, null);
  assert.deepEqual(cleared.sources, []);

  assert.equal((await s.call("PATCH", `${s.base}/pages/${created.id}`, { role: "" })).statusCode, 400);
  assert.equal((await s.call("PATCH", `${s.base}/pages/${created.id}`, { sources: [""] })).statusCode, 400);
});
