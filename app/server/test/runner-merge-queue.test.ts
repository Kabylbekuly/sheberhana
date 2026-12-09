import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, KB_OWNER } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { getPage, insertPage, listVersions } from "../src/db/kb.ts";
import { kbOutDir } from "../src/kb/upkeep.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { gitOk } from "../src/git/exec.ts";
import { branchExists, ensureTaskWorktree, headSha } from "../src/git/worktree.ts";
import { createMergeQueue } from "../src/runner/merge-queue.ts";

const T0 = "2026-11-25 10:00";

async function makeRepo(t: { after: (fn: () => void) => void }): Promise<string> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-mq-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "base\n");
  await gitOk(repo, ["add", "."]);
  await gitOk(repo, ["commit", "-q", "-m", "first"]);
  return repo;
}

async function taskCommit(repo: string, id: string, file: string, content: string): Promise<void> {
  const r = await ensureTaskWorktree(repo, id);
  fs.mkdirSync(path.dirname(path.join(r.path, file)), { recursive: true });
  fs.writeFileSync(path.join(r.path, file), content);
  await gitOk(r.path, ["add", "."]);
  await gitOk(r.path, ["commit", "-q", "-m", "work " + id]);
}

async function setup(t: { after: (fn: () => void) => void }) {
  const repo = await makeRepo(t);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo }), T0);
  const board = createBoard({ db, bus: new EventBus(), now: () => T0 });
  const queue = createMergeQueue({ db, board });
  const pid = p.id;
  // задача доводится до done без проверки (force)
  const toDone = async (id: string, extra: Record<string, unknown> = {}) => {
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача " + id, scope: [`src/${id}.ts`], ...extra }));
    board.take(pid, id, "dev-1");
    await board.done(pid, id, { force: true, review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: true, output: "" }) } });
  };
  const texts = (id: string) => listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
  return { repo, db, pid, board, queue, toDone, texts };
}

test("две задачи правят один файл: первая влита, вторая возвращена в new", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "shared.txt", "one\n");
  await taskCommit(s.repo, "SPR-1-X-T2", "shared.txt", "two\n");
  await s.toDone("SPR-1-X-T1");
  await s.toDone("SPR-1-X-T2");

  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => [r.id, r.result]), [["SPR-1-X-T1", "merged"], ["SPR-1-X-T2", "bounced"]]);
  assert.equal(res[0]!.sha, await headSha(s.repo, true));

  const t1 = getTask(s.db, s.pid, "SPR-1-X-T1")!;
  assert.equal(t1.status, "done");
  assert.equal(t1.merged, await headSha(s.repo, true));
  assert.ok(s.texts("SPR-1-X-T1").some((x) => x.startsWith("sheber · влита в main (коммит ")));

  const t2 = getTask(s.db, s.pid, "SPR-1-X-T2")!;
  assert.equal(t2.status, "new");
  assert.ok(!t2.merged);
  assert.ok(await branchExists(s.repo, "task/SPR-1-X-T2"));
  const last = s.texts("SPR-1-X-T2").at(-1)!;
  assert.match(last, /^sheber · СЛИЯНИЕ НЕ ПРОШЛО: конфликт с основной веткой \(/);
  assert.match(last, /git merge main/);
});

test("задача на доверии (без галочки «Тесты»): очередь слияния тестов не гоняет — падающий check не мешает влить", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1", { check: "false" });
  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res[0]!.result, "merged");
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T1")!.merged, await headSha(s.repo, true));
});

test("check_fast проекта задан: слияние всё равно гоняет полный check и возвращает задачу", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { check_fast: "true" });
  await taskCommit(s.repo, "SPR-1-X-T1", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1", { check: "false", strict_tests: true });
  const before = await headSha(s.repo);

  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res[0]!.result, "bounced");
  assert.equal(await headSha(s.repo), before);
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T1")!.status, "new");
});

test("проверка не проходит: возврат, основная ветка не меняется", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1", { check: "false", strict_tests: true });
  const before = await headSha(s.repo);

  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res[0]!.result, "bounced");
  assert.equal(await headSha(s.repo), before);
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T1")!.status, "new");
  assert.match(s.texts("SPR-1-X-T1").at(-1)!, /СЛИЯНИЕ НЕ ПРОШЛО: после слияния с основной веткой проверка не проходит\./);
});

test("проверка не проходит: в журнале — какие тесты упали и конец вывода", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "b.txt", "b\n");
  const check = `printf '✔ ok one (1ms)\\n✖ форма: занятый ID (20012ms)\\n${"строка\\n".repeat(60)}ℹ fail 1\\n'; exit 1`;
  await s.toDone("SPR-1-X-T1", { check, strict_tests: true });

  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res[0]!.result, "bounced");
  const texts = s.texts("SPR-1-X-T1");
  assert.match(texts.at(-2)!, /СЛИЯНИЕ НЕ ПРОШЛО: после слияния/);
  const note = texts.at(-1)!;
  assert.match(note, /^sheber · проверка при слиянии не прошла — упали: форма: занятый ID\n/);
  assert.match(note, /конец вывода проверки:\n[\s\S]*ℹ fail 1$/);
});

