import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema, CreateTaskSchema, RoadmapItemSchema, RoadmapTreeSchema, TaskRoadmapSchema } from "@sheberhana/shared";
import type { RoadmapTree } from "@sheberhana/shared";
import Fastify from "fastify";
import { buildApp } from "../src/api/app.ts";
import type { ApiContext } from "../src/api/context.ts";
import { register as registerRoadmapApi } from "../src/api/roadmap.ts";
import { createBoard } from "../src/core/board.ts";
import { GIT_TIMEOUT_MS, buildChangelog, releaseVersion, setRoadmapTasks } from "../src/core/roadmap.ts";
import { BoardError } from "../src/core/errors.ts";
import { insertChangelogSection } from "../src/core/changelog-file.ts";
import { EventBus } from "../src/core/bus.ts";
import { FILE_MIGRATIONS, MIGRATIONS, migrate, openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask } from "../src/db/tasks.ts";
import { git, gitOk, run } from "../src/git/exec.ts";
import type { RunOpts } from "../src/git/exec.ts";

const MIGRATION = "20261130-spr-40-server-roadmap";
const T0 = "2026-11-30 10:00";
const TOKEN = "t";
const auth = { authorization: `Bearer ${TOKEN}` };
const ROADMAP_MD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures/roadmap-versions.md");

function tmp(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
}

// ---------- миграция ----------

test("миграция: база без карты открывается, старые проект и задача читаются, таблицы карты создаются", (t) => {
  const dir = tmp(t, "sheberhana-roadmap-mig-");
  const file = path.join(dir, "sheberhana.db");
  const old = new DatabaseSync(file);
  old.exec("PRAGMA foreign_keys = ON");
  migrate(
    old,
    MIGRATIONS,
    FILE_MIGRATIONS.filter((f) => f.name !== MIGRATION),
  );
  assert.ok(!tables(old).includes("roadmap_items"));
  const pid = insertProject(old, CreateProjectSchema.parse({ name: "old", path: "/old", check: "" }), T0).id;
  createBoard({ db: old, bus: new EventBus(), now: () => T0 }).create(pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-OLD", title: "старая" }));
  old.close();

  const db = openDb(file, { backupDir: path.join(dir, "b2") });
  try {
    assert.ok(tables(db).includes("roadmap_items"));
    assert.ok(tables(db).includes("roadmap_tasks"));
    assert.equal(getTask(db, pid, "SPR-1-SERVER-OLD")!.title, "старая");
    assert.ok(fs.readdirSync(path.join(dir, "b2")).length === 1, "копия перед миграцией");
    // связь работает, удаление задачи снимает связь
    db.prepare(
      "INSERT INTO roadmap_items (project_id, kind, key, title, created, updated) VALUES (?, 'version', '0.1', 'v', ?, ?)",
    ).run(pid, "2026-11-30 10:00:00", "2026-11-30 10:00:00");
    db.prepare("INSERT INTO roadmap_tasks (project_id, item_id, task_id) VALUES (?, 1, 'SPR-1-SERVER-OLD')").run(pid);
    assert.throws(() =>
      db.prepare(
        "INSERT INTO roadmap_items (project_id, kind, key, title, created, updated) VALUES (?, 'version', '0.1', 'дубль', ?, ?)",
      ).run(pid, "2026-11-30 10:00:00", "2026-11-30 10:00:00"),
    );
    db.prepare("DELETE FROM tasks WHERE project_id = ? AND id = 'SPR-1-SERVER-OLD'").run(pid);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM roadmap_tasks").get() as { n: number }).n, 0);
  } finally {
    db.close();
  }
});

// ---------- API ----------

function api(projectPath = "/tmp/demo") {
  const db = openDb(":memory:");
  const bus = new EventBus();
  const app = buildApp({ db, bus, token: TOKEN, version: "test", afterClose: () => db.close() });
  const board = createBoard({ db, bus, now: () => T0 });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: projectPath, check: "" }), T0).id;
  const other = insertProject(db, CreateProjectSchema.parse({ name: "other", path: "/tmp/other", check: "" }), T0).id;
  const req = async (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, headers: auth, ...(payload !== undefined ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: res.body ? res.json() : undefined };
  };
  const task = (id: string, title = id) => board.create(pid, CreateTaskSchema.parse({ id, title }));
  const set = (id: string, fields: { status?: string; merged?: string | null; cost?: number }) => {
    for (const [k, v] of Object.entries(fields)) db.prepare(`UPDATE tasks SET ${k} = ? WHERE project_id = ? AND id = ?`).run(v, pid, id);
  };
  const audit = () => (db.prepare("SELECT action, target FROM audit_log ORDER BY id").all() as { action: string; target: string }[]);
  const base = `/api/projects/${pid}/roadmap`;
  return { db, app, pid, other, req, task, set, audit, base };
}

