import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { OrchestraPhase, OrchestraRole } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent } from "../src/db/agents.ts";
import { insertPlan } from "../src/db/plans.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import {
  insertOrchestra,
  insertOrchestraMessage,
  insertOrchestraRole,
  listOrchestraMessages,
  updateOrchestra,
  updateOrchestraBuild,
} from "../src/db/orchestra.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { OWNER_ANSWER, TECHLEAD_ANSWER, createOrchestraCurator, pickCurator, questionText } from "../src/orchestra/curator.ts";

type T = { after: (fn: () => void | Promise<void>) => void };
type Script = (job: EngineJob, role: string) => string | null | Promise<string | null>;

/** Поддельный движок: пишет reply-<раунд>-<ключ>.json по сценарию. */
function fakeEngine(script: Script, jobs: EngineJob[]): EngineAdapter & { inflight: { now: number; max: number } } {
  const inflight = { now: 0, max: 0 };
  return {
    name: "fake",
    inflight,
    async *run(job) {
      const m = /reply-(\d+)-([a-z0-9-]+)\.json/.exec(job.prompt);
      if (!m) throw new Error(`непонятное задание: ${job.prompt.slice(0, 80)}`);
      jobs.push(job);
      inflight.now += 1;
      inflight.max = Math.max(inflight.max, inflight.now);
      try {
        await new Promise((r) => setTimeout(r, 10));
        const text = await script(job, m[2]!);
        if (text !== null && job.outDir) fs.writeFileSync(path.join(job.outDir, m[0]), text);
      } finally {
        inflight.now -= 1;
      }
      yield { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0.01, model: "fake-1" };
      yield { type: "end", exit_code: 0 };
    },
  };
}

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`не дождались: ${what}`);
}

const json = (v: unknown) => JSON.stringify(v);
const ROLES: [string, OrchestraPhase][] = [
  ["analyst", "need"],
  ["backend", "build"],
  ["techlead", "build"],
];

