import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import {
  CreateProjectSchema,
  CreateTaskSchema,
  ProjectTreeSchema,
  TREE_LINE_COUNT_MAX_BYTES,
  TreeFileDetailSchema,
} from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { buildApp } from "../src/api/app.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerTree } from "../src/api/tree.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { scopeConflict } from "../src/core/rules.ts";
import type { GitRunner } from "../src/core/tree.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { listTasks, updateTask } from "../src/db/tasks.ts";
import { git } from "../src/git/exec.ts";
import { phoneAllowed } from "../src/token.ts";

function runGitSync(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  }).trim();
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-tree-"));
  runGitSync(dir, ["init", "-b", "main"]);
  return dir;
}

function writeRel(repo: string, rel: string, content: string | Buffer): void {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function commitAll(repo: string, msg: string, date?: string): string {
  runGitSync(repo, ["add", "-A"]);
  const env = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : undefined;
  runGitSync(repo, ["commit", "-m", msg], env);
  return runGitSync(repo, ["rev-parse", "HEAD"]);
}

function mergeTask(
  repo: string,
  taskId: string,
  title: string,
  changes: Record<string, string | Buffer>,
  date: string,
): string {
  const branch = `task/${taskId}`;
  runGitSync(repo, ["checkout", "-b", branch]);
  for (const [rel, content] of Object.entries(changes)) writeRel(repo, rel, content);
  commitAll(repo, `work ${taskId}`, date);
  runGitSync(repo, ["checkout", "main"]);
  runGitSync(repo, ["merge", "--no-ff", "-m", `Merge ${branch}: ${title}`, branch], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  return runGitSync(repo, ["rev-parse", "HEAD"]);
}

function setupApp(
  repo: string,
  opts: {
    conflict_zones?: string[];
    append_only?: string[];
    runGit?: GitRunner;
    maxFiles?: number;
  } = {},
) {
  const db = openDb(":memory:");
  const project = insertProject(
    db,
    CreateProjectSchema.parse({
      name: "demo",
      path: repo,
      main_branch: "main",
      conflict_zones: opts.conflict_zones ?? [],
      ...(opts.append_only ? { append_only: opts.append_only } : {}),
    }),
    "2026-11-30 10:00",
  );
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => "2026-11-30 10:00" });
  const app = Fastify();
  registerErrorHandler(app);
  registerTree(app, {
    db,
    ...(opts.runGit ? { runGit: opts.runGit } : {}),
    ...(opts.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {}),
  });
  const base = `/api/projects/${project.id}`;
  const get = (url: string) => app.inject({ method: "GET", url });
  return { db, project, board, app, base, get };
}

