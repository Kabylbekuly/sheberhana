import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { CreateProjectSchema, CreateTaskSchema, ProjectWorkflowSchema } from "@sheberhana/shared";
import type { CheckResult, EngineEvent } from "@sheberhana/shared";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { makeScenario } from "./helpers/scenario.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneRules } from "../src/core/board.ts";
import { dodMissing, withDod } from "../src/core/taskfile.ts";
import {
  beforeRunHook,
  changedFiles,
  draftWorkflow,
  emptyWorkflow,
  loadWorkflow,
  parseWorkflow,
  protectedHits,
  runHook,
  workflowPromptBlock,
} from "../src/core/workflow.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerProjects } from "../src/api/projects.ts";
import { inspectRepo } from "../src/projects/inspect.ts";
import { doneRules } from "../src/runner/session.ts";
import { Stop } from "../src/runner/worker-context.ts";
import { beforeRun } from "../src/runner/worker-workflow.ts";
import { registerTasks } from "../src/api/tasks.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";

const T0 = "2026-11-30 10:00";

const SAMPLE = `---
done:            # определение готовности
  - npm test и npm run typecheck в app/ проходят
  - "README обновлён"
protected:       # пути, которые не меняет ни один scope
  - .github/
  - ./app/server/src/token.ts
hooks:
  before_run: ""   # перед запуском
  after_done: 'echo it''s ok'
---
Текст — общие правила.

Второй абзац.
`;

// ---------- разбор ----------

test("parseWorkflow: полный пример из задачи", () => {
  const { workflow, errors } = parseWorkflow(SAMPLE);
  assert.deepEqual(errors, []);
  assert.deepEqual(workflow.done, ["npm test и npm run typecheck в app/ проходят", "README обновлён"]);
  assert.deepEqual(workflow.protected, [".github/", "app/server/src/token.ts"]);
  assert.deepEqual(workflow.hooks, { before_run: "", after_done: "echo it's ok" });
  assert.equal(workflow.text, "Текст — общие правила.\n\nВторой абзац.");
});

test("parseWorkflow: без front matter — весь файл текстом правил; пустой файл — пусто", () => {
  assert.deepEqual(parseWorkflow("Просто правила\n"), { workflow: { ...emptyWorkflow(), text: "Просто правила" }, errors: [] });
  assert.deepEqual(parseWorkflow(""), { workflow: emptyWorkflow(), errors: [] });
  // CRLF и BOM
  const r = parseWorkflow("﻿---\r\ndone:\r\n  - a\r\nprotected: []\r\n---\r\nT\r\n");
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.workflow.done, ["a"]);
  assert.deepEqual(r.workflow.protected, []);
  assert.equal(r.workflow.text, "T");
});

test("parseWorkflow: inline-списки", () => {
  const r = parseWorkflow("---\ndone: [один, 'два']\nprotected: [.env]\n---\n");
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.workflow.done, ["один", "два"]);
  assert.deepEqual(r.workflow.protected, [".env"]);
});

test("parseWorkflow: ошибки разбора с номерами строк, разобранное действует", () => {
  const r = parseWorkflow(
    [
      "---",
      "done:",
      "  - ок",
      "  без дефиса",
      "rules: x",
      "  - сирота",
      "hooks:",
      "  before_run: make prep",
      "  after: x",
      "  after_done: \"не закрыта",
      "protected: .github/",
      "\t- таб",
      "мусор",
      "---",
      "текст",
    ].join("\n"),
  );
  assert.deepEqual(r.workflow.done, ["ок"]);
  assert.equal(r.workflow.hooks.before_run, "make prep");
  assert.equal(r.workflow.text, "текст");
  const joined = r.errors.join("\n");
  assert.match(joined, /строка 4: в done ожидался пункт/);
  assert.match(joined, /строка 5: неизвестный ключ «rules»/);
  assert.match(joined, /строка 6: строка с отступом вне ключа/);
  assert.match(joined, /строка 9: неизвестный хук «after»/);
  assert.match(joined, /строка 10: не закрыта двойная кавычка/);
  assert.match(joined, /строка 11: protected — список/);
  assert.match(joined, /строка 12: табуляция/);
  assert.match(joined, /строка 13: ожидался ключ/);
});

test("parseWorkflow: незакрытая одинарная кавычка и скобка «]» — ошибки с номером строки", () => {
  const r = parseWorkflow("---\nhooks:\n  before_run: 'make prep\ndone: [a, b\nprotected: [x]\n---\n");
  const joined = r.errors.join("\n");
  assert.match(joined, /строка 3: не закрыта одинарная кавычка/);
  assert.match(joined, /строка 4: не закрыта скобка «]»/);
  assert.deepEqual(r.workflow.done, []);
  assert.deepEqual(r.workflow.protected, ["x"]);
});

