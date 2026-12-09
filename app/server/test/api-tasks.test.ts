import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import {
  ApiErrorSchema,
  CheckResultSchema,
  CreateProjectSchema,
  DiscoverTaskResultSchema,
  ExpandScopeResultSchema,
  TaskDetailSchema,
  TaskSchema,
} from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTasks } from "../src/api/tasks.ts";

function mkRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-tasks-")));
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

function setup(opts: { check?: string; review?: boolean } = {}) {
  const db = openDb(":memory:");
  const repo = mkRepo();
  const p = insertProject(
    db,
    CreateProjectSchema.parse({ name: "demo", path: repo, check: opts.check ?? "", review: opts.review ?? false }),
    "2026-11-25 10:00",
  );
  const board = createBoard({ db, bus: new EventBus() });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  const base = `/api/projects/${p.id}`;
  const post = (url: string, payload?: unknown) =>
    app.inject({ method: "POST", url: base + url, payload: payload as object });
  const create = async (id: string, extra: Record<string, unknown> = {}) => {
    const res = await post("/tasks", { id, title: "Задача", scope: [`src/${id}.ts`], ...extra });
    assert.equal(res.statusCode, 201, res.body);
    return TaskSchema.parse(res.json());
  };
  return { app, base, post, create };
}

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nGotovo.";

function message(body: string, error: string): string {
  const e = ApiErrorSchema.parse(JSON.parse(body));
  assert.equal(e.error, error);
  return e.message;
}

test("создание и чтение с журналом, список с фильтром статуса", async () => {
  const s = setup();
  const t = await s.create("SPR-1-SERVER-ONE");
  assert.equal(t.status, "new");
  await s.create("SPR-1-SERVER-TWO", { draft: true });
  const got = await s.app.inject({ method: "GET", url: `${s.base}/tasks/${t.id}` });
  assert.equal(got.statusCode, 200);
  const d = TaskDetailSchema.parse(got.json());
  assert.equal(d.events[0]?.text, "создана");
  const all = await s.app.inject({ method: "GET", url: `${s.base}/tasks` });
  assert.equal(all.json().length, 2);
  const drafts = await s.app.inject({ method: "GET", url: `${s.base}/tasks?status=draft` });
  assert.deepEqual(drafts.json().map((x: { id: string }) => x.id), ["SPR-1-SERVER-TWO"]);
  const bad = await s.app.inject({ method: "GET", url: `${s.base}/tasks?status=nope` });
  assert.equal(bad.statusCode, 400);
});

test("PATCH, note и файл задачи", async () => {
  const s = setup();
  const t = await s.create("SPR-1-SERVER-ONE");
  const patch = await s.app.inject({ method: "PATCH", url: `${s.base}/tasks/${t.id}`, payload: { title: "Новое" } });
  assert.equal(TaskSchema.parse(patch.json()).title, "Новое");
  const note = await s.post(`/tasks/${t.id}/note`, { who: "dev-1", text: "сделал шаг" });
  assert.equal(note.statusCode, 200);
  const file = await s.app.inject({ method: "GET", url: `${s.base}/tasks/${t.id}/file` });
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers["content-type"], "text/markdown; charset=utf-8");
  assert.ok(file.body.startsWith(`---\nid: ${t.id}`));
  assert.ok(file.body.includes("сделал шаг"));
});

