import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AttentionListSchema, CreateProjectSchema, CreateTaskSchema, TaskSchema } from "@sheberhana/shared";
import type { AttentionItem } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTaskDetail } from "../src/db/tasks.ts";
import { insertRun } from "../src/db/runs.ts";
import { EventBus } from "../src/core/bus.ts";
import { ASK_MARK, createBoard, encodeAsk, parseAsk } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { buildApp } from "../src/api/app.ts";
import { MCP_TOOLS } from "../src/mcp/tools.ts";
import { taskWorktree } from "../src/git/worktree.ts";
import { guessQuestion, listAttention } from "../src/overview/attention.ts";
import { changedFilesSettled } from "../src/overview/changed-files.ts";

const TOKEN = "t".repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-ask-")));
  const repo = path.join(root, "alpha");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: repo, check: "true" }), "2026-11-28 10:00").id;
  const board = createBoard({ db, bus: new EventBus() });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mk = (id: string, depends_on: string[] = [], draft = false) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], depends_on, draft }));
  const work = (id: string) => {
    mk(id);
    return board.take(pid, id, "dev-1");
  };
  const item = (id: string): AttentionItem | undefined => listAttention(db, { runners: [] }).items.find((i) => i.task_id === id);
  return { db, board, pid, repo, mk, work, item };
}

const events = (db: ReturnType<typeof openDb>, pid: number, id: string) => getTaskDetail(db, pid, id)!.events;

test("sheber ask с вариантами: пауза, вопрос и варианты отдельно, hold_reason читается старыми клиентами", (t) => {
  const s = setup(t);
  s.work("SPR-1-A-ASK");
  // так приходит от скрипта доски — командой hold агента
  const task = s.board.hold(s.pid, "SPR-1-A-ASK", encodeAsk({ question: "Расширить scope\nна db.ts?", options: ["да", "нет, обойтись"] }), "agent");
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, "Расширить scope на db.ts? — варианты: 1) да; 2) нет, обойтись");
  const it = s.item("SPR-1-A-ASK")!;
  assert.equal(it.kind, "question");
  assert.equal(it.question, "Расширить scope на db.ts?");
  assert.deepEqual(it.options, ["да", "нет, обойтись"]);
  assert.equal(it.details, "");
  assert.equal(it.blocks, 0);
  assert.ok(events(s.db, s.pid, "SPR-1-A-ASK").some((e) => e.kind === "hold" && e.text.startsWith("HOLD: Расширить scope")));
});

test("sheber ask без вариантов и прямой вызов board.ask; пределы: пустой вопрос, больше 4 вариантов", (t) => {
  const s = setup(t);
  s.work("SPR-1-A-NOOPT");
  s.board.hold(s.pid, "SPR-1-A-NOOPT", encodeAsk({ question: "Какой формат даты?", options: [] }), "agent");
  const it = s.item("SPR-1-A-NOOPT")!;
  assert.equal(it.question, "Какой формат даты?");
  assert.deepEqual(it.options, []);
  assert.equal(s.board.ask(s.pid, "SPR-1-A-NOOPT", { question: "Снова?", options: ["  ", "а"] }).hold_reason, "Снова? — варианты: 1) а");
  s.work("SPR-1-A-BAD");
  assert.throws(() => s.board.ask(s.pid, "SPR-1-A-BAD", { question: " ", options: [] }), (e: unknown) => e instanceof BoardError && e.code === "bad_request");
  assert.throws(
    () => s.board.ask(s.pid, "SPR-1-A-BAD", { question: "?", options: ["1", "2", "3", "4", "5"] }),
    (e: unknown) => e instanceof BoardError && e.code === "bad_request",
  );
  assert.equal(s.item("SPR-1-A-BAD"), undefined); // отказ — задача осталась в работе
});

