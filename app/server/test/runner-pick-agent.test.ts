import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { Agent, Complexity, ModelTier } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { insertAgent, insertModel, setAgentArchived } from "../src/db/agents.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { setProjectRouting } from "../src/db/routing.ts";
import { finishRun, insertRun, listRuns } from "../src/db/runs.ts";
import { getTask, getTaskDetail } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { gitOk } from "../src/git/exec.ts";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { ratingRows } from "../src/ratings/compute.ts";
import {
  DEFAULT_AREA_ROLES,
  areaRole,
  engineInstalled,
  pickAgent,
  pickCandidates,
  pickHistory,
  pickLabel,
  pickLine,
} from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";
import { pickedChoice, runWorker } from "../src/runner/worker.ts";
import type { WorkerOptions } from "../src/runner/worker.ts";

// ---------- чистая функция выбора ----------

function cand(
  id: number,
  roleKey: string | undefined,
  rights: Agent["role"],
  model: string | undefined,
  extra: { tier?: ModelTier | null; installed?: boolean; engine?: string } = {},
): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role: rights, engine: extra.engine ?? "claude", allowed_commands: [] };
  if (model) agent.model = model;
  const c: PickCandidate = { agent, installed: extra.installed ?? true };
  if (roleKey) {
    c.role_key = roleKey;
    c.role_title = roleKey === "backend" ? "Бэкенд" : roleKey;
  }
  if (extra.tier !== undefined) c.tier = extra.tier;
  return c;
}

function input(over: Partial<PickInput> & { mode?: "off" | "role" | "rotate" } = {}): PickInput {
  const { mode = "rotate", ...rest } = over;
  return {
    kind: "worker",
    task: { area: "SERVER", complexity: "normal" },
    project: { agent_pick: mode },
    agents: [],
    ruled: { engine: "claude", model: "sonnet", level: "normal", base: "normal" },
    history: [],
    ...rest,
  };
}

const sonnet = cand(1, "backend", "worker", "sonnet", { tier: "mid" });
const opus = cand(2, "backend", "worker", "opus", { tier: "strong" });
const haiku = cand(3, "backend", "worker", "haiku", { tier: "cheap" });
const front = cand(4, "frontend", "worker", "sonnet", { tier: "mid" });
const devlead = cand(5, "devlead", "reviewer", "opus", { tier: "strong" });
const qaLead = cand(6, "qa-lead", "reviewer", "sonnet", { tier: "mid" });
const ALL = [sonnet, opus, haiku, front, devlead, qaLead];

test("область → роль: таблица проекта, по умолчанию, прочие — backend", () => {
  assert.equal(areaRole(undefined, "WEB"), "frontend");
  assert.equal(areaRole(undefined, "DOCS"), "writer");
  for (const a of ["SERVER", "CORE", "BOARD", "SHARED", "ENGINES", "MISC"]) assert.equal(areaRole(undefined, a), "backend");
  assert.equal(areaRole({ WEB: "mobile" }, "WEB"), "mobile");
  assert.equal(areaRole({ WEB: "mobile" }, "DOCS"), "backend");
  assert.equal(DEFAULT_AREA_ROLES.WEB, "frontend");
});

test("off — всегда без агента", () => {
  const r = pickAgent(input({ mode: "off", agents: ALL }));
  assert.equal(r.agent, null);
  assert.equal(r.reason, "выбор агента выключен");
  assert.equal(pickAgent({ ...input({ agents: ALL }), project: {} }).agent, null);
});