test("API: дерево версий и вех, порядок, подсчёт прогресса и расхода, привязка задачи, журнал", async () => {
  const s = api();
  try {
    assert.deepEqual((await s.req("GET", s.base)).body, { versions: [], unplanned: 0 });

    const v1 = await s.req("POST", s.base, { kind: "version", key: "0.6", title: "Вехи", goal: "проект, а не доска", due: "2026-12-15" });
    assert.equal(v1.status, 201, JSON.stringify(v1.body));
    const ver = RoadmapItemSchema.parse(v1.body);
    assert.equal(ver.status, "planned");
    const v2 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.7", title: "Доступ" })).body);
    assert.equal((await s.req("POST", s.base, { kind: "version", key: "0.6", title: "дубль" })).status, 409);
    assert.equal((await s.req("POST", s.base, { kind: "version", title: "без ключа" })).status, 400);
    const m1 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "milestone", parent_id: ver.id, title: "к 10.12" })).body);
    const m2 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "milestone", parent_id: ver.id, title: "к 15.12" })).body);
    assert.deepEqual([m1.position, m2.position], [0, 1]);
    assert.equal((await s.req("POST", s.base, { kind: "milestone", parent_id: m1.id, title: "в вехе" })).status, 400);
    assert.equal((await s.req("POST", `/api/projects/${s.other}/roadmap`, { kind: "milestone", parent_id: ver.id, title: "чужая" })).status, 404);

    // порядок: вехи наоборот, версии наоборот; неполный список — ошибка
    assert.equal((await s.req("PUT", `${s.base}/order`, { parent_id: ver.id, ids: [m2.id] })).status, 400);
    assert.equal((await s.req("PUT", `${s.base}/order`, { parent_id: ver.id, ids: [m2.id, m1.id] })).status, 200);
    const ordered = RoadmapTreeSchema.parse((await s.req("PUT", `${s.base}/order`, { parent_id: null, ids: [v2.id, ver.id] })).body);
    assert.deepEqual(ordered.versions.map((v) => v.key), ["0.7", "0.6"]);
    assert.deepEqual(ordered.versions[1]!.milestones.map((m) => m.title), ["к 15.12", "к 10.12"]);

    // задачи: две в вехе m1, одна в самой версии, одна вне карты, одна архивная
    for (const id of ["SPR-1-SERVER-A", "SPR-1-WEB-B", "SPR-1-DOCS-C", "SPR-1-SERVER-D", "SPR-1-SERVER-E"]) s.task(id);
    s.set("SPR-1-SERVER-A", { status: "done", merged: "2026-11-30 11:00", cost: 1.25 });
    s.set("SPR-1-WEB-B", { status: "work", cost: 0.5 });
    s.set("SPR-1-DOCS-C", { status: "done", merged: "2026-12-01 09:00", cost: 2 });
    s.set("SPR-1-SERVER-E", { status: "old", cost: 0.25 });
    const put = await s.req("PUT", `${s.base}/${m1.id}/tasks`, { tasks: ["SPR-1-SERVER-A", "SPR-1-WEB-B", "SPR-1-SERVER-A"] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(put.body.tasks, ["SPR-1-SERVER-A", "SPR-1-WEB-B"]);
    assert.equal((await s.req("PUT", `${s.base}/${ver.id}/tasks`, { tasks: ["SPR-1-DOCS-C", "SPR-1-SERVER-E"] })).status, 200);
    assert.equal((await s.req("PUT", `${s.base}/${ver.id}/tasks`, { tasks: ["SPR-1-NOPE-X"] })).status, 404);

    // задача не может быть в двух вехах
    const dup = await s.req("PUT", `${s.base}/${m2.id}/tasks`, { tasks: ["SPR-1-WEB-B"] });
    assert.equal(dup.status, 409);
    assert.match(JSON.stringify(dup.body), /одной версии или вехе.*SPR-1-WEB-B — в «к 10\.12»/);

    const tree: RoadmapTree = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body);
    assert.equal(tree.unplanned, 1); // D; E архивная не считается
    const v = tree.versions.find((x) => x.key === "0.6")!;
    const ms = v.milestones.find((x) => x.id === m1.id)!;
    assert.deepEqual(ms.stats, {
      total: 2,
      done: 1,
      merged: 1,
      in_work: 1,
      cost: 1.75,
      first_merged: "2026-11-30 11:00",
      last_merged: "2026-11-30 11:00",
    });
    assert.deepEqual(v.stats, {
      total: 3,
      done: 2,
      merged: 2,
      in_work: 1,
      cost: 4,
      first_merged: "2026-11-30 11:00",
      last_merged: "2026-12-01 09:00",
    });
    assert.deepEqual(v.milestones.find((x) => x.id === m2.id)!.stats.total, 0);
    assert.equal(tree.versions.find((x) => x.key === "0.7")!.stats.total, 0);

    // где лежит задача
    const where = TaskRoadmapSchema.parse((await s.req("GET", `/api/projects/${s.pid}/tasks/SPR-1-WEB-B/roadmap`)).body);
    assert.equal(where.item!.id, m1.id);
    assert.equal(where.version!.id, ver.id);
    const none = TaskRoadmapSchema.parse((await s.req("GET", `/api/projects/${s.pid}/tasks/SPR-1-SERVER-D/roadmap`)).body);
    assert.deepEqual(none, { item: null, version: null });
    assert.equal((await s.req("GET", `/api/projects/${s.pid}/tasks/SPR-1-SERVER-ZZ/roadmap`)).status, 404);

    // отвязать: пустой список; теперь B можно положить в m2
    assert.deepEqual((await s.req("PUT", `${s.base}/${m1.id}/tasks`, { tasks: ["SPR-1-SERVER-A"] })).body.tasks, ["SPR-1-SERVER-A"]);
    assert.equal((await s.req("PUT", `${s.base}/${m2.id}/tasks`, { tasks: ["SPR-1-WEB-B"] })).status, 200);

    // правка: released у версии только через релиз, у вехи — никогда; done_when; due
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { status: "released" })).status, 400);
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { key: "0.7" })).status, 409);
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { key: "" })).status, 400);
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { tag: "v9" })).status, 400, "tag ставит только релиз");
    assert.equal((await s.req("PATCH", `${s.base}/${m2.id}`, { status: "released" })).status, 400);
    assert.equal((await s.req("PATCH", `${s.base}/${m2.id}`, { status: "active" })).body.status, "active");
    const got = await s.req("GET", `${s.base}/${ver.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.due, "2026-12-15");
    assert.equal(got.body.kind, "version");
    assert.equal(tree.versions.find((x) => x.key === "0.6")!.due, "2026-12-15");
    assert.equal((await s.req("PUT", `${s.base}/order`, { parent_id: m1.id, ids: [] })).status, 400, "вехи только в версиях");
    const patched = RoadmapItemSchema.parse(
      (await s.req("PATCH", `${s.base}/${ver.id}`, { status: "active", done_when: [{ text: "веха показывает 7 из 12", done: true }] })).body,
    );
    assert.equal(patched.status, "active");
    assert.deepEqual(patched.done_when, [{ text: "веха показывает 7 из 12", done: true }]);
    assert.equal((await s.req("GET", `${s.base}/${m2.id}`)).body.tasks[0], "SPR-1-WEB-B");

    // удаление версии уносит вехи и связи, задачи остаются
    assert.equal((await s.req("DELETE", `${s.base}/${ver.id}`)).status, 204);
    assert.equal((await s.req("GET", `${s.base}/${m1.id}`)).status, 404);
    assert.equal(RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).unplanned, 4);
    assert.ok(getTask(s.db, s.pid, "SPR-1-SERVER-A"));

    const actions = s.audit().map((a) => a.action);
    for (const a of ["roadmap.version_create", "roadmap.milestone_create", "roadmap.order", "roadmap.tasks", "roadmap.update", "roadmap.delete"]) {
      assert.ok(actions.includes(a), `в журнале нет ${a}: ${actions.join(", ")}`);
    }
    assert.ok(s.audit().some((a) => a.target === `roadmap:${ver.id}`));
  } finally {
    await s.app.close();
  }
});

// ---------- релиз ----------

const NOW = "2026-11-30 13:00:00"; // время записи элемента карты — с секундами

/** Настоящий git с журналом вызовов и крючками: before — до команды, after — после неё (до возврата в релиз). */
function gitSpy(hooks: { before?: (op: string) => void | Promise<void>; after?: (op: string) => void | Promise<void> } = {}) {
  const calls: string[] = [];
  const timeouts: (number | undefined)[] = [];
  const run = async (cwd: string, args: string[], opts?: RunOpts) => {
    const op = args[0] === "tag" ? `tag ${args[1]}` : args[0]!;
    calls.push(op);
    timeouts.push(opts?.timeoutMs);
    await hooks.before?.(op);
    const r = await git(cwd, args, opts);
    await hooks.after?.(op);
    return r;
  };
  return { calls, timeouts, run };
}

/** Каждый git-вызов релиза шёл с пределом GIT_TIMEOUT_MS. */
function assertTimeouts(spy: { calls: string[]; timeouts: (number | undefined)[] }): void {
  assert.ok(spy.calls.length > 0);
  spy.calls.forEach((op, i) => assert.equal(spy.timeouts[i], GIT_TIMEOUT_MS, `git ${op} без предела по времени`));
}

async function repo(t: { after: (fn: () => void) => void }): Promise<string> {
  const dir = tmp(t, "sheberhana-roadmap-repo-");
  await gitOk(dir, ["init", "-q", "-b", "main"]);
  await gitOk(dir, ["config", "user.name", "sheberhana-test"]);
  await gitOk(dir, ["config", "user.email", "test@example.invalid"]);
  await gitOk(dir, ["config", "tag.gpgSign", "false"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  await gitOk(dir, ["add", "a.txt"]);
  await gitOk(dir, ["commit", "-q", "-m", "init"]);
  // ветка задачи в стороне: тег должен встать на main, а не на текущую ветку
  await gitOk(dir, ["checkout", "-q", "-b", "task/x"]);
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  await gitOk(dir, ["add", "b.txt"]);
  await gitOk(dir, ["commit", "-q", "-m", "task"]);
  return dir;
}

/** Заголовок коммита ссылки. */
async function subject(dir: string, ref: string): Promise<string> {
  return (await gitOk(dir, ["log", "-1", "--format=%s", ref])).stdout.trim();
}

/** Содержимое файла в коммите. */
async function shown(dir: string, ref: string, file: string): Promise<string> {
  return (await gitOk(dir, ["show", `${ref}:${file}`])).stdout;
}

/** Заголовки коммитов основной ветки, новые сверху. */
async function subjects(dir: string): Promise<string[]> {
  return (await gitOk(dir, ["log", "--format=%s", "main"])).stdout.trim().split("\n");
}

/** Закоммитить файл на main (папка проекта на ветке task/x — через отдельную рабочую копию). */
async function commitOnMain(t: { after: (fn: () => void) => void }, dir: string, file: string, text: string): Promise<void> {
  const wt = path.join(tmp(t, "sheberhana-roadmap-wt-"), "copy");
  await gitOk(dir, ["worktree", "add", "-q", wt, "main"]);
  fs.writeFileSync(path.join(wt, file), text);
  await gitOk(wt, ["add", file]);
  await gitOk(wt, ["commit", "-q", "-m", `add ${file}`]);
  await gitOk(dir, ["worktree", "remove", "--force", wt]);
}

test("релиз: отказ при невлитых задачах, тег на main во временном репозитории, changelog, повтор — ошибка", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.6", title: "Вехи", goal: "проект" })).body);
    const ms = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "milestone", parent_id: ver.id, title: "к 15.12" })).body);
    s.task("SPR-1-SERVER-API", "Сервис: вехи");
    s.task("SPR-1-WEB-PAGE", "Сайт: страница вех");
    s.task("SPR-1-DOCS-README", "Документы: про вехи");
    s.task("SPR-1-OPS-CI", "Сборка: CI");
    s.task("SPR-1-SERVER-LATE", "Сервис: не успели");
    s.set("SPR-1-SERVER-API", { status: "done", merged: "2026-11-30 11:00" });
    s.set("SPR-1-WEB-PAGE", { status: "done", merged: "2026-11-30 12:00" });
    s.set("SPR-1-DOCS-README", { status: "done", merged: "2026-11-30 13:00" });
    s.set("SPR-1-OPS-CI", { status: "done", merged: "2026-11-30 14:00" });
    await s.req("PUT", `${s.base}/${ver.id}/tasks`, { tasks: ["SPR-1-SERVER-API", "SPR-1-OPS-CI"] });
    await s.req("PUT", `${s.base}/${ms.id}/tasks`, { tasks: ["SPR-1-WEB-PAGE", "SPR-1-DOCS-README", "SPR-1-SERVER-LATE"] });

    assert.equal((await s.req("POST", `${s.base}/${ms.id}/release`, {})).status, 400, "у вехи релиза нет");
    const refused = await s.req("POST", `${s.base}/${ver.id}/release`); // без тела — как {}
    assert.equal(refused.status, 409);
    assert.match(JSON.stringify(refused.body), /SPR-1-SERVER-LATE/);
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.6.0"])).code, 0, "тега нет после отказа");

    // задача ушла в архив — больше не держит релиз
    s.set("SPR-1-SERVER-LATE", { status: "old" });
    const mainBefore = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    const ok = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.tag, "v0.6.0");
    const item = RoadmapItemSchema.parse(ok.body.item);
    assert.equal(item.status, "released");
    assert.equal(item.tag, "v0.6.0");
    assert.ok(item.released_at);
    const cl = item.changelog;
    // дата заголовка — дата релиза (released_at «YYYY-MM-DD …»), а не просто формат ДД.ММ.ГГГГ
    const [y, m, d] = item.released_at!.slice(0, 10).split("-");
    assert.ok(cl.startsWith(`## 0.6.0 — ${d}.${m}.${y}\n\n**Вехи.** проект\n`), cl);
    const order = ["### Сервис", "- Сервис: вехи (SPR-1-SERVER-API)", "### Сайт", "- Сайт: страница вех (SPR-1-WEB-PAGE)", "### Документы", "### Прочее", "- Сборка: CI (SPR-1-OPS-CI)"];
    let at = -1;
    for (const line of order) {
      const i = cl.indexOf(line);
      assert.ok(i > at, `«${line}» не на месте в\n${cl}`);
      at = i;
    }
    assert.doesNotMatch(cl, /SPR-1-SERVER-LATE/);

    // тег аннотированный, на коммите «Release v0.6.0» поверх прежнего main, сообщение — changelog;
    // раздел записан в CHANGELOG.md этого коммита; ветка задачи и рабочие файлы папки проекта не тронуты
    assert.equal((await gitOk(dir, ["cat-file", "-t", "v0.6.0"])).stdout.trim(), "tag");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.6.0^{commit}"])).stdout.trim(), (await gitOk(dir, ["rev-parse", "main"])).stdout.trim());
    assert.equal(await subject(dir, "v0.6.0"), "Release v0.6.0");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.6.0^{commit}^"])).stdout.trim(), mainBefore, "родитель — прежний main");
    assert.equal(await shown(dir, "v0.6.0", "CHANGELOG.md"), `# Список изменений\n\n${cl}`);
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.6.0"])).stdout.trim(), cl.trim());
    assert.equal((await gitOk(dir, ["status", "--porcelain"])).stdout, "");
    assert.equal((await gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim(), "task/x");
    assert.ok(!fs.existsSync(path.join(dir, "CHANGELOG.md")), "папка проекта на ветке задачи — файл в ней не появился");

    // выпущенная версия: PATCH не откатывает статус и не меняет ключ, тему поправить можно
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { status: "active" })).status, 409);
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { status: "planned" })).status, 409);
    assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { key: "0.6.1" })).status, 409);
    const retitled = RoadmapItemSchema.parse((await s.req("PATCH", `${s.base}/${ver.id}`, { title: "Вехи проекта", key: "0.6" })).body);
    assert.equal(retitled.status, "released");
    assert.equal(retitled.tag, "v0.6.0");

    // состав выпущенной версии и её вех не меняется: ни добавить, ни убрать
    s.task("SPR-1-SERVER-AFTER");
    for (const [id, tasks] of [[ver.id, ["SPR-1-SERVER-API", "SPR-1-OPS-CI", "SPR-1-SERVER-AFTER"]], [ms.id, []]] as const) {
      const frozen = await s.req("PUT", `${s.base}/${id}/tasks`, { tasks });
      assert.equal(frozen.status, 409, JSON.stringify(frozen.body));
      assert.match(frozen.body.message, /Версия 0\.6 уже выпущена тегом v0\.6\.0: состав задач не меняется/);
    }
    const kept = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).versions.find((v) => v.id === ver.id)!;
    assert.deepEqual([...kept.tasks].sort(), ["SPR-1-OPS-CI", "SPR-1-SERVER-API"]);
    assert.equal(kept.milestones[0]!.tasks.length, 3);

    // выпущенную версию и её веху не удалить: 409 с понятным текстом, версия, веха и связи задач на месте
    const delMs = await s.req("DELETE", `${s.base}/${ms.id}`);
    assert.equal(delMs.status, 409, JSON.stringify(delMs.body));
    assert.match(delMs.body.message, /Версия 0\.6 уже выпущена тегом v0\.6\.0: веха «.+» не удаляется/);
    const delVer = await s.req("DELETE", `${s.base}/${ver.id}`);
    assert.equal(delVer.status, 409, JSON.stringify(delVer.body));
    assert.match(delVer.body.message, /Версия 0\.6 уже выпущена тегом v0\.6\.0: версия не удаляется/);
    const still = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).versions.find((v) => v.id === ver.id)!;
    assert.equal(still.status, "released");
    assert.deepEqual([...still.tasks].sort(), ["SPR-1-OPS-CI", "SPR-1-SERVER-API"]);
    assert.equal(still.milestones.length, 1);
    assert.equal(still.milestones[0]!.id, ms.id);
    assert.equal(still.milestones[0]!.tasks.length, 3);

    // в выпущенную версию новую веху не добавить: 409, вех по-прежнему одна
    const newMs = await s.req("POST", s.base, { kind: "milestone", parent_id: ver.id, title: "после релиза" });
    assert.equal(newMs.status, 409, JSON.stringify(newMs.body));
    assert.match(newMs.body.message, /Версия 0\.6 уже выпущена тегом v0\.6\.0: новые вехи не добавляются/);
    assert.equal(RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).versions.find((v) => v.id === ver.id)!.milestones.length, 1);

    // повторный релиз — ошибка; тег уже есть у другой версии с тем же ключом — понятная ошибка
    assert.equal((await s.req("POST", `${s.base}/${ver.id}/release`, {})).status, 409);
    await gitOk(dir, ["tag", "-a", "v0.7.0", "-m", "руками", "task/x"]); // не из истории main — чужой
    const v7 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.7", title: "Доступ" })).body);
    const clash = await s.req("POST", `${s.base}/${v7.id}/release`, { force: true });
    assert.equal(clash.status, 409);
    assert.match(JSON.stringify(clash.body), /Тег v0\.7\.0 уже есть/);

    // force: невлитые задачи не держат, но перечислены
    s.task("SPR-1-SERVER-OPEN");
    const v8 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.8", title: "Узлы" })).body);
    await s.req("PUT", `${s.base}/${v8.id}/tasks`, { tasks: ["SPR-1-SERVER-OPEN"] });
    const forced = await s.req("POST", `${s.base}/${v8.id}/release`, { force: true });
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.deepEqual(forced.body.forced, ["SPR-1-SERVER-OPEN"]);
    assert.match(forced.body.item.changelog, /Влитых задач нет/);

    assert.ok(s.audit().some((a) => a.action === "roadmap.release" && a.target === `roadmap:${ver.id}`));
  } finally {
    await s.app.close();
  }
});