test("sheber hold как прежде: текст целиком, вопрос угадан по последней фразе; метка ask от владельца — просто текст", (t) => {
  const s = setup(t);
  s.work("SPR-1-A-OLD");
  const report = "Сделал миграцию и API. Тесты зелёные.\nНужно расширить scope на app/web/labels.tsx или разрешить правку";
  assert.equal(s.board.hold(s.pid, "SPR-1-A-OLD", report).hold_reason, report);
  const it = s.item("SPR-1-A-OLD")!;
  assert.equal(it.kind, "question");
  assert.equal(it.question, "Нужно расширить scope на app/web/labels.tsx или разрешить правку");
  assert.equal(it.details, report);
  assert.deepEqual(it.options, ["Нужно расширить scope на app/web/labels.tsx", "разрешить правку"]);
  assert.equal(guessQuestion("Сделано. Жду релиза."), null);
  assert.equal(guessQuestion("Какой формат? Сделал часть."), "Какой формат?");
  s.work("SPR-1-A-OWN");
  const raw = encodeAsk({ question: "x", options: ["y"] });
  assert.equal(s.board.hold(s.pid, "SPR-1-A-OWN", raw, "owner").hold_reason, raw);
  assert.equal(s.item("SPR-1-A-OWN")!.kind, "hold");
});

test("новая пауза и снятие с паузы убирают прежний вопрос", (t) => {
  const s = setup(t);
  s.work("SPR-1-A-RE");
  s.board.ask(s.pid, "SPR-1-A-RE", { question: "Первый?", options: ["а", "б"] });
  s.board.hold(s.pid, "SPR-1-A-RE", "Второй, обычный?");
  assert.deepEqual(s.item("SPR-1-A-RE")!.options, ["Да", "Нет", "Реши сам, как лучше"]);
  assert.equal(s.item("SPR-1-A-RE")!.question, "Второй, обычный?");
  s.board.ask(s.pid, "SPR-1-A-RE", { question: "Третий?", options: ["в"] });
  s.board.resume(s.pid, "SPR-1-A-RE");
  assert.equal(Number((s.db.prepare("SELECT COUNT(*) AS n FROM task_questions").get() as { n: number }).n), 0);
});

test("POST …/answer: вариантом и текстом — заметка «владелец: …», задача снята с паузы; ошибки", async (t) => {
  const s = setup(t);
  const app = buildApp({ db: s.db, token: TOKEN, version: "1.0.0" });
  t.after(() => void app.close());
  const answer = (id: string, payload: unknown) =>
    app.inject({ method: "POST", url: `/api/projects/${s.pid}/tasks/${id}/answer`, headers: auth, payload: payload as object });

  s.work("SPR-1-A-OPT");
  s.board.ask(s.pid, "SPR-1-A-OPT", { question: "Что делать?", options: ["расширить scope", "обойтись"] });
  let res = await answer("SPR-1-A-OPT", { option: 3 });
  assert.equal(res.statusCode, 400, res.body);
  res = await answer("SPR-1-A-OPT", {});
  assert.equal(res.statusCode, 400, res.body);
  res = await answer("SPR-1-A-OPT", { option: 1 });
  assert.equal(res.statusCode, 200, res.body);
  const task = TaskSchema.parse(res.json());
  assert.equal(task.status, "new");
  assert.equal(task.hold_reason ?? "", "");
  const ev = events(s.db, s.pid, "SPR-1-A-OPT");
  const note = ev.find((e) => e.text === "владелец: расширить scope")!;
  assert.ok(note, JSON.stringify(ev));
  assert.equal(note.who, "owner");
  assert.equal(ev.at(-1)!.kind, "resume");
  assert.equal(s.item("SPR-1-A-OPT"), undefined);
  // повторный ответ — задачи на паузе уже нет
  res = await answer("SPR-1-A-OPT", { option: 1 });
  assert.equal(res.statusCode, 409, res.body);

  // пауза без вопроса агента: варианты строит сервер, номер вне вариантов — 400
  s.work("SPR-1-A-TXT");
  s.board.hold(s.pid, "SPR-1-A-TXT", "какой формат даты?");
  res = await answer("SPR-1-A-TXT", { option: 4 });
  assert.equal(res.statusCode, 400, res.body);
  res = await answer("SPR-1-A-TXT", { option: 1 });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(events(s.db, s.pid, "SPR-1-A-TXT").some((e) => e.text === "владелец: Да"));
  // текстом; и вариант с пояснением
  s.board.take(s.pid, "SPR-1-A-TXT", "dev-1");
  s.board.hold(s.pid, "SPR-1-A-TXT", "какой формат даты?");
  res = await answer("SPR-1-A-TXT", { text: "ISO 8601" });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(events(s.db, s.pid, "SPR-1-A-TXT").some((e) => e.text === "владелец: ISO 8601"));
  s.work("SPR-1-A-BOTH");
  s.board.ask(s.pid, "SPR-1-A-BOTH", { question: "?", options: ["а", "б"] });
  res = await answer("SPR-1-A-BOTH", { option: 2, text: "и тест добавь" });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(events(s.db, s.pid, "SPR-1-A-BOTH").some((e) => e.text === "владелец: б — и тест добавь"));
  // нет задачи
  res = await answer("SPR-1-A-NONE", { text: "x" });
  assert.equal(res.statusCode, 404, res.body);
});