test("parseWorkflow: незакрытый front matter — ничего не действует, ошибка", () => {
  const r = parseWorkflow("---\ndone:\n  - a\n");
  assert.deepEqual(r.workflow, emptyWorkflow());
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]!, /не закрыт/);
});

test("parseWorkflow: повторный ключ — берётся последний, с предупреждением", () => {
  const r = parseWorkflow("---\ndone:\n  - a\ndone:\n  - b\n---\n");
  assert.deepEqual(r.workflow.done, ["b"]);
  assert.match(r.errors.join(), /повторяется/);
});

// ---------- DoD в файле задачи ----------

test("withDod: дописывает пункты в «Критерии», не дублирует, повторный вызов ничего не меняет", () => {
  const body = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n- [ ] уже есть\n\n## Итог\n";
  const out = withDod(body, ["уже есть", "тесты проходят"]);
  assert.equal(out, "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n- [ ] уже есть\n- [ ] тесты проходят\n\n## Итог\n");
  assert.equal(withDod(out, ["уже есть", "тесты проходят"]), out);
  assert.equal(withDod(body, []), body);
});

test("withDod: пустой шаблонный пункт заменяется, раздела нет — вставляется перед «Итог» или в конец", () => {
  assert.equal(
    withDod("## Цель\nx\n\n## Критерии готовности\n- [ ]\n\n## Итог", ["a"]),
    "## Цель\nx\n\n## Критерии готовности\n- [ ] a\n\n## Итог",
  );
  assert.equal(withDod("## Цель\nx\n\n## Итог\nок", ["a"]), "## Цель\nx\n\n## Критерии готовности\n- [ ] a\n\n## Итог\nок");
  assert.equal(withDod("## Цель\nx", ["a"]), "## Цель\nx\n\n## Критерии готовности\n- [ ] a");
});

test("dodMissing: не отмеченные и отсутствующие пункты; [X] считается отмеченным", () => {
  const body = "## Цель\n- [x] a\n\n## Критерии готовности\n- [X] b\n- [ ] c\n\n## Итог\n- [x] d";
  assert.deepEqual(dodMissing(body, ["a", "b", "c", "d"]), ["a", "c", "d"]);
  assert.deepEqual(dodMissing(body, []), []);
});

test("workflowPromptBlock: раздел «Правила проекта»; пустые правила — пусто", () => {
  assert.equal(workflowPromptBlock(emptyWorkflow()), "");
  const block = workflowPromptBlock(parseWorkflow(SAMPLE).workflow);
  assert.match(block, /^Правила проекта \(\.sheberhana\/WORKFLOW\.md из главной ветки\):/);
  assert.match(block, /Текст — общие правила\.\n\nВторой абзац\./);
  assert.match(block, /Защищённые пути.*\.github\/, app\/server\/src\/token\.ts/);
  assert.match(block, /Определение готовности.*README обновлён/);
});

// ---------- защищённые пути ----------

test("protectedHits: папка, файл, префикс со звёздочкой; пустой префикс не защищает всё", () => {
  const changed = [".github/workflows/ci.yml", ".githubx", "app/server/src/token.ts", "app/server/src/token.ts.bak", "docs/a.md", "src/x.env"];
  assert.deepEqual(protectedHits(changed, [".github/"]), [".github/workflows/ci.yml"]);
  assert.deepEqual(protectedHits(changed, [".github"]), [".github/workflows/ci.yml"]);
  assert.deepEqual(protectedHits(changed, ["app/server/src/token.ts"]), ["app/server/src/token.ts"]);
  assert.deepEqual(protectedHits(changed, ["docs/*"]), ["docs/a.md"]);
  assert.deepEqual(protectedHits(changed, ["*.env"]), ["src/x.env"]);
  assert.deepEqual(protectedHits([], [".github/"]), []);
});

test("protectedHits: «*.env» и «.env*» — шаблоны по имени файла в любой папке", () => {
  const changed = [".env", ".env.local", "app/.env.production", "config/prod.env", "envs/a.txt", "src/env.ts"];
  assert.deepEqual(protectedHits(changed, ["*.env"]), [".env", "config/prod.env"]);
  assert.deepEqual(protectedHits(changed, [".env*"]), [".env", ".env.local", "app/.env.production"]);
  assert.deepEqual(protectedHits(changed, ["app/.env*"]), ["app/.env.production"]);
  assert.deepEqual(protectedHits(changed, ["config/*.env"]), ["config/prod.env"]);
  assert.deepEqual(protectedHits(["a(b).env", "a.b"], ["a(b).*"]), ["a(b).env"]);
});

// ---------- закрытие на доске ----------

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const ok = (): CheckResult => ({ ok: true, skipped: false, output: "ok" });

function boardSetup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const id = "SPR-1-A-WF";
  board.create(p.id, CreateTaskSchema.parse({ id, title: "Задача", scope: ["src/a.ts"], strict_tests: true }));
  board.take(p.id, id, "dev-1");
  board.update(p.id, id, { body: DONE_BODY });
  return { db, pid: p.id, board, id };
}