test("rotate: кандидаты — исполнители роли по области; дольше всех не бравший задачу этой сложности, при равенстве — меньший id", () => {
  let r = pickAgent(input({ agents: ALL }));
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.reason, "по роли backend, чередование моделей");
  // haiku (cheap) дешевле нужного mid — не кандидат; opus (strong) — только для сложных, пока есть mid
  r = pickAgent(input({ agents: ALL, history: [{ agent_id: 1, complexity: "normal" }] }));
  assert.equal(r.agent?.agent.id, 1);
  // на сложной задаче strong в очереди: sonnet уже брал — очередь opus
  r = pickAgent(
    input({
      agents: ALL,
      task: { area: "SERVER", complexity: "hard" },
      ruled: { engine: "claude", model: "opus", level: "hard", base: "hard" },
      history: [{ agent_id: 1, complexity: "hard" }],
    }),
  );
  assert.equal(r.agent?.agent.id, 2);
  // запуски другой сложности не считаются
  r = pickAgent(input({ agents: ALL, history: [{ agent_id: 1, complexity: "hard" }] }));
  assert.equal(r.agent?.agent.id, 1);
  r = pickAgent(
    input({
      agents: ALL,
      history: [
        { agent_id: 1, complexity: "normal" },
        { agent_id: 2, complexity: "normal" },
        { agent_id: 2, complexity: "normal" },
      ],
    }),
  );
  assert.equal(r.agent?.agent.id, 1);
  // область WEB — frontend
  r = pickAgent(input({ agents: ALL, task: { area: "WEB", complexity: "normal" } }));
  assert.equal(r.agent?.agent.id, 4);
  assert.equal(r.reason, "по роли frontend, чередование моделей");
  // таблица проекта
  r = pickAgent({ ...input({ agents: ALL }), project: { agent_pick: "rotate", area_roles: { SERVER: "frontend" } } });
  assert.equal(r.agent?.agent.id, 4);
});

test("rotate: уровень модели не дешевле нужного по сложности; без уровня — подходит", () => {
  const easy = { engine: "claude", model: "haiku", level: "easy" as Complexity, base: "easy" as Complexity };
  assert.equal(pickAgent(input({ agents: ALL, ruled: easy, task: { area: "SERVER", complexity: "easy" } })).agent?.agent.id, 1);
  const hard = { engine: "claude", model: "opus", level: "hard" as Complexity, base: "hard" as Complexity };
  assert.equal(pickAgent(input({ agents: ALL, ruled: hard })).agent?.agent.id, 2);
  const unknown = cand(9, "backend", "worker", "mystery");
  assert.equal(pickAgent(input({ agents: [haiku, unknown], ruled: hard })).agent?.agent.id, 9);
  const none = pickAgent(input({ agents: [haiku], ruled: hard }));
  assert.equal(none.agent, null);
  assert.equal(none.reason, "по роли backend: нет агентов с моделью уровня strong и выше");
});

test("rotate: повышение — следующий по уровню агент той же роли", () => {
  // лёгкая задача повышена до обычной: нужен mid, берётся самый дешёвый подходящий уровень — sonnet, не opus
  const raised = { engine: "claude", model: "sonnet", level: "normal" as Complexity, base: "easy" as Complexity };
  const r = pickAgent(input({ agents: ALL, ruled: raised, history: [{ agent_id: 1, complexity: "easy" }] }));
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.reason, "по роли backend, чередование моделей, повышено до «обычная»");
  // обычная → сложная: только strong
  const hard = { engine: "claude", model: "opus", level: "hard" as Complexity, base: "normal" as Complexity };
  assert.equal(pickAgent(input({ agents: ALL, ruled: hard })).agent?.agent.id, 2);
});

test("role: агент роли на модели правил сложности; нет такого или правила — без агента", () => {
  let r = pickAgent(input({ mode: "role", agents: ALL, ruled: { engine: "claude", model: "opus", level: "normal", base: "normal" } }));
  assert.equal(r.agent?.agent.id, 2);
  assert.equal(r.reason, "по роли backend, модель по правилам сложности");
  r = pickAgent(input({ mode: "role", agents: ALL, ruled: { engine: "claude", model: "gpt", level: "normal", base: "normal" } }));
  assert.equal(r.agent, null);
  assert.equal(r.reason, "по роли backend: агента на модели gpt нет");
  // тот же id модели у другого движка — не та модель
  r = pickAgent(input({ mode: "role", agents: ALL, ruled: { engine: "codex", model: "opus", level: "normal", base: "normal" } }));
  assert.equal(r.agent, null);
  r = pickAgent(input({ mode: "role", agents: ALL, ruled: { engine: "claude", level: "normal", base: "normal" } }));
  assert.equal(r.agent, null);
  assert.match(r.reason, /правила сложности не задали модель/);
});

