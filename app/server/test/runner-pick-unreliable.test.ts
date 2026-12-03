import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, DEFAULT_RELIABILITY_SETTINGS } from "@sheberhana/shared";
import type { Agent, Complexity, ModelTier, Task } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { setReliabilitySettings } from "../src/db/fallback.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { addEvent, getTask, insertTask } from "../src/db/tasks.ts";
import { pickAgent, pickCandidates, pickLine } from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";

// ---------- чистая функция: ненадёжные пары и сложная задача ----------

function cand(id: number, model: string | undefined, tier: ModelTier | null, unreliable = false, engine = "claude"): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role: "worker", engine, allowed_commands: [] };
  if (model) agent.model = model;
  const c: PickCandidate = { agent, installed: true, role_key: "backend", role_title: "Бэкенд", tier };
  if (unreliable) c.unreliable = true;
  return c;
}

const rule = (level: Complexity) => ({ engine: "claude", model: "opus", level, base: level });

function input(complexity: Complexity, agents: PickCandidate[], over: Partial<PickInput> = {}): PickInput {
  return {
    kind: "worker",
    task: { area: "SERVER", complexity },
    project: { agent_pick: "rotate" },
    agents,
    ruled: rule(complexity),
    history: [],
    ...over,
  };
}

test("hard: надёжный и ненадёжный — берётся надёжный, пропущенный назван в строке журнала", () => {
  // ненадёжный — с меньшим id и без запусков: без новой проверки выбрали бы его
  const bad = cand(1, "opus", "strong", true);
  const good = cand(2, "gpt-5", "strong", false, "codex");
  const r = pickAgent(input("hard", [bad, good], { history: [{ agent_id: 2, complexity: "hard" }] }));
  assert.equal(r.agent?.agent.id, 2);
  assert.equal(r.reason, "по роли backend, чередование моделей; ненадёжные для сложной задачи пропущены: a1 (claude opus)");
  assert.equal(
    pickLine(r),
    "Агент: Бэкенд · gpt-5 (a2) — по роли backend, чередование моделей; ненадёжные для сложной задачи пропущены: a1 (claude opus)",
  );
});

test("hard: агент без модели назван одним движком; несколько пропущенных — через запятую", () => {
  const noModel = cand(1, undefined, null, true, "antigravity");
  const bad = cand(2, "opus", "strong", true);
  const good = cand(3, "sonnet", "strong");
  const r = pickAgent(input("hard", [noModel, bad, good]));
  assert.equal(r.agent?.agent.id, 3);
  // noModel без уровня для strong не подходит, пока есть известный strong — в пропущенных только bad
  assert.match(r.reason, /пропущены: a2 \(claude opus\)$/);
  const r2 = pickAgent(input("hard", [bad, cand(4, "opus-2", "strong", true), good]));
  assert.equal(r2.agent?.agent.id, 3);
  assert.match(r2.reason, /пропущены: a2 \(claude opus\), a4 \(claude opus-2\)$/);
  const r3 = pickAgent(input("hard", [noModel, cand(5, undefined, null)]));
  assert.equal(r3.agent?.agent.id, 5);
  assert.match(r3.reason, /пропущены: a1 \(antigravity\)$/);
});

test("hard: только ненадёжные — берётся ненадёжный по обычному правилу с пометкой", () => {
  const a = cand(1, "opus", "strong", true);
  const b = cand(2, "gpt-5", "strong", true, "codex");
  const r = pickAgent(input("hard", [a, b], { history: [{ agent_id: 1, complexity: "hard" }] }));
  assert.equal(r.agent?.agent.id, 2, "чередование по запускам сохраняется среди ненадёжных");
  assert.equal(r.reason, "по роли backend, чередование моделей; надёжных нет — взят ненадёжный");
});

test("hard: надёжный, но слабее нужного уровня, не вытесняет ненадёжного strong", () => {
  const bad = cand(1, "opus", "strong", true);
  const weak = cand(2, "haiku", "cheap");
  const r = pickAgent(input("hard", [bad, weak]));
  assert.equal(r.agent?.agent.id, 1);
  assert.match(r.reason, /надёжных нет — взят ненадёжный$/);
});

test("easy и normal: ненадёжный не исключается, строка без пометок", () => {
  const bad = cand(1, "sonnet", "mid", true);
  const good = cand(2, "sonnet-2", "mid");
  for (const level of ["easy", "normal"] as Complexity[]) {
    const r = pickAgent(input(level, [bad, good]));
    assert.equal(r.agent?.agent.id, 1, level);
    assert.equal(r.reason, "по роли backend, чередование моделей", level);
  }
  // без сложности — как normal
  const r = pickAgent({ ...input("normal", [bad, good]), task: { area: "SERVER" } });
  assert.equal(r.agent?.agent.id, 1);
  // повышение до сложной правилами не делает задачу сложной: смотрим сложность задачи
  const raised = pickAgent(input("normal", [cand(1, "opus", "strong", true), cand(2, "o2", "strong")], { ruled: { ...rule("hard"), base: "normal" } }));
  assert.equal(raised.agent?.agent.id, 1);
});

test("два агента одного движка разных моделей — исключается только помеченная пара", () => {
  const bad = cand(1, "opus", "strong", true);
  const good = cand(2, "opus-next", "strong");
  const r = pickAgent(input("hard", [bad, good]));
  assert.equal(r.agent?.agent.id, 2);
  assert.match(r.reason, /пропущены: a1 \(claude opus\)$/);
});

