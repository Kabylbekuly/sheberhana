import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, KitBoardSchema, KitImportResultSchema } from "@sheberhana/shared";
import type { Task, TaskEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTaskDetail, insertTask, listTasks } from "../src/db/tasks.ts";
import { DEFAULT_BODY, renderTaskFile } from "../src/core/taskfile.ts";
import { checkFromProjectMd, importKitTasks, readKitBoard } from "../src/projects/kit.ts";

const NOW = "2026-11-25 15:00";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "sheberhana-kit-"));
}

function put(root: string, rel: string, text: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
}

function task(id: string, over: Partial<Task> = {}): Task {
  const m = /^SPR-(\d+)-([A-Z]+)-/.exec(id)!;
  return {
    id,
    project_id: 0,
    title: `Задача ${id}`,
    sprint: Number(m[1]),
    area: m[2]!,
    priority: "P1",
    status: "new",
    branch: `task/${id}`,
    scope: ["a/b.ts"],
    depends_on: [],
    check: "npm test",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: "2026-11-20 10:00",
    updated: "2026-11-21 11:00",
    ...over,
  };
}

function ev(time: string, who: string, text: string): TaskEvent {
  return { id: 1, task_id: "SPR-1-CORE-X", time, who, text };
}

function putTask(root: string, folder: string, t: Task, events: TaskEvent[] = [], body = DEFAULT_BODY): void {
  put(root, `sheberhana/${folder}/${t.id}.md`, renderTaskFile(t, body, events));
}

function setupDb(): { db: DatabaseSync; pid: number } {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), NOW);
  return { db, pid: p.id };
}

function hashTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(relative(dir, p), createHash("sha256").update(readFileSync(p)).digest("hex"));
    }
  };
  walk(dir);
  return out;
}

const TABLE = (cells: string[]): string =>
  [
    "# Проект",
    "",
    "## Области и проверки",
    "",
    "| AREA | Что это | Где | `check` |",
    "|---|---|---|---|",
    ...cells.map((c, i) => `| \`A${i}\` | что-то | \`x/\` | ${c} |`),
    "| `OPS` | ключи | — | делает только владелец: сразу `sheber hold` |",
    "",
    "## Правила проекта",
    "",
  ].join("\n");

test("readKitBoard: нет sheberhana/ или нет папок доски → null", () => {
  const root = tmp();
  assert.equal(readKitBoard(root), null);
  mkdirSync(join(root, "sheberhana", "review"), { recursive: true });
  put(root, "sheberhana/PROJECT.md", "# x\n");
  assert.equal(readKitBoard(root), null);
});

test("readKitBoard: счётчики, команды, setup в кавычках, check из таблицы", () => {
  const root = join(tmp(), "it's repo");
  mkdirSync(root);
  putTask(root, "new", task("SPR-1-CORE-A"));
  putTask(root, "new", task("SPR-1-CORE-B"));
  putTask(root, "work", task("SPR-1-CORE-C"));
  putTask(root, "done", task("SPR-1-CORE-D"));
  put(root, "sheberhana/done/notes.txt", "не задача");
  put(root, "sheberhana/commands.txt", "# комментарий\n\nnpm test\n  npm run lint  \n# ещё\n");
  put(root, "sheberhana/setup.sh", "#!/bin/bash\nnpm ci\n");
  put(root, "sheberhana/PROJECT.md", TABLE(["`npm test`", "`npm test`", "нет", "—"]));

  const kb = readKitBoard(root)!;
  KitBoardSchema.parse(kb);
  assert.deepEqual(kb.counts, { new: 2, work: 1, review: 0, hold: 0, done: 1, old: 0 });
  assert.deepEqual(kb.commands, ["npm test", "npm run lint"]);
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  assert.equal(kb.setup, `bash ${q(join(root, "sheberhana", "setup.sh"))} ${q(root)}`);
  assert.match(kb.setup!, /it'\\''s repo/);
  assert.equal(kb.check, "npm test");
  assert.deepEqual(kb.notes, []);
});

test("readKitBoard: без setup.sh и commands.txt", () => {
  const root = tmp();
  mkdirSync(join(root, "sheberhana", "hold"), { recursive: true });
  const kb = readKitBoard(root)!;
  assert.equal(kb.setup, null);
  assert.deepEqual(kb.commands, []);
  assert.equal(kb.check, null);
  assert.deepEqual(kb.counts, { new: 0, work: 0, review: 0, hold: 0, done: 0, old: 0 });
});

test("check из PROJECT.md: разные → null и заметка", () => {
  const notes: string[] = [];
  assert.equal(checkFromProjectMd(TABLE(["`npm test`", "`cd web && npm test`"]), notes), null);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!, /^в PROJECT.md разные check по областям: /);
  assert.match(notes[0]!, /cd web && npm test/);
});