test("подзадачи: три к одной, выборка ?parent=, children, файлы, отказы 400", async () => {
  const s = setup();
  const par = await s.create("SPR-1-SERVER-PAR", { title: "Большая" });
  for (const n of ["A", "B", "C"]) await s.create(`SPR-1-SERVER-SUB${n}`, { parent_id: par.id });
  await s.create("SPR-1-SERVER-OTHER");
  const kids = await s.app.inject({ method: "GET", url: `${s.base}/tasks?parent=${par.id}` });
  assert.equal(kids.statusCode, 200);
  assert.deepEqual(kids.json().map((x: { id: string }) => x.id), ["SPR-1-SERVER-SUBA", "SPR-1-SERVER-SUBB", "SPR-1-SERVER-SUBC"]);
  assert.ok(kids.json().every((x: { parent_id: string }) => x.parent_id === par.id));
  const one = TaskDetailSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/tasks/${par.id}` })).json());
  assert.deepEqual(one.children, { total: 3, done: 0 });
  const list = (await s.app.inject({ method: "GET", url: `${s.base}/tasks` })).json();
  assert.deepEqual(list.find((x: { id: string }) => x.id === par.id).children, { total: 3, done: 0 });
  assert.equal(list.find((x: { id: string }) => x.id === "SPR-1-SERVER-OTHER").children, undefined);
  assert.equal((await s.app.inject({ method: "GET", url: `${s.base}/tasks?parent=bad` })).statusCode, 400);

  const parentFile = (await s.app.inject({ method: "GET", url: `${s.base}/tasks/${par.id}/file` })).body;
  assert.ok(parentFile.includes("## Подзадачи\n- SPR-1-SERVER-SUBA — Задача (new)"));
  const childFile = (await s.app.inject({ method: "GET", url: `${s.base}/tasks/SPR-1-SERVER-SUBA/file` })).body;
  assert.ok(childFile.includes("Подзадача: SPR-1-SERVER-PAR — Большая"));

  const patch = (id: string, payload: object) =>
    s.app.inject({ method: "PATCH", url: `${s.base}/tasks/${id}`, payload });
  const cycle = await patch(par.id, { parent_id: "SPR-1-SERVER-SUBA" });
  assert.equal(cycle.statusCode, 400);
  assert.match(message(cycle.body, "bad_request"), /цикл/);
  const deep = await s.post("/tasks", { id: "SPR-1-SERVER-DEEP", title: "x", parent_id: "SPR-1-SERVER-SUBA" });
  assert.equal(deep.statusCode, 400);
  assert.match(message(deep.body, "bad_request"), /двух уровней/);
  const missing = await patch("SPR-1-SERVER-OTHER", { parent_id: "SPR-1-SERVER-NOPE" });
  assert.equal(missing.statusCode, 400);

  const unlink = await patch("SPR-1-SERVER-SUBA", { parent_id: null });
  assert.equal(unlink.statusCode, 200);
  assert.equal(TaskSchema.parse(unlink.json()).parent_id, undefined);
  const after = TaskDetailSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/tasks/${par.id}` })).json());
  assert.deepEqual(after.children, { total: 2, done: 0 });
  assert.ok(after.events.some((e) => e.text === "отвязана подзадача SPR-1-SERVER-SUBA"));
});

test("проект не найден — 404; задача не найдена — 404", async () => {
  const s = setup();
  const res = await s.app.inject({ method: "GET", url: "/api/projects/999/tasks" });
  assert.equal(res.statusCode, 404);
  const res2 = await s.app.inject({ method: "POST", url: "/api/projects/999/next", payload: { agent: "a" } });
  assert.equal(res2.statusCode, 404);
  const res3 = await s.app.inject({ method: "GET", url: `${s.base}/tasks/SPR-1-X-NO` });
  assert.equal(res3.statusCode, 404);
});

test("take черновика — 409 «черновик», ready снимает его", async () => {
  const s = setup();
  const t = await s.create("SPR-1-SERVER-DRAFT", { draft: true });
  const res = await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  assert.equal(res.statusCode, 409);
  assert.ok(message(res.body, "conflict").includes("черновик"));
  const ready = await s.post("/tasks/ready", { ids: [t.id] });
  assert.equal(ready.statusCode, 200);
  const taken = await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  assert.equal(taken.statusCode, 200);
  assert.equal(TaskSchema.parse(taken.json()).status, "work");
  const d = await s.create("SPR-1-SERVER-D2", { draft: true });
  const all = await s.post("/tasks/ready", { all: true });
  assert.deepEqual(all.json().map((x: { id: string }) => x.id), [d.id]);
});

test("take задачи с занятым scope — 409 «пересекается по scope»", async () => {
  const s = setup();
  const a = await s.create("SPR-1-SERVER-A", { scope: ["src/x.ts"] });
  const b = await s.create("SPR-1-SERVER-B", { scope: ["src/x.ts"] });
  assert.equal((await s.post(`/tasks/${a.id}/take`, { agent: "dev-1" })).statusCode, 200);
  const res = await s.post(`/tasks/${b.id}/take`, { agent: "dev-2" });
  assert.equal(res.statusCode, 409);
  assert.ok(message(res.body, "conflict").includes("пересекается по scope"));
});

