import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import {
  CreateProjectSchema,
  TASK_FILE_VIEW_MAX,
  TaskCiSchema,
  TaskFileViewSchema,
  TaskPanelSchema,
  TaskTreeSchema,
} from "@sheberhana/shared";
import type { MergeResult, Task, TaskEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { getTask, updateTask } from "../src/db/tasks.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { registerTaskPanel } from "../src/api/task-panel.ts";
import { registerLive as registerLiveSession } from "../src/core/live-registry.ts";
import { panelBlockers, panelChecks } from "../src/core/task-panel.ts";
import { TRUSTED_NOTE } from "../src/core/board-done.ts";
import { UNVERIFIED, VERIFY_TAKE } from "../src/core/verify-agent.ts";
import { gitOk } from "../src/git/exec.ts";
import { createGithub, type PrView } from "../src/git/github.ts";
import { safeRelPath } from "../src/git/task-files.ts";
import { ensureTaskWorktree } from "../src/git/worktree.ts";
import { phoneAllowed } from "../src/token.ts";

const ID = "SPR-1-X-PANEL";

async function setup(t: { after: (fn: () => void) => void }, view?: () => PrView) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-panel-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "secret.env\n");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "main.ts"), "export const x = 1;\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  // файл вне репозитория — цель симлинка-побега
  fs.writeFileSync(path.join(root, "outside.txt"), "секрет машины\n");

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), "2026-12-09 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const prCalls: string[] = [];
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  let locked = 0;
  registerTaskPanel(app, {
    db,
    board,
    mergeQueue: {
      exclusive: async <T,>(_pid: number, job: () => Promise<T>): Promise<T> => {
        locked++;
        return job();
      },
    },
    openPr: async (_project, id): Promise<MergeResult> => {
      prCalls.push(`${id}:${locked}`);
      return { id, result: "skipped", message: "PR #7 отправлен; ждём CI и ревью" };
    },
    github: createGithub(async (_repo, args) => {
      if (args[0] === "pr" && args[1] === "view") {
        if (!view) return { code: 1, stdout: "", stderr: "не установлен" };
        try {
          return { code: 0, stdout: JSON.stringify(view()), stderr: "" };
        } catch (e) {
          return { code: 1, stdout: "", stderr: String((e as Error).message) };
        }
      }
      return { code: 1, stdout: "", stderr: `неожиданный gh ${args.join(" ")}` };
    }),
  });
  t.after(() => void app.close());
  const base = `/api/projects/${p.id}/tasks/${ID}`;
  const c = await app.inject({ method: "POST", url: `/api/projects/${p.id}/tasks`, payload: { id: ID, title: "Панель", scope: ["src/"] } });
  assert.equal(c.statusCode, 201, c.body);
  const { path: wt } = await ensureTaskWorktree(repo, ID);
  return { app, repo, root, wt, db, board, pid: p.id, base, prCalls, task: () => getTask(db, p.id, ID)! };
}