test("blocks: задачи new/draft, ждущие паузу прямо и через цепочку; цикл не зацикливает; вопросы — по убыванию blocks", (t) => {
  const s = setup(t);
  s.work("SPR-1-A-ROOT");
  s.mk("SPR-1-A-B1", ["SPR-1-A-ROOT"]);
  s.mk("SPR-1-A-B2", ["SPR-1-A-B1"], true); // черновик через цепочку
  s.mk("SPR-1-A-B3", ["SPR-1-A-B2", "SPR-1-A-ROOT"]); // два пути — считается один раз
  s.mk("SPR-1-A-X", ["SPR-1-A-Y"]);
  s.mk("SPR-1-A-Y", ["SPR-1-A-X", "SPR-1-A-B3"]); // цикл X↔Y, в цепочке от ROOT
  s.work("SPR-1-A-W");
  s.board.update(s.pid, "SPR-1-A-W", { depends_on: ["SPR-1-A-ROOT"] }); // в работе — не ждёт
  s.board.hold(s.pid, "SPR-1-A-ROOT", "что выбрать?");
  s.work("SPR-1-A-LONE");
  s.board.hold(s.pid, "SPR-1-A-LONE", "а тут?"); // новее, но не держит ничего
  s.mk("SPR-1-A-ONE", ["SPR-1-A-LONE2"]);
  s.work("SPR-1-A-LONE2");
  s.board.ask(s.pid, "SPR-1-A-LONE2", { question: "и тут?", options: [] });

  const list = listAttention(s.db, { runners: [] });
  assert.doesNotThrow(() => AttentionListSchema.parse(list));
  const q = list.items.filter((i) => i.kind === "question");
  assert.deepEqual(
    q.map((i) => `${i.task_id}:${i.blocks}`),
    ["SPR-1-A-ROOT:5", "SPR-1-A-LONE2:1", "SPR-1-A-LONE:0"],
  );
});