test("next: берёт задачу, без свободных — 404 с текстом kit/sheber", async () => {
  const s = setup();
  const empty = await s.post("/next", { agent: "dev-1" });
  assert.equal(empty.statusCode, 404);
  assert.equal(message(empty.body, "not_found"), "свободных задач для dev-1 нет");
  await s.create("SPR-1-SERVER-ONE");
  const res = await s.post("/next", { agent: "dev-1" });
  assert.equal(res.statusCode, 200);
  assert.equal(TaskSchema.parse(res.json()).owner, "dev-1");
  const rv = await s.post("/review", { agent: "rev-1" });
  assert.equal(rv.statusCode, 404);
  assert.equal(message(rv.body, "not_found"), "свободных задач для rev-1 нет");
});

test("hold, resume, release", async () => {
  const s = setup();
  const t = await s.create("SPR-1-SERVER-ONE");
  await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  const rel = await s.post(`/tasks/${t.id}/release`);
  assert.equal(TaskSchema.parse(rel.json()).status, "new");
  const hold = await s.post(`/tasks/${t.id}/hold`, { reason: "нужен человек" });
  const h = TaskSchema.parse(hold.json());
  assert.equal(h.status, "hold");
  assert.equal(h.hold_reason, "нужен человек");
  const res = await s.post(`/tasks/${t.id}/resume`);
  assert.equal(TaskSchema.parse(res.json()).status, "new");
  assert.equal((await s.post(`/tasks/${t.id}/hold`, {})).statusCode, 400);
});

test("done без «Итога» — 409, с force — 200 и done", async () => {
  const s = setup();
  const t = await s.create("SPR-1-SERVER-ONE", { strict_tests: true });
  await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  const res = await s.post(`/tasks/${t.id}/done`, {});
  assert.equal(res.statusCode, 409);
  assert.ok(message(res.body, "conflict").includes("«Итог»"));
  const forced = await s.post(`/tasks/${t.id}/done`, { force: true });
  assert.equal(forced.statusCode, 200);
  assert.equal(TaskSchema.parse(forced.json()).status, "done");
});

test("done с заполненным «Итогом» и проверкой", async () => {
  const s = setup({ check: "true" });
  const t = await s.create("SPR-1-SERVER-ONE");
  await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  await s.app.inject({ method: "PATCH", url: `${s.base}/tasks/${t.id}`, payload: { body: DONE_BODY } });
  const res = await s.post(`/tasks/${t.id}/done`);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(TaskSchema.parse(res.json()).status, "done");
});

test("reject без текста — 400; approve автором — 403, задача осталась в review", async () => {
  const s = setup({ review: true });
  const t = await s.create("SPR-1-SERVER-ONE");
  await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  const done = await s.post(`/tasks/${t.id}/done`, { force: true });
  assert.equal(TaskSchema.parse(done.json()).status, "review");
  const rej = await s.post(`/tasks/${t.id}/reject`, { agent: "rev-1" });
  assert.equal(rej.statusCode, 400);
  const own = await s.post(`/tasks/${t.id}/approve`, { agent: "dev-1" });
  assert.equal(own.statusCode, 403);
  message(own.body, "forbidden");
  const got = await s.app.inject({ method: "GET", url: `${s.base}/tasks/${t.id}` });
  assert.equal(TaskDetailSchema.parse(got.json()).status, "review");
  const take = await s.post("/review", { agent: "rev-1", id: t.id });
  assert.equal(TaskSchema.parse(take.json()).reviewer, "rev-1");
  const ok = await s.post(`/tasks/${t.id}/approve`, { agent: "rev-1", text: "хорошо" });
  assert.equal(TaskSchema.parse(ok.json()).status, "done");
});

test("reject возвращает задачу автору", async () => {
  const s = setup({ review: true });
  const t = await s.create("SPR-1-SERVER-ONE");
  await s.post(`/tasks/${t.id}/take`, { agent: "dev-1" });
  await s.post(`/tasks/${t.id}/done`, { force: true });
  const rej = await s.post(`/tasks/${t.id}/reject`, { agent: "rev-1", text: "нет тестов" });
  assert.equal(rej.statusCode, 200, rej.body);
  assert.equal(TaskSchema.parse(rej.json()).status, "new");
});