test("временный git-репозиторий: файлы, строки (текст, пустой, двоичный, >1МБ, кириллица) и история по Merge task/<ID>", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRel(repo, "src/app.ts", "line 1\nline 2\nline 3\n");
  writeRel(repo, "src/empty.txt", "");
  writeRel(repo, "assets/logo.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  writeRel(repo, "big/huge.txt", "a".repeat(TREE_LINE_COUNT_MAX_BYTES + 128) + "\n");
  writeRel(repo, "документы/план.md", "# План\nПункт 1\n");
  commitAll(repo, "initial commit", "2026-11-27T09:00:00+00:00");

  // Обычный коммит на main без «Merge task/<ID>» не должен попадать в history
  writeRel(repo, "src/app.ts", "line 1\nline 2\nline 3\nline 4\n");
  commitAll(repo, "chore: manual tweak", "2026-11-27T12:00:00+00:00");

  mergeTask(
    repo,
    "SPR-1-SERVER-INIT",
    "Начальная настройка",
    {
      "src/app.ts": "line 1\nline 2\nline 3\nline 4\nline 5\n",
      "src/util.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4",
    },
    "2026-11-28T10:00:00+00:00",
  );

  const headSha = mergeTask(
    repo,
    "SPR-2-SERVER-FIX",
    "Правка app",
    {
      "src/app.ts": "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n",
    },
    "2026-11-29T15:30:00+00:00",
  );

  const s = setupApp(repo);
  t.after(() => s.app.close());

  // Первую задачу заведём в базе (чтобы проверить title и status из БД), вторую оставим только в git
  s.board.create(
    s.project.id,
    CreateTaskSchema.parse({ id: "SPR-1-SERVER-INIT", title: "Из базы: Начальная настройка", scope: ["src/app.ts"] }),
  );
  updateTask(s.db, s.project.id, "SPR-1-SERVER-INIT", { status: "done", merged: "abc1234" });

  const res = await s.get(`${s.base}/tree`);
  assert.equal(res.statusCode, 200);
  const tree = ProjectTreeSchema.parse(res.json());
  assert.equal(tree.branch, "main");
  assert.equal(tree.sha, headSha);
  assert.equal(tree.truncated, false);
  assert.equal(tree.total, 6);

  const byPath = new Map(tree.files.map((f) => [f.path, f]));
  assert.equal(byPath.get("src/app.ts")?.lines, 6);
  assert.deepEqual(byPath.get("src/app.ts")?.history, { count: 2, last: "2026-11-29T15:30:00Z" });

  assert.equal(byPath.get("src/util.ts")?.lines, 4);
  assert.deepEqual(byPath.get("src/util.ts")?.history, { count: 1, last: "2026-11-28T10:00:00Z" });

  assert.equal(byPath.get("src/empty.txt")?.size, 0);
  assert.equal(byPath.get("src/empty.txt")?.lines, 0);
  assert.deepEqual(byPath.get("src/empty.txt")?.history, { count: 0, last: null });

  assert.equal(byPath.get("assets/logo.bin")?.lines, null);
  assert.equal(byPath.get("big/huge.txt")?.lines, null);
  assert.equal(byPath.get("документы/план.md")?.lines, 2);

  // Карточка файла: история (свежие сверху) + статус из базы или null
  const fileRes = await s.get(`${s.base}/tree/file?path=${encodeURIComponent("src/app.ts")}`);
  assert.equal(fileRes.statusCode, 200);
  const detail = TreeFileDetailSchema.parse(fileRes.json());
  assert.equal(detail.path, "src/app.ts");
  assert.equal(detail.exists, true);
  assert.equal(detail.lines, 6);
  assert.deepEqual(detail.history, [
    {
      id: "SPR-2-SERVER-FIX",
      title: "Правка app",
      merged_at: "2026-11-29T15:30:00Z",
      status: null,
    },
    {
      id: "SPR-1-SERVER-INIT",
      title: "Из базы: Начальная настройка",
      merged_at: "2026-11-28T10:00:00Z",
      status: "done",
    },
  ]);
});

test("слой now по scope задач в работе, review, невлитых done и новых совпадает с правилом scopeConflict", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRel(repo, "app/server/src/a.ts", "export const a = 1;\n");
  writeRel(repo, "app/server/src/b.ts", "export const b = 2;\n");
  writeRel(repo, "app/server/test/tree-one.test.ts", "test();\n");
  writeRel(repo, "app/shared/src/index.ts", "export {};\n");
  writeRel(repo, "docs/readme.md", "# Readme\n");
  commitAll(repo, "init");

  const s = setupApp(repo);
  t.after(() => s.app.close());

  const addTask = (id: string, title: string, scope: string[], patch: Partial<Task> = {}) => {
    s.board.create(s.project.id, CreateTaskSchema.parse({ id, title, scope }));
    if (Object.keys(patch).length > 0) updateTask(s.db, s.project.id, id, patch);
  };

  addTask("SPR-10-SERVER-WORK", "В работе", ["app/server/src/"], { status: "work", owner: "auto-1" });
  addTask("SPR-10-SERVER-REVIEW", "На проверке", ["app/server/test/tree*"], { status: "review", owner: "auto-2" });
  addTask("SPR-10-SERVER-UNMERGED", "Готова не влита", ["app/shared/src/index.ts"], { status: "done" });
  addTask("SPR-10-SERVER-MERGED", "Готова и влита", ["docs/readme.md"], { status: "done", merged: "deadbee" });
  addTask("SPR-10-SERVER-HOLD", "На паузе", ["docs/readme.md"], { status: "hold", hold_reason: "ждём" });
  addTask("SPR-10-SERVER-DRAFT", "Черновик", ["docs/readme.md"], { status: "draft" });
  addTask("SPR-10-SERVER-FREE", "Свободный scope", ["-"], { status: "work", owner: "auto-3" });
  addTask("SPR-10-SERVER-NEW", "Новая задача", ["app/server/src/a.ts", "docs/**"], { status: "new" });

  const tree = ProjectTreeSchema.parse((await s.get(`${s.base}/tree`)).json());
  const allTasks = listTasks(s.db, s.project.id);

  // Проверяем по каждому файлу точное совпадение с правилом scopeConflict из core/rules.ts
  for (const f of tree.files) {
    const probe: Task = {
      id: "SPR-99-SERVER-PROBE",
      project_id: s.project.id,
      title: "probe",
      sprint: 99,
      area: "SERVER",
      priority: "P2",
      status: "new",
      branch: "task/SPR-99-SERVER-PROBE",
      scope: [f.path],
      depends_on: [],
      check: "",
      cost: 0,
      tokens: 0,
      returns: 0,
      created: "2026-11-30 10:00",
      updated: "2026-11-30 10:00",
    };
    const conflictId = scopeConflict(probe, allTasks, []);
    assert.equal(f.now.active.length > 0, conflictId !== null, `несовпадение с scopeConflict для ${f.path}`);
  }

  const byPath = new Map(tree.files.map((f) => [f.path, f]));
  assert.deepEqual(byPath.get("app/server/src/a.ts")?.now, {
    active: [{ id: "SPR-10-SERVER-WORK", status: "work", owner: "auto-1" }],
    new: [{ id: "SPR-10-SERVER-NEW", status: "new" }],
  });
  assert.deepEqual(byPath.get("app/server/src/b.ts")?.now, {
    active: [{ id: "SPR-10-SERVER-WORK", status: "work", owner: "auto-1" }],
    new: [],
  });
  assert.deepEqual(byPath.get("app/server/test/tree-one.test.ts")?.now, {
    active: [{ id: "SPR-10-SERVER-REVIEW", status: "review", owner: "auto-2" }],
    new: [],
  });
  assert.deepEqual(byPath.get("app/shared/src/index.ts")?.now, {
    active: [{ id: "SPR-10-SERVER-UNMERGED", status: "done" }],
    new: [],
  });
  // merged, hold, draft не попадают в active; только новая задача docs/** попадает в new
  assert.deepEqual(byPath.get("docs/readme.md")?.now, {
    active: [],
    new: [{ id: "SPR-10-SERVER-NEW", status: "new" }],
  });

  // Карточка файла возвращает полные данные (включая title)
  const fileDetail = TreeFileDetailSchema.parse(
    (await s.get(`${s.base}/tree/file?path=${encodeURIComponent("app/server/src/a.ts")}`)).json(),
  );
  assert.deepEqual(fileDetail.now, {
    active: [{ id: "SPR-10-SERVER-WORK", title: "В работе", status: "work", owner: "auto-1" }],
    new: [{ id: "SPR-10-SERVER-NEW", title: "Новая задача", status: "new" }],
  });
});