test("релиз: запись в базу упала после тега — тег снят, повтор после починки выпускает версию", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.9", title: "Узлы" })).body);
    s.db.exec(
      "CREATE TRIGGER roadmap_fail BEFORE UPDATE OF status ON roadmap_items WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'диск полон'); END",
    );
    // через маршрут: внутренняя ошибка базы — 500 без подробностей
    const failed = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.body.error, "internal");
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.9.0"])).code, 0, "тег снят");
    // напрямую: отказ именно от триггера и именно после поставленного тега — затем тег снят
    const spy = gitSpy();
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) => e instanceof Error && !(e instanceof BoardError) && /диск полон/.test(e.message),
    );
    assert.deepEqual(spy.calls.filter((c) => c.startsWith("tag")), ["tag -a", "tag -d"]);
    assertTimeouts(spy); // rev-parse, tag -a и откат tag -d — все с пределом
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.9.0"])).code, 0, "тег снят");
    const after = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(after.status, "planned");
    assert.equal(after.tag, null, "метка снята");

    s.db.exec("DROP TRIGGER roadmap_fail");
    const ok = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.item.status, "released");
  } finally {
    await s.app.close();
  }
});

const CHANGELOG_BEFORE = "# Список изменений\n\n## Не выпущено\n\n- черновик\n\n## 0.2.0 — 01.11.2026\n\nстарое\n";

test("релиз: раздел «## 0.3.0» в CHANGELOG.md коммитом «Release v0.3.0» под замком, тег на этом коммите", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "Релизы", goal: "список изменений" })).body);
    const old = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    // замок: коммит записи (main сдвинулся) и тег идут внутри него, а не до и не после
    let inside = false;
    let locks = 0;
    const seen: { op: string; inside: boolean; main: string }[] = [];
    const spy = gitSpy({
      before: async (op) => {
        if (op === "tag -a") seen.push({ op, inside, main: (await gitOk(dir, ["rev-parse", "main"])).stdout.trim() });
      },
    });
    const serialize = async <T,>(job: () => Promise<T>): Promise<T> => {
      locks += 1;
      assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), old, "до замка main не сдвигался");
      inside = true;
      try {
        return await job();
      } finally {
        inside = false;
      }
    };
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run, serialize });
    assert.equal(r.tag, "v0.3.0");
    assert.equal(locks, 1);
    const head = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.notEqual(head, old);
    assert.deepEqual(seen, [{ op: "tag -a", inside: true, main: head }], "тег ставится под замком, уже после коммита записи");

    assert.equal((await gitOk(dir, ["rev-parse", "v0.3.0^{commit}"])).stdout.trim(), head);
    assert.equal(await subject(dir, "main"), "Release v0.3.0");
    assert.equal((await gitOk(dir, ["rev-parse", "main^"])).stdout.trim(), old, "родитель — прежний main");
    assert.deepEqual((await gitOk(dir, ["diff", "--name-only", "main^", "main"])).stdout.trim(), "CHANGELOG.md", "коммит меняет только CHANGELOG.md");
    const file = await shown(dir, "main", "CHANGELOG.md");
    assert.equal(
      file,
      "# Список изменений\n\n## Не выпущено\n\n- черновик\n\n" + r.item.changelog + "\n## 0.2.0 — 01.11.2026\n\nстарое\n",
      "раздел — после «Не выпущено», сам «Не выпущено» не тронут",
    );
    assert.match(file, /^## 0\.3\.0 — 30\.11\.2026$/m);
    assert.equal((await gitOk(dir, ["status", "--porcelain"])).stdout, "", "папка проекта не тронута");
  } finally {
    await s.app.close();
  }
});