test("два одновременных mergeAll не сливают одну задачу дважды", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "a.txt", "a\n");
  await taskCommit(s.repo, "SPR-1-X-T2", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1");
  await s.toDone("SPR-1-X-T2");

  const [r1, r2] = await Promise.all([s.queue.mergeAll(s.pid), s.queue.mergeAll(s.pid)]);
  assert.deepEqual(r1.map((r) => [r.id, r.result]), [["SPR-1-X-T1", "merged"], ["SPR-1-X-T2", "merged"]]);
  assert.deepEqual(r2, []);
  const merges = (await gitOk(s.repo, ["log", "--merges", "--format=%s"])).stdout.trim().split("\n");
  assert.equal(merges.length, 2);
  const events = s.texts("SPR-1-X-T1").filter((x) => x.includes("влита в"));
  assert.equal(events.length, 1);
});

test("папка проекта на другой ветке с правками: влито в main, в журнале — на какой ветке папка", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1");
  await gitOk(s.repo, ["checkout", "-q", "-b", "batch-35"]);
  fs.writeFileSync(path.join(s.repo, "shared.txt"), "правка владельца\n");

  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => [r.id, r.result]), [["SPR-1-X-T1", "merged"]]);
  assert.equal(res[0]!.sha, (await gitOk(s.repo, ["rev-parse", "--short", "main"])).stdout.trim());
  assert.equal((await gitOk(s.repo, ["show", "main:b.txt"])).stdout, "b\n");
  assert.equal(fs.readFileSync(path.join(s.repo, "shared.txt"), "utf8"), "правка владельца\n");
  assert.equal(fs.existsSync(path.join(s.repo, "b.txt")), false);
  const texts = s.texts("SPR-1-X-T1");
  assert.ok(texts.includes("sheber · папка проекта на ветке batch-35, влито в main; рабочая копия не тронута"));
  assert.ok(texts.some((x) => x.startsWith("sheber · влита в main (коммит ")));
});

test("папка проекта на main: лишней записи о ветке папки нет", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1");
  await s.queue.mergeAll(s.pid);
  assert.ok(!s.texts("SPR-1-X-T1").some((x) => x.includes("папка проекта")));
});

test("задача без ветки получает merged: «-»", async (t) => {
  const s = await setup(t);
  await s.toDone("SPR-1-X-T1");
  const res = await s.queue.mergeAll(s.pid);
  assert.deepEqual(res.map((r) => [r.id, r.result, r.sha]), [["SPR-1-X-T1", "merged", "-"]]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T1")!.merged, "-");
});

test("mergeOne: только указанная задача; не в done — skipped", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "a.txt", "a\n");
  await taskCommit(s.repo, "SPR-1-X-T2", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1");
  await s.toDone("SPR-1-X-T2");
  const r = await s.queue.mergeOne(s.pid, "SPR-1-X-T2");
  assert.equal(r.result, "merged");
  assert.ok(!getTask(s.db, s.pid, "SPR-1-X-T1")!.merged);
  const again = await s.queue.mergeOne(s.pid, "SPR-1-X-T2");
  assert.equal(again.result, "skipped");
  const only = await s.queue.mergeAll(s.pid, "SPR-1-X-T1");
  assert.deepEqual(only.map((x) => x.id), ["SPR-1-X-T1"]);
});

test("исключение git по одной задаче даёт skipped и не останавливает остальные", async (t) => {
  const s = await setup(t);
  await taskCommit(s.repo, "SPR-1-X-T1", "a.txt", "a\n");
  await taskCommit(s.repo, "SPR-1-X-T2", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T1");
  await s.toDone("SPR-1-X-T2");
  // мешающий файл на месте будущей копии слияния: подготовка копии падает с исключением
  const mw = path.join(path.dirname(s.repo), "proj-wt", ".merge");
  fs.mkdirSync(path.dirname(mw), { recursive: true });
  fs.writeFileSync(mw, "мусор");
  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res.length, 2);
  assert.ok(res.every((r) => r.result === "skipped" && r.message !== ""));
  assert.equal(getTask(s.db, s.pid, "SPR-1-X-T1")!.status, "done");
});