test("check из PROJECT.md: заглушки не берутся", () => {
  const notes: string[] = [];
  const text = TABLE(["`cd backend && <команда тестов>`", "`cd web && <команда тестов>`"]);
  assert.equal(checkFromProjectMd(text, notes), null);
  assert.deepEqual(notes, ["check в PROJECT.md не найден"]);
});

test("check из PROJECT.md: «см. ниже» + один блок ``` → команда из блока", () => {
  const cmd = "test ! -f app/package.json || (cd app && npm test)";
  const text = TABLE(["см. ниже «Проверка»", "нет"]) + ["## Проверка", "", "```", cmd, "```", ""].join("\n");
  const notes: string[] = [];
  assert.equal(checkFromProjectMd(text, notes), cmd);
  assert.deepEqual(notes, []);
  // два блока — неоднозначно
  const two = text + "\n```\nls\n```\n";
  const n2: string[] = [];
  assert.equal(checkFromProjectMd(two, n2), null);
  assert.deepEqual(n2, ["check в PROJECT.md не найден"]);
  // команда в таблице важнее блока
  assert.equal(checkFromProjectMd(TABLE(["см. ниже", "`tests/run.sh`"]) + "```\nx\n```\n", []), "tests/run.sh");
});

function buildKit(root: string): void {
  putTask(root, "new", task("SPR-1-CORE-NEW", { priority: "P0" }), [ev("2026-11-20 10:00", "lead", "создана")]);
  putTask(root, "new", task("SPR-1-CORE-DRAFT", { status: "draft" }));
  putTask(root, "hold", task("SPR-2-WEB-HELD", { status: "hold", hold_reason: "нужен ключ", owner: "dev-1" }));
  putTask(
    root,
    "done",
    task("SPR-2-SERVER-DONE", { status: "done", merged: "abc123", owner: "dev-2", reviewer: "rev-1", cost: 1.25, tokens: 500 }),
    [ev("2026-11-20 10:00", "lead", "создана"), ev("2026-11-21 11:00", "dev-2", "готово")],
    "## Цель\nСделать.\n\n## Итог\nСделано.",
  );
  putTask(root, "old", task("SPR-0-CORE-OLD", { status: "old" }));
  putTask(root, "work", task("SPR-3-CORE-WORKING", { status: "work", owner: "dev-3" }), [
    ev("2026-11-22 09:00", "dev-3", "взял в работу"),
  ]);
  putTask(root, "review", task("SPR-3-CORE-REVIEWING", { status: "review", owner: "dev-4", reviewer: "rev-2" }));
  // без шапки, id из имени файла
  put(root, "sheberhana/new/SPR-4-DOCS-BARE.md", "# SPR-4-DOCS-BARE\n\n## Цель\nТекст.\n");
  // битая шапка: неверный priority
  putTask(root, "new", task("SPR-1-CORE-BROKEN", { priority: "P9" as Task["priority"] }));
  // имя не по формату ID
  put(root, "sheberhana/new/README.md", "# просто заметка\n");
  // дубль id в другой папке
  putTask(root, "done", task("SPR-1-CORE-NEW", { status: "done" }));
  put(root, "sheberhana/commands.txt", "npm test\n");
  put(root, "sheberhana/PROJECT.md", TABLE(["`npm test`"]));
}