function rulesOf(src: string, opts: { changed?: string[]; hook?: (c: string) => { ok: boolean; output: string } } = {}) {
  const calls: string[] = [];
  const rules: DoneRules = {
    workflow: parseWorkflow(src).workflow,
    changed: async () => opts.changed ?? [],
    hook: async (c) => {
      calls.push(c);
      return opts.hook ? opts.hook(c) : { ok: true, output: "" };
    },
  };
  return { rules, calls };
}

test("board.done: правил нет (rules → null) — закрытие как раньше", async () => {
  const s = boardSetup();
  const res = await s.board.done(s.pid, s.id, { review: false, guards: { isClean: async () => true, check: async () => ok(), rules: async () => null } });
  assert.equal(res.task.status, "done");
});

test("board.done: неотмеченный пункт DoD — отказ, после отметки закрывается", async () => {
  const s = boardSetup();
  const { rules } = rulesOf("---\ndone:\n  - тесты проходят\n---\n");
  let checked = 0;
  const guards = { isClean: async () => true, check: async () => (checked++, ok()), rules: async () => rules };
  await assert.rejects(s.board.done(s.pid, s.id, { review: false, guards }), /не отмечены \[x\] пункты определения готовности.*тесты проходят/);
  assert.equal(checked, 0);
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "work");
  s.board.update(s.pid, s.id, { body: DONE_BODY.replace("- [x] сделано", "- [x] сделано\n- [x] тесты проходят") });
  const res = await s.board.done(s.pid, s.id, { review: false, guards });
  assert.equal(res.task.status, "done");
  assert.equal(checked, 1);
});

test("board.done: изменён защищённый путь — отказ с причиной в журнале, даже если путь в scope", async () => {
  const s = boardSetup();
  s.board.update(s.pid, s.id, { scope: ["src/a.ts", ".github/"] });
  const { rules } = rulesOf("---\nprotected:\n  - .github/\n---\n", { changed: ["src/a.ts", ".github/workflows/ci.yml"] });
  let checked = 0;
  const guards = { isClean: async () => true, check: async () => (checked++, ok()), rules: async () => rules };
  await assert.rejects(s.board.done(s.pid, s.id, { review: false, guards }), /изменены защищённые пути.*\.github\/workflows\/ci\.yml/);
  assert.equal(checked, 0);
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "work");
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.startsWith("закрытие отклонено: изменены защищённые пути")));
});

test("board.done: сбой получения изменённых файлов — отказ с причиной в журнале, задача в работе", async () => {
  const s = boardSetup();
  const rules: DoneRules = {
    workflow: parseWorkflow("---\nprotected:\n  - .github/\n---\n").workflow,
    changed: async () => {
      throw new Error("fatal: ambiguous argument 'main...HEAD'");
    },
    hook: async () => ({ ok: true, output: "" }),
  };
  let checked = 0;
  const guards = { isClean: async () => true, check: async () => (checked++, ok()), rules: async () => rules };
  await assert.rejects(
    s.board.done(s.pid, s.id, { review: false, guards }),
    (e: Error) => e.name === "BoardError" && /не удалось получить изменённые файлы.*ambiguous argument/.test(e.message),
  );
  assert.equal(checked, 0);
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "work");
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.startsWith("закрытие отклонено: не удалось сверить защищённые пути")));
});

test("board.done: хук after_done — до check; ошибка — журнал и отказ; успех — закрытие", async () => {
  const s = boardSetup();
  const order: string[] = [];
  const failing = rulesOf("---\nhooks:\n  after_done: make lint\n---\n", { hook: (c) => (order.push(`hook ${c}`), { ok: false, output: "lint: 3 ошибки" }) });
  const guards = (r: DoneRules) => ({ isClean: async () => true, check: async () => (order.push("check"), ok()), rules: async () => r });
  await assert.rejects(s.board.done(s.pid, s.id, { review: false, guards: guards(failing.rules) }), /хук after_done.*не прошёл\nlint: 3 ошибки/);
  assert.deepEqual(order, ["hook make lint"]);
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text === "закрытие отклонено: хук after_done не прошёл — lint: 3 ошибки"));
  order.length = 0;
  const passing = rulesOf("---\nhooks:\n  after_done: make lint\n---\n", { hook: (c) => (order.push(`hook ${c}`), { ok: true, output: "" }) });
  const res = await s.board.done(s.pid, s.id, { review: false, guards: guards(passing.rules) });
  assert.equal(res.task.status, "done");
  assert.deepEqual(order, ["hook make lint", "check"]);
});

test("board.done: force пропускает правила", async () => {
  const s = boardSetup();
  let asked = false;
  const res = await s.board.done(s.pid, s.id, {
    force: true,
    review: false,
    guards: { isClean: async () => true, check: async () => ok(), rules: async () => ((asked = true), null) },
  });
  assert.equal(res.task.status, "done");
  assert.equal(asked, false);
});

