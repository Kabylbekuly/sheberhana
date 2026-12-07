import "./helpers/check-sandbox.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineEvent, Project, Task } from "@sheberhana/shared";
import { CreateProjectSchema, CreateTaskSchema, ProjectPreviewSchema } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { attachmentsPromptBlock, listAttachments, saveAttachment, shotName } from "../src/core/attachments.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";
import type { PreviewInfo, PreviewStart } from "../src/runner/preview.ts";
import { NoBrowser, shotPages, taskScreenshots, waitScreenshots, wantsScreenshots } from "../src/runner/screenshots.ts";
import type { ScreenshotDeps, ShotBrowser } from "../src/runner/screenshots.ts";

// Снимки до/после у задач сайта: браузер и предпросмотры подменяются — проверяем, что снимается, куда кладётся
// и что любой сбой шага не мешает закрыть задачу.

const tmp = (t: { after: (fn: () => void) => void }, prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

interface Fakes {
  deps: ScreenshotDeps;
  starts: PreviewStart[];
  shots: string[];
  stopped: () => number;
  closed: () => number;
}

/** Поддельные браузер и предпросмотры: снимок — байты адреса, предпросмотр «после» на 5001, «до» на 5002. */
function fakes(o: { main?: string | null; browser?: () => Promise<ShotBrowser>; shot?: (url: string) => Promise<Buffer> } = {}): Fakes {
  const starts: PreviewStart[] = [];
  const shots: string[] = [];
  let stopped = 0;
  let closed = 0;
  const info = (req: PreviewStart, port: number): PreviewInfo => ({
    key: req.key, pid: 1, task_id: req.taskId, status: "ready", url: `http://127.0.0.1:${port}`, port, started: "", log: [],
  });
  const deps: ScreenshotDeps = {
    openBrowser:
      o.browser ??
      (async () => ({
        shot: o.shot ?? (async (url) => {
          shots.push(url);
          return Buffer.from(`PNG ${url}`);
        }),
        close: async () => {
          closed++;
        },
      })),
    previews: () => ({
      start: async (req) => {
        starts.push(req);
        return info(req, req.key.endsWith("/after") ? 5001 : 5002);
      },
      stopAll: async () => {
        stopped++;
      },
    }),
    mainCwd: async () => (o.main === undefined ? "/main-checkout" : o.main),
  };
  return { deps, starts, shots, stopped: () => stopped, closed: () => closed };
}

const project = (preview: Project["preview"]): Project =>
  ({ id: 7, name: "p", path: "/repo", main_branch: "main", preview }) as unknown as Project;
const task = (area = "WEB", id = "SPR-1-WEB-X"): Task => ({ id, area }) as unknown as Task;

test("схема: pages — пути с «/», без pages читается как раньше", () => {
  assert.deepEqual(ProjectPreviewSchema.parse({ command: "dev" }), { command: "dev" });
  assert.deepEqual(ProjectPreviewSchema.parse({ command: "dev", pages: ["/", "/board"] }).pages, ["/", "/board"]);
  assert.equal(ProjectPreviewSchema.safeParse({ command: "dev", pages: ["board"] }).success, false);
});

test("страницы: pages без повторов, иначе url_path, иначе корень", () => {
  assert.deepEqual(shotPages({ command: "x", pages: ["/", "/board", "/"] }), ["/", "/board"]);
  assert.deepEqual(shotPages({ command: "x", url_path: "/today", pages: [] }), ["/today"]);
  assert.deepEqual(shotPages({ command: "x" }), ["/"]);
  assert.equal(wantsScreenshots(project({ command: "x" }), task("web")), true);
  assert.equal(wantsScreenshots(project({ command: "x" }), task("SERVER")), false);
  assert.equal(wantsScreenshots(project(null), task("WEB")), false);
});

test("две страницы: четыре вложения с подписями до/после, предпросмотры погашены, браузер закрыт", async (t) => {
  const files = tmp(t, "sheber-shots-");
  const f = fakes();
  const notes: string[] = [];
  const r = await taskScreenshots({
    project: project({ command: "dev {port}", pages: ["/", "/board"] }),
    task: task(),
    cwd: "/wt/SPR-1-WEB-X",
    filesDir: files,
    note: (s) => notes.push(s),
    deps: f.deps,
  });
  assert.equal(r.skipped, undefined);
  const names = (await listAttachments(files, 7, "SPR-1-WEB-X")).map((a) => a.name).sort();
  assert.deepEqual(names, [
    "снимок-01-root-до.png",
    "снимок-01-root-после.png",
    "снимок-02-board-до.png",
    "снимок-02-board-после.png",
  ]);
  // «до» — основная ветка (порт 5002), «после» — ветка задачи (5001)
  const dir = path.join(files, "7", "SPR-1-WEB-X");
  assert.equal(fs.readFileSync(path.join(dir, "снимок-02-board-до.png"), "utf8"), "PNG http://127.0.0.1:5002/board");
  assert.equal(fs.readFileSync(path.join(dir, "снимок-02-board-после.png"), "utf8"), "PNG http://127.0.0.1:5001/board");
  assert.deepEqual(f.starts.map((s) => s.cwd).sort(), ["/main-checkout", "/wt/SPR-1-WEB-X"]);
  assert.equal(f.stopped(), 1);
  assert.equal(f.closed(), 1);
  assert.ok(notes.some((n) => n.includes("4 файлов по 2 стр.")), notes.join("\n"));
});

test("повторный шаг заменяет прошлые снимки целиком, чужие вложения не трогает", async (t) => {
  const files = tmp(t, "sheber-shots-");
  await saveAttachment(files, 7, "SPR-1-WEB-X", "макет.png", Buffer.from("owner"));
  const run = (pages: string[]) =>
    taskScreenshots({ project: project({ command: "dev", pages }), task: task(), cwd: "/wt", filesDir: files, note: () => {}, deps: fakes().deps });
  await run(["/", "/board"]);
  await run(["/today"]);
  const names = (await listAttachments(files, 7, "SPR-1-WEB-X")).map((a) => a.name).sort();
  assert.deepEqual(names, ["макет.png", "снимок-01-today-до.png", "снимок-01-today-после.png"]);
});

test("нет Chrome — шаг пропущен с записью в журнал, вложений нет, предпросмотры не запускались", async (t) => {
  const files = tmp(t, "sheber-shots-");
  const f = fakes({ browser: async () => { throw new NoBrowser("не запустился системный Chrome: нет chrome"); } });
  const notes: string[] = [];
  const r = await taskScreenshots({ project: project({ command: "dev" }), task: task(), cwd: "/wt", filesDir: files, note: (s) => notes.push(s), deps: f.deps });
  assert.match(r.skipped ?? "", /Chrome/);
  assert.deepEqual(r.saved, []);
  assert.deepEqual(f.starts, []);
  assert.equal(f.stopped(), 1);
  assert.match(notes.join("\n"), /снимки экрана пропущены: не запустился системный Chrome/);
  assert.deepEqual(await listAttachments(files, 7, "SPR-1-WEB-X"), []);
});

test("без preview или не сайт — пропуск молча", async (t) => {
  const files = tmp(t, "sheber-shots-");
  const notes: string[] = [];
  const f = fakes();
  for (const [p, tk] of [[project(null), task()], [project({ command: "dev" }), task("SERVER")]] as const) {
    const r = await taskScreenshots({ project: p, task: tk, cwd: "/wt", filesDir: files, note: (s) => notes.push(s), deps: f.deps });
    assert.ok(r.skipped);
  }
  assert.deepEqual(notes, []);
  assert.deepEqual(f.starts, []);
});

test("основная ветка нигде не выгружена — только «после» и запись о «до»", async (t) => {
  const files = tmp(t, "sheber-shots-");
  const notes: string[] = [];
  const f = fakes({ main: null });
  const r = await taskScreenshots({ project: project({ command: "dev", pages: ["/"] }), task: task(), cwd: "/wt", filesDir: files, note: (s) => notes.push(s), deps: f.deps });
  assert.deepEqual(r.saved.map((a) => a.name), ["снимок-01-root-после.png"]);
  assert.match(notes.join("\n"), /«до» не сняты: основная ветка main нигде не выгружена/);
});

test("таймаут шага: запись в журнал, всё гасится, поздний снимок не сохраняется", async (t) => {
  const files = tmp(t, "sheber-shots-");
  const notes: string[] = [];
  let release: (b: Buffer) => void = () => {};
  const f = fakes({ shot: () => new Promise<Buffer>((r) => (release = r)) });
  const r = await taskScreenshots({
    project: project({ command: "dev" }),
    task: task(),
    cwd: "/wt",
    filesDir: files,
    note: (s) => notes.push(s),
    deps: { ...f.deps, timeoutMs: 30 },
  });
  assert.match(r.skipped ?? "", /не уложились/);
  assert.equal(f.stopped(), 1);
  assert.equal(f.closed(), 1);
  release(Buffer.from("late"));
  await new Promise((r2) => setTimeout(r2, 20));
  assert.deepEqual(await listAttachments(files, 7, "SPR-1-WEB-X"), []);
  assert.equal(notes.length, 1, notes.join("\n"));
});

test("таймаут, пока поднимались предпросмотры: поднявшиеся позже гасятся, снимков нет", async (t) => {
  const files = tmp(t, "sheber-shots-");
  const f = fakes();
  const base = f.deps.previews!();
  let stops = 0;
  let shots = 0;
  const deps: ScreenshotDeps = {
    ...f.deps,
    openBrowser: async () => ({ shot: async () => (shots++, Buffer.from("x")), close: async () => {} }),
    previews: () => ({
      start: async (req) => {
        await new Promise((r) => setTimeout(r, 60));
        return base.start(req);
      },
      stopAll: async () => {
        stops++;
      },
    }),
    timeoutMs: 20,
  };
  const r = await taskScreenshots({ project: project({ command: "dev" }), task: task(), cwd: "/wt", filesDir: files, note: () => {}, deps });
  assert.match(r.skipped ?? "", /не уложились/);
  await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(stops, 2, "finally при таймауте и ещё раз после позднего старта");
  assert.equal(shots, 0);
  assert.deepEqual(await listAttachments(files, 7, "SPR-1-WEB-X"), []);
});

test("waitScreenshots ждёт идущий шаг задачи; без шага возвращается сразу", async (t) => {
  const files = tmp(t, "sheber-shots-");
  await waitScreenshots(7, "NOPE");
  let release: (b: Buffer) => void = () => {};
  const f = fakes({ main: null, shot: () => new Promise<Buffer>((r) => (release = r)) });
  const run = taskScreenshots({ project: project({ command: "dev" }), task: task(), cwd: "/wt", filesDir: files, note: () => {}, deps: f.deps });
  let waited = false;
  const w = waitScreenshots(7, "SPR-1-WEB-X").then(() => (waited = true));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(waited, false);
  release(Buffer.from("png"));
  await run;
  await w;
  assert.equal(waited, true);
});

test("блок задания: снимки отдельным списком с подписью, вложения владельца — как раньше", () => {
  const own = attachmentsPromptBlock("/d", ["a.png"]);
  assert.match(own, /Вложения владельца/);
  assert.doesNotMatch(own, /Снимки экрана/);
  const both = attachmentsPromptBlock("/d", ["a.png", shotName(1, "/", "before"), shotName(1, "/", "after")]);
  assert.match(both, /Снимки экрана сайта/);
  assert.ok(both.includes("/d/снимок-01-root-до.png") && both.includes("/d/снимок-01-root-после.png"));
  const onlyShots = attachmentsPromptBlock("/d", [shotName(2, "/board?x=1", "after")]);
  assert.doesNotMatch(onlyShots, /Вложения владельца/);
  assert.ok(onlyShots.includes("снимок-02-board-после.png"));
});

// ── исполнитель целиком: поддельный движок закрывает задачу, проверяющий получает снимки в задании

async function workerSetup(t: { after: (fn: () => void) => void }, preview: Project["preview"]) {
  const root = tmp(t, "sheber-shots-w-");
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-30 10:00");
  if (preview) updateProject(db, p.id, { preview });
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const id = "SPR-1-WEB-SHOT";
  board.create(p.id, CreateTaskSchema.parse({ id, title: id, area: "WEB", scope: ["shared.txt"] }));
  const files = path.join(root, "files");
  const reviewerPrompts: string[] = [];
  const fake = createFakeAdapter({ delayMs: 1 });
  const engine: EngineAdapter = {
    ...fake,
    run(job: EngineJob): AsyncIterable<EngineEvent> {
      if (job.role === "reviewer") reviewerPrompts.push(job.prompt);
      return fake.run(job);
    },
  };
  const opts = (extra: Partial<WorkerOptions>): WorkerOptions => ({
    db, board, bus, projectId: p.id, name: "w1", engine: "fake", engines: { fake: engine },
    review: true, budget: {}, runStart: "2000-01-01 00:00:00", pollMs: 10,
    signal: new AbortController().signal, peers: () => [], setIdle: () => {}, log: () => {},
    filesDir: files, ...extra,
  });
  const texts = () => listEvents(db, p.id, id).map((e) => e.text);
  return { db, pid: p.id, id, files, opts, texts, reviewerPrompts };
}

test("исполнитель: задача сайта закрыта — снимки до проверки, проверяющий видит их в задании", async (t) => {
  const s = await workerSetup(t, { command: "dev {port}", pages: ["/", "/board"] });
  const f = fakes();
  await runWorker(s.opts({ screenshots: f.deps }));
  // автор ушёл на проверку уже со снимками; проверяет второй исполнитель
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "review");
  const names = (await listAttachments(s.files, s.pid, s.id)).map((a) => a.name);
  assert.equal(names.length, 4);
  await runWorker(s.opts({ screenshots: f.deps, name: "w2" }));
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "done");
  // проверяющий снимков не делает: их по-прежнему четыре
  assert.equal((await listAttachments(s.files, s.pid, s.id)).length, 4);
  assert.equal(s.reviewerPrompts.length, 1);
  assert.match(s.reviewerPrompts[0]!, /Снимки экрана сайта/);
  assert.ok(s.reviewerPrompts[0]!.includes("снимок-02-board-до.png"));
  assert.ok(f.starts.some((x) => x.cwd.endsWith(s.id)), "«после» — из рабочей копии задачи");
});

test("исполнитель: нет Chrome — задача закрывается как раньше, в журнале запись о пропуске", async (t) => {
  const s = await workerSetup(t, { command: "dev {port}" });
  const f = fakes({ browser: async () => { throw new NoBrowser("не установлен playwright-core"); } });
  await runWorker(s.opts({ screenshots: f.deps }));
  await runWorker(s.opts({ screenshots: f.deps, name: "w2" }));
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "done");
  assert.ok(s.texts().some((x) => x.includes("снимки экрана пропущены: не установлен playwright-core")), s.texts().join("\n"));
  assert.deepEqual(await listAttachments(s.files, s.pid, s.id), []);
});

test("исполнитель: без preview — шага нет, задача закрывается как раньше", async (t) => {
  const s = await workerSetup(t, null);
  const f = fakes();
  await runWorker(s.opts({ screenshots: f.deps }));
  await runWorker(s.opts({ screenshots: f.deps, name: "w2" }));
  assert.equal(getTask(s.db, s.pid, s.id)?.status, "done");
  assert.ok(!s.texts().some((x) => x.includes("снимки")));
  assert.deepEqual(f.starts, []);
});