test("importKitTasks: статусы, поля, тело и журнал; файлы kit не меняются", () => {
  const root = tmp();
  buildKit(root);
  const before = hashTree(join(root, "sheberhana"));
  const { db, pid } = setupDb();
  const res = importKitTasks(db, pid, root, { now: NOW });
  KitImportResultSchema.parse(res);

  assert.deepEqual(hashTree(join(root, "sheberhana")), before);

  assert.deepEqual(
    res.imported.map((x) => `${x.from}/${x.id}:${x.status}`),
    [
      "work/SPR-3-CORE-WORKING:new",
      "review/SPR-3-CORE-REVIEWING:new",
      "new/SPR-1-CORE-DRAFT:draft",
      "new/SPR-1-CORE-NEW:new",
      "new/SPR-4-DOCS-BARE:new",
      "hold/SPR-2-WEB-HELD:hold",
      "done/SPR-2-SERVER-DONE:done",
      "old/SPR-0-CORE-OLD:old",
    ],
  );
  const skipped = new Map(res.skipped.map((s) => [s.file, s.reason]));
  assert.equal(skipped.size, 3);
  assert.match(skipped.get("sheberhana/new/SPR-1-CORE-BROKEN.md")!, /priority/);
  assert.equal(skipped.get("sheberhana/new/README.md"), "не похоже на задачу kit");
  assert.equal(skipped.get("sheberhana/done/SPR-1-CORE-NEW.md"), "уже есть в проекте");

  const n = getTaskDetail(db, pid, "SPR-1-CORE-NEW")!;
  assert.equal(n.priority, "P0");
  assert.equal(n.check, "npm test");
  assert.deepEqual(n.scope, ["a/b.ts"]);
  assert.equal(n.created, "2026-11-20 10:00");
  assert.equal(n.body, DEFAULT_BODY);
  assert.deepEqual(
    n.events.map((e) => `${e.time} ${e.who} ${e.text}`),
    ["2026-11-20 10:00 lead создана", `${NOW} kit-import импорт из kit: sheberhana/new/SPR-1-CORE-NEW.md`],
  );

  const h = getTaskDetail(db, pid, "SPR-2-WEB-HELD")!;
  assert.equal(h.status, "hold");
  assert.equal(h.hold_reason, "нужен ключ");
  assert.equal(h.owner, "dev-1");

  const d = getTaskDetail(db, pid, "SPR-2-SERVER-DONE")!;
  assert.equal(d.merged, "abc123");
  assert.equal(d.reviewer, "rev-1");
  assert.equal(d.cost, 1.25);
  assert.equal(d.tokens, 500);
  assert.equal(d.body, "## Цель\nСделать.\n\n## Итог\nСделано.");
  assert.deepEqual(
    d.events.map((e) => e.text),
    ["создана", "готово", "импорт из kit: sheberhana/done/SPR-2-SERVER-DONE.md"],
  );

  assert.equal(getTaskDetail(db, pid, "SPR-0-CORE-OLD")!.status, "old");
  assert.equal(getTaskDetail(db, pid, "SPR-1-CORE-DRAFT")!.status, "draft");

  const bare = getTaskDetail(db, pid, "SPR-4-DOCS-BARE")!;
  assert.equal(bare.sprint, 4);
  assert.equal(bare.area, "DOCS");
  assert.equal(bare.priority, "P2");
  assert.equal(bare.branch, "task/SPR-4-DOCS-BARE");
  assert.deepEqual(bare.scope, []);
  assert.deepEqual(bare.depends_on, []);
  assert.equal(bare.check, "");
  assert.equal(bare.created, NOW);
  assert.equal(bare.updated, NOW);
  assert.equal(bare.body, "## Цель\nТекст.");

  const w = getTaskDetail(db, pid, "SPR-3-CORE-WORKING")!;
  assert.equal(w.status, "new");
  assert.equal(w.owner, undefined);
  assert.deepEqual(
    w.events.map((e) => `${e.who} ${e.text}`),
    [
      "dev-3 взял в работу",
      "kit-import импорт из kit: была в work (исполнитель dev-3), перенесена в new",
      "kit-import импорт из kit: sheberhana/work/SPR-3-CORE-WORKING.md",
    ],
  );
  const r = getTaskDetail(db, pid, "SPR-3-CORE-REVIEWING")!;
  assert.equal(r.status, "new");
  assert.equal(r.owner, undefined);
  assert.equal(r.reviewer, undefined);
  assert.ok(r.events.some((e) => e.text === "импорт из kit: была в review (исполнитель dev-4), перенесена в new"));
});