// ---------- git: главная ветка, ветка задачи ----------

function tmp(prefix = "sheberhana-wf-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
}

function repoWith(workflow: string | null): { repo: string; wt: string } {
  const repo = tmp();
  g(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  if (workflow !== null) {
    fs.mkdirSync(path.join(repo, ".sheberhana"));
    fs.writeFileSync(path.join(repo, ".sheberhana/WORKFLOW.md"), workflow);
  }
  g(repo, "add", "-A");
  g(repo, "commit", "-qm", "init");
  const wt = path.join(tmp("sheberhana-wf-wt-"), "wt");
  g(repo, "worktree", "add", "-q", "-b", "task/T", wt);
  return { repo, wt };
}

test("loadWorkflow/doneRules: файл читается из главной ветки, правка в ветке задачи не действует", async () => {
  const { repo, wt } = repoWith("---\nprotected:\n  - .github/\n---\nПравила main\n");
  // агент ослабляет правила в своей ветке и трогает защищённый путь
  fs.writeFileSync(path.join(wt, ".sheberhana/WORKFLOW.md"), "---\nprotected: []\n---\nСлабые правила\n");
  fs.mkdirSync(path.join(wt, ".github"));
  fs.writeFileSync(path.join(wt, ".github/ci.yml"), "x\n");
  g(wt, "add", "-A");
  g(wt, "commit", "-qm", "ослабил");

  const fromWt = await loadWorkflow(wt, "main");
  assert.equal(fromWt?.workflow.text, "Правила main");
  assert.deepEqual(fromWt?.workflow.protected, [".github/"]);
  const rules = await doneRules(wt, "main");
  assert.ok(rules);
  assert.deepEqual(rules.workflow.protected, [".github/"]);
  assert.deepEqual(protectedHits(await rules.changed(), rules.workflow.protected), [".github/ci.yml"]);
  assert.equal((await loadWorkflow(repo, "main"))?.workflow.text, "Правила main");
});

test("loadWorkflow: сбой git и незакрытый front matter — ошибка, а не пустые правила", async () => {
  await assert.rejects(loadWorkflow(tmp(), "main"), /git rev-parse main/);
  const { repo, wt } = repoWith("---\nprotected:\n  - .github/\n");
  await assert.rejects(loadWorkflow(wt, "main"), /не разобран: front matter не закрыт/);
  await assert.rejects(doneRules(wt, "main"), /не разобран/);
  const hook = await beforeRunHook(repo, wt, "main");
  assert.equal(hook?.ok, false);
  assert.match(hook!.hold, /не разобран/);
});

test("parseWorkflow: незакрытая кавычка — отказ разбора, обрезанная команда в хук не попадает", async () => {
  const r = parseWorkflow("---\nhooks:\n  before_run: npm ci\n  after_done: \"npm ci' && npm test\ndone: ['a, b]\n---\n");
  assert.equal(r.fatal, true);
  assert.equal(r.workflow.hooks.after_done, "");
  assert.equal(r.workflow.hooks.before_run, "npm ci");
  assert.deepEqual(r.workflow.done, []);
  assert.equal(parseWorkflow("---\nprotected:\n  - 'x\n---\n").fatal, true);
  assert.equal(parseWorkflow("---\nhooks:\n  before_run: \"ok\"\n---\n").fatal, undefined);
  const { repo, wt } = repoWith("---\nhooks:\n  before_run: 'make prep\n---\n");
  await assert.rejects(loadWorkflow(wt, "main"), /не разобран: строка 3: не закрыта одинарная кавычка/);
  const hook = await beforeRunHook(repo, wt, "main");
  assert.equal(hook?.ok, false);
  assert.match(hook!.hold, /не разобран/);
});

test("parseWorkflow: пункт protected, пустой после нормализации, — ошибка разбора", () => {
  const r = parseWorkflow("---\nprotected:\n  - /\n  - ./\n  - .github/\n---\n");
  assert.deepEqual(r.workflow.protected, [".github/"]);
  assert.match(r.errors.join("\n"), /строка 3: protected — путь «\/» пуст/);
  assert.match(r.errors.join("\n"), /строка 4: protected — путь «\.\/» пуст/);
  assert.match(parseWorkflow("---\nprotected: [/, x]\n---\n").errors.join("\n"), /строка 2: protected — путь «\/» пуст/);
});

test("readWorkflowSource: нет папки рабочей копии — ошибка, а не «ветки нет»", async () => {
  await assert.rejects(loadWorkflow(path.join(tmp(), "нет-такой"), "main"), /git rev-parse main/);
  const { repo } = repoWith(null);
  assert.equal(await loadWorkflow(repo, "nope"), null);
});

test("loadWorkflow: нет файла, нет ветки — null", async () => {
  const { repo, wt } = repoWith(null);
  // файл есть только в ветке задачи — не действует
  fs.mkdirSync(path.join(wt, ".sheberhana"));
  fs.writeFileSync(path.join(wt, ".sheberhana/WORKFLOW.md"), "---\ndone:\n  - x\n---\n");
  g(wt, "add", "-A");
  g(wt, "commit", "-qm", "свои правила");
  assert.equal(await loadWorkflow(wt, "main"), null);
  assert.equal(await doneRules(wt, "main"), null);
  assert.equal(await loadWorkflow(repo, "nope"), null);
});

test("changedFiles: пути с не-ASCII и пробелами без кавычек — защищённый путь ловится", async () => {
  const { wt } = repoWith(null);
  fs.mkdirSync(path.join(wt, "config"));
  fs.writeFileSync(path.join(wt, "config/ключи.env"), "x\n");
  fs.writeFileSync(path.join(wt, "with space.txt"), "x\n");
  g(wt, "add", "-A");
  g(wt, "commit", "-qm", "ключи");
  const files = await changedFiles(wt, "main");
  assert.deepEqual(files.sort(), ["config/ключи.env", "with space.txt"]);
  assert.deepEqual(protectedHits(files, ["config/ключи.env"]), ["config/ключи.env"]);
  assert.deepEqual(protectedHits(files, ["config/"]), ["config/ключи.env"]);
});

test("changedFiles: нет главной ветки — ошибка с текстом git", async () => {
  const { wt } = repoWith(null);
  await assert.rejects(changedFiles(wt, "nope"), /nope/);
});

test("runHook: остановка сигналом — «остановлен»", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  assert.deepEqual(await runHook(tmp(), "sleep 5", { signal: ac.signal }), { ok: false, output: "остановлен" });
  assert.ok(Date.now() - t0 < 4000);
});