test("tree: папки, файлы и без игнорируемых; файл читается; ветка без рабочей копии", async (t) => {
  const s = await setup(t);
  fs.writeFileSync(path.join(s.wt, "secret.env"), "TOKEN=1\n");
  fs.writeFileSync(path.join(s.wt, "src", "new.ts"), "новый\n");
  let res = await s.app.inject({ method: "GET", url: `${s.base}/tree` });
  assert.equal(res.statusCode, 200, res.body);
  const root = TaskTreeSchema.parse(res.json());
  assert.equal(root.source, "worktree");
  assert.deepEqual(root.entries.map((e) => `${e.kind}:${e.path}`), ["dir:src", "file:.gitignore", "file:a.txt"]);

  res = await s.app.inject({ method: "GET", url: `${s.base}/tree?dir=src` });
  assert.deepEqual(TaskTreeSchema.parse(res.json()).entries.map((e) => e.path), ["src/main.ts", "src/new.ts"]);

  res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=src/new.ts` });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(TaskFileViewSchema.parse(res.json()), { path: "src/new.ts", size: Buffer.byteLength("новый\n"), binary: false, content: "новый\n", truncated: false });

  // игнорируемый файл не отдаётся
  res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=secret.env` });
  assert.equal(res.statusCode, 404);
  assert.doesNotMatch(res.body, /TOKEN/);

  // без рабочей копии — из ветки (закоммиченное)
  await gitOk(s.wt, ["add", "src/new.ts"]);
  await gitOk(s.wt, ["commit", "-q", "-m", "work"]);
  await gitOk(s.repo, ["worktree", "remove", "--force", s.wt]);
  res = await s.app.inject({ method: "GET", url: `${s.base}/tree?dir=src` });
  const br = TaskTreeSchema.parse(res.json());
  assert.equal(br.source, "branch");
  assert.deepEqual(br.entries.map((e) => e.path), ["src/main.ts", "src/new.ts"]);
  res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=src/new.ts` });
  assert.equal(TaskFileViewSchema.parse(res.json()).content, "новый\n");
});

test("tree: выход из папки — отказ (.., абсолютный путь, симлинк наружу), содержимое не утекает", async (t) => {
  const s = await setup(t);
  for (const bad of ["../outside.txt", "src/../../outside.txt", "/etc/passwd", "./a.txt", "src//main.ts", "a.txt%00", "..\\outside.txt"]) {
    const res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=${encodeURIComponent(bad)}` });
    assert.ok(res.statusCode === 400 || res.statusCode === 404, `${bad}: ${res.statusCode}`);
    assert.doesNotMatch(res.body, /секрет машины/);
  }
  const dirRes = await s.app.inject({ method: "GET", url: `${s.base}/tree?dir=..` });
  assert.equal(dirRes.statusCode, 400);

  // симлинк в рабочей копии, видимый git (закоммичен), ведёт наружу
  fs.symlinkSync(path.join(s.root, "outside.txt"), path.join(s.wt, "link.txt"));
  await gitOk(s.wt, ["add", "link.txt"]);
  await gitOk(s.wt, ["commit", "-q", "-m", "link"]);
  const res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=link.txt` });
  assert.equal(res.statusCode, 403, res.body);
  assert.doesNotMatch(res.body, /секрет машины/);
  // симлинк-папка наружу тоже
  fs.symlinkSync(s.root, path.join(s.wt, "up"));
  await gitOk(s.wt, ["add", "up"]);
  const up = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=up/outside.txt` });
  assert.ok(up.statusCode === 403 || up.statusCode === 404, String(up.statusCode));
  assert.doesNotMatch(up.body, /секрет машины/);

  assert.throws(() => safeRelPath("a/../../b"), /вне рабочей копии/);
  assert.equal(safeRelPath("", true), "");
  assert.equal(safeRelPath("src/"), "src");
});

