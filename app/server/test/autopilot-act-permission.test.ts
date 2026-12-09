import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AutopilotDecision, RoutingSettings } from "@sheberhana/shared";
import { actPermission, UNVERIFIED_HINT, undoPermission } from "../src/autopilot/act-permission.ts";
import type { ActPermissionDeps } from "../src/autopilot/act-permission.ts";
import type { PermissionJudgeInput, PermissionJudgeResult } from "../src/autopilot/permission-judge.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { BoardError } from "../src/core/errors.ts";
import { setFallback } from "../src/db/fallback.ts";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { setRouting } from "../src/db/routing.ts";
import { insertRun } from "../src/db/runs.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";

// Действие judge_permission (SPR-72-SERVER-PERMISSION_JUDGE): опасная команда — deny без модели, безопасная —
// судья другого движка/модели; отмена убирает добавленную команду и возвращает паузу с тем же вопросом.

const A = "SPR-1-SERVER-PERM";
const ENGINES = { claude: {}, codex: {} };
const NO_RULES: RoutingSettings = { rules: { easy: null, normal: null, hard: null }, escalate_after: 2 };
const BODY = "## Цель\nx\n\n## Итог\nПока пусто.";
const ALLOW: PermissionJudgeResult = { verdict: { option: 1, reason: "Обычные тесты проекта.", confidence: 0.9 } };

type Hook = (input: PermissionJudgeInput) => PermissionJudgeResult | Promise<PermissionJudgeResult>;

