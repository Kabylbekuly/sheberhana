// Пробный проект первого запуска: POST /api/projects/demo (projects/demo.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { DemoProjectResultSchema } from "@sheberhana/shared";
import { registerDemoProject } from "../src/api/demo-project.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { EventBus } from "../src/core/bus.ts";
import { openDb } from "../src/db/index.ts";
import { listPages } from "../src/db/kb.ts";
import { getProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import type { EngineAdapter } from "../src/engines/types.ts";
import { DEMO_FILES, DEMO_TASK_ID, demoTask } from "../src/projects/demo.ts";
import { checkRunnable } from "../src/runner/worker-context.ts";
import { reportOk } from "../src/core/review.ts";

type Probe = { installed: boolean; message?: string };

function setup(t: { after(fn: () => void | Promise<void>): void }, o: { probe?: Probe; startError?: Error } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-demo-api-")));
  const base = path.join(root, "sheberhana-demo");
  const db = openDb(":memory:");
  const board = createBoard({ db, bus: new EventBus() });
  const started: { pid: number; id: string }[] = [];
  const autoStart = {
    startTask(pid: number, id: string) {
      if (o.startError) throw o.startError;
      started.push({ pid, id });
      return { runner: "task-1" };
    },
  };
  const claude = { probe: async () => o.probe ?? { installed: true, version: "2.0.0" } } as unknown as EngineAdapter;
  const app = Fastify();
  registerErrorHandler(app);
  registerDemoProject(app, { db, board, autoStart, engines: { claude }, base });
  t.after(async () => {
    await app.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const post = (lang?: string) => app.inject({ method: "POST", url: "/api/projects/demo", payload: lang ? { lang } : {} });
  return { root, base, db, started, post };
}

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

test("демо: репозиторий с коммитом в main, проект с проверкой node --test и самослиянием, пробная задача, агент запущен", async (t) => {
  const s = setup(t);
  const res = await s.post();
  assert.equal(res.statusCode, 201, res.body);
  const r = DemoProjectResultSchema.parse(res.json());
  assert.equal(r.created, true);
  assert.equal(r.runner, "task-1");
  assert.equal(r.warning, undefined);
  assert.equal(r.project.path, s.base);
  assert.equal(r.project.name, "Демо: hello-sheberhana");
  assert.equal(r.project.check, "node --test");
  // исполнителю разрешено запустить проверку самому: иначе он не может отметить критерий «node --test проходит»
  assert.ok(checkRunnable(r.project.check, r.project.commands), JSON.stringify(r.project.commands));
  assert.equal(r.project.auto_merge, true);
  assert.equal(r.project.review, false);
  assert.equal(r.project.max_runners, 1);
  // репозиторий: файлы, одна запись в main, рабочая копия чистая, своя подпись коммитов
  for (const f of Object.keys(DEMO_FILES)) assert.ok(fs.existsSync(path.join(s.base, f)), f);
  assert.equal(git(s.base, "branch", "--show-current"), "main");
  assert.equal(git(s.base, "rev-list", "--count", "HEAD"), "1");
  assert.equal(git(s.base, "status", "--porcelain"), "");
  assert.equal(git(s.base, "config", "user.email"), "demo@sheberhana.invalid");
  // коммиты агентов не просят подписи gpg, даже если она включена у человека глобально
  assert.equal(git(s.base, "config", "--local", "commit.gpgsign"), "false");
  // задача — в очереди, со scope и критериями; исполнитель запущен именно на неё
  const task = getTask(s.db, r.project.id, DEMO_TASK_ID)!;
  assert.equal(task.status, "new");
  assert.deepEqual(task.scope, ["src/text.js", "test/text.test.js"]);
  assert.equal(task.complexity, "easy");
  assert.deepEqual(s.started, [{ pid: r.project.id, id: DEMO_TASK_ID }]);
  // как у проекта из мастера — стартовые страницы базы знаний
  assert.ok(listPages(s.db, r.project.id, { deleted: false }).length > 0);
});

test("демо: исходная проверка проекта проходит в созданном репозитории", async (t) => {
  const s = setup(t);
  await s.post();
  execFileSync(process.execPath, ["--test"], { cwd: s.base, stdio: "pipe", env: { ...process.env, NODE_TEST_CONTEXT: "" } });
});

test("демо: повторное нажатие — тот же проект без новой задачи и без нового исполнителя (200)", async (t) => {
  const s = setup(t);
  const first = DemoProjectResultSchema.parse((await s.post()).json());
  const res = await s.post();
  assert.equal(res.statusCode, 200);
  const again = DemoProjectResultSchema.parse(res.json());
  assert.equal(again.created, false);
  assert.equal(again.project.id, first.project.id);
  assert.equal(again.task_id, DEMO_TASK_ID);
  assert.equal(s.started.length, 1);
  assert.equal(git(s.base, "rev-list", "--count", "HEAD"), "1");
});

test("демо: папка занята чужим — берётся следующая (sheberhana-demo-2), чужая не трогается", async (t) => {
  const s = setup(t);
  fs.mkdirSync(s.base);
  fs.writeFileSync(path.join(s.base, "mine.txt"), "моё");
  const r = DemoProjectResultSchema.parse((await s.post()).json());
  assert.equal(r.project.path, `${s.base}-2`);
  assert.deepEqual(fs.readdirSync(s.base), ["mine.txt"]);
});

test("демо: claude не установлен — проект и задача есть, агент не запущен, в ответе понятная причина", async (t) => {
  const s = setup(t, { probe: { installed: false, message: "команда claude не установлена" } });
  const r = DemoProjectResultSchema.parse((await s.post()).json());
  assert.equal(r.created, true);
  assert.equal(r.runner, undefined);
  assert.match(r.warning!, /команда claude не установлена.*Claude Code/);
  assert.deepEqual(s.started, []);
  assert.equal(getTask(s.db, r.project.id, DEMO_TASK_ID)!.status, "new");
});

test("демо: запуск отказал (машина занята) — причина в warning, задача ждёт в очереди", async (t) => {
  const s = setup(t, { startError: new BoardError("conflict", "SPR-1-DEMO-TITLE_CASE: исполнитель не запущен — мало памяти") });
  const res = await s.post();
  assert.equal(res.statusCode, 201);
  const r = DemoProjectResultSchema.parse(res.json());
  assert.match(r.warning!, /мало памяти/);
  assert.ok(getProject(s.db, r.project.id));
});

test("демо: git не смог — папка убрана, проекта нет, ответ 409 с причиной", async (t) => {
  const s = setup(t);
  const realPath = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const res = await s.post();
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.body, /не удалось создать демо-репозиторий/);
  } finally {
    process.env.PATH = realPath;
  }
  assert.ok(!fs.existsSync(s.base));
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM projects").get()!.n, 0);
});

test("демо по-английски: тексты на английском, разделы готовности и итога узнаёт проверка закрытия", async (t) => {
  const s = setup(t);
  const r = DemoProjectResultSchema.parse((await s.post("en")).json());
  assert.equal(r.project.name, "Demo: hello-sheberhana");
  const task = getTask(s.db, r.project.id, DEMO_TASK_ID)!;
  assert.match(task.title, /^Add titleCase/);
  // заполненный итог и отмеченные критерии — задачу можно закрыть; неотмеченные — нельзя
  for (const lang of ["ru", "en"] as const) {
    const body = demoTask(lang).body!;
    // тело из файла задачи читается со строки ровно «## Цель» (core/taskfile.ts)
    assert.ok(body.startsWith("## Цель\n"), lang);
    assert.equal(reportOk(body), false, lang);
    const done = body.replace(/- \[ \]/g, "- [x]").replace(/<!--[^]*?-->/, "Добавлена titleCase и тест.");
    assert.equal(reportOk(done), true, lang);
  }
});