test("push_after_merge: подтягивает origin перед слиянием и отправляет после; разошлись — не отправляет", async (t) => {
  const s = await setup(t);
  const remote = path.join(path.dirname(s.repo), "remote.git");
  await gitOk(path.dirname(s.repo), ["init", "-q", "--bare", "-b", "main", remote]);
  await gitOk(s.repo, ["remote", "add", "origin", remote]);
  await gitOk(s.repo, ["push", "-q", "origin", "main"]);
  updateProject(s.db, s.pid, { push_after_merge: true });

  // кто-то другой отправил коммит в origin
  const other = path.join(path.dirname(s.repo), "other");
  await gitOk(path.dirname(s.repo), ["clone", "-q", remote, other]);
  await gitOk(other, ["-c", "user.name=O", "-c", "user.email=o@x", "commit", "-q", "--allow-empty", "-m", "чужой коммит"]);
  await gitOk(other, ["push", "-q", "origin", "main"]);

  await taskCommit(s.repo, "SPR-1-X-T1", "a.txt", "a\n");
  await s.toDone("SPR-1-X-T1");
  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res[0]!.result, "merged", res[0]!.message);
  const remoteLog = (await gitOk(s.repo, ["--git-dir", remote, "log", "--format=%s", "main"])).stdout;
  assert.match(remoteLog, /^Merge task\/SPR-1-X-T1/);
  assert.match(remoteLog, /чужой коммит/);
  const notes = s.texts("SPR-1-X-T1");
  assert.ok(notes.includes("sheber · перед слиянием подтянуты новые коммиты из origin/main"), notes.join("\n"));
  assert.equal(notes.at(-1), "sheber · отправлено в origin/main");

  // разошлись: локальный коммит и чужой коммит в origin
  await gitOk(other, ["pull", "-q", "origin", "main"]);
  await gitOk(other, ["-c", "user.name=O", "-c", "user.email=o@x", "commit", "-q", "--allow-empty", "-m", "ещё чужой"]);
  await gitOk(other, ["push", "-q", "origin", "main"]);
  await gitOk(s.repo, ["commit", "-q", "--allow-empty", "-m", "локальный"]);
  await taskCommit(s.repo, "SPR-1-X-T2", "b.txt", "b\n");
  await s.toDone("SPR-1-X-T2");
  const r2 = await s.queue.mergeAll(s.pid);
  assert.equal(r2[0]!.result, "merged", r2[0]!.message);
  assert.match(s.texts("SPR-1-X-T2").at(-1)!, /^sheber · не отправлено в origin: main и origin\/main разошлись/);
  assert.doesNotMatch((await gitOk(s.repo, ["--git-dir", remote, "log", "--format=%s", "main"])).stdout, /SPR-1-X-T2/);
});

test("kb-out: применяется только после влития — новая версия «по [[ID]]»; не влита — страница и папка не тронуты", async (t) => {
  const s = await setup(t);
  const page = (title: string, sources: string[]) =>
    insertPage(s.db, {
      project_id: s.pid, parent_id: null, kind: "free", title, body: "было\n", position: 0,
      author: KB_OWNER, author_kind: "owner", created: "2026-11-25 10:00:00", sources,
    });
  const api = page("API", ["src/api"]);
  const schema = page("Схема", ["src/db"]);
  const web = page("Сайт", ["web"]);
  const write = (id: string, p: number, body: string) => {
    const dir = kbOutDir(s.repo, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${p}.md`), `---\npage: ${p}\nversion: 1\n---\n${body}`);
    return dir;
  };

  // задача, которую слияние возвращает: kb-out лежит до влития
  await taskCommit(s.repo, "SPR-1-X-T1", "src/api/a.ts", "a\n");
  const kept = write("SPR-1-X-T1", api.id, "стало\n");
  await s.toDone("SPR-1-X-T1", { check: "false", strict_tests: true });
  assert.equal((await s.queue.mergeAll(s.pid))[0]!.result, "bounced");
  assert.equal(getPage(s.db, api.id)!.version, 1);
  assert.ok(fs.existsSync(kept));

  // влитая задача: правка API применена, «Схема» с затронутыми источниками без правки — устарела
  await taskCommit(s.repo, "SPR-1-X-T2", "src/api/b.ts", "b\n");
  await taskCommit(s.repo, "SPR-1-X-T2", "src/db/m.ts", "m\n");
  const dir = write("SPR-1-X-T2", api.id, "стало\n");
  await s.toDone("SPR-1-X-T2");
  assert.equal(getPage(s.db, api.id)!.version, 1, "до влития правки нет");
  const res = await s.queue.mergeOne(s.pid, "SPR-1-X-T2");
  assert.equal(res.result, "merged", res.message);

  const a = getPage(s.db, api.id)!;
  assert.equal(a.version, 2);
  assert.equal(a.body, "стало\n");
  assert.equal(a.updated_by, "dev-1");
  assert.equal(listVersions(s.db, api.id)[0]!.note, "по [[SPR-1-X-T2]]");
  assert.equal(a.stale_by, undefined);
  assert.equal(getPage(s.db, schema.id)!.stale_by, "SPR-1-X-T2");
  assert.equal(getPage(s.db, web.id)!.stale_by, undefined);
  assert.ok(!fs.existsSync(dir));
  assert.ok(
    s.texts("SPR-1-X-T2").includes("sheber · база знаний после влития — обновлены: «API»; устарели (источники изменены без правки): «Схема»"),
    s.texts("SPR-1-X-T2").join("\n"),
  );
});

test("без push_after_merge слияние в origin не ходит", async (t) => {
  const s = await setup(t);
  await gitOk(s.repo, ["remote", "add", "origin", "/нет/такого"]);
  await taskCommit(s.repo, "SPR-1-X-T1", "a.txt", "a\n");
  await s.toDone("SPR-1-X-T1");
  const res = await s.queue.mergeAll(s.pid);
  assert.equal(res[0]!.result, "merged");
  assert.ok(!s.texts("SPR-1-X-T1").some((x) => x.includes("origin")));
});