test("runHook: пустая команда без запуска, код ошибки, вывод", async () => {
  const dir = tmp();
  assert.deepEqual(await runHook(dir, "  "), { ok: true, output: "" });
  assert.deepEqual(await runHook(dir, "echo hi"), { ok: true, output: "hi" });
  const bad = await runHook(dir, "echo boom >&2; exit 3");
  assert.equal(bad.ok, false);
  assert.equal(bad.output, "boom");
  assert.deepEqual(await runHook(dir, "exit 4"), { ok: false, output: "код 4" });
  const slow = await runHook(dir, "sleep 5", { timeoutMs: 200 });
  assert.equal(slow.ok, false);
  assert.match(slow.output, /не уложился/);
});

// ---------- before_run в исполнителе ----------

function workerCtx(repo: string) {
  const s = boardSetup();
  const logs: string[] = [];
  const ctx = {
    db: s.db,
    board: s.board,
    pid: s.pid,
    name: "auto-1",
    repo,
    signal: new AbortController().signal,
    opts: { log: (l: string) => logs.push(l) },
  } as unknown as WorkerCtx;
  return { ...s, ctx, logs };
}

test("beforeRun: нет файла или хука — true без записей", async () => {
  const { repo, wt } = repoWith(null);
  const s = workerCtx(repo);
  const before = listEvents(s.db, s.pid, s.id).length;
  assert.equal(await beforeRun(s.ctx, s.id, wt, "main"), true);
  const { repo: r2, wt: w2 } = repoWith("---\ndone:\n  - x\n---\n");
  assert.equal(await beforeRun({ ...s.ctx, repo: r2 } as WorkerCtx, s.id, w2, "main"), true);
  assert.equal(listEvents(s.db, s.pid, s.id).length, before);
});

test("beforeRun: хук идёт в рабочей копии; ошибка — журнал и пауза", async () => {
  const { repo, wt } = repoWith("---\nhooks:\n  before_run: touch ran.txt\n---\n");
  const s = workerCtx(repo);
  assert.equal(await beforeRun(s.ctx, s.id, wt, "main"), true);
  assert.ok(fs.existsSync(path.join(wt, "ran.txt")));
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.startsWith("хук before_run (.sheberhana/WORKFLOW.md) прошёл")));

  const bad = repoWith("---\nhooks:\n  before_run: \"echo нет доступа; exit 1\"\n---\n");
  const b = workerCtx(bad.repo);
  assert.equal(await beforeRun(b.ctx, b.id, bad.wt, "main"), false);
  const t = getTask(b.db, b.pid, b.id)!;
  assert.equal(t.status, "hold");
  assert.match(t.hold_reason ?? "", /хук before_run из \.sheberhana\/WORKFLOW\.md не прошёл.*нет доступа/);
  assert.ok(listEvents(b.db, b.pid, b.id).some((e) => e.text === "хук before_run (.sheberhana/WORKFLOW.md) не прошёл: нет доступа"));
});

test("beforeRunHook: сбой чтения правил — не бросает, своя причина паузы", async () => {
  const r = await beforeRunHook("/repo", "/wt", "main", undefined, async () => {
    throw new Error("spawn git ENOENT");
  });
  assert.equal(r?.ok, false);
  assert.match(r?.hold ?? "", /не удалось прочитать правила \.sheberhana\/WORKFLOW\.md.*spawn git ENOENT/);
  assert.doesNotMatch(r?.hold ?? "", /worktree/);
});