test("tree: большой файл — только начало, двоичный — без содержимого", async (t) => {
  const s = await setup(t);
  fs.writeFileSync(path.join(s.wt, "big.txt"), "x".repeat(TASK_FILE_VIEW_MAX + 100));
  fs.writeFileSync(path.join(s.wt, "bin.dat"), Buffer.from([1, 0, 2, 3]));
  let res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=big.txt` });
  const big = TaskFileViewSchema.parse(res.json());
  assert.equal(big.truncated, true);
  assert.equal(big.content.length, TASK_FILE_VIEW_MAX);
  assert.equal(big.size, TASK_FILE_VIEW_MAX + 100);
  res = await s.app.inject({ method: "GET", url: `${s.base}/tree/file?path=bin.dat` });
  const bin = TaskFileViewSchema.parse(res.json());
  assert.equal(bin.binary, true);
  assert.equal(bin.content, "");
});

test("panel: что мешает кнопкам — работа, живая сессия, конфликт с main, нет GitHub", async (t) => {
  const s = await setup(t);
  fs.writeFileSync(path.join(s.wt, "a.txt"), "ветка\n");
  await gitOk(s.wt, ["commit", "-q", "-am", "work"]);
  updateTask(s.db, s.pid, ID, { status: "work", owner: "dev-1" });
  let res = await s.app.inject({ method: "GET", url: `${s.base}/panel` });
  assert.equal(res.statusCode, 200, res.body);
  let p = TaskPanelSchema.parse(res.json());
  assert.equal(p.github, false);
  assert.equal(p.branch, true);
  assert.equal(p.worktree, true);
  assert.equal(p.conflict, false);
  assert.equal(p.blockers.merge, "агент ещё работает");
  assert.equal(p.blockers.pr, "у проекта нет GitHub (remote origin)");
  assert.match(p.blockers.return ?? "", /Терминале/);
  assert.equal(p.blockers.hold, null);
  assert.doesNotMatch(res.body, new RegExp(s.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "абсолютных путей машины в ответе нет");

  // закрыта, но идёт живая сессия
  updateTask(s.db, s.pid, ID, { status: "done" });
  const off = registerLiveSession(s.db, s.pid, ID, {
    agent: "dev-1",
    view: () => ({ live: true, state: "running" }),
    waitingAnswer: () => false,
    deliverAnswer: () => {},
    send: () => "live",
    stop: () => {},
    cont: () => true,
  });
  p = TaskPanelSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/panel` })).json());
  assert.equal(p.live, true);
  assert.equal(p.blockers.merge, "идёт живая сессия агента");
  off();

  // main ушла вперёд с другой правкой той же строки — конфликт
  fs.writeFileSync(path.join(s.repo, "a.txt"), "main\n");
  await gitOk(s.repo, ["commit", "-q", "-am", "main"]);
  // GitHub в origin
  await gitOk(s.repo, ["remote", "add", "origin", "git@github.com:org/repo.git"]);
  p = TaskPanelSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/panel` })).json());
  assert.equal(p.conflict, true);
  assert.equal(p.blockers.merge, "ветка конфликтует с main");
  assert.equal(p.github, true);
  assert.equal(p.blockers.pr, null);
  assert.equal(p.blockers.return, null);
  assert.equal(p.checks.trusted, true);
});

test("pr: через очередь слияния; без GitHub — 409 и очередь не зовётся", async (t) => {
  const s = await setup(t);
  let res = await s.app.inject({ method: "POST", url: `${s.base}/pr`, payload: {} });
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(s.prCalls, []);
  await gitOk(s.repo, ["remote", "add", "origin", "https://github.com/org/repo.git"]);
  res = await s.app.inject({ method: "POST", url: `${s.base}/pr`, payload: {} });
  assert.equal(res.statusCode, 200, res.body);
  // под замком очереди слияния
  assert.deepEqual(s.prCalls, [`${ID}:1`]);
  assert.match(res.json().message, /PR #7/);
});

test("ci: нет PR — пусто; есть — проверки gh; gh упал — причина, не 500", async (t) => {
  let fail = false;
  const s = await setup(t, () => {
    if (fail) throw new Error("GitHub CLI (gh): auth required");
    return {
      number: 7, url: "https://github.com/org/repo/pull/7", state: "OPEN", mergeable: "MERGEABLE", reviewDecision: "",
      headRefOid: "abc", mergeCommit: null, comments: [], reviews: [],
      statusCheckRollup: [
        { name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/org/repo/actions/runs/1" },
        { name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
        { context: "deploy", state: "PENDING" },
      ],
    };
  });
  let ci = TaskCiSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/ci` })).json());
  assert.deepEqual(ci, { pr: null, checks: [] });
  updateTask(s.db, s.pid, ID, { pr_number: 7, pr_url: "https://github.com/org/repo/pull/7" });
  ci = TaskCiSchema.parse((await s.app.inject({ method: "GET", url: `${s.base}/ci` })).json());
  assert.equal(ci.pr?.state, "OPEN");
  assert.deepEqual(ci.checks, [
    { name: "test", state: "success", url: "https://github.com/org/repo/actions/runs/1" },
    { name: "lint", state: "failure" },
    { name: "deploy", state: "pending" },
  ]);
  fail = true;
  const res = await s.app.inject({ method: "GET", url: `${s.base}/ci` });
  assert.equal(res.statusCode, 200);
  assert.match(TaskCiSchema.parse(res.json()).error ?? "", /auth required/);
});

test("panel: неизвестная задача — 404", async (t) => {
  const s = await setup(t);
  const res = await s.app.inject({ method: "GET", url: `/api/projects/${s.pid}/tasks/SPR-9-X-NO/panel` });
  assert.equal(res.statusCode, 404);
});