test("релиз: CHANGELOG.md на main нет — файл создаётся с шапкой и разделом", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "Первый" })).body);
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW });
    assert.equal(await subject(dir, "v0.3.0"), "Release v0.3.0");
    assert.equal(await shown(dir, "v0.3.0", "CHANGELOG.md"), `# Список изменений\n\n${r.item.changelog}`);
    assert.ok(!fs.existsSync(path.join(dir, "CHANGELOG.md")), "в папке проекта (ветка task/x) файла нет");
  } finally {
    await s.app.close();
  }
});

test("релиз: запись released упала после коммита и тега — тег снят, коммит остаётся; повтор без второго коммита и раздела", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "Сбой записи" })).body);
    s.db.exec(
      "CREATE TRIGGER roadmap_fail BEFORE UPDATE OF status ON roadmap_items WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'диск полон'); END",
    );
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW }),
      (e: unknown) => e instanceof Error && !(e instanceof BoardError) && /диск полон/.test(e.message),
    );
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.3.0"])).code, 0, "тег снят");
    assert.equal(RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body).tag, null, "метка снята");
    const afterFail = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.equal(await subject(dir, "main"), "Release v0.3.0", "коммит записи остался");

    s.db.exec("DROP TRIGGER roadmap_fail");
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW });
    assert.equal(r.item.status, "released");
    assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), afterFail, "второго коммита нет");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.3.0^{commit}"])).stdout.trim(), afterFail, "тег — на коммите записи");
    assert.equal((await subjects(dir)).filter((x) => x === "Release v0.3.0").length, 1);
    assert.equal((await shown(dir, "main", "CHANGELOG.md")).match(/^## 0\.3\.0 /gm)?.length, 1, "раздел один");
  } finally {
    await s.app.close();
  }
});

test("релиз: незакоммиченная правка CHANGELOG.md в папке проекта — 409, тега и метки нет, правка цела", async (t) => {
  const dir = await repo(t);
  await gitOk(dir, ["checkout", "-q", "main"]); // папка проекта на main: коммит записи продвигает её ff-only
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), CHANGELOG_BEFORE);
  await gitOk(dir, ["add", "CHANGELOG.md"]);
  await gitOk(dir, ["commit", "-q", "-m", "changelog"]);
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), CHANGELOG_BEFORE + "\nправка владельца\n");
  const old = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "Грязно" })).body);
    const spy = gitSpy();
    const logged = t.mock.method(console, "error", () => {});
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) =>
        e instanceof BoardError &&
        e.code === "conflict" &&
        /^Раздел v0\.3\.0 в CHANGELOG\.md не закоммичен: основная ветка не сдвинута/.test(e.message) &&
        !e.message.includes(dir) &&
        !e.message.includes("release-commit"),
    );
    // подробности git (и путь проекта) — только в журнал сервиса
    const log = logged.mock.calls.map((c) => String(c.arguments[0])).join("\n");
    assert.match(log, /релиз v0\.3\.0 .*не закоммичен — release-commit: не удалось продвинуть main \(ff\)/);
    logged.mock.restore();
    assert.ok(!spy.calls.some((c) => c.startsWith("tag")), `тег не ставился: ${spy.calls.join(", ")}`);
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.3.0"])).code, 0, "тега нет");
    assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), old, "main не сдвинут");
    assert.equal(fs.readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"), CHANGELOG_BEFORE + "\nправка владельца\n");
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.deepEqual([cur.status, cur.tag], ["planned", null]);

    // через маршрут — 409 с тем же текстом
    const res = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match(res.body.message, /^Раздел v0\.3\.0 в CHANGELOG\.md не закоммичен: основная ветка не сдвинута/);
    assert.ok(!res.body.message.includes(dir), "путь проекта клиенту не уходит");
  } finally {
    await s.app.close();
  }
});

test("релиз через API идёт под замком очереди слияния проекта (register передаёт ctx.mergeQueue)", async (t) => {
  const dir = await repo(t);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: dir, check: "" }), T0).id;
  const app = Fastify();
  const locked: number[] = [];
  let inside = false;
  let tagUnderLock: boolean | undefined;
  const mergeQueue = {
    exclusive: async <T,>(projectId: number, job: () => Promise<T>): Promise<T> => {
      locked.push(projectId);
      inside = true;
      try {
        const out = await job();
        tagUnderLock = (await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.3.0"])).code === 0;
        return out;
      } finally {
        inside = false;
      }
    },
  };
  registerRoadmapApi(app, { db, mergeQueue } as unknown as ApiContext);
  t.after(async () => {
    await app.close();
    db.close();
  });
  const ver = RoadmapItemSchema.parse(
    (await app.inject({ method: "POST", url: `/api/projects/${pid}/roadmap`, payload: { kind: "version", key: "0.3", title: "Замок" } })).json(),
  );
  const res = await app.inject({ method: "POST", url: `/api/projects/${pid}/roadmap/${ver.id}/release`, payload: {} });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(locked, [pid], "один заход под замок своего проекта");
  assert.equal(tagUnderLock, true, "коммит и тег сделаны внутри замка");
  assert.equal(inside, false);
  assert.equal(await subject(dir, "v0.3.0"), "Release v0.3.0");
});

test("релиз: задача версии слилась, пока релиз ждал замок, — она в разделе, коммите и теге, релиз проходит", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "Очередь" })).body);
    s.task("SPR-1-SERVER-QUEUED", "Сервис: в очереди слияния");
    await s.req("PUT", `${s.base}/${ver.id}/tasks`, { tasks: ["SPR-1-SERVER-QUEUED"] });
    // задача ещё не влита: force пропускает первую проверку, а слияние случается, пока релиз ждёт очередь
    const serialize = async <T,>(job: () => Promise<T>): Promise<T> => {
      s.set("SPR-1-SERVER-QUEUED", { status: "done", merged: "2026-11-30 12:30" });
      return job();
    };
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, force: true, serialize });
    assert.equal(r.item.status, "released");
    assert.deepEqual(r.forced, [], "к записи задача уже влита");
    assert.match(r.item.changelog, /- Сервис: в очереди слияния \(SPR-1-SERVER-QUEUED\)/);
    assert.ok((await shown(dir, "main", "CHANGELOG.md")).includes(r.item.changelog), "в файле — тот же раздел, что в базе");
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.3.0"])).stdout.trim(), r.item.changelog.trim());
    assert.equal((await gitOk(dir, ["rev-parse", "v0.3.0^{commit}"])).stdout.trim(), (await gitOk(dir, ["rev-parse", "main"])).stdout.trim());
  } finally {
    await s.app.close();
  }
});

test("релиз: свой тег уже стоит, а main сдвинулся, пока релиз ждал замок, — тег переставляется на нынешний main", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.4", title: "Сдвиг" })).body);
    s.db.prepare("UPDATE roadmap_items SET tag = 'v0.4.0' WHERE id = ?").run(ver.id);
    await gitOk(dir, ["tag", "-a", "v0.4.0", "-m", "недописанный релиз", "task/x"]);
    const before = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    let inLock = "";
    let subjectsInLock: string[] = [];
    const serialize = async <T,>(job: () => Promise<T>): Promise<T> => {
      await commitOnMain(t, dir, "c.txt", "слито, пока ждали\n"); // слияние задачи из очереди
      inLock = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
      subjectsInLock = await subjects(dir);
      return job();
    };
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, serialize });
    assert.equal(r.item.status, "released");
    const head = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.notEqual(head, before);
    // resume не пишет раздел и не коммитит: main тот же, что после слияния в очереди, файл и история прежние
    assert.equal(head, inLock, "main не сдвинут релизом");
    assert.deepEqual(await subjects(dir), subjectsInLock, "новых коммитов нет");
    assert.equal(await shown(dir, "main", "CHANGELOG.md"), CHANGELOG_BEFORE, "CHANGELOG.md не изменён");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.4.0^{commit}"])).stdout.trim(), head, "тег на нынешнем main, а не на прочитанном до замка");
  } finally {
    await s.app.close();
  }
});