test("stalled отдельно от вопроса: движок и модель последнего запуска, изменённые файлы рабочей копии", async (t) => {
  const s = setup(t);
  s.work("SPR-1-A-ST");
  insertRun(s.db, { project_id: s.pid, task_id: "SPR-1-A-ST", agent: "dev-1", role: "worker", engine: "codex", model: "old", started: "2026-11-28 10:01:00" });
  insertRun(s.db, { project_id: s.pid, task_id: "SPR-1-A-ST", agent: "dev-1", role: "worker", engine: "claude", model: "claude-opus-5-5", started: "2026-11-28 10:02:00" });
  s.board.hold(s.pid, "SPR-1-A-ST", "dev-1 завершился, не закрыв задачу (ходов: 40)", "auto");
  const wt = taskWorktree(s.repo, "SPR-1-A-ST");
  fs.mkdirSync(wt, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: wt });
  fs.writeFileSync(path.join(wt, "a.ts"), "1");
  fs.writeFileSync(path.join(wt, "b.ts"), "2");
  s.work("SPR-1-A-Q");
  s.board.hold(s.pid, "SPR-1-A-Q", "вопрос?");
  // не сбой: лимит возвратов проверки и «повышать некуда» — обычная пауза
  s.work("SPR-1-A-H");
  s.board.hold(s.pid, "SPR-1-A-H", "повышать модель некуда", "auto");

  // изменённые файлы считаются в фоне: первый ответ — null, после пересчёта — число
  assert.equal(listAttention(s.db, { runners: [] }).items.find((i) => i.task_id === "SPR-1-A-ST")!.changed_files, null);
  await changedFilesSettled();
  const items = listAttention(s.db, { runners: [] }).items;
  const st = items.find((i) => i.task_id === "SPR-1-A-ST")!;
  assert.equal(st.kind, "stalled");
  assert.equal(st.engine, "claude");
  assert.equal(st.model, "claude-opus-5-5");
  assert.equal(st.changed_files, 2);
  assert.equal(st.question, null);
  assert.equal(items.find((i) => i.task_id === "SPR-1-A-Q")!.kind, "question");
  assert.equal(items.find((i) => i.task_id === "SPR-1-A-H")!.kind, "hold");
  assert.deepEqual(items.map((i) => i.kind), ["question", "hold", "stalled"]);
  // рабочая копия без git — без падения
  fs.rmSync(path.join(wt, ".git"), { recursive: true, force: true });
  assert.doesNotThrow(() => listAttention(s.db, { runners: [] }));
});

test("MCP answer_task: POST …/answer с вариантом и текстом", () => {
  const tool = MCP_TOOLS.find((x) => x.name === "answer_task")!;
  assert.ok(tool);
  assert.deepEqual(tool.call({ project_id: 2, task_id: "SPR-1-A-X", option: 1 }), {
    method: "POST",
    url: "/api/projects/2/tasks/SPR-1-A-X/answer",
    body: { option: 1 },
  });
  assert.ok(!tool.input.safeParse({ project_id: 2, task_id: "SPR-1-A-X", option: 5 }).success);
});

// Скрипт доски: ask уходит командой hold со служебным текстом, который разбирает доска.
function runScript(url: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const script = new URL("../src/engines/claude-board.sh", import.meta.url).pathname;
  return new Promise((resolve) => {
    execFile("bash", [script, ...args], { env: { ...process.env, SHEBER_BOARD_URL: url, SHEBER_BOARD_TOKEN: "tok" } }, (err, stdout, stderr) =>
      resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

test("claude-board.sh: sheber ask → cmd=hold с вопросом и вариантами; больше 4 вариантов — отказ без запроса", async (t) => {
  const got: URLSearchParams[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      got.push(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const r = await runScript(url, ["ask", "SPR-1-A-X", "Расширить\nscope?", "да", "нет"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /вопрос владельцу задан/);
  assert.equal(got[0]!.get("cmd"), "hold");
  assert.equal(got[0]!.get("id"), "SPR-1-A-X");
  const text = got[0]!.get("text")!;
  assert.ok(text.startsWith(ASK_MARK));
  assert.deepEqual(parseAsk(text), { question: "Расширить scope?", options: ["да", "нет"] });

  const plain = await runScript(url, ["hold", "SPR-1-A-X", "просто причина"]);
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(got[1]!.get("cmd"), "hold");
  assert.equal(got[1]!.get("text"), "просто причина");
  assert.equal(parseAsk("просто причина"), null);

  const many = await runScript(url, ["ask", "SPR-1-A-X", "?", "1", "2", "3", "4", "5"]);
  assert.equal(many.code, 2);
  assert.equal(got.length, 2);
});