test("beforeRun: остановка исполнителя во время хука — задача возвращена, Stop, без паузы", async () => {
  const { repo, wt } = repoWith("---\nhooks:\n  before_run: sleep 5\n---\n");
  const s = workerCtx(repo);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(beforeRun({ ...s.ctx, signal: ac.signal } as WorkerCtx, s.id, wt, "main"), (e: unknown) => e instanceof Stop);
  const t = getTask(s.db, s.pid, s.id)!;
  assert.equal(t.status, "new");
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.includes("исполнитель auto-1 остановлен")));
  assert.ok(!listEvents(s.db, s.pid, s.id).some((e) => e.text.startsWith("хук before_run")));
});

// ---------- API и мастер ----------

test("GET /api/projects/:id/workflow: файла нет, разобранный файл с ошибками, неизвестный проект", async () => {
  const app = Fastify();
  registerErrorHandler(app);
  registerProjects(app, { db: openDb(":memory:") });
  const none = repoWith(null);
  const withFile = repoWith("---\ndone:\n  - a\nzzz: 1\n---\nТекст\n");
  const p1 = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "a", path: none.repo } })).json();
  const p2 = (await app.inject({ method: "POST", url: "/api/projects", payload: { name: "b", path: withFile.repo } })).json();

  const r1 = await app.inject({ method: "GET", url: `/api/projects/${p1.id}/workflow` });
  assert.equal(r1.statusCode, 200);
  assert.deepEqual(ProjectWorkflowSchema.parse(r1.json()), { path: ".sheberhana/WORKFLOW.md", branch: "main", exists: false, workflow: null, errors: [] });

  const r2 = ProjectWorkflowSchema.parse((await app.inject({ method: "GET", url: `/api/projects/${p2.id}/workflow` })).json());
  assert.equal(r2.exists, true);
  assert.deepEqual(r2.workflow?.done, ["a"]);
  assert.equal(r2.workflow?.text, "Текст");
  assert.equal(r2.errors.length, 1);
  assert.match(r2.errors[0]!, /неизвестный ключ «zzz»/);

  assert.equal((await app.inject({ method: "GET", url: "/api/projects/999/workflow" })).statusCode, 404);
});

test("POST /tasks/:id/done: DoD и защищённые пути из WORKFLOW.md главной ветки, в журнале причина", async () => {
  const { repo } = repoWith("---\ndone:\n  - DoD пункт\nprotected:\n  - .github/\n---\n");
  const id = "SPR-1-SERVER-WF";
  const wt = taskWorktree(repo, id);
  g(repo, "worktree", "add", "-q", "-b", `task/${id}`, wt);
  fs.mkdirSync(path.join(wt, ".github"));
  fs.writeFileSync(path.join(wt, ".github/ci.yml"), "x\n");
  // ослабить правила в своей ветке не выйдет
  fs.writeFileSync(path.join(wt, ".sheberhana/WORKFLOW.md"), "---\n---\n");
  g(wt, "add", "-A");
  g(wt, "commit", "-qm", "ci");

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const app = Fastify();
  registerErrorHandler(app);
  registerTasks(app, { db, board });
  const base = `/api/projects/${p.id}/tasks/${id}`;
  board.create(p.id, CreateTaskSchema.parse({ id, title: "Задача", scope: ["src/a.ts", ".github/"], strict_tests: true }));
  board.take(p.id, id, "dev-1");
  board.update(p.id, id, { body: DONE_BODY });
  const done = () => app.inject({ method: "POST", url: `${base}/done`, payload: {} });

  const noDod = await done();
  assert.equal(noDod.statusCode, 409);
  assert.match(noDod.json().message, /не отмечены \[x\] пункты определения готовности.*DoD пункт/);

  board.update(p.id, id, { body: DONE_BODY.replace("- [x] сделано", "- [x] сделано\n- [x] DoD пункт") });
  const prot = await done();
  assert.equal(prot.statusCode, 409);
  assert.match(prot.json().message, /изменены защищённые пути.*\.github\/ci\.yml/);
  assert.equal(getTask(db, p.id, id)?.status, "work");
  assert.ok(listEvents(db, p.id, id).some((e) => e.text === "закрытие отклонено: изменены защищённые пути (.sheberhana/WORKFLOW.md): .github/ci.yml"));

  // вернул файлы как в главной ветке — закрывается
  g(wt, "rm", "-rq", ".github");
  g(wt, "checkout", "main", "--", ".sheberhana/WORKFLOW.md");
  g(wt, "commit", "-qam", "вернул");
  const res = await done();
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, "done");
});