test("явная модель или движок задачи главнее режима", () => {
  let r = pickAgent(input({ agents: ALL, task: { area: "SERVER", complexity: "normal", model: "haiku" } }));
  assert.equal(r.agent?.agent.id, 3, "модель задачи берётся, даже если она дешевле уровня");
  assert.equal(r.reason, "по роли backend, модель задачи haiku");
  r = pickAgent(input({ mode: "role", agents: ALL, task: { area: "SERVER", complexity: "normal", model: "gpt" } }));
  assert.equal(r.agent, null);
  assert.equal(r.reason, "модель задачи gpt: у агентов роли такой нет");
  const codex = cand(7, "backend", "worker", "gpt", { engine: "codex" });
  r = pickAgent(input({ agents: [...ALL, codex], task: { area: "SERVER", engine: "codex" } }));
  assert.equal(r.agent?.agent.id, 7);
  assert.equal(r.reason, "по роли backend, движок задачи codex, уровень mid");
  r = pickAgent(input({ agents: ALL, task: { area: "SERVER", engine: "gemini" } }));
  assert.equal(r.agent, null);
});

const junior = cand(11, "backend", "worker", "haiku", { tier: "cheap" });
const dev = cand(12, "backend", "worker", "sonnet", { tier: "mid" });
const senior = cand(13, "backend", "worker", "opus", { tier: "strong" });
const hardRule = { engine: "claude", model: "opus", level: "hard" as Complexity, base: "hard" as Complexity };

test("движок задачи: hard → не Haiku, даже если у Haiku меньше всего запусков (сценарий 28.11)", () => {
  const history = [
    { agent_id: 12, complexity: "hard" as Complexity },
    { agent_id: 13, complexity: "hard" as Complexity },
    { agent_id: 13, complexity: "hard" as Complexity },
  ];
  const r = pickAgent(
    input({ agents: [junior, dev, senior], task: { area: "SERVER", complexity: "hard", engine: "claude" }, ruled: hardRule, history }),
  );
  assert.equal(r.agent?.agent.id, 13);
  assert.equal(r.reason, "по роли backend, движок задачи claude, уровень strong");
});

test("движок задачи: easy → можно Haiku; модель задачи главнее уровня", () => {
  const easy = { engine: "claude", model: "haiku", level: "easy" as Complexity, base: "easy" as Complexity };
  let r = pickAgent(input({ agents: [junior, dev, senior], task: { area: "SERVER", complexity: "easy", engine: "claude" }, ruled: easy }));
  assert.equal(r.agent?.agent.id, 11);
  r = pickAgent(input({ agents: [junior, dev, senior], task: { area: "SERVER", complexity: "hard", model: "haiku" }, ruled: hardRule }));
  assert.equal(r.agent?.agent.id, 11);
  assert.equal(r.reason, "по роли backend, модель задачи haiku");
});

test("агент без уровня не берёт hard при наличии strong; без strong — берёт с пометкой", () => {
  const unknown = cand(9, "backend", "worker", "mystery", { engine: "claude" });
  let r = pickAgent(input({ agents: [junior, unknown, senior], ruled: hardRule }));
  assert.equal(r.agent?.agent.id, 13);
  r = pickAgent(input({ agents: [junior, unknown, senior], ruled: hardRule, task: { area: "SERVER", complexity: "hard", engine: "claude" } }));
  assert.equal(r.agent?.agent.id, 13);
  r = pickAgent(input({ agents: [junior, unknown], ruled: hardRule }));
  assert.equal(r.agent?.agent.id, 9);
  assert.match(r.reason, /уровень модели неизвестен/);
  // для mid агент без уровня по-прежнему подходит
  assert.equal(pickAgent(input({ agents: [unknown] })).agent?.agent.id, 9);
});