test("релиз: свой путь файла списка изменений (changelogFile) — раздел пишется в него, CHANGELOG.md не создаётся", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "Свой файл" })).body);
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, changelogFile: "docs/CHANGES.md" });
    assert.equal(await subject(dir, "v0.3.0"), "Release v0.3.0");
    assert.equal(await shown(dir, "v0.3.0", "docs/CHANGES.md"), `# Список изменений\n\n${r.item.changelog}`);
    assert.equal((await gitOk(dir, ["diff", "--name-only", "v0.3.0^", "v0.3.0"])).stdout.trim(), "docs/CHANGES.md");
  } finally {
    await s.app.close();
  }
});

/** Настоящий git, кроме команд fail (например «tag -a»): они не запускаются и отвечают отказом. */
function gitFailing(fail: string) {
  const calls: string[] = [];
  const timeouts: (number | undefined)[] = [];
  const run = async (cwd: string, args: string[], opts?: RunOpts) => {
    const op = args[0] === "tag" ? `tag ${args[1]}` : args[0]!;
    calls.push(op);
    timeouts.push(opts?.timeoutMs);
    if (op === fail) return { code: 128, stdout: "", stderr: `fatal: отказ ${op}` };
    return git(cwd, args, opts);
  };
  return { calls, timeouts, run };
}

test("релиз: git tag -a завис — предел по времени гасит его, 409, метка снята, замок релиза свободен", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.13", title: "Завис" })).body);
    const calls: string[] = [];
    const timeouts: (number | undefined)[] = [];
    let markDuringHang: string | null | undefined;
    const runner = async (cwd: string, args: string[], opts?: RunOpts) => {
      const op = args[0] === "tag" ? `tag ${args[1]}` : args[0]!;
      calls.push(op);
      timeouts.push(opts?.timeoutMs);
      if (op !== "tag -a") return git(cwd, args, opts);
      // зависший git (например, подпись тега): без предела промис не вернулся бы никогда
      assert.equal(opts?.timeoutMs, GIT_TIMEOUT_MS, "git tag -a без предела по времени");
      markDuringHang = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body).tag;
      // тот же предел, но короче — чтобы тест не ждал минуту; гасит настоящий exec
      return run(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], cwd, { ...opts, timeoutMs: 200 });
    };
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: runner }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /^Тег v0\.13\.0 не поставлен/.test(e.message),
    );
    assert.equal(markDuringHang, "v0.13.0", "пока git висел, метка «в процессе» стояла");
    assertTimeouts({ calls, timeouts });
    const after = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(after.status, "planned");
    assert.equal(after.tag, null, "метка «в процессе» снята");

    // замок релиза освобождён: повтор идёт и выпускает версию
    const ok = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.item.status, "released");
  } finally {
    await s.app.close();
  }
});

test("релиз: git tag -a не прошёл после коммита раздела — 409, метка снята, коммит остался; повтор без второго коммита и раздела", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.11", title: "Отказ тега" })).body);
    const spy = gitFailing("tag -a");
    const logged = t.mock.method(console, "error", () => {});
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /^Тег v0\.11\.0 не поставлен: git tag завершился с кодом 128$/.test(e.message),
    );
    assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /fatal: отказ tag -a/, "stderr git — в журнал сервиса, не клиенту");
    logged.mock.restore();
    assert.deepEqual(spy.calls.filter((c) => c.startsWith("tag")), ["tag -a"], "снимать нечего — tag -d не зовётся");
    assertTimeouts(spy);
    const after = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(after.status, "planned");
    assert.equal(after.tag, null, "метка «в процессе» снята");
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.11.0"])).code, 0, "тега нет");
    // коммит раздела уже на main: отказ тега его не откатывает
    const afterFail = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.equal(await subject(dir, "main"), "Release v0.11.0", "коммит записи остался");
    const fileAfterFail = await shown(dir, "main", "CHANGELOG.md");
    assert.equal(fileAfterFail.match(/^## 0\.11\.0 /gm)?.length, 1);

    // повтор в тот же день (то же время — та же дата в заголовке): раздел тот же
    const ok = await releaseVersion(s.db, s.pid, ver.id, { time: NOW });
    assert.equal(ok.item.status, "released");
    assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), afterFail, "второго коммита нет");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.11.0^{commit}"])).stdout.trim(), afterFail, "тег — на коммите записи");
    assert.equal((await subjects(dir)).filter((x) => x === "Release v0.11.0").length, 1);
    assert.equal(await shown(dir, "main", "CHANGELOG.md"), fileAfterFail, "раздел не задвоен и не переписан");
  } finally {
    await s.app.close();
  }
});

test("релиз: раздел уже записан, тега нет, а в main влит ещё коммит — повтор ставит тег на коммит раздела, не на нынешний main", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.13", title: "Повтор после влития" })).body);
    t.mock.method(console, "error", () => {});
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: gitFailing("tag -a").run }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /^Тег v0\.13\.0 не поставлен/.test(e.message),
    );
    const release = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.equal(await subject(dir, "main"), "Release v0.13.0");
    // после коммита раздела в main влилась другая задача
    await commitOnMain(t, dir, "later.txt", "чужая задача\n");
    const head = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.notEqual(head, release);

    const spy = gitSpy();
    const ok = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run });
    assert.equal(ok.item.status, "released");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.13.0^{commit}"])).stdout.trim(), release, "тег — на коммите раздела");
    assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), head, "main не сдвинут, второго коммита нет");
    assert.ok(spy.calls.includes("log"), "коммит раздела ищется через git log");
    assertTimeouts(spy); // и git log — с пределом
  } finally {
    await s.app.close();
  }
});

test("релиз: раздел уже записан, а коммит раздела не нашёлся (git log упал) — 409 без тега, метка снята, причина в журнале", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.14", title: "Нет коммита раздела" })).body);
    const logged = t.mock.method(console, "error", () => {});
    await assert.rejects(releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: gitFailing("tag -a").run }));
    const spy = gitFailing("log");
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) =>
        e instanceof BoardError &&
        e.code === "conflict" &&
        /^Раздел v0\.14\.0 уже в CHANGELOG\.md, но коммит, который его добавил, не найден: тег не поставлен/.test(e.message) &&
        !e.message.includes("fatal"),
    );
    assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /git log код 128 fatal: отказ log/);
    assert.ok(!spy.calls.includes("tag -a"), "тег не ставится");
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.14.0"])).code, 0, "тега нет");
    const after = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(after.status, "planned");
    assert.equal(after.tag, null, "метка «в процессе» снята");
  } finally {
    await s.app.close();
  }
});

test("релиз: запись released упала, а git tag -d не снял тег — 409 «удалите руками», метка остаётся, повтор принимает свой тег", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.12", title: "Не снялся" })).body);
    s.db.exec(
      "CREATE TRIGGER roadmap_fail BEFORE UPDATE OF status ON roadmap_items WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'диск полон'); END",
    );
    const spy = gitFailing("tag -d");
    const logged = t.mock.method(console, "error", () => {});
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) =>
        e instanceof BoardError &&
        e.code === "conflict" &&
        /^Версия 0\.12 не записана как выпущенная, а тег v0\.12\.0 снять не удалось \(git tag -d, код 128\) — удалите его руками$/.test(e.message),
    );
    assert.match(String(logged.mock.calls.at(-1)?.arguments[0]), /fatal: отказ tag -d/);
    logged.mock.restore();
    assert.deepEqual(spy.calls.filter((c) => c.startsWith("tag")), ["tag -a", "tag -d"]);
    assertTimeouts(spy);
    assert.equal((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.12.0"])).code, 0, "тег остался");
    const mid = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(mid.status, "planned");
    assert.equal(mid.tag, "v0.12.0", "метка «в процессе» остаётся — тег свой");

    s.db.exec("DROP TRIGGER roadmap_fail");
    const ok = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.item.status, "released");
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.12.0"])).stdout.trim(), ok.body.item.changelog.trim());
  } finally {
    await s.app.close();
  }
});