test("draftWorkflow: команда проверки, .github/, файлы с ключами; черновик разбирается без ошибок", () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, ".github"));
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(root, ".env.example"), "SECRET=\n");
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config/server.pem"), "x");
  fs.writeFileSync(path.join(root, "config/app.json"), "{}");
  const draft = draftWorkflow(root, { check: "npm test" });
  const { workflow, errors } = parseWorkflow(draft);
  assert.deepEqual(errors, []);
  assert.deepEqual(workflow.done, ["проверка `npm test` проходит"]);
  assert.deepEqual(workflow.protected, [".github/", ".env", "config/server.pem"]);
  assert.deepEqual(workflow.hooks, { before_run: "", after_done: "" });

  const empty = parseWorkflow(draftWorkflow(tmp()));
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(empty.workflow.done, []);
  assert.deepEqual(empty.workflow.protected, []);
});

test("inspectRepo: черновик WORKFLOW.md только если файла нет", async () => {
  const none = repoWith(null);
  const r1 = await inspectRepo(none.repo, { findByPath: () => undefined });
  assert.ok(r1.workflow_draft);
  assert.deepEqual(parseWorkflow(r1.workflow_draft).errors, []);
  const has = repoWith("---\n---\n");
  const r2 = await inspectRepo(has.repo, { findByPath: () => undefined });
  assert.equal(r2.workflow_draft, undefined);
  const missing = await inspectRepo(path.join(tmp(), "nope"), { findByPath: () => undefined });
  assert.equal(missing.workflow_draft, undefined);
});

// ---------- сквозной запуск: задание, файл задачи, закрытие ----------

async function scenarioWith(workflow: string) {
  const fake = createFakeAdapter({ delayMs: 20 });
  const seen: { prompt: string; file: string }[] = [];
  const adapter: EngineAdapter = {
    name: "spy",
    async *run(job: EngineJob): AsyncIterable<EngineEvent> {
      seen.push({ prompt: job.prompt, file: job.taskFile ? fs.readFileSync(job.taskFile, "utf8") : "" });
      yield* fake.run(job);
    },
  };
  const s = await makeScenario({ engines: { spy: adapter }, delayMs: 20 });
  fs.mkdirSync(path.join(s.repo, ".sheberhana"));
  fs.writeFileSync(path.join(s.repo, ".sheberhana/WORKFLOW.md"), workflow);
  await s.git("add", "-A");
  await s.git("commit", "-qm", "правила");
  return { s, seen };
}

test("запуск: DoD в «Критериях» файла задачи, «Правила проекта» в задании, отмеченный DoD закрывается", async () => {
  const { s, seen } = await scenarioWith("---\ndone:\n  - DoD пункт\n---\nПравило: пиши тесты.\n");
  try {
    await s.mk("SPR-1-A-ONE", "shared.txt");
    assert.equal((await s.api("POST", "runners", { count: 1, engine: "spy", auto_merge: true })).status, 201);
    await s.waitIdle();
    assert.equal(seen.length, 1);
    assert.match(seen[0]!.prompt, /Правила проекта \(\.sheberhana\/WORKFLOW\.md из главной ветки\):\nПравило: пиши тесты\./);
    assert.match(seen[0]!.file, /## Критерии готовности\n[\s\S]*- \[ \] DoD пункт/);
    const t = await s.task("SPR-1-A-ONE");
    assert.equal(t.status, "done");
    assert.match(t.body, /- \[x\] DoD пункт/);
  } finally {
    await s.close();
  }
});

test("запуск проверяющего: «Правила проекта» в задании, DoD в файл задачи не дописывается", async () => {
  const { s, seen } = await scenarioWith("---\ndone:\n  - DoD пункт\n---\nПравило: пиши тесты.\n");
  try {
    const R = "SPR-1-R-REV";
    await s.mk(R, "r/**");
    assert.equal((await s.api("PATCH", `/api/projects/${s.projectId}`, { review: true })).status, 200);
    assert.equal((await s.api("POST", `tasks/${R}/take`, { agent: "w1" })).status, 200);
    assert.equal((await s.api("POST", `tasks/${R}/done`, { force: true })).status, 200);
    assert.equal((await s.task(R)).status, "review");
    // один исполнитель при включённой проверке не проверяет — нужно двое
    await s.git("branch", `task/${R}`); // проверяющему нужна ветка задачи
    assert.equal((await s.api("POST", "runners", { count: 2, engine: "spy" })).status, 201);
    await s.waitIdle();
    assert.equal(seen.length, 1);
    assert.match(seen[0]!.prompt, /Правила проекта \(\.sheberhana\/WORKFLOW\.md из главной ветки\):\nПравило: пиши тесты\./);
    assert.doesNotMatch(seen[0]!.file, /DoD пункт/);
  } finally {
    await s.close();
  }
});

test("запуск: изменён защищённый путь — закрытие отклонено, задача не влита", async () => {
  const { s } = await scenarioWith("---\nprotected:\n  - shared.txt\n---\n");
  try {
    await s.mk("SPR-1-A-ONE", "shared.txt");
    assert.equal((await s.api("POST", "runners", { count: 1, engine: "spy", auto_merge: true })).status, 201);
    await s.waitIdle();
    const t = await s.task("SPR-1-A-ONE");
    assert.notEqual(t.status, "done");
    assert.ok(!t.merged);
    assert.ok(t.events.some((e) => e.text === "закрытие отклонено: изменены защищённые пути (.sheberhana/WORKFLOW.md): shared.txt"));
  } finally {
    await s.close();
  }
});

// ---------- возврат 2: замечания [security] и [errors] ----------

test("board.done: after_done изменил защищённый путь или оставил грязную копию — отказ, check не запускается", async () => {
  const s = boardSetup();
  let changed: string[] = [];
  let clean = true;
  let checked = 0;
  const rules: DoneRules = {
    workflow: parseWorkflow("---\nprotected:\n  - .github/\nhooks:\n  after_done: make gen\n---\n").workflow,
    changed: async () => changed,
    hook: async () => ((changed = [".github/ci.yml"]), { ok: true, output: "" }),
  };
  const guards = { isClean: async () => clean, check: async () => (checked++, ok()), rules: async () => rules };
  await assert.rejects(s.board.done(s.pid, s.id, { review: false, guards }), /защищённые пути проекта после хука after_done.*\.github\/ci\.yml/);
  assert.equal(checked, 0);
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.startsWith("закрытие отклонено: изменены защищённые пути после хука after_done")));

  rules.hook = async () => ((clean = false), { ok: true, output: "" });
  changed = [];
  await assert.rejects(s.board.done(s.pid, s.id, { review: false, guards }), /after_done.*оставил незакоммиченные изменения/);
  assert.equal(checked, 0);
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "work");
});