test("движок задачи: нет strong на движке → самый сильный и причина", () => {
  const r = pickAgent(input({ agents: [junior, dev], task: { area: "SERVER", complexity: "hard", engine: "claude" }, ruled: hardRule }));
  assert.equal(r.agent?.agent.id, 12);
  assert.equal(r.reason, "по роли backend, движок задачи claude: на claude нет модели уровня strong, взят mid");
});

test("нет кандидатов и неустановленный движок", () => {
  let r = pickAgent(input({ agents: ALL, task: { area: "DOCS" } }));
  assert.equal(r.agent, null);
  assert.equal(r.reason, "у роли writer нет агентов-исполнителей");
  // проверяющий роли backend — не исполнитель
  r = pickAgent(input({ agents: [cand(8, "backend", "reviewer", "sonnet")] }));
  assert.equal(r.agent, null);
  const off = cand(1, "backend", "worker", "sonnet", { installed: false });
  r = pickAgent(input({ agents: [off, opus] }));
  assert.equal(r.agent?.agent.id, 2);
  assert.equal(r.reason, "по роли backend, чередование моделей; движок не установлен — пропущены: a1 (claude)");
  r = pickAgent(input({ agents: [off] }));
  assert.equal(r.agent, null);
  assert.match(r.reason, /движок ни одного агента не установлен/);
});

test("проверяющий: роль devlead, нет — любая роль с правами reviewer, нет и их — без агента", () => {
  let r = pickAgent(input({ kind: "reviewer", agents: ALL }));
  assert.equal(r.agent?.agent.id, 5);
  assert.equal(r.reason, "по роли devlead, чередование моделей");
  r = pickAgent(input({ kind: "reviewer", agents: ALL.filter((c) => c !== devlead) }));
  assert.equal(r.agent?.agent.id, 6);
  assert.match(r.reason, /^проверяющий \(агентов роли devlead нет\)/);
  r = pickAgent(input({ kind: "reviewer", agents: [sonnet, opus] }));
  assert.equal(r.agent, null);
  assert.equal(r.reason, "нет агентов-проверяющих");
});

test("подпись и строка журнала; выбор модели для агента сохраняет источник правила", () => {
  assert.equal(pickLabel({ ...sonnet, model_name: "Sonnet" }), "Бэкенд · Sonnet");
  assert.equal(pickLabel(cand(9, undefined, "worker", "x")), "a9");
  assert.equal(pickLine({ agent: sonnet, reason: "по роли backend" }), "Агент: Бэкенд · sonnet (a1) — по роли backend");
  assert.equal(pickLine({ agent: null, reason: "нет" }), "Агент: без агента — нет");
  const rule = { engine: "claude", model: "s", source: "project_rule" as const, level: "normal" as Complexity, reason: "r" };
  assert.deepEqual(pickedChoice(rule, opus.agent), {
    engine: "claude",
    model: "opus",
    source: "project_rule",
    level: "normal",
    reason: "агент «a2»: модель opus",
  });
  const def = { engine: "claude", source: "engine_default" as const, reason: "r" };
  assert.equal(pickedChoice(def, { ...opus.agent, model: undefined } as Agent).source, "agent");
});

// ---------- база: кандидаты, история, probe ----------