test("релиз: процесс упал между тегом и записью released — повтор принимает свой тег и выпускает версию", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.4", title: "Сбой" })).body);
    // состояние после падения: метка «в процессе» в базе и тег в репозитории (старое сообщение, не на main)
    s.db.prepare("UPDATE roadmap_items SET tag = 'v0.4.0' WHERE id = ?").run(ver.id);
    await gitOk(dir, ["tag", "-a", "v0.4.0", "-m", "недописанный релиз", "task/x"]);
    const mid = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(mid.status, "planned");
    assert.equal(mid.tag, "v0.4.0");

    const ok = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const item = RoadmapItemSchema.parse(ok.body.item);
    assert.equal(item.status, "released");
    assert.equal(item.tag, "v0.4.0");
    // тег переставлен: на main, сообщение — changelog записанного релиза
    assert.equal((await gitOk(dir, ["rev-parse", "v0.4.0^{commit}"])).stdout.trim(), (await gitOk(dir, ["rev-parse", "main"])).stdout.trim());
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.4.0"])).stdout.trim(), item.changelog.trim());
    assert.deepEqual(await subjects(dir), ["init"], "свой тег уже стоял — CHANGELOG.md не пишется");

    // упал после метки, до тега: тега нет — релиз идёт обычным путём
    const v3 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "До тега" })).body);
    s.db.prepare("UPDATE roadmap_items SET tag = 'v0.3.0' WHERE id = ?").run(v3.id);
    const ok3 = await s.req("POST", `${s.base}/${v3.id}/release`, {});
    assert.equal(ok3.status, 200, JSON.stringify(ok3.body));
    assert.equal((await gitOk(dir, ["cat-file", "-t", "v0.3.0"])).stdout.trim(), "tag");
    assert.equal(await subject(dir, "v0.3.0"), "Release v0.3.0", "тега не было — обычный путь с коммитом записи");

    // чужой тег без метки в базе — по-прежнему отказ, тег не тронут
    await gitOk(dir, ["tag", "-a", "v0.2.0", "-m", "руками", "task/x"]);
    const v2 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.2", title: "Чужой" })).body);
    const clash = await s.req("POST", `${s.base}/${v2.id}/release`, {});
    assert.equal(clash.status, 409);
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.2.0"])).stdout.trim(), "руками");
    assert.equal(RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${v2.id}`)).body).tag, null);
  } finally {
    await s.app.close();
  }
});

test("релиз: ключ X.Y даёт тег vX.Y.0, ключ X.Y.Z — vX.Y.Z", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const a = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.3", title: "А" })).body);
    const b = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "2.0.1", title: "Б" })).body);
    assert.equal((await s.req("POST", `${s.base}/${a.id}/release`, {})).body.tag, "v0.3.0");
    assert.equal((await s.req("POST", `${s.base}/${b.id}/release`, {})).body.tag, "v2.0.1");
    assert.equal((await gitOk(dir, ["cat-file", "-t", "v0.3.0"])).stdout.trim(), "tag");
    assert.equal((await gitOk(dir, ["cat-file", "-t", "v2.0.1"])).stdout.trim(), "tag");
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.3"])).code, 0);
  } finally {
    await s.app.close();
  }
});

test("релиз: уже поставленный тег из истории main принимается, не переставляется, сообщение — в changelog", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    await gitOk(dir, ["tag", "-a", "--cleanup=verbatim", "v0.1.0", "-m", "## v0.1 из тега\n\nруками", "main"]);
    const before = (await gitOk(dir, ["rev-parse", "refs/tags/v0.1.0"])).stdout.trim();
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.1", title: "Опора" })).body);
    const ok = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.tag, "v0.1.0");
    const item = RoadmapItemSchema.parse(ok.body.item);
    assert.equal(item.status, "released");
    assert.equal(item.tag, "v0.1.0");
    assert.ok(item.released_at);
    assert.equal(item.changelog.trim(), "## v0.1 из тега\n\nруками");
    assert.equal((await gitOk(dir, ["rev-parse", "refs/tags/v0.1.0"])).stdout.trim(), before, "тег не переставлен");

    // тег без сообщения (лёгкий) — changelog собирается как обычно
    await gitOk(dir, ["tag", "v0.2.0", "main"]);
    const v2 = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.2", title: "Лёгкий" })).body);
    const ok2 = await s.req("POST", `${s.base}/${v2.id}/release`, {});
    assert.equal(ok2.status, 200, JSON.stringify(ok2.body));
    assert.equal(ok2.body.item.tag, "v0.2.0");
    assert.match(ok2.body.item.changelog, /^## 0\.2\.0 — \d{2}\.\d{2}\.\d{4}\n\n\*\*Лёгкий\.\*\*\n/);
  } finally {
    await s.app.close();
  }
});

test("релиз: метка «в процессе» пишется в базу до git tag", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.1", title: "Метка" })).body);
    // журнал записей тега; запись released падает — её строка в журнале откатывается вместе с ней,
    // так что «v0.1» в журнале — это отдельная метка, записанная раньше, а null — её снятие после отказа
    s.db.exec("CREATE TABLE seen (tag TEXT)");
    s.db.exec("CREATE TRIGGER roadmap_seen AFTER UPDATE OF tag ON roadmap_items BEGIN INSERT INTO seen VALUES (NEW.tag); END");
    s.db.exec(
      "CREATE TRIGGER roadmap_fail BEFORE UPDATE OF status ON roadmap_items WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'диск полон'); END",
    );
    // в момент запуска git tag метка уже в базе, а тега ещё нет
    let atTag: { tag: string | null; status: string; tagged: number } | undefined;
    const spy = gitSpy({
      before: async (op) => {
        if (op !== "tag -a") return;
        const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
        atTag = { tag: cur.tag, status: cur.status, tagged: (await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.1.0"])).code };
      },
    });
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) => e instanceof Error && /диск полон/.test(e.message),
    );
    assert.deepEqual(atTag, { tag: "v0.1.0", status: "planned", tagged: 1 }, "метка записана до git tag");
    assert.deepEqual(spy.calls.filter((c) => c.startsWith("tag")), ["tag -a", "tag -d"]);
    assert.deepEqual(s.db.prepare("SELECT tag FROM seen").all().map((r) => r.tag), ["v0.1.0", null], "метка снята после отказа");
    assert.equal(RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body).tag, null);
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.1.0"])).code, 0, "тег снят");
  } finally {
    await s.app.close();
  }
});

test("релиз: задача, привязанная пока ждём git, попадает в проверку невлитых и в changelog", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.5", title: "Гонка" })).body);
    const ms = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "milestone", parent_id: ver.id, title: "веха" })).body);
    s.task("SPR-1-SERVER-OPEN", "Сервис: не влита");
    s.task("SPR-1-WEB-LATE", "Сайт: влита поздно");
    s.set("SPR-1-WEB-LATE", { status: "done", merged: "2026-11-30 12:00" });
    const now = NOW;

    // невлитая задача привязана после старта релиза (функция уже ждёт git) — релиз отказывает, тега нет
    const p1 = releaseVersion(s.db, s.pid, ver.id, { time: now });
    setRoadmapTasks(s.db, s.pid, ms.id, ["SPR-1-SERVER-OPEN"], now);
    await assert.rejects(p1, (e: unknown) => e instanceof BoardError && e.code === "conflict" && /SPR-1-SERVER-OPEN/.test(e.message));
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.5.0"])).code, 0, "тега нет");
    assert.equal(RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body).status, "planned");

    // влитая задача привязана во время ожидания — она в changelog и в сообщении тега
    setRoadmapTasks(s.db, s.pid, ms.id, [], now);
    const p2 = releaseVersion(s.db, s.pid, ver.id, { time: now });
    setRoadmapTasks(s.db, s.pid, ms.id, ["SPR-1-WEB-LATE"], now);
    const r = await p2;
    assert.equal(r.item.status, "released");
    assert.match(r.item.changelog, /Сайт: влита поздно \(SPR-1-WEB-LATE\)/);
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.5.0"])).stdout.trim(), r.item.changelog.trim());
  } finally {
    await s.app.close();
  }
});

test("релиз: состав сменился во время git tag — сверка в транзакции записи отказывает, тег и метка сняты", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.5", title: "Гонка" })).body);
    const ms = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "milestone", parent_id: ver.id, title: "веха" })).body);
    s.task("SPR-1-WEB-LATE", "Сайт: влита поздно");
    s.set("SPR-1-WEB-LATE", { status: "done", merged: "2026-11-30 12:00" });
    // влитая задача привязана, пока идёт сам git tag: тег уже с сообщением без неё
    const spy = gitSpy({ after: (op) => void (op === "tag -a" && setRoadmapTasks(s.db, s.pid, ms.id, ["SPR-1-WEB-LATE"], NOW)) });
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /Состав версии 0\.5 изменился во время релиза/.test(e.message),
    );
    assert.deepEqual(spy.calls.filter((c) => c.startsWith("tag")), ["tag -a", "tag -d"]);
    assert.notEqual((await git(dir, ["rev-parse", "-q", "--verify", "refs/tags/v0.5.0"])).code, 0, "тег снят");
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.equal(cur.status, "planned");
    assert.equal(cur.tag, null);

    // повтор выпускает версию уже с новой задачей
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW });
    assert.match(r.item.changelog, /SPR-1-WEB-LATE/);
  } finally {
    await s.app.close();
  }
});

test("релиз: ключ версии сменился, пока ждём git, — отказ без тега и метки", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.5", title: "Ключ" })).body);
    let renamed = false;
    const spy = gitSpy({
      after: async (op) => {
        if (op !== "rev-parse" || renamed) return;
        renamed = true;
        assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { key: "0.5.1" })).status, 200);
      },
    });
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /Ключ версии сменился во время релиза \(0\.5 → 0\.5\.1\)/.test(e.message),
    );
    assert.ok(!spy.calls.some((c) => c.startsWith("tag")), spy.calls.join(", "));
    assert.equal((await gitOk(dir, ["tag", "-l"])).stdout.trim(), "");
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.deepEqual([cur.status, cur.tag], ["planned", null]);
  } finally {
    await s.app.close();
  }
});

test("релиз: ключ версии сменился, пока релиз ждал замок, — отказ под замком до коммита раздела, main не сдвинут, тега и метки нет", async (t) => {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.5", title: "Ключ под замком" })).body);
    const before = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    let renamed = false;
    // первые rev-parse и обе проверки ключа до замка проходят; ключ меняется, пока релиз ждёт очередь слияния
    const serialize = async <T,>(job: () => Promise<T>): Promise<T> => {
      renamed = true;
      assert.equal((await s.req("PATCH", `${s.base}/${ver.id}`, { key: "0.5.1" })).status, 200);
      return job();
    };
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, serialize }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /Ключ версии сменился во время релиза \(0\.5 → 0\.5\.1\)/.test(e.message),
    );
    assert.equal(renamed, true, "смена ключа случилась под замком");
    assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), before, "раздел не закоммичен");
    assert.equal(await shown(dir, "main", "CHANGELOG.md"), CHANGELOG_BEFORE);
    assert.equal((await gitOk(dir, ["tag", "-l"])).stdout.trim(), "");
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.deepEqual([cur.key, cur.status, cur.tag], ["0.5.1", "planned", null]);
  } finally {
    await s.app.close();
  }
});

/** Версия 0.6 с одной влитой задачей и CHANGELOG.md на main; serialize делает change, пока релиз ждёт замок. */
async function lockedSetup(t: { after: (fn: () => void) => void }) {
  const dir = await repo(t);
  await commitOnMain(t, dir, "CHANGELOG.md", CHANGELOG_BEFORE);
  const s = api(dir);
  const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.6", title: "Под замком" })).body);
  s.task("SPR-1-SERVER-BACK", "Сервис: откат слияния");
  await s.req("PUT", `${s.base}/${ver.id}/tasks`, { tasks: ["SPR-1-SERVER-BACK"] });
  s.set("SPR-1-SERVER-BACK", { status: "done", merged: "2026-11-30 11:00" });
  const before = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
  let changed = false;
  const lockWith = (change: () => void | Promise<void>) => async <T,>(job: () => Promise<T>): Promise<T> => {
    await change();
    changed = true;
    return job();
  };
  const untouched = async (status = "planned", mark: string | null = null) => {
    assert.equal(changed, true, "условие сменилось под замком");
    assert.equal((await gitOk(dir, ["rev-parse", "main"])).stdout.trim(), before, "раздел не закоммичен");
    assert.equal(await shown(dir, "main", "CHANGELOG.md"), CHANGELOG_BEFORE);
    assert.equal((await gitOk(dir, ["tag", "-l"])).stdout.trim(), "", "тега нет");
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.deepEqual([cur.status, cur.tag], [status, mark]);
  };
  return { dir, s, ver, before, lockWith, untouched };
}

test("релиз: задача стала невлитой, пока релиз ждал замок, без force — 409 до коммита раздела, main и тег не тронуты, метки нет", async (t) => {
  const { s, ver, lockWith, untouched } = await lockedSetup(t);
  try {
    const serialize = lockWith(() => s.set("SPR-1-SERVER-BACK", { status: "work", merged: null }));
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, serialize }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /В версии 0\.6 есть невлитые задачи: SPR-1-SERVER-BACK\. Релиз без них — force: true/.test(e.message),
    );
    await untouched();
  } finally {
    await s.app.close();
  }
});

test("релиз: задача стала невлитой, пока релиз ждал замок, с force — релиз идёт, задача в forced и не в разделе", async (t) => {
  const { dir, s, ver, before, lockWith } = await lockedSetup(t);
  try {
    const serialize = lockWith(() => s.set("SPR-1-SERVER-BACK", { status: "work", merged: null }));
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, force: true, serialize });
    assert.equal(r.item.status, "released");
    assert.deepEqual(r.forced, ["SPR-1-SERVER-BACK"]);
    assert.doesNotMatch(r.item.changelog, /SPR-1-SERVER-BACK/);
    assert.match(r.item.changelog, /Влитых задач нет\./);
    const head = (await gitOk(dir, ["rev-parse", "main"])).stdout.trim();
    assert.notEqual(head, before, "раздел закоммичен");
    assert.ok((await shown(dir, "main", "CHANGELOG.md")).includes(r.item.changelog), "в файле — раздел по составу под замком");
    assert.equal((await gitOk(dir, ["rev-parse", "v0.6.0^{commit}"])).stdout.trim(), head);
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.6.0"])).stdout.trim(), r.item.changelog.trim());
  } finally {
    await s.app.close();
  }
});

test("релиз: версию выпустили, пока релиз ждал замок, — 409 «уже выпущена» до коммита раздела, тега нет", async (t) => {
  const { s, ver, lockWith, untouched } = await lockedSetup(t);
  try {
    const serialize = lockWith(() => {
      s.db.prepare("UPDATE roadmap_items SET status = 'released' WHERE id = ?").run(ver.id);
    });
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, serialize }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /Версия 0\.6 уже выпущена/.test(e.message),
    );
    await untouched("released", "v0.6.0"); // выпущенную запись чужого релиза метка не снимает
  } finally {
    await s.app.close();
  }
});

test("релиз: основная ветка пропала, пока релиз ждал замок, — 409 «не закоммичен», тега нет, метка снята", async (t) => {
  const { dir, s, ver, lockWith } = await lockedSetup(t);
  try {
    const serialize = lockWith(() => gitOk(dir, ["branch", "-m", "main", "trunk"]).then(() => undefined));
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, serialize }),
      (e: unknown) => e instanceof BoardError && e.code === "conflict" && /Раздел v0\.6\.0 в CHANGELOG\.md не закоммичен/.test(e.message),
    );
    assert.equal((await gitOk(dir, ["tag", "-l"])).stdout.trim(), "");
    assert.equal(await shown(dir, "trunk", "CHANGELOG.md"), CHANGELOG_BEFORE);
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.deepEqual([cur.status, cur.tag], ["planned", null]);
  } finally {
    await s.app.close();
  }
});

test("релиз: свой тег уже стоит, а основная ветка пропала, пока релиз ждал замок, — 400 «Нет основной ветки», тег не переставлен", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.4", title: "Пропажа" })).body);
    s.db.prepare("UPDATE roadmap_items SET tag = 'v0.4.0' WHERE id = ?").run(ver.id);
    await gitOk(dir, ["tag", "-a", "v0.4.0", "-m", "недописанный релиз", "task/x"]);
    const tagged = (await gitOk(dir, ["rev-parse", "v0.4.0^{commit}"])).stdout.trim();
    let renamed = false;
    const serialize = async <T,>(job: () => Promise<T>): Promise<T> => {
      await gitOk(dir, ["branch", "-m", "main", "trunk"]);
      renamed = true;
      return job();
    };
    await assert.rejects(
      releaseVersion(s.db, s.pid, ver.id, { time: NOW, serialize }),
      (e: unknown) => e instanceof BoardError && e.code === "bad_request" && /^Нет основной ветки main$/.test(e.message),
    );
    assert.equal(renamed, true);
    assert.equal((await gitOk(dir, ["rev-parse", "v0.4.0^{commit}"])).stdout.trim(), tagged, "тег не переставлен");
    assert.equal((await gitOk(dir, ["tag", "-l", "--format=%(contents)", "v0.4.0"])).stdout.trim(), "недописанный релиз");
    const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
    assert.deepEqual([cur.status, cur.tag], ["planned", "v0.4.0"], "метка своего тега остаётся для повтора");
  } finally {
    await s.app.close();
  }
});

test("релиз: второй релиз той же версии, пока идёт первый, — 409 и метку первого не трогает", async (t) => {
  const dir = await repo(t);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "0.5", title: "Двое" })).body);
    let second: { status: number; message: string; markAfter: string | null } | undefined;
    const spy = gitSpy({
      before: async (op) => {
        if (op !== "tag -a" || second) return;
        const r = await s.req("POST", `${s.base}/${ver.id}/release`, {});
        const cur = RoadmapItemSchema.parse((await s.req("GET", `${s.base}/${ver.id}`)).body);
        second = { status: r.status, message: r.body.message, markAfter: cur.tag };
      },
    });
    const r = await releaseVersion(s.db, s.pid, ver.id, { time: NOW, git: spy.run });
    assert.deepEqual(second, { status: 409, message: "Релиз этой версии уже идёт: дождитесь его окончания", markAfter: "v0.5.0" });
    assert.equal(spy.calls.filter((c) => c === "tag -a").length, 1, "второй релиз git не звал");
    assert.equal(r.item.status, "released");
    // замок снят: повтор — обычный отказ «уже выпущена», а не «уже идёт»
    const again = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(again.status, 409);
    assert.match(again.body.message, /уже выпущена/);
  } finally {
    await s.app.close();
  }
});

test("релиз: нет основной ветки — понятная ошибка, тега нет", async (t) => {
  const dir = await repo(t);
  await gitOk(dir, ["branch", "-m", "main", "trunk"]);
  const s = api(dir);
  try {
    const ver = RoadmapItemSchema.parse((await s.req("POST", s.base, { kind: "version", key: "1.0", title: "Устойчивая" })).body);
    const r = await s.req("POST", `${s.base}/${ver.id}/release`, {});
    assert.equal(r.status, 400);
    assert.match(JSON.stringify(r.body), /Нет основной ветки main/);
    assert.equal((await gitOk(dir, ["tag", "-l"])).stdout.trim(), "");
  } finally {
    await s.app.close();
  }
});

test("changelog: заголовок «## X.Y.Z — ДД.ММ.ГГГГ», строка темы с целью и без, порядок при одном времени — по ID", () => {
  const base = {
    id: 1, project_id: 1, parent_id: null, kind: "version" as const, due: null, status: "planned" as const,
    done_when: [], position: 0, tag: null, released_at: null, changelog: "", created: "2026-11-30 10:00:00", updated: "2026-11-30 10:00:00",
  };
  const v03 = RoadmapItemSchema.parse({ ...base, key: "0.3", title: "Идея до релиза", goal: "от обсуждения к тегу" });
  const cl03 = buildChangelog(v03, [], "2026-12-01 10:00:00");
  assert.equal(cl03, "## 0.3.0 — 01.12.2026\n\n**Идея до релиза.** от обсуждения к тегу\n\nВлитых задач нет.\n");

  const v03NoGoal = RoadmapItemSchema.parse({ ...base, key: "0.3.1", title: "Идея до релиза", goal: "" });
  const clNoGoal = buildChangelog(v03NoGoal, [], "2026-12-01 10:00:00");
  assert.equal(clNoGoal, "## 0.3.1 — 01.12.2026\n\n**Идея до релиза.**\n\nВлитых задач нет.\n");

  const ver = RoadmapItemSchema.parse({ ...base, key: "0.5", title: "T", goal: "" });
  const at = "2026-11-30 11:00";
  const cl = buildChangelog(
    ver,
    [
      { id: "SPR-1-SERVER-B", title: "b", area: "SERVER", status: "done", merged: at, cost: 0 },
      { id: "SPR-1-SERVER-A", title: "a", area: "SERVER", status: "done", merged: at, cost: 0 },
    ],
    "2026-11-30 15:00:00",
  );
  assert.match(cl, /^## 0\.5\.0 — 30\.11\.2026\n\n\*\*T\.\*\*\n/);
  assert.ok(cl.indexOf("(SPR-1-SERVER-A)") < cl.indexOf("(SPR-1-SERVER-B)"), cl);

  const blankGoal = RoadmapItemSchema.parse({ ...base, key: "0.6", title: "T", goal: " \n\t " });
  assert.equal(buildChangelog(blankGoal, [], "2026-12-01 10:00:00"), "## 0.6.0 — 01.12.2026\n\n**T.**\n\nВлитых задач нет.\n");
});

test("changelog: переводы строк и «## » в цели, названии версии и задач схлопываются — повторная вставка не оставляет хвост", () => {
  const base = {
    id: 1, project_id: 1, parent_id: null, kind: "version" as const, due: null, status: "planned" as const,
    done_when: [], position: 0, tag: null, released_at: null, changelog: "", created: "2026-11-30 10:00:00", updated: "2026-11-30 10:00:00",
  };
  const ver = RoadmapItemSchema.parse({
    ...base, key: "0.3", title: "Идея\n## 0.1.0", goal: "первая строка\n\n## 0.2.0 — 29.11.2026\nхвост",
  });
  const tasks = [{ id: "SPR-1-SERVER-A", title: "a\r\n## 9.9.9", area: "SERVER", status: "done" as const, merged: "2026-11-30 11:00", cost: 0 }];
  const cl = buildChangelog(ver, tasks, "2026-12-01 10:00:00");
  assert.equal(
    cl,
    "## 0.3.0 — 01.12.2026\n\n**Идея ## 0.1.0.** первая строка ## 0.2.0 — 29.11.2026 хвост\n\n### Сервис\n\n- a ## 9.9.9 (SPR-1-SERVER-A)\n",
  );
  assert.deepEqual(cl.split("\n").filter((l) => l.startsWith("## ")), ["## 0.3.0 — 01.12.2026"]);

  const existing = "# Список изменений\n\n## Не выпущено\n\n## 0.2.0 — 29.11.2026\n\nВторая.\n";
  const once = insertChangelogSection(existing, cl);
  assert.equal(insertChangelogSection(once, cl), once, "повтор не дублирует части раздела");
  assert.equal(once.split("\n").filter((l) => l.startsWith("## 0.2.0")).length, 1);
});

// ---------- импорт ----------

test("импорт ROADMAP.md (образец test/fixtures): версии 0.1–1.0 и пункты «Готово, когда», повторный импорт без дублей", async (t) => {
  const dir = tmp(t, "sheberhana-roadmap-md-");
  const copy = path.join(dir, "ROADMAP.md");
  fs.copyFileSync(ROADMAP_MD, copy);
  const markdown = fs.readFileSync(copy, "utf8");
  const s = api();
  try {
    const first = await s.req("POST", `${s.base}/import`, { markdown });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const keys = ["0.1", "0.2", "0.3", "0.4", "0.5", "0.6", "0.7", "0.8", "0.9", "1.0"];
    for (const k of keys) assert.ok(first.body.created.includes(k), `нет версии ${k}`);
    assert.deepEqual(first.body.updated, []);

    const tree = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body);
    const v01 = tree.versions.find((v) => v.key === "0.1")!;
    assert.equal(v01.title, "Опора");
    assert.equal(v01.goal, "закрыть спринт и завести версии");
    assert.ok(v01.done_when.length >= 2, JSON.stringify(v01.done_when));
    assert.match(v01.done_when[0]!.text, /GET \/api\/health/);
    assert.ok(v01.done_when.every((d) => !d.done && !d.text.includes(";")));
    for (const k of keys) {
      const v = tree.versions.find((x) => x.key === k)!;
      assert.ok(v.done_when.length > 0, `у ${k} нет «Готово, когда»`);
    }
    assert.deepEqual(tree.versions.slice(0, keys.length).map((v) => v.key), keys);

    // отметка владельца переживает повторный импорт; дублей нет
    const marked = v01.done_when.map((d, i) => ({ text: d.text, done: i === 0 }));
    await s.req("PATCH", `${s.base}/${v01.id}`, { done_when: marked });
    const again = await s.req("POST", `${s.base}/import`, { markdown });
    assert.deepEqual(again.body, { created: [], updated: [] });
    const tree2 = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body);
    assert.equal(tree2.versions.length, tree.versions.length);
    assert.equal(tree2.versions.find((v) => v.key === "0.1")!.done_when[0]!.done, true);

    // правка темы в тексте — обновление той же версии
    const edited = markdown.replace("### v0.1 «Опора»", "### v0.1 «Фундамент»");
    assert.deepEqual((await s.req("POST", `${s.base}/import`, { markdown: edited })).body, { created: [], updated: ["0.1"] });
    assert.equal(RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).versions.find((v) => v.key === "0.1")!.title, "Фундамент");

    // правка описания и «Готово, когда» в тексте — обновление; отметка совпавшего пункта сохраняется, новый — не отмечен
    // пункт v0.1 многострочный: дописываем в его последнюю строку (первое вхождение после заголовка v0.1)
    const v01Line = edited.split("\n").find((l) => l.startsWith("### v0.1 "))!;
    const at01 = edited.indexOf(v01Line);
    const tail = "пунктов старше суток.";
    const tailAt = edited.indexOf(tail, at01);
    assert.ok(tailAt > at01 && tailAt < edited.indexOf("### v0.2"), "последняя строка «Готово, когда» v0.1 найдена");
    const edited2 =
      edited.slice(0, at01) +
      "### v0.1 «Фундамент» — новое описание" +
      edited.slice(at01 + v01Line.length, tailAt) +
      "пунктов старше суток; новый пункт." +
      edited.slice(tailAt + tail.length);
    assert.deepEqual((await s.req("POST", `${s.base}/import`, { markdown: edited2 })).body, { created: [], updated: ["0.1"] });
    const v01b = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).versions.find((v) => v.key === "0.1")!;
    assert.equal(v01b.goal, "новое описание");
    assert.equal(v01b.done_when[0]!.done, true, JSON.stringify(v01b.done_when));
    assert.deepEqual(v01b.done_when.at(-1), { text: "новый пункт", done: false });
    assert.equal(v01b.done_when.length, v01.done_when.length + 1);
    assert.deepEqual((await s.req("POST", `${s.base}/import`, { markdown: edited2 })).body, { created: [], updated: [] });

    assert.deepEqual((await s.req("POST", `${s.base}/import`, { markdown: "" })).body, { created: [], updated: [] });

    // пункт «Готово, когда» длиннее предела — 400 целиком, ничего не записано (а не тихая потеря при чтении)
    const long = `### v2.0 «Дальше»\n- Готово, когда: ${"я".repeat(1001)}\n### v2.1 «Ещё»\n- Готово, когда: коротко\n`;
    const bad = await s.req("POST", `${s.base}/import`, { markdown: long });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.match(JSON.stringify(bad.body), /2\.0.*done_when/);
    const keysAfter = RoadmapTreeSchema.parse((await s.req("GET", s.base)).body).versions.map((v) => v.key);
    assert.ok(!keysAfter.includes("2.0") && !keysAfter.includes("2.1"), keysAfter.join(", "));
    assert.ok(s.audit().some((a) => a.action === "roadmap.import"));
    assert.equal(fs.readFileSync(ROADMAP_MD, "utf8"), markdown, "исходный ROADMAP.md не тронут");
  } finally {
    await s.app.close();
  }
});