test("board.done: ошибки разбора — в журнал закрытия; сбой чтения правил — отказ с причиной", async () => {
  const s = boardSetup();
  const parsed = parseWorkflow("---\nprotected: [a\n---\n");
  const rules: DoneRules = { workflow: parsed.workflow, errors: parsed.errors, changed: async () => [], hook: async () => ({ ok: true, output: "" }) };
  const failing = {
    isClean: async () => true,
    check: async () => ok(),
    rules: async (): Promise<DoneRules | null> => {
      throw new Error("недопустимое имя главной ветки «-x»");
    },
  };
  await assert.rejects(
    s.board.done(s.pid, s.id, { review: false, guards: failing }),
    (e: Error) => e.name === "BoardError" && /не удалось прочитать правила процесса.*-x/.test(e.message),
  );
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.startsWith("закрытие отклонено: не удалось прочитать правила")));
  const res = await s.board.done(s.pid, s.id, { review: false, guards: { isClean: async () => true, check: async () => ok(), rules: async () => rules } });
  assert.equal(res.task.status, "done");
  assert.ok(listEvents(s.db, s.pid, s.id).some((e) => e.text.includes("с ошибками разбора") && e.text.includes("«]»")));
});

test("main_branch с «-» не становится опцией git: changedFiles и loadWorkflow бросают", async () => {
  const { wt } = repoWith("---\nprotected:\n  - .github/\n---\n");
  await assert.rejects(changedFiles(wt, "--output=/tmp/x"), /недопустимое имя главной ветки/);
  await assert.rejects(loadWorkflow(wt, "-p"), /недопустимое имя главной ветки/);
  await assert.rejects(doneRules(wt, "main..HEAD"), /недопустимое имя главной ветки/);
  assert.deepEqual((await loadWorkflow(wt, " main "))?.workflow.protected, [".github/"]);
  assert.deepEqual(await changedFiles(wt, ""), []);
});

test("inline-список: запятая в кавычках не режет пункт; защищённые пути без учёта регистра", () => {
  const { workflow, errors } = parseWorkflow(`---\nprotected: ["a,b", 'it''s, x', c]\n---\n`);
  assert.deepEqual(errors, []);
  assert.deepEqual(workflow.protected, ["a,b", "it's, x", "c"]);
  assert.deepEqual(protectedHits([".GitHub/workflows/ci.yml", "App/Token.TS", "src/a.ts"], [".github/", "app/token.ts"]), [
    ".GitHub/workflows/ci.yml",
    "App/Token.TS",
  ]);
});

test("draftWorkflow: имена с « #», кавычкой и «[» в начале разбираются как есть", () => {
  const root = tmp();
  for (const f of ["my #token.key", '"quoted".pem', "[x].pem", "'s.key"]) fs.writeFileSync(path.join(root, f), "x");
  const { workflow, errors } = parseWorkflow(draftWorkflow(root, { check: "make test # all" }));
  assert.deepEqual(errors, []);
  assert.deepEqual(workflow.done, ["проверка `make test # all` проходит"]);
  assert.deepEqual(workflow.protected.slice().sort(), ['"quoted".pem', "'s.key", "[x].pem", "my #token.key"].sort());
});