test("зоны conflict_zones и append_only, кэш без повторного вызова git, сброс кэша и предел truncated", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRel(repo, "package-lock.json", "{}\n");
  writeRel(repo, "app/shared/src/index.ts", "export const x = 1;\n");
  writeRel(repo, "db/001.sql", "CREATE TABLE t (id INT);\n");
  writeRel(repo, "src/plain.ts", "export const y = 2;\n");
  writeRel(repo, "src/extra.ts", "export const z = 3;\n");
  commitAll(repo, "init");

  let gitCalls = 0;
  const spyGit: GitRunner = (cwd, args, opts) => {
    gitCalls++;
    return git(cwd, args, opts);
  };

  const s = setupApp(repo, {
    conflict_zones: ["package-lock.json", "app/shared/src/index.ts", "db/"],
    append_only: ["app/shared/src/index.ts"],
    runGit: spyGit,
  });
  t.after(() => s.app.close());

  // 1-й вызов: запускает git и заполняет кэш
  const first = ProjectTreeSchema.parse((await s.get(`${s.base}/tree`)).json());
  assert.ok(gitCalls > 0, "первый вызов должен обращаться к git");
  const afterFirst = gitCalls;

  const zonesByPath = new Map(first.files.map((f) => [f.path, f.zones]));
  assert.deepEqual(zonesByPath.get("package-lock.json"), ["conflict_zone"]);
  assert.deepEqual(zonesByPath.get("app/shared/src/index.ts"), ["conflict_zone", "append_only"]);
  assert.deepEqual(zonesByPath.get("db/001.sql"), ["conflict_zone"]);
  assert.deepEqual(zonesByPath.get("src/plain.ts"), []);

  // 2-й вызов без изменений: кэш срабатывает, git не вызывается
  const second = ProjectTreeSchema.parse((await s.get(`${s.base}/tree`)).json());
  assert.equal(gitCalls, afterFirst, "второй вызов без изменений не должен запускать git");
  assert.deepEqual(second, first);

  // Запрос карточки файла на том же SHA тоже использует снимок git из кэша
  const detail = TreeFileDetailSchema.parse(
    (await s.get(`${s.base}/tree/file?path=${encodeURIComponent("app/shared/src/index.ts")}`)).json(),
  );
  assert.equal(gitCalls, afterFirst, "tree/file на том же SHA не должен запускать git повторно");
  assert.deepEqual(detail.zones, ["conflict_zone", "append_only"]);

  // Изменение задачи в ту же минуту: слой now обновляется, но git не перечитывается (SHA прежний)
  s.board.create(
    s.project.id,
    CreateTaskSchema.parse({ id: "SPR-40-SERVER-LIVE", title: "Живая", scope: ["src/plain.ts"] }),
  );
  updateTask(s.db, s.project.id, "SPR-40-SERVER-LIVE", { status: "work", owner: "auto-1" });
  const afterTask = ProjectTreeSchema.parse((await s.get(`${s.base}/tree`)).json());
  assert.equal(gitCalls, afterFirst, "правка задачи без смены SHA не должна запускать git");
  assert.deepEqual(
    afterTask.files.find((f) => f.path === "src/plain.ts")?.now.active,
    [{ id: "SPR-40-SERVER-LIVE", status: "work", owner: "auto-1" }],
  );

  // Упакованные ссылки (packed-refs): повторный запрос всё равно не зовёт git
  runGitSync(repo, ["pack-refs", "--all"]);
  const afterPack = ProjectTreeSchema.parse((await s.get(`${s.base}/tree`)).json());
  assert.equal(gitCalls, afterFirst, "с packed-refs повторный запрос не должен запускать git");
  assert.equal(afterPack.sha, first.sha);

  // Новый коммит на main: SHA изменился → git вызывается, новый файл виден
  writeRel(repo, "src/added.ts", "export const added = true;\n");
  const newSha = commitAll(repo, "add file");
  const afterCommit = ProjectTreeSchema.parse((await s.get(`${s.base}/tree`)).json());
  assert.ok(gitCalls > afterFirst, "после нового коммита кэш должен обновиться через git");
  assert.equal(afterCommit.sha, newSha);
  assert.ok(afterCommit.files.some((f) => f.path === "src/added.ts"));

  // Предел truncated
  const limited = setupApp(repo, { maxFiles: 3 });
  t.after(() => limited.app.close());
  const trunc = ProjectTreeSchema.parse((await limited.get(`${limited.base}/tree`)).json());
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.total, 6);
  assert.equal(trunc.files.length, 3);
  // Даже обрезанный в списке файл доступен через /tree/file
  const tailDetail = TreeFileDetailSchema.parse(
    (await limited.get(`${limited.base}/tree/file?path=${encodeURIComponent("src/plain.ts")}`)).json(),
  );
  assert.equal(tailDetail.exists, true);
});