function setup() {
  const db = openDb(":memory:");
  let minute = 0;
  const boardNow = () => {
    const m = minute++;
    return `2026-12-09 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: boardNow });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo-act-permission", check: "" }), "2026-12-09 09:00").id;
  setRouting(db, NO_RULES);
  setFallback(db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "codex", model: "gpt-6" }], retries: 1 });
  const calls: PermissionJudgeInput[] = [];
  let hook: Hook | undefined;
  const deps: ActPermissionDeps = {
    db,
    board,
    bus,
    engines: ENGINES,
    runPermissionJudge: async (_d, input) => {
      calls.push(input);
      return hook ? hook(input) : ALLOW;
    },
  };
  const mkRun = (engine: string, model: string) =>
    insertRun(db, { project_id: pid, task_id: A, agent: "dev-1", role: "worker", engine, model, started: "2026-12-09 11:50:00" });
  /** Вопрос о разрешении: задача взята и на паузе askPermission — пункт question в «Ждёт меня». */
  const asked = (...prefixes: string[]) => {
    board.create(pid, CreateTaskSchema.parse({ id: A, title: `Задача ${A}`, scope: [`src/${A}.ts`], body: BODY }));
    board.take(pid, A, "dev-1");
    board.askPermission(pid, A, prefixes);
  };
  const decision = (): AutopilotDecision => ({
    action: "judge_permission",
    item_kind: "question",
    item_key: `question:${A}:2026-12-09 11:55`,
    project_id: pid,
    task_id: A,
    reason: "вопрос о разрешении команды",
  });
  const commands = () => getProject(db, pid)!.commands ?? [];
  const events = () => getTaskDetail(db, pid, A)!.events;
  const auto = () => events().filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const questionRow = () =>
    db.prepare("SELECT question, options, details FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, A) as
      | { question: string; options: string; details: string }
      | undefined;
  const setRun = (h: Hook) => {
    hook = h;
  };
  return { db, pid, board, deps, calls, mkRun, asked, decision, commands, events, auto, questionRow, setRun };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);

test("опасная команда: судья не вызван, задача new, команды не изменились, в журнале «обойдись без неё — <подсказка>»", async () => {
  const s = setup();
  s.mkRun("claude", "sonnet");
  s.asked("rm -rf build");
  const before = s.questionRow()!;
  const res = await actPermission(s.deps, s.decision());
  assert.equal(s.calls.length, 0);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.deepEqual(s.commands(), []);
  assert.equal(s.questionRow(), undefined);
  const note = s.auto().find((t) => t.includes("обойдись без неё"));
  assert.ok(note, "в журнале нет подсказки «обойдись без неё»");
  assert.match(note!, /обойдись без неё — команда опасна \(удаление: rm\)/);
  assert.equal(res.undo.added, false);
  assert.equal(res.undo.command, "rm -rf build");
  assert.equal(res.undo.question, before.question);
  assert.equal(res.undo.details, before.details);
});

test("npm test и судья option 1 с уверенностью 0.9: команда в commands, задача new, судья ≠ спросивший", async () => {
  const s = setup();
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0]!.command, "npm test");
  assert.equal(s.calls[0]!.judge.engine, "codex");
  assert.equal(s.calls[0]!.judge.model, "gpt-6");
  assert.ok(s.auto().some((t) => t.includes("разрешил codex/gpt-6 за владельца: `npm test`")));
  assert.equal(res.undo.added, true);
});

test("другого движка нет — судья на другой модели того же движка, но не модель спросившего", async () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }, { engine: "claude", model: "opus" }], retries: 1 });
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  await actPermission(s.deps, s.decision());
  assert.equal(s.calls[0]!.judge.engine, "claude");
  assert.equal(s.calls[0]!.judge.model, "opus");
});

test("уверенность 0.4: не разрешено, задача new с подсказкой «команда не проверена», команды не изменились", async () => {
  const s = setup();
  s.setRun(() => ({ verdict: { option: 1, reason: "Не уверен.", confidence: 0.4 } }));
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  assert.deepEqual(s.commands(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok(s.auto().some((t) => t.includes(`обойдись без неё — ${UNVERIFIED_HINT}`)));
  assert.equal(res.undo.added, false);
});

test("сбой хода судьи: deny с подсказкой «команда не проверена», задача new", async () => {
  const s = setup();
  s.setRun(() => ({ error: "судья не ответил" }));
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  assert.deepEqual(s.commands(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok(s.auto().some((t) => t.includes(`обойдись без неё — ${UNVERIFIED_HINT}`)));
  assert.match(res.text, /судья не ответил/);
});

test("судья option 2 с подсказкой: deny с его hint, команды не изменились", async () => {
  const s = setup();
  s.setRun(() => ({ verdict: { option: 2, reason: "Не нужна.", hint: "Запусти npm run check", confidence: 0.9 } }));
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  assert.deepEqual(s.commands(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok(s.auto().some((t) => t.includes("обойдись без неё — Запусти npm run check")));
  assert.equal(res.undo.added, false);
});

test("судьи нет (только движок спросившего): deny без запуска модели, задача new", async () => {
  const s = setup();
  setFallback(s.db, { links: [{ engine: "claude", model: "sonnet" }], retries: 1 });
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  assert.equal(s.calls.length, 0);
  assert.deepEqual(s.commands(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  assert.ok(s.auto().some((t) => t.includes(`обойдись без неё — ${UNVERIFIED_HINT}`)));
  assert.equal(res.undo.added, false);
});

test("владелец ответил, пока судья думал: решение не применяется, ответ владельца не перезаписан", async () => {
  const s = setup();
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  s.setRun(() => {
    s.board.answer(s.pid, A, { option: 1 });
    return ALLOW;
  });
  await assert.rejects(actPermission(s.deps, s.decision()), conflict(/пауза или вопрос изменились, пока судья думал/));
  assert.equal(getTask(s.db, s.pid, A)!.status, "new");
  const texts = s.events().map((e) => e.text);
  assert.ok(texts.some((t) => t.includes("владелец разрешил `npm test`")));
  assert.ok(!texts.some((t) => t.includes("за владельца: `npm test` — Обычные тесты")));
  assert.deepEqual(s.auto(), []);
});

test("обычный вопрос без details разрешения — conflict, пауза не тронута", async () => {
  const s = setup();
  s.board.create(s.pid, CreateTaskSchema.parse({ id: A, title: "t", scope: [], body: BODY }));
  s.board.take(s.pid, A, "dev-1");
  s.board.ask(s.pid, A, { question: "Какой вариант?", options: ["A", "B"] });
  await assert.rejects(actPermission(s.deps, s.decision()), conflict(/вопрос не о разрешении команды/));
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(s.calls.length, 0);
});

test("задача уже не на паузе — conflict", async () => {
  const s = setup();
  s.board.create(s.pid, CreateTaskSchema.parse({ id: A, title: "t", scope: [], body: BODY }));
  await assert.rejects(actPermission(s.deps, s.decision()), conflict(/уже не на паузе/));
});

test("undo разрешения: команда убрана, задача hold, вопрос снова в task_questions с теми же details", async () => {
  const s = setup();
  s.mkRun("claude", "sonnet");
  s.asked("npm test", "flutter analyze");
  const before = s.questionRow()!;
  const res = await actPermission(s.deps, s.decision());
  assert.deepEqual(s.commands(), ["npm test"]);
  undoPermission(s.deps, { project_id: s.pid, undo: res.undo });
  assert.deepEqual(s.commands(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.deepEqual(s.questionRow(), before);
  assert.ok(s.auto().includes("автопилот: решение отменено владельцем"));
  assert.equal(s.events().at(-1)!.kind, "hold");
});

test("undo отказа: команда не добавлялась — commands не меняются, вопрос возвращается с теми же details", async () => {
  const s = setup();
  s.mkRun("claude", "sonnet");
  s.asked("rm -rf build");
  const before = s.questionRow()!;
  const res = await actPermission(s.deps, s.decision());
  undoPermission(s.deps, { project_id: s.pid, undo: res.undo });
  assert.deepEqual(s.commands(), []);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.deepEqual(s.questionRow(), before);
});

test("команда уже была в commands: разрешение added=false, undo её не убирает", async () => {
  const s = setup();
  updateProject(s.db, s.pid, { commands: ["npm test"] });
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  assert.equal(res.undo.added, false);
  assert.deepEqual(s.commands(), ["npm test"]);
  undoPermission(s.deps, { project_id: s.pid, undo: res.undo });
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
});

test("undo взятой задачи — conflict, команда остаётся", async () => {
  const s = setup();
  s.mkRun("claude", "sonnet");
  s.asked("npm test");
  const res = await actPermission(s.deps, s.decision());
  s.board.take(s.pid, A, "dev-2");
  assert.throws(() => undoPermission(s.deps, { project_id: s.pid, undo: res.undo }), conflict(/уже в work — отменить решение нельзя/));
  assert.deepEqual(s.commands(), ["npm test"]);
  assert.equal(getTask(s.db, s.pid, A)!.status, "work");
});

test("undo без данных — bad_request", () => {
  const s = setup();
  assert.throws(
    () => undoPermission(s.deps, { project_id: s.pid, undo: { task_id: A } }),
    (e: unknown) => e instanceof BoardError && e.code === "bad_request" && /нет данных для отмены/.test(e.message),
  );
});