test("pickCandidates: роль и уровень модели по каталогу; pickHistory — 30 дней, роль запуска, сложность задачи", () => {
  const db = openDb(":memory:");
  const backend = getRoleByKey(db, "backend")!;
  insertModel(db, { provider: "fake", model_id: "m-mid", engine: "fake", name: "Mid", tier: "mid", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  const a = insertAgent(db, { name: "b-mid", role: "worker", engine: "fake", model: "m-mid", allowed_commands: [], role_id: backend.id });
  const b = insertAgent(db, { name: "loose", role: "worker", engine: "nope", allowed_commands: [] });
  const cs = pickCandidates(db, (e) => e === "fake");
  const ca = cs.find((c) => c.agent.id === a.id)!;
  assert.equal(ca.role_key, "backend");
  assert.equal(ca.role_title, backend.title);
  assert.equal(ca.tier, "mid");
  assert.equal(ca.model_name, "Mid");
  assert.equal(ca.installed, true);
  const cb = cs.find((c) => c.agent.id === b.id)!;
  assert.equal(cb.role_key, undefined);
  assert.equal(cb.installed, false);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pick-db-"));
  fs.rmSync(repo, { recursive: true, force: true });
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: repo }), "2026-11-25 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-A", title: "a", complexity: "hard" }));
  board.create(p.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-B", title: "b" }));
  const now = new Date("2026-11-26T12:00:00");
  const run = (task: string, role: "worker" | "reviewer", started: string, agentId?: number) => {
    const r = insertRun(db, { project_id: p.id, task_id: task, agent: "dev-1", ...(agentId ? { agent_id: agentId } : {}), role, engine: "fake", started });
    finishRun(db, r.id, { finished: started, status: "ok", exit_code: 0, seconds: 1 });
  };
  run("SPR-1-SERVER-A", "worker", nowSecond(new Date(now.getTime() - 86_400_000)), a.id);
  run("SPR-1-SERVER-B", "worker", nowSecond(new Date(now.getTime() - 86_400_000)), a.id);
  run("SPR-1-SERVER-B", "worker", nowSecond(new Date(now.getTime() - 31 * 86_400_000)), a.id);
  run("SPR-1-SERVER-B", "reviewer", nowSecond(new Date(now.getTime() - 86_400_000)), a.id);
  run("SPR-1-SERVER-B", "worker", nowSecond(new Date(now.getTime() - 86_400_000)));
  const h = pickHistory(db, "worker", now);
  assert.deepEqual(
    h.map((x) => [x.agent_id, x.complexity]).sort(),
    [
      [a.id, "hard"],
      [a.id, "normal"],
    ],
  );
  assert.equal(pickHistory(db, "reviewer", now).length, 1);
});

test("engineInstalled: нет в сервисе, probe да/нет/ошибка, кэш", async () => {
  let calls = 0;
  const engines: Record<string, EngineAdapter> = {
    yes: { name: "yes", run: async function* () {}, probe: async () => (calls++, { installed: true }) },
    no: { name: "no", run: async function* () {}, probe: async () => ({ installed: false }) },
    bad: { name: "bad", run: async function* () {}, probe: async () => Promise.reject(new Error("x")) },
    plain: { name: "plain", run: async function* () {} },
  };
  const cache = new Map<string, boolean>();
  assert.equal(await engineInstalled(engines, "yes", cache), true);
  assert.equal(await engineInstalled(engines, "yes", cache), true);
  assert.equal(calls, 1);
  assert.equal(await engineInstalled(engines, "no", cache), false);
  assert.equal(await engineInstalled(engines, "bad", cache), false);
  assert.equal(await engineInstalled(engines, "plain", cache), true);
  assert.equal(await engineInstalled(engines, "absent", cache), false);
  assert.equal(await engineInstalled(engines, "toString", cache), false);
});

// ---------- путь задачи на поддельном движке ----------