test("отказ 400 на .. и пути вне репозитория, 404 на неизвестный проект, пустой репозиторий и автоподключение маршрутов", async (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  const s = setupApp(repo);
  t.after(() => s.app.close());

  // Пустой репозиторий (ветка main ещё без коммитов) отдаёт пустое дерево, а не 500
  const emptyRes = await s.get(`${s.base}/tree`);
  assert.equal(emptyRes.statusCode, 200);
  assert.deepEqual(ProjectTreeSchema.parse(emptyRes.json()), {
    branch: "main",
    sha: "",
    truncated: false,
    total: 0,
    files: [],
  });

  // Все опасные пути должны возвращать 400
  const badPaths = [
    "",
    "..",
    "../secret.txt",
    "src/../../etc/passwd",
    "src/../a.ts",
    "/etc/passwd",
    ".git/config",
    "src\\..\\a.ts",
    "./a.ts",
    "src//a.ts",
  ];
  assert.equal((await s.get(`${s.base}/tree/file`)).statusCode, 400);
  for (const p of badPaths) {
    const res = await s.get(`${s.base}/tree/file?path=${encodeURIComponent(p)}`);
    assert.equal(res.statusCode, 400, `ожидался 400 для пути ${JSON.stringify(p)}`);
  }

  // Неизвестный проект — 404
  assert.equal((await s.get("/api/projects/999/tree")).statusCode, 404);
  assert.equal((await s.get("/api/projects/999/tree/file?path=a.ts")).statusCode, 404);

  // Автоподключение маршрутов в buildApp и намеренно открытый доступ с телефона
  const fullApp = buildApp({ db: openDb(":memory:"), token: "t".repeat(64), version: "1" });
  t.after(() => fullApp.close());
  await fullApp.ready();
  assert.equal(fullApp.hasRoute({ method: "GET", url: "/api/projects/:pid/tree" }), true);
  assert.equal(fullApp.hasRoute({ method: "GET", url: "/api/projects/:pid/tree/file" }), true);
  assert.equal(phoneAllowed("GET", "/api/projects/1/tree"), true);
  assert.equal(phoneAllowed("GET", "/api/projects/1/tree/file"), true);
});