const ev = (kind: TaskEvent["kind"], text: string, time: string, who = "sheber") => ({ kind, text, time, who });
const task = (over: Partial<Task> = {}) => ({ id: ID, status: "done", strict_tests: false, strict_security: false, verify_agent: false, ...over }) as Task;

test("panelChecks: на доверии, check прошёл/не прошёл, FORCE, линзы и проверка другим агентом", () => {
  assert.equal(panelChecks(task(), [ev("done", TRUSTED_NOTE, "2026-12-09 10:00:00")], []).done_check.state, "trusted");
  const strict = task({ strict_tests: true });
  assert.equal(panelChecks(strict, [ev("done", "готово, проверка check прошла", "2026-12-09 10:00:00")], []).done_check.state, "passed");
  assert.equal(panelChecks(strict, [ev("done", "готово (закрыто без проверки, FORCE)", "2026-12-09 10:00:00")], []).done_check.state, "forced");
  const failed = panelChecks(strict, [ev("check_failed", "закрытие отклонено: проверка из поля check не прошла", "2026-12-09 10:00:00")], []);
  assert.equal(failed.done_check.state, "failed");
  assert.equal(failed.trusted, false);
  assert.equal(panelChecks(task(), [], []).done_check.state, "none");

  const lenses = panelChecks(task({ lenses_pending: true }), [], [{ lenses: ["security"], findings: [{}, {}], head: "abc", created: "2026-12-09 10:00:00" }]);
  assert.deepEqual(lenses.lenses, { pending: true, rounds: [{ lenses: ["security"], findings: 2, head: "abc", created: "2026-12-09 10:00:00" }] });

  const v = task({ verify_agent: true });
  assert.equal(panelChecks(v, [], []).verify.state, "pending");
  assert.equal(panelChecks(task(), [], []).verify.state, "off");
  const approved = panelChecks(v, [ev("to_review", `${VERIFY_TAKE}: dev-1-verify`, "t1", "dev-1-verify"), ev("approve", "ок", "t2", "dev-1-verify")], []);
  assert.deepEqual(approved.verify, { state: "approved", who: "dev-1-verify", text: "ок", at: "t2" });
  assert.equal(panelChecks(v, [ev("to_review", VERIFY_TAKE, "t1"), ev("reject", "нет", "t2")], []).verify.state, "rejected");
  assert.equal(panelChecks(v, [ev("note", `${UNVERIFIED}: нет агента`, "t1")], []).verify.state, "unverified");
});

test("panelBlockers: влитая, пауза, архив, линзы, открытый PR", () => {
  const f = { github: true, mergeMode: "local" as const, mainBranch: "main", branch: true, live: false, conflict: false };
  assert.deepEqual(panelBlockers(task(), f), { merge: null, pr: null, return: null, hold: null });
  const merged = panelBlockers(task({ merged: "abc1234" }), f);
  assert.equal(merged.merge, "задача уже влита");
  assert.equal(merged.return, "влитую задачу вернуть нельзя");
  assert.equal(merged.hold, "задача уже влита");
  assert.equal(panelBlockers(task({ status: "hold" }), f).hold, "задача уже на паузе");
  assert.equal(panelBlockers(task({ status: "hold" }), f).merge, "задача на паузе");
  assert.equal(panelBlockers(task({ status: "old" }), f).hold, "задача в архиве");
  assert.equal(panelBlockers(task({ lenses_pending: true }), f).merge, "линзы ещё смотрят изменения");
  assert.equal(panelBlockers(task({ pr_number: 3 }), f).pr, "PR #3 уже открыт");
  assert.equal(panelBlockers(task(), { ...f, branch: false }).merge, `ветки task/${ID} нет`);
});

test("телефон: дерево и файл читаются, «Создать PR» — как слияние, разрешено", () => {
  assert.equal(phoneAllowed("GET", `/api/projects/1/tasks/${ID}/tree/file`), true);
  assert.equal(phoneAllowed("GET", `/api/projects/1/tasks/${ID}/panel`), true);
  assert.equal(phoneAllowed("POST", `/api/projects/1/tasks/${ID}/pr`), true);
});