test("движок задачи: уровень по сложности и пропуск ненадёжных; нет strong — самый сильный, тоже без ненадёжных", () => {
  const bad = cand(1, "opus", "strong", true);
  const good = cand(2, "opus-next", "strong");
  let r = pickAgent(input("hard", [bad, good], { task: { area: "SERVER", complexity: "hard", engine: "claude" } }));
  assert.equal(r.agent?.agent.id, 2);
  assert.equal(r.reason, "по роли backend, движок задачи claude, уровень strong; ненадёжные для сложной задачи пропущены: a1 (claude opus)");
  r = pickAgent(
    input("hard", [cand(3, "s1", "mid", true), cand(4, "s2", "mid")], { task: { area: "SERVER", complexity: "hard", engine: "claude" } }),
  );
  assert.equal(r.agent?.agent.id, 4);
  assert.match(r.reason, /взят mid; ненадёжные для сложной задачи пропущены: a3 \(claude s1\)$/);
});

test("модель задачи и режим role: выбор владельца, единственная пара — с пометкой", () => {
  const bad = cand(1, "opus", "strong", true);
  let r = pickAgent(input("hard", [bad], { task: { area: "SERVER", complexity: "hard", model: "opus" } }));
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.reason, "по роли backend, модель задачи opus; надёжных нет — взят ненадёжный");
  r = pickAgent({ ...input("hard", [bad, cand(2, "gpt", "strong", false, "codex")]), project: { agent_pick: "role" } });
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.reason, "по роли backend, модель по правилам сложности; надёжных нет — взят ненадёжный");
});

// ---------- база: pickCandidates ставит unreliable по журналу запусков ----------

type Db = ReturnType<typeof openDb>;
const QUIT = "auto-1 завершился, не закрыв задачу";

let seq = 0;
function run(db: Db, pid: number, engine: string, model: string | undefined, fail: boolean): void {
  const id = `SPR-1-SERVER-U${++seq}`;
  if (!getTask(db, pid, id)) {
    const task: Task = {
      id, project_id: pid, title: "t", sprint: 1, area: "SERVER", priority: "P1", status: "new", branch: `task/${id}`,
      scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: "2026-11-25 10:00", updated: "2026-11-25 10:00",
    };
    insertTask(db, task, "");
  }
  const r = insertRun(db, { project_id: pid, task_id: id, agent: "auto-1", role: "worker", engine, ...(model ? { model } : {}), started: "2026-11-25 10:00:00" });
  finishRun(db, r.id, { finished: "2026-11-25 10:01:00", status: "ok", exit_code: 0, seconds: 60 });
  if (fail) addEvent(db, pid, id, "2026-11-25 10:01", "sheber", QUIT);
}

test("pickCandidates: unreliable по сбоям пары; у надёжных поля нет; ручная пометка главнее", () => {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/tmp/sheber-pick-unrel" }), "2026-11-25 10:00").id;
  const backend = getRoleByKey(db, "backend")!;
  for (const id of ["m-bad", "m-good", "m-new"]) {
    insertModel(db, { provider: "fake", model_id: id, engine: "fake", name: id, tier: "strong", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  }
  const agent = (name: string, model?: string) =>
    insertAgent(db, { name, role: "worker", engine: "fake", ...(model ? { model } : {}), allowed_commands: [], role_id: backend.id });
  const bad = agent("bad", "m-bad");
  const good = agent("good", "m-good");
  const fresh = agent("fresh", "m-new");
  const bare = agent("bare");

  // пустая база — все надёжные
  assert.ok(pickCandidates(db, () => true).every((c) => !Object.hasOwn(c, "unreliable")));

  // m-bad: 4 сбоя из 5 (0.8 > 0.25); m-good: 5 без сбоев; движок целиком: 4 из 10 (0.4) — ненадёжен
  for (let k = 0; k < 5; k++) run(db, pid, "fake", "m-bad", k < 4);
  for (let k = 0; k < 5; k++) run(db, pid, "fake", "m-good", false);
  const byId = () => new Map(pickCandidates(db, () => true).map((c) => [c.agent.id, c]));
  let cs = byId();
  assert.equal(cs.get(bad.id)!.unreliable, true);
  assert.equal(Object.hasOwn(cs.get(good.id)!, "unreliable"), false, "надёжный — без поля, старые сравнения не меняются");
  assert.equal(Object.hasOwn(cs.get(fresh.id)!, "unreliable"), false, "модель без запусков — сбои других моделей не в счёт");
  assert.equal(cs.get(bare.id)!.unreliable, true, "агент без модели — по строке движка целиком");

  // сквозь выбор: сложная задача уходит к надёжному
  const r = pickAgent({
    kind: "worker",
    task: { area: "SERVER", complexity: "hard" },
    project: { agent_pick: "rotate" },
    agents: [...cs.values()],
    ruled: { engine: "fake", model: "m-good", level: "hard", base: "hard" },
    history: [],
  });
  assert.equal(r.agent?.agent.id, good.id);
  assert.match(r.reason, /ненадёжные для сложной задачи пропущены: bad \(fake m-bad\)/);

  // ручная пометка: пара m-bad объявлена надёжной, m-good — ненадёжной
  setReliabilitySettings(db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides: { "fake/m-bad": "reliable", "fake/m-good": "unreliable" } });
  cs = byId();
  assert.equal(Object.hasOwn(cs.get(bad.id)!, "unreliable"), false);
  assert.equal(cs.get(good.id)!.unreliable, true);
  db.close();
});