function recordingAdapter(jobs: EngineJob[]): EngineAdapter {
  const fake = createFakeAdapter({ delayMs: 5 });
  return {
    name: "fake",
    probe: fake.probe!,
    run(job) {
      jobs.push(job);
      return fake.run(job);
    },
  };
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-pick-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);

  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, commands: ["npm test"] }), "2026-11-25 10:00");
  const board = createBoard({ db, bus: new EventBus() });
  const pid = p.id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: id, scope: [`src/${id}/`] }));
  const backend = getRoleByKey(db, "backend")!;
  const sonnetA = insertAgent(db, {
    name: "backend-sonnet",
    role: "worker",
    engine: "fake",
    model: "sonnet",
    instruction: "Свои правила.",
    allowed_commands: ["make"],
    role_id: backend.id,
  });
  const opusA = insertAgent(db, { name: "backend-opus", role: "worker", engine: "fake", model: "opus", allowed_commands: [], role_id: backend.id });
  const lines: string[] = [];
  const jobs: EngineJob[] = [];
  const opts = (extra: Partial<WorkerOptions> = {}): WorkerOptions => ({
    db,
    board,
    bus: new EventBus(),
    projectId: pid,
    name: "dev-1",
    engine: "fake",
    engines: { fake: recordingAdapter(jobs) },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: (l) => lines.push(l),
    ...extra,
  });
  return { db, board, pid, mk, backend, sonnetA, opusA, lines, jobs, opts };
}

const agentNotes = (s: Awaited<ReturnType<typeof setup>>, id: string) =>
  getTaskDetail(s.db, s.pid, id)!.events.filter((e) => e.text.startsWith("Агент: ")).map((e) => e.text);

test("rotate: две обычные задачи SERVER уходят агентам на разных моделях, у запусков agent_id, в рейтинге — агенты", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "rotate" });
  s.mk("SPR-1-SERVER-ONE");
  s.mk("SPR-1-SERVER-TWO");
  const r = await runWorker(s.opts());
  assert.equal(r.reason, "задач больше нет, выхожу");

  assert.deepEqual(s.jobs.map((j) => [j.taskId, j.model, j.agent]), [
    ["SPR-1-SERVER-ONE", "sonnet", "dev-1"],
    ["SPR-1-SERVER-TWO", "opus", "dev-1"],
  ]);
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.deepEqual(runs.map((x) => [x.task_id, x.agent_id, x.model, x.agent]), [
    ["SPR-1-SERVER-ONE", s.sonnetA.id, "sonnet", "dev-1"],
    ["SPR-1-SERVER-TWO", s.opusA.id, "opus", "dev-1"],
  ]);
  // от имени агента: инструкция роли + агента, команды агента; имя исполнителя прежнее
  const first = s.jobs[0]!;
  assert.ok(first.prompt.includes("Инструкция агента «backend-sonnet»:\n" + s.backend.instruction + "\n\nСвои правила."), first.prompt);
  assert.deepEqual(first.allowedCommands, ["npm test", "make"]);
  assert.ok(!s.jobs[1]!.prompt.includes("Свои правила."));
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-ONE")!.owner, "dev-1");
  assert.deepEqual(agentNotes(s, "SPR-1-SERVER-ONE"), [
    `Агент: ${s.backend.title} · sonnet (backend-sonnet) — по роли backend, чередование моделей`,
  ]);
  assert.deepEqual(agentNotes(s, "SPR-1-SERVER-TWO"), [`Агент: ${s.backend.title} · opus (backend-opus) — по роли backend, чередование моделей`]);
  assert.ok(s.lines.some((l) => l.startsWith("SPR-1-SERVER-ONE: Агент: ")));

  for (const id of ["SPR-1-SERVER-ONE", "SPR-1-SERVER-TWO"]) s.board.markMerged(s.pid, id, "abc123", "main");
  const rows = ratingRows(s.db);
  assert.deepEqual(rows.map((x) => [x.kind, x.agent_id, x.tasks]).sort(), [
    ["agent", s.sonnetA.id, 1],
    ["agent", s.opusA.id, 1],
  ]);
  assert.ok(rows.every((x) => !x.label.includes("без агента")));
});