test("check возвращает CheckResult", async () => {
  const s = setup({ check: "echo hello" });
  const t = await s.create("SPR-1-SERVER-ONE");
  const res = await s.post(`/tasks/${t.id}/check`);
  assert.equal(res.statusCode, 200);
  const r = CheckResultSchema.parse(res.json());
  assert.equal(r.ok, true);
  assert.equal(r.skipped, false);
  assert.ok(r.output.includes("hello"));
  const none = await s.post(`/tasks/SPR-1-X-NO/check`);
  assert.equal(none.statusCode, 404);
});

test("сложность: авто при создании, заданная, запрет смены в работе, null", async () => {
  const s = setup();
  const auto = await s.create("SPR-1-SERVER-AUTO");
  assert.ok(auto.complexity);
  assert.equal(auto.complexity_auto, true);
  const hard = await s.create("SPR-1-SERVER-HARD", { complexity: "hard" });
  assert.equal(hard.complexity, "hard");
  assert.ok(!("complexity_auto" in hard));

  const take = await s.post(`/tasks/${hard.id}/take`, { agent: "dev-1" });
  assert.equal(take.statusCode, 200, take.body);
  const busy = await s.app.inject({ method: "PATCH", url: `${s.base}/tasks/${hard.id}`, payload: { complexity: "easy" } });
  assert.equal(busy.statusCode, 409);
  assert.match(message(busy.body, "conflict"), /сложность нельзя менять, пока задача в работе/);

  const cleared = await s.app.inject({ method: "PATCH", url: `${s.base}/tasks/${auto.id}`, payload: { complexity: null } });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.ok(!("complexity" in TaskSchema.parse(cleared.json())));
});

test("incomplete в ответе: пустой scope и шаблон тела — причина, заполненная — null; next пустую пропускает", async () => {
  const s = setup();
  const empty = await s.create("SPR-1-SERVER-EMPTY", { scope: [] });
  assert.match(empty.incomplete ?? "", /пустой scope/);
  const tpl = await s.create("SPR-1-SERVER-TPL");
  assert.match(tpl.incomplete ?? "", /«Цель»/);
  const full = await s.create("SPR-1-SERVER-FULL", { body: "## Цель\nСделать.\n\n## Что сделать\n- [ ] шаг\n" });
  assert.equal(full.incomplete, null);
  const list = await s.app.inject({ method: "GET", url: `${s.base}/tasks` });
  assert.equal(list.json().find((x: { id: string }) => x.id === empty.id).incomplete, empty.incomplete);
  // исполнитель (next) пустую карточку пропускает и берёт заполненную, шаблон тела при scope не мешает
  const next = await s.post("/next", { agent: "dev-1" });
  assert.equal(next.statusCode, 200, next.body);
  assert.notEqual(TaskSchema.parse(next.json()).id, empty.id);
});