test("importKitTasks: complexity из шапки: верная сохраняется, неверная не мешает импорту", () => {
  const root = tmp();
  putTask(root, "new", task("SPR-1-CORE-HARD", { complexity: "hard" }));
  put(root, "sheberhana/new/SPR-1-CORE-BOGUS.md", renderTaskFile(task("SPR-1-CORE-BOGUS"), DEFAULT_BODY, []).replace("\n---\n", "\ncomplexity: bogus\n---\n"));
  putTask(root, "new", task("SPR-1-CORE-PLAIN"));
  const { db, pid } = setupDb();
  const res = importKitTasks(db, pid, root, { now: NOW });
  assert.deepEqual(res.skipped, []);
  assert.equal(getTaskDetail(db, pid, "SPR-1-CORE-HARD")!.complexity, "hard");
  const bogus = getTaskDetail(db, pid, "SPR-1-CORE-BOGUS");
  assert.ok(bogus);
  assert.equal(bogus.complexity, undefined);
  assert.equal(getTaskDetail(db, pid, "SPR-1-CORE-PLAIN")!.complexity, undefined);
});

test("importKitTasks: повторный импорт ничего не добавляет", () => {
  const root = tmp();
  buildKit(root);
  const before = hashTree(join(root, "sheberhana"));
  const { db, pid } = setupDb();
  importKitTasks(db, pid, root, { now: NOW });
  const count = listTasks(db, pid).length;
  assert.equal(count, 8);
  const again = importKitTasks(db, pid, root, { now: "2026-11-26 10:00" });
  assert.deepEqual(again.imported, []);
  const reasons = new Map(again.skipped.map((s) => [s.file, s.reason]));
  for (const [file, reason] of reasons) {
    if (file === "sheberhana/new/README.md") assert.equal(reason, "не похоже на задачу kit");
    else if (file === "sheberhana/new/SPR-1-CORE-BROKEN.md") assert.match(reason, /priority/);
    else assert.equal(reason, "уже есть в проекте", file);
  }
  assert.equal(reasons.size, 11);
  assert.equal(listTasks(db, pid).length, count);
  assert.deepEqual(hashTree(join(root, "sheberhana")), before);
});

test("importKitTasks: задача уже есть в базе; большой файл пропускается", () => {
  const root = tmp();
  putTask(root, "new", task("SPR-1-CORE-A"));
  putTask(root, "new", task("SPR-1-CORE-B"));
  put(root, "sheberhana/new/SPR-1-CORE-BIG.md", "---\nid: SPR-1-CORE-BIG\n---\n" + "x".repeat(1024 * 1024 + 1));
  const { db, pid } = setupDb();
  insertTask(db, { ...task("SPR-1-CORE-A"), project_id: pid, title: "своя" }, "");
  const res = importKitTasks(db, pid, root, { now: NOW });
  assert.deepEqual(res.imported, [{ id: "SPR-1-CORE-B", status: "new", from: "new" }]);
  assert.deepEqual(res.skipped, [
    { file: "sheberhana/new/SPR-1-CORE-A.md", reason: "уже есть в проекте" },
    { file: "sheberhana/new/SPR-1-CORE-BIG.md", reason: "файл больше 1 МБ" },
  ]);
  assert.equal(getTaskDetail(db, pid, "SPR-1-CORE-A")!.title, "своя");
});

test("check из PROJECT.md как у sheberhana: команда в таблице и «см. ниже» → команда из таблицы", () => {
  const text = TABLE(["`tests/run.sh`", "`tests/run.sh`", "см. ниже «Проверка приложения»", "нет"]) + "```\nnpm test\n```\n";
  assert.equal(checkFromProjectMd(text, []), "tests/run.sh");
});