function world(t: T, script: Script, opts: { status?: "swarm" | "summary"; start?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-orch-curator-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const db = openDb(":memory:");
  const project = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-11-27 10:00");
  const { orchestra, build } = insertOrchestra(db, { project_id: project.id, goal: "Новостной портал", created: "2026-11-27 10:00:00" });
  for (const [key, phase] of ROLES) {
    const agent = insertAgent(db, { name: `${key}-sonnet`, role: "worker", engine: "claude", model: "claude-sonnet-5-5", allowed_commands: [] });
    insertOrchestraRole(db, { build_id: build.id, key, title: `Роль ${key}`, rights: "worker", phase, instruction: `Инструкция ${key}`, agent_id: agent.id });
  }
  const planId = insertPlan(db, { project_id: project.id, goal: "цель", kind: "task", engine: "claude", max_turns: 10, created: "2026-11-27 10:00:00" }).id;
  updateOrchestraBuild(db, build.id, { plan_id: planId, spec: "# ТЗ\nЛента", contract: "# Контракт\nGET /news", updated: "2026-11-27 10:05:00" });
  updateOrchestra(db, orchestra.id, { status: opts.status ?? "swarm", plan_id: planId, main_task_id: "SPR-1-SERVER-MAIN", updated: "2026-11-27 10:05:00" });

  const bus = new EventBus();
  const board = createBoard({ db, bus });
  board.create(project.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-API", title: "API ленты", scope: ["src/api.ts"] }), { planId });
  board.create(project.id, CreateTaskSchema.parse({ id: "SPR-1-WEB-FEED", title: "Страница ленты", scope: ["src/web.ts"] }), { planId });
  board.create(project.id, CreateTaskSchema.parse({ id: "SPR-1-SERVER-OTHER", title: "Чужая", scope: ["src/other.ts"] }));
  const jobs: EngineJob[] = [];
  const engine = fakeEngine(script, jobs);
  const plansDir = path.join(root, "plans");
  const curators: ReturnType<typeof createOrchestraCurator>[] = [];
  const mk = () => {
    const c = createOrchestraCurator({ db, bus, board, engines: { claude: engine }, plansDir });
    curators.push(c);
    return c;
  };
  const curator = opts.start === false ? undefined : mk();
  t.after(async () => {
    for (const c of curators) {
      c.dispose();
      await c.idle();
    }
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const pid = project.id;
  const status = (id: string) => getTask(db, pid, id)!.status;
  const notes = (id: string) => listEvents(db, pid, id).filter((e) => e.kind === "note" && e.text.startsWith("Ответ ")).map((e) => `${e.who}: ${e.text}`);
  const msgs = () => listOrchestraMessages(db, build.id);
  return { db, bus, board, pid, orchestraId: orchestra.id, buildId: build.id, planId, jobs, engine, curator, mk, status, notes, msgs, root };
}

test("pickCurator: curate, затем techlead (ключ или справочник), затем первая роль build", () => {
  const r = (key: string, phase: OrchestraPhase, from_role: string | null = null): OrchestraRole => ({
    id: 1,
    build_id: 1,
    key,
    title: key,
    rights: "worker",
    instruction: "",
    agent_id: null,
    phase,
    knowledge: [],
    from_role,
  });
  assert.equal(pickCurator([r("a", "build"), r("tl", "build", "techlead"), r("c", "curate")])?.key, "c");
  assert.equal(pickCurator([r("a", "build"), r("tl", "build", "techlead")])?.key, "tl");
  assert.equal(pickCurator([r("n", "need"), r("a", "build"), r("b", "build")])?.key, "a");
  assert.equal(pickCurator([r("n", "need")]), undefined);
});

test("ответ техлида: вопрос в чате с task_id → журнал задачи и hold → new", async (t) => {
  const w = world(t, (job, role) => {
    assert.equal(role, "techlead");
    assert.match(job.prompt, /SPR-1-SERVER-API «API ленты»/);
    assert.match(job.prompt, /SPEC\.md/);
    assert.match(job.prompt, /CONTRACT\.md/);
    return json({ text: "Формат даты — ISO 8601, см. контракт" });
  });
  w.board.hold(w.pid, "SPR-1-SERVER-API", "какой формат даты в API?");
  await waitFor(() => w.status("SPR-1-SERVER-API") === "new", "задача вернулась в new");
  await w.curator!.idle();

  const q = w.msgs().find((m) => m.kind === "question" && m.author === "orchestrator")!;
  assert.equal(q.task_id, "SPR-1-SERVER-API");
  assert.deepEqual(q.to, ["techlead"]);
  assert.equal(q.text, "Вопрос исполнителя по задаче SPR-1-SERVER-API «API ленты»: какой формат даты в API?");
  assert.deepEqual(w.notes("SPR-1-SERVER-API"), [`techlead: ${TECHLEAD_ANSWER} Формат даты — ISO 8601, см. контракт`]);
  assert.ok(w.msgs().some((m) => m.kind === "system" && m.text === "Задача SPR-1-SERVER-API возвращена в работу" && m.task_id === "SPR-1-SERVER-API"));
  // ТЗ и контракт из сборки выгружены куратору файлами
  const spec = /\(([^()]+SPEC\.md)\)/.exec(w.jobs[0]!.prompt)![1]!;
  assert.equal(fs.readFileSync(spec, "utf8"), "# ТЗ\nЛента");
});

test("вопрос владельцу → ответ владельца → журнал и new; повторный ответ — только в журнал", async (t) => {
  const w = world(t, () => json({ text: "Не знаю", questions: [{ to: "owner", text: "Нужна ли пагинация?", blocking: true }] }));
  w.board.hold(w.pid, "SPR-1-WEB-FEED", "нужна ли пагинация?");
  await waitFor(() => w.msgs().some((m) => m.to.includes("owner") && m.task_id === "SPR-1-WEB-FEED"), "вопрос владельцу");
  await w.curator!.idle();
  assert.equal(w.status("SPR-1-WEB-FEED"), "hold");
  assert.deepEqual(w.notes("SPR-1-WEB-FEED"), []);
  const ask = w.msgs().find((m) => m.author === "orchestrator" && m.to.includes("owner") && m.task_id === "SPR-1-WEB-FEED")!;
  assert.equal(ask.kind, "question");
  assert.equal(ask.blocking, true);
  assert.match(ask.text, /Нужна ли пагинация\?/);

  const reply = (text: string, replyTo: number) => {
    const m = insertOrchestraMessage(w.db, { build_id: w.buildId, author: "owner", kind: "message", text, reply_to: replyTo, created: "2026-11-27 11:00:00" });
    w.bus.emit({ type: "orchestra.message", project_id: w.pid, orchestra_id: w.orchestraId, build: 1, message: m });
  };
  reply("Да, по 20", ask.id);
  await waitFor(() => w.status("SPR-1-WEB-FEED") === "new", "задача вернулась в new");
  await w.curator!.idle();
  assert.deepEqual(w.notes("SPR-1-WEB-FEED"), [`owner: ${OWNER_ANSWER} Да, по 20`]);

  // уточнение на первый вопрос задачи: задача уже не в hold — только журнал
  const first = w.msgs().find((m) => m.kind === "question" && m.task_id === "SPR-1-WEB-FEED" && m.to.includes("techlead"))!;
  reply("И бесконечная прокрутка", first.id);
  await waitFor(() => w.notes("SPR-1-WEB-FEED").length === 2, "вторая запись журнала");
  await w.curator!.idle();
  assert.equal(w.status("SPR-1-WEB-FEED"), "new");
  assert.equal(listEvents(w.db, w.pid, "SPR-1-WEB-FEED").filter((e) => e.kind === "resume").length, 1);
});

test("паузы владельца, технические паузы и задачи вне оркестра — без реакции", async (t) => {
  const w = world(t, () => json({ text: "ответ" }));
  w.board.hold(w.pid, "SPR-1-SERVER-API", "владелец поставил", "owner");
  w.board.hold(w.pid, "SPR-1-WEB-FEED", "сервис упал", "auto");
  w.board.hold(w.pid, "SPR-1-SERVER-OTHER", "вопрос не по оркестру");
  await new Promise((r) => setTimeout(r, 50));
  await w.curator!.idle();
  assert.equal(w.jobs.length, 0);
  assert.equal(w.msgs().length, 0);
  assert.deepEqual([w.status("SPR-1-SERVER-API"), w.status("SPR-1-WEB-FEED"), w.status("SPR-1-SERVER-OTHER")], ["hold", "hold", "hold"]);
});

test("оркестр не в рое — без реакции", async (t) => {
  const w = world(t, () => json({ text: "ответ" }), { status: "summary" });
  w.board.hold(w.pid, "SPR-1-SERVER-API", "вопрос");
  await new Promise((r) => setTimeout(r, 50));
  await w.curator!.idle();
  assert.equal(w.jobs.length, 0);
  assert.equal(w.status("SPR-1-SERVER-API"), "hold");
});

test("задачу сняли с паузы руками до ответа — ответ только в журнал", async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const w = world(t, async () => {
    await gate;
    return json({ text: "Делай по контракту" });
  });
  w.board.hold(w.pid, "SPR-1-SERVER-API", "как назвать поле?");
  await waitFor(() => w.jobs.length === 1, "ход куратора начался");
  w.board.resume(w.pid, "SPR-1-SERVER-API");
  release();
  await waitFor(() => w.notes("SPR-1-SERVER-API").length === 1, "ответ в журнале");
  await w.curator!.idle();
  assert.equal(w.status("SPR-1-SERVER-API"), "new");
  assert.equal(listEvents(w.db, w.pid, "SPR-1-SERVER-API").filter((e) => e.kind === "resume").length, 1);
});

test("ходы куратора одного оркестра — по одному; ошибка хода — system, задача остаётся в hold", async (t) => {
  const w = world(t, (_job, _role) => null);
  w.board.hold(w.pid, "SPR-1-SERVER-API", "вопрос 1");
  w.board.hold(w.pid, "SPR-1-WEB-FEED", "вопрос 2");
  await waitFor(() => w.jobs.length === 2, "оба хода");
  await w.curator!.idle();
  assert.equal(w.engine.inflight.max, 1);
  assert.deepEqual([w.status("SPR-1-SERVER-API"), w.status("SPR-1-WEB-FEED")], ["hold", "hold"]);
  const sys = w.msgs().filter((m) => m.kind === "system").map((m) => m.text);
  assert.ok(sys.some((s) => s.includes("не ответила")), sys.join("\n"));
  assert.ok(sys.some((s) => s === "Куратор не ответил по задаче SPR-1-SERVER-API — задача остаётся на паузе"), sys.join("\n"));
  assert.deepEqual(w.notes("SPR-1-SERVER-API"), []);
});

test("resume(): подзадачи в hold без вопроса в чате обрабатываются, с вопросом и паузы владельца — нет", async (t) => {
  const w = world(t, () => json({ text: "ответ после рестарта" }), { start: false });
  w.board.hold(w.pid, "SPR-1-SERVER-API", "вопрос до рестарта");
  w.board.hold(w.pid, "SPR-1-WEB-FEED", "вопрос уже задан");
  insertOrchestraMessage(w.db, {
    build_id: w.buildId,
    author: "orchestrator",
    to: ["techlead"],
    kind: "question",
    text: questionText(getTask(w.db, w.pid, "SPR-1-WEB-FEED")!),
    task_id: "SPR-1-WEB-FEED",
    created: "2026-11-27 11:00:00",
  });
  w.board.hold(w.pid, "SPR-1-SERVER-OTHER", "не оркестр");
  const c = w.mk();
  c.resume();
  await waitFor(() => w.status("SPR-1-SERVER-API") === "new", "задача из resume вернулась в new");
  await c.idle();
  assert.equal(w.jobs.length, 1);
  assert.equal(w.status("SPR-1-WEB-FEED"), "hold");
  // повторный resume — вопрос уже есть, ничего не делает
  c.resume();
  await c.idle();
  assert.equal(w.jobs.length, 1);
});