test("POST …/expand-scope: свободный файл расширяет scope и пишет событие в журнал; занятый в work/review — 409", async () => {
  const s = setup({ review: true });
  const a = await s.create("SPR-38-SERVER-A", { scope: ["src/a.ts"] });
  const b = await s.create("SPR-38-SERVER-B", { scope: ["src/b.ts", "src/shared/"] });
  const c = await s.create("SPR-38-SERVER-C", { scope: ["src/c.ts"] });
  const waiting = await s.create("SPR-38-SERVER-NEW", { scope: ["src/free-from-new.ts"] });
  assert.equal(waiting.status, "new");

  // не в work — 409
  const notWork = await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/index.ts", reason: "экспорт" });
  assert.equal(notWork.statusCode, 409);

  assert.equal((await s.post(`/tasks/${a.id}/take`, { agent: "dev-1" })).statusCode, 200);
  assert.equal((await s.post(`/tasks/${b.id}/take`, { agent: "dev-2" })).statusCode, 200);
  assert.equal((await s.post(`/tasks/${c.id}/take`, { agent: "dev-3" })).statusCode, 200);
  assert.equal((await s.post(`/tasks/${c.id}/done`, { force: true })).statusCode, 200);

  // свободный файл (и файл из задачи в new) проходит
  const ok = await s.post(`/tasks/${a.id}/expand-scope`, {
    path: "./src/index.ts",
    reason: "добавить экспорт",
    who: "dev-1",
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const parsed = ExpandScopeResultSchema.parse(ok.json());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.path, "src/index.ts");
  assert.equal(parsed.task.status, "work");
  assert.deepEqual(parsed.task.scope, ["src/a.ts", "src/index.ts"]);
  const detail = TaskDetailSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/tasks/${a.id}` })).json());
  assert.ok(detail.events.some((e) => e.who === "dev-1" && e.text.includes("расширен scope: +src/index.ts") && e.text.includes("добавить экспорт")));

  // файл задачи в статусе new не блокирует расширение
  const fromNew = await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/free-from-new.ts", reason: "нужен сейчас" });
  assert.equal(fromNew.statusCode, 200, fromNew.body);
  assert.ok(ExpandScopeResultSchema.parse(fromNew.json()).task.scope.includes("src/free-from-new.ts"));

  // повтор того же пути — идемпотентно без дубля
  const dup = await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/index.ts", reason: "повтор" });
  assert.equal(dup.statusCode, 200, dup.body);
  assert.equal(ExpandScopeResultSchema.parse(dup.json()).task.scope.filter((x) => x === "src/index.ts").length, 1);

  // файл занят другой задачей в work (точное совпадение и префикс папки) — 409 с понятной причиной
  const busyWork = await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/b.ts", reason: "хочу поправить" });
  assert.equal(busyWork.statusCode, 409);
  const busyWorkMsg = message(busyWork.body, "conflict");
  assert.ok(busyWorkMsg.includes(b.id) && busyWorkMsg.includes("work"), busyWorkMsg);

  const busyDir = await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/shared/util.ts", reason: "нужна утилита" });
  assert.equal(busyDir.statusCode, 409);
  assert.ok(message(busyDir.body, "conflict").includes(b.id));

  // файл занят задачей в review — 409 с причиной
  const busyReview = await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/c.ts", reason: "хочу поправить" });
  assert.equal(busyReview.statusCode, 409);
  const busyReviewMsg = message(busyReview.body, "conflict");
  assert.ok(busyReviewMsg.includes(c.id) && busyReviewMsg.includes("review"), busyReviewMsg);

  // некорректные путь/поля — 400; несуществующая задача — 404
  assert.equal((await s.post(`/tasks/${a.id}/expand-scope`, { path: "../secret.ts", reason: "x" })).statusCode, 400);
  assert.equal((await s.post(`/tasks/${a.id}/expand-scope`, { path: "/etc/passwd", reason: "x" })).statusCode, 400);
  assert.equal((await s.post(`/tasks/${a.id}/expand-scope`, { path: "src/x.ts", reason: " " })).statusCode, 400);
  assert.equal((await s.post(`/tasks/SPR-38-SERVER-NOPE/expand-scope`, { path: "src/x.ts", reason: "x" })).statusCode, 404);
});

test("POST …/discover: создаёт связанную задачу в текущем спринте без остановки текущей", async () => {
  const s = setup();
  const cur = await s.create("SPR-38-SERVER-MAIN", { scope: ["src/main.ts"] });
  assert.equal((await s.post(`/tasks/${cur.id}/take`, { agent: "dev-1" })).statusCode, 200);

  const res = await s.post(`/tasks/${cur.id}/discover`, {
    title: "Починить утечку памяти в парсере",
    scope: ["src/parser.ts", "./src/parser.test.ts"],
    body: "При пустом буфере не освобождается таймер",
    who: "dev-1",
  });
  assert.equal(res.statusCode, 201, res.body);
  const out = DiscoverTaskResultSchema.parse(res.json());
  assert.equal(out.ok, true);
  assert.equal(out.source_task_id, cur.id);
  assert.equal(out.task.sprint, 38);
  assert.equal(out.task.area, "SERVER");
  assert.equal(out.task.status, "new");
  assert.deepEqual(out.task.scope, ["src/parser.ts", "src/parser.test.ts"]);

  const createdDetail = TaskDetailSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/tasks/${out.task.id}` })).json());
  assert.ok(createdDetail.events.some((e) => e.text === `обнаружена из ${cur.id}`));
  assert.ok(createdDetail.body.includes("При пустом буфере не освобождается таймер"));

  const sourceDetail = TaskDetailSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/tasks/${cur.id}` })).json());
  assert.equal(sourceDetail.status, "work");
  assert.ok(sourceDetail.events.some((e) => e.text.includes(out.task.id)));
});