test("role: агент на модели из правила проекта; без такого агента — анонимно", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "role" });
  setProjectRouting(s.db, s.pid, { rules: { easy: null, normal: { engine: "fake", model: "opus" }, hard: null }, escalate_after: null });
  s.mk("SPR-1-SERVER-ONE");
  s.mk("SPR-1-SERVER-TWO");
  await runWorker(s.opts());
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.deepEqual(runs.map((x) => [x.agent_id, x.model, x.model_source]), [
    [s.opusA.id, "opus", "project_rule"],
    [s.opusA.id, "opus", "project_rule"],
  ]);

  setProjectRouting(s.db, s.pid, { rules: { easy: null, normal: { engine: "fake", model: "gpt" }, hard: null }, escalate_after: null });
  s.mk("SPR-1-SERVER-THREE");
  await runWorker(s.opts());
  const last = listRuns(s.db, { projectId: s.pid }).at(-1)!;
  assert.equal(last.agent_id ?? null, null);
  assert.equal(last.model, "gpt");
  assert.deepEqual(agentNotes(s, "SPR-1-SERVER-THREE"), ["Агент: без агента — по роли backend: агента на модели gpt нет"]);
});

test("off: без агента и без записей о выборе, как раньше", async (t) => {
  const s = await setup(t);
  s.mk("SPR-1-SERVER-ONE");
  s.mk("SPR-1-SERVER-TWO");
  await runWorker(s.opts());
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.equal(runs.length, 2);
  for (const r of runs) {
    assert.equal(r.agent_id ?? null, null);
    assert.equal(r.model ?? null, null);
  }
  assert.deepEqual(agentNotes(s, "SPR-1-SERVER-ONE"), []);
  assert.deepEqual(s.jobs.map((j) => j.allowedCommands), [["npm test"], ["npm test"]]);
});

test("исполнитель-агент работает как раньше и при rotate", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "rotate" });
  s.mk("SPR-1-SERVER-ONE");
  await runWorker(s.opts({ agent: s.opusA, name: s.opusA.name }));
  assert.equal(listRuns(s.db, { projectId: s.pid })[0]!.agent_id, s.opusA.id);
  assert.deepEqual(agentNotes(s, "SPR-1-SERVER-ONE"), []);
});

test("rotate: проверку берёт агент роли devlead", async (t) => {
  const s = await setup(t);
  updateProject(s.db, s.pid, { agent_pick: "rotate", review: true });
  const devleadRole = getRoleByKey(s.db, "devlead")!;
  const judge = insertAgent(s.db, { name: "devlead-x", role: "reviewer", engine: "fake", model: "x", allowed_commands: [], role_id: devleadRole.id });
  s.mk("SPR-1-SERVER-ONE");
  await runWorker(s.opts({ review: true, name: "dev-1" }));
  assert.equal(getTask(s.db, s.pid, "SPR-1-SERVER-ONE")!.status, "review");
  await runWorker(s.opts({ review: true, name: "dev-2" }));
  const task = getTask(s.db, s.pid, "SPR-1-SERVER-ONE")!;
  assert.equal(task.status, "done");
  assert.equal(task.reviewer, "dev-2");
  const runs = listRuns(s.db, { projectId: s.pid });
  assert.deepEqual(runs.map((x) => [x.role, x.agent_id]), [
    ["worker", s.sonnetA.id],
    ["reviewer", judge.id],
  ]);
  assert.deepEqual(s.jobs[1]!.allowedCommands, []);
});

test("pickCandidates: архивный агент не кандидат, после возврата — снова кандидат", () => {
  const db = openDb(":memory:");
  const a = insertAgent(db, { name: "keep", role: "worker", engine: "fake", allowed_commands: [] });
  const b = insertAgent(db, { name: "gone", role: "worker", engine: "fake", allowed_commands: [] });
  setAgentArchived(db, b.id, "2026-12-01 12:00:00");
  assert.deepEqual(pickCandidates(db, () => true).map((c) => c.agent.id), [a.id]);
  setAgentArchived(db, b.id, null);
  assert.deepEqual(pickCandidates(db, () => true).map((c) => c.agent.id), [a.id, b.id]);
});
