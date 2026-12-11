import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema, CreateTaskSchema, DEFAULT_RELIABILITY_SETTINGS } from "@sheberhana/shared";
import type { Agent, Complexity, EngineEvent, FailRuleSettings, ModelTier, Task } from "@sheberhana/shared";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { nowSecond } from "../src/core/time.ts";
import { openDb } from "../src/db/index.ts";
import { insertAgent, insertModel } from "../src/db/agents.ts";
import { setReliabilitySettings } from "../src/db/fallback.ts";
import { insertProject, updateProject } from "../src/db/projects.ts";
import { getRoleByKey } from "../src/db/roles.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { addEvent, getTask, insertTask, listEvents } from "../src/db/tasks.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";
import type { ModelChoice } from "../src/routing/choose.ts";
import { pickAgent, pickCandidates } from "../src/runner/pick-agent.ts";
import type { PickCandidate, PickInput } from "../src/runner/pick-agent.ts";
import { FAIL_RULE_SAFE, failGate, failSafeChoice, markFailRule } from "../src/runner/pick-fail-rule.ts";
import { chooseFor, pickFor, pickedChoice } from "../src/runner/worker-claim.ts";
import type { WorkerCtx } from "../src/runner/worker-context.ts";
import { runWorker } from "../src/runner/worker.ts";

// ---------- чистая функция: отключённые правилом пары в выборе агента ----------

const NOTE = "claude bad пропущена: сбои 58% за 7 дн. (7 из 12), порог 20%";
const SHARE = "claude bad: сбои 58% за 7 дн. (7 из 12), порог 20%";

function cand(id: number, model: string, tier: ModelTier, over: Partial<PickCandidate> = {}, role: Agent["role"] = "worker"): PickCandidate {
  const agent: Agent = { id, name: `a${id}`, role, engine: "claude", model, allowed_commands: [] };
  return { agent, installed: true, role_key: role === "worker" ? "backend" : "devlead", role_title: "Бэкенд", tier, ...over };
}

function input(complexity: Complexity, agents: PickCandidate[], over: Partial<PickInput> = {}): PickInput {
  return {
    kind: "worker",
    task: { area: "SERVER", complexity },
    project: { agent_pick: "rotate" },
    agents,
    ruled: { engine: "claude", model: "good", level: complexity, base: complexity },
    history: [],
    ...over,
  };
}

test("rotate: пара одного из двух агентов роли отключена — обычная задача уходит другому, причина названа", () => {
  // отключённый — с меньшим id и без запусков: без правила взяли бы его
  const off = cand(1, "bad", "mid", { rule_off: NOTE });
  const ok = cand(2, "good", "mid");
  const history = [{ agent_id: 2, complexity: "normal" as const }];
  const r = pickAgent(input("normal", [off, ok], { history }));
  assert.equal(r.agent?.agent.id, 2);
  assert.equal(r.reason, `по роли backend, чередование моделей; пропущены из-за сбоев: ${NOTE}`);
  assert.equal(r.rule, `пропущены из-за сбоев: ${NOTE}`);
  // без пометки правила — как раньше: первым идёт не бравший
  const before = pickAgent(input("normal", [cand(1, "bad", "mid"), ok], { history }));
  assert.equal(before.agent?.agent.id, 1);
  assert.equal(before.reason, "по роли backend, чередование моделей");
  assert.equal(before.rule, undefined);
  // чередование остаётся среди неотключённых
  const third = cand(3, "good-2", "mid");
  const turn = pickAgent(input("normal", [off, ok, third], { history }));
  assert.equal(turn.agent?.agent.id, 3);
  // два агента одной пары — строка одна; агент чужой роли в причину не попадает
  const twin = cand(4, "bad", "mid", { rule_off: NOTE });
  const alien = cand(5, "worse", "mid", { rule_off: "claude worse пропущена: сбои 90%", role_key: "frontend" });
  assert.equal(pickAgent(input("normal", [off, twin, alien, ok])).rule, `пропущены из-за сбоев: ${NOTE}`);
});

test("лёгкая задача и пора пробы — берётся отключённая пара; обычная задача и пара без пробы — нет", () => {
  const due = cand(2, "bad", "mid", { rule_off: NOTE, probe_due: true });
  const ok = cand(1, "good", "mid");
  const r = pickAgent(input("easy", [ok, due]));
  assert.equal(r.agent?.agent.id, 2);
  assert.equal(r.reason, `по роли backend, чередование моделей; пробная задача раз в сутки: ${SHARE}`);
  assert.equal(r.rule, `пробная задача раз в сутки: ${SHARE}`);
  // обычная задача пробой не становится
  const normal = pickAgent(input("normal", [ok, due]));
  assert.equal(normal.agent?.agent.id, 1);
  assert.match(normal.reason, /пропущены из-за сбоев/);
  // лёгкая после повышения (исходная — обычная) — тоже не проба
  const raised = pickAgent(input("easy", [ok, due], { ruled: { engine: "claude", model: "good", level: "easy", base: "normal" } }));
  assert.equal(raised.agent?.agent.id, 1);
  // проба уже была (probe_due снят) — лёгкая задача уходит другому
  const done = pickAgent(input("easy", [ok, cand(2, "bad", "mid", { rule_off: NOTE })]));
  assert.equal(done.agent?.agent.id, 1);
  assert.equal(done.rule, `пропущены из-за сбоев: ${NOTE}`);
  // пара с пробой, но движок под лимитом — проба не даётся
  const limited = pickAgent(input("easy", [ok, cand(2, "bad", "mid", { rule_off: NOTE, probe_due: true, limit_until: "2099-01-01 00:00:00" })]));
  assert.equal(limited.agent?.agent.id, 1);
});

test("все агенты роли отключены — без агента с причиной о правиле", () => {
  const a = cand(1, "bad", "mid", { rule_off: NOTE });
  const b = cand(2, "bad-2", "mid", { rule_off: "claude bad-2 пропущена: сбои 40%" });
  const r = pickAgent(input("normal", [a, b, cand(3, "good", "mid", { role_key: "frontend" })]));
  assert.equal(r.agent, null);
  assert.equal(
    r.reason,
    `по роли backend: все агенты роли — на парах, отключённых правилом сбоев; пропущены из-за сбоев: ${NOTE}; claude bad-2 пропущена: сбои 40%`,
  );
  assert.match(r.rule ?? "", /^пропущены из-за сбоев: /);
  // остальные есть, но под лимитом — причина лимита и строка правила
  const lim = pickAgent(input("normal", [a, cand(4, "good", "mid", { limit_until: "2099-01-01 00:00:00" })]));
  assert.equal(lim.agent, null);
  assert.match(lim.reason, /действует лимит.*; пропущены из-за сбоев: /);
});

test("режим role: агент на модели правил отключён — без агента, причина названа", () => {
  const off = cand(1, "good", "mid", { rule_off: NOTE });
  const other = cand(2, "other", "mid");
  const r = pickAgent({ ...input("normal", [off, other]), project: { agent_pick: "role" } });
  assert.equal(r.agent, null);
  assert.equal(r.reason, `по роли backend: агента на модели good нет; пропущены из-за сбоев: ${NOTE}`);
  // без пометки — как раньше
  const before = pickAgent({ ...input("normal", [cand(1, "good", "mid"), other]), project: { agent_pick: "role" } });
  assert.equal(before.agent?.agent.id, 1);
  // проба в режиме role — на той же модели правил
  const probe = pickAgent({ ...input("easy", [cand(1, "good", "mid", { rule_off: NOTE, probe_due: true }), other]), project: { agent_pick: "role" } });
  assert.equal(probe.agent?.agent.id, 1);
  assert.match(probe.reason, /пробная задача раз в сутки/);
});

test("модель или движок задачи — выбор владельца: правило не применяется, доля сбоев в причине", () => {
  const off = cand(1, "bad", "mid", { rule_off: NOTE });
  const ok = cand(2, "good", "mid");
  const r = pickAgent(input("normal", [off, ok], { task: { area: "SERVER", complexity: "normal", model: "bad" } }));
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.reason, `по роли backend, модель задачи bad; выбор владельца, правило сбоев не применено: ${SHARE}`);
  assert.equal(r.rule, `выбор владельца, правило сбоев не применено: ${SHARE}`);
  // движок задачи: взят неотключённый агент — строки правила нет
  const eng = pickAgent(
    input("normal", [off, ok], { task: { area: "SERVER", complexity: "normal", engine: "claude" }, history: [{ agent_id: 1, complexity: "normal" }] }),
  );
  assert.equal(eng.agent?.agent.id, 2);
  assert.equal(eng.rule, undefined);
  assert.doesNotMatch(eng.reason, /сбо/);
});

test("проверяющий и выключенный выбор — без изменений", () => {
  const off = cand(1, "bad", "mid", { rule_off: NOTE }, "reviewer");
  const ok = cand(2, "good", "mid", {}, "reviewer");
  const r = pickAgent(input("normal", [off, ok], { kind: "reviewer" }));
  assert.equal(r.agent?.agent.id, 1);
  assert.equal(r.reason, "по роли devlead, чередование моделей");
  const none = pickAgent(input("normal", [cand(3, "bad", "mid", { rule_off: NOTE })], { project: { agent_pick: "off" } }));
  assert.deepEqual(none, { agent: null, reason: "выбор агента выключен" });
});

// ---------- база: пометки кандидатов, память выборов, правила сложности ----------

type Db = ReturnType<typeof openDb>;
const QUIT = "auto-1 завершился, не закрыв задачу";
const RULE: FailRuleSettings = { enabled: true, days: 7, min_runs: 3, max_failure_share: 0.2 };
const setRule = (db: Db, rule: FailRuleSettings, overrides: Record<string, "reliable" | "unreliable"> = {}) =>
  setReliabilitySettings(db, { ...DEFAULT_RELIABILITY_SETTINGS, overrides, fail_rule: rule });

let seq = 0;
/** Законченный запуск исполнителя пары `hoursAgo` часов назад на своей задаче; fail — «вышел, не закрыв». */
function run(db: Db, pid: number, engine: string, model: string | undefined, fail: boolean, hoursAgo = 48): void {
  const id = `SPR-1-SERVER-F${++seq}`;
  const at = new Date(Date.now() - hoursAgo * 3600_000 + seq * 1000);
  const task: Task = {
    id, project_id: pid, title: "t", sprint: 1, area: "SERVER", priority: "P1", status: "done", branch: `task/${id}`,
    scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: nowSecond(at).slice(0, 16), updated: nowSecond(at).slice(0, 16),
  };
  insertTask(db, task, "");
  const r = insertRun(db, { project_id: pid, task_id: id, agent: "auto-1", role: "worker", engine, ...(model ? { model } : {}), started: nowSecond(at) });
  finishRun(db, r.id, { finished: nowSecond(new Date(at.getTime() + 30_000)), status: "ok", exit_code: 0, seconds: 30 });
  if (fail) addEvent(db, pid, id, nowSecond(new Date(at.getTime() + 30_000)).slice(0, 16), "sheber", QUIT);
}

function base(agentPick: "rotate" | "role" | "off" = "rotate") {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "p", path: "/nonexistent/sheber-fail-rule" }), "2026-11-25 10:00");
  updateProject(db, p.id, { agent_pick: agentPick });
  for (const id of ["m-bad", "m-good"]) {
    insertModel(db, { provider: "fake", model_id: id, engine: "fake", name: id, tier: "mid", connection: "cli", price_input: 0, price_output: 0, price_cache_read: 0, price_cache_write: 0 });
  }
  const backend = getRoleByKey(db, "backend")!;
  const agent = (name: string, model: string) => insertAgent(db, { name, role: "worker", engine: "fake", model, allowed_commands: [], role_id: backend.id });
  // «bad» — с меньшим id: без правила чередование начинает с него
  const bad = agent("bad", "m-bad");
  const good = agent("good", "m-good");
  setRule(db, RULE);
  return { db, pid: p.id, project: p, bad, good };
}

/** Пара fake/m-bad: 3 сбоя из 4 (75% > 20%); fake/m-good: 4 без сбоев. */
function failing(s: { db: Db; pid: number }, hoursAgo = 48): void {
  for (let k = 0; k < 4; k++) run(s.db, s.pid, "fake", "m-bad", k < 3, hoursAgo);
  for (let k = 0; k < 4; k++) run(s.db, s.pid, "fake", "m-good", false, hoursAgo);
}

test("pickCandidates: rule_off и probe_due по запускам; у остальных полей нет; ручная пометка и выключатель снимают", () => {
  const s = base();
  const byId = () => new Map(pickCandidates(s.db, () => true).map((c) => [c.agent.id, c]));
  assert.ok([...byId().values()].every((c) => !Object.hasOwn(c, "rule_off") && !Object.hasOwn(c, "probe_due")), "пустая база");
  failing(s);
  let cs = byId();
  assert.equal(cs.get(s.bad.id)!.rule_off, "fake m-bad пропущена: сбои 75% за 7 дн. (3 из 4), порог 20%");
  assert.equal(cs.get(s.bad.id)!.probe_due, true, "последний запуск пары — двое суток назад");
  assert.equal(Object.hasOwn(cs.get(s.good.id)!, "rule_off"), false);
  assert.equal(Object.hasOwn(cs.get(s.good.id)!, "probe_due"), false);
  assert.equal(failGate(s.db)("fake", "m-bad"), cs.get(s.bad.id)!.rule_off);
  assert.equal(failGate(s.db)("fake", "m-good"), null);

  // сквозь выбор: обычная задача — другому, лёгкая — проба
  const pick = (complexity: Complexity) =>
    pickAgent({ kind: "worker", task: { area: "SERVER", complexity }, project: { agent_pick: "rotate" }, agents: [...cs.values()], ruled: { engine: "fake", level: complexity, base: complexity }, history: [] });
  assert.equal(pick("normal").agent?.agent.id, s.good.id);
  assert.match(pick("normal").reason, /пропущены из-за сбоев: fake m-bad пропущена: сбои 75%/);
  assert.equal(pick("easy").agent?.agent.id, s.bad.id);

  // свежий запуск пары (час назад) — проба уже была, пара всё ещё отключена
  run(s.db, s.pid, "fake", "m-bad", false, 1);
  cs = byId();
  assert.equal(cs.get(s.bad.id)!.rule_off, "fake m-bad пропущена: сбои 60% за 7 дн. (3 из 5), порог 20%");
  assert.equal(Object.hasOwn(cs.get(s.bad.id)!, "probe_due"), false);
  assert.equal(pick("easy").agent?.agent.id, s.good.id);

  // правило выключено — пометок нет, выбор как раньше: первым идёт «bad»
  setRule(s.db, { ...RULE, enabled: false });
  cs = byId();
  assert.equal(Object.hasOwn(cs.get(s.bad.id)!, "rule_off"), false);
  const asBefore = pick("normal");
  assert.equal(asBefore.agent?.agent.id, s.bad.id);
  assert.equal(asBefore.reason, "по роли backend, чередование моделей");
  assert.equal(failGate(s.db)("fake", "m-bad"), null);

  // слово владельца «надёжный» снимает отключение при включённом правиле
  setRule(s.db, RULE, { "fake/m-bad": "reliable" });
  assert.equal(Object.hasOwn(byId().get(s.bad.id)!, "rule_off"), false);
  s.db.close();
});

test("markFailRule: время задаётся — окно пробы считается от него", () => {
  const s = base();
  failing(s, 12);
  const at = (now?: Date) => markFailRule(s.db, pickCandidates(s.db, () => true).map((c) => ({ agent: c.agent, installed: true })), now).find((c) => c.agent.id === s.bad.id)!;
  assert.equal(at().rule_off !== undefined, true);
  assert.equal(at().probe_due, undefined, "запуск 12 часов назад — пробе рано");
  assert.equal(at(new Date(Date.now() + 13 * 3600_000)).probe_due, true, "через 25 часов после запуска — пора");
  s.db.close();
});

function ctxOf(s: ReturnType<typeof base>) {
  const board = createBoard({ db: s.db, bus: new EventBus() });
  const lines: string[] = [];
  const ctx = {
    db: s.db,
    board,
    pid: s.pid,
    agent: undefined,
    project: s.project,
    opts: { engine: "fake", engines: { fake: { name: "fake" } }, log: (l: string) => lines.push(l) },
    probes: new Map<string, boolean>(),
    activeHit: () => undefined,
  } as unknown as WorkerCtx;
  const mk = (id: string, complexity: Complexity) => board.create(s.pid, CreateTaskSchema.parse({ id, title: id, complexity }));
  const ruled: ModelChoice = { engine: "fake", source: "engine_default", reason: "тест" };
  const pick = async (id: string, complexity: Complexity) => {
    const out: { rule?: string } = {};
    const agent = await pickFor(ctx, "worker", mk(id, complexity), ruled, complexity, undefined, out);
    return { id: agent?.id, rule: out.rule };
  };
  return { ctx, lines, pick, ruled };
}

test("pickFor: лёгкая задача — проба; второй выбор в те же сутки (память выборов) пробу не даёт; строка правила отдаётся", async () => {
  const s = base();
  failing(s);
  const c = ctxOf(s);
  const first = await c.pick("SPR-1-SERVER-EASY1", "easy");
  assert.equal(first.id, s.bad.id);
  assert.equal(first.rule, "пробная задача раз в сутки: fake m-bad: сбои 75% за 7 дн. (3 из 4), порог 20%");
  // запуска в runs ещё нет — пробу помнит память выборов
  const second = await c.pick("SPR-1-SERVER-EASY2", "easy");
  assert.equal(second.id, s.good.id);
  assert.equal(second.rule, "пропущены из-за сбоев: fake m-bad пропущена: сбои 75% за 7 дн. (3 из 4), порог 20%");
  // обычная задача — тоже мимо, причина в журнале задачи и в логе
  const third = await c.pick("SPR-1-SERVER-NORM", "normal");
  assert.equal(third.id, s.good.id);
  const journal = listEvents(s.db, s.pid, "SPR-1-SERVER-NORM").map((e) => e.text);
  assert.ok(journal.some((x) => x.startsWith("Агент: ") && x.includes("пропущены из-за сбоев: fake m-bad пропущена")), journal.join("\n"));
  assert.ok(c.lines.some((l) => l.includes("пробная задача раз в сутки")));
  s.db.close();
});

test("pickFor: правило выключено — выбор как раньше и без строки правила", async () => {
  const s = base();
  failing(s);
  setRule(s.db, { ...RULE, enabled: false });
  const c = ctxOf(s);
  assert.deepEqual(await c.pick("SPR-1-SERVER-N1", "normal"), { id: s.bad.id, rule: undefined });
  assert.deepEqual(await c.pick("SPR-1-SERVER-N2", "normal"), { id: s.good.id, rule: undefined });
  s.db.close();
});

test("pickedChoice: строка правила дописывается к причине — она уходит в runs.model_reason", () => {
  const agent: Agent = { id: 7, name: "good", role: "worker", engine: "fake", model: "m-good", allowed_commands: [] };
  const ruled: ModelChoice = { engine: "claude", model: "x", source: "global_rule", level: "normal", reason: "общее правило" };
  const rule = "пропущены из-за сбоев: fake m-bad пропущена: сбои 75% за 7 дн. (3 из 4), порог 20%";
  const with_ = pickedChoice(ruled, agent, rule);
  assert.equal(with_.reason, `агент «good»: модель m-good; ${rule}`);
  assert.deepEqual({ ...with_, reason: "" }, { ...pickedChoice(ruled, agent), reason: "" }, "остальное не меняется");
  assert.equal(pickedChoice(ruled, agent).reason, "агент «good»: модель m-good");
});

test("правила сложности: отключённая пара правила уходит на запасную; выбор владельца и проверка — без изменений", () => {
  const s = base("off");
  // общее правило по умолчанию: лёгкая — claude-haiku-5-5; пара отключена
  for (let k = 0; k < 4; k++) run(s.db, s.pid, "claude", "claude-haiku-5-5", k < 2);
  const note = "claude claude-haiku-5-5 пропущена: сбои 50% за 7 дн. (2 из 4), порог 20%";
  const rule: ModelChoice = { engine: "claude", model: "claude-haiku-5-5", source: "global_rule", level: "easy", reason: "общее правило" };
  const safe = failSafeChoice(s.db, rule, "work");
  assert.deepEqual(safe, { ...rule, model: FAIL_RULE_SAFE.model, reason: `общее правило; ${note} — запуск на claude claude-sonnet-5-5` });
  assert.equal(failSafeChoice(s.db, { ...rule, source: "engine_default" }, "new").model, FAIL_RULE_SAFE.model);
  // модель задачи, свой агент, задача на проверке — как есть
  assert.deepEqual(failSafeChoice(s.db, { ...rule, source: "task" }, "work"), { ...rule, source: "task" });
  assert.deepEqual(failSafeChoice(s.db, { ...rule, source: "agent" }, "work"), { ...rule, source: "agent" });
  assert.deepEqual(failSafeChoice(s.db, rule, "review"), rule);
  // неотключённая пара — как есть (тот же объект)
  const fine: ModelChoice = { ...rule, model: "claude-opus-5-5" };
  assert.equal(failSafeChoice(s.db, fine, "work"), fine);
  // запасного движка в сервисе нет — пара остаётся, причина названа
  const stay = failSafeChoice(s.db, rule, "work", () => false);
  assert.equal(stay.model, "claude-haiku-5-5");
  assert.match(stay.reason, /claude claude-haiku-5-5: сбои 50%.* — другой пары нет, запуск на ней$/);

  // сквозь chooseFor: лёгкая задача по общему правилу идёт на запасную пару, обычная — по правилу
  const board = createBoard({ db: s.db, bus: new EventBus() });
  const src = { db: s.db, pid: s.pid, runnerEngine: "claude" };
  const easy = chooseFor(src, board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-E", title: "e", complexity: "easy" }))).choice;
  assert.equal(easy.engine, "claude");
  assert.equal(easy.model, "claude-sonnet-5-5");
  assert.ok(easy.reason.endsWith(`${note} — запуск на claude claude-sonnet-5-5`), easy.reason);
  const normal = chooseFor(src, board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-SERVER-N", title: "n", complexity: "normal" }))).choice;
  assert.doesNotMatch(normal.reason, /сбо/);
  // сама запасная пара отключена — менять не на что
  for (let k = 0; k < 4; k++) run(s.db, s.pid, "claude", "claude-sonnet-5-5", k < 2);
  assert.match(failSafeChoice(s.db, rule, "work").reason, /другой пары нет, запуск на ней$/);
  assert.equal(failSafeChoice(s.db, rule, "work").model, "claude-haiku-5-5");
  // правило выключено — как раньше
  setRule(s.db, { ...RULE, enabled: false });
  assert.equal(failSafeChoice(s.db, rule, "work"), rule);
  s.db.close();
});

// ---------- сквозь исполнителя: строка правила в runs.model_reason ----------

const USAGE: EngineEvent = { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: 0, model: "q" };

test("исполнитель: запуск после пропуска пары пишет «пропущены из-за сбоев» в runs.model_reason", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-fail-rule-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  await gitOk(repo, ["init", "-q", "-b", "main"]);
  await gitOk(repo, ["config", "user.email", "t@example.com"]);
  await gitOk(repo, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "shared.txt"), "line\n");
  await gitOk(repo, ["add", "-A"]);
  await gitOk(repo, ["commit", "-q", "-m", "init"]);
  const s = base();
  t.after(() => s.db.close());
  s.db.prepare("UPDATE projects SET path = ? WHERE id = ?").run(repo, s.pid);
  failing(s);
  const bus = new EventBus();
  const board = createBoard({ db: s.db, bus });
  const ID = "SPR-1-SERVER-REASON";
  board.create(s.pid, CreateTaskSchema.parse({ id: ID, title: ID, complexity: "normal", scope: [`src/${ID}/`] }));
  const models: (string | undefined)[] = [];
  const fake: EngineAdapter = {
    name: "fake",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      if (job.taskId !== null) {
        models.push(job.model);
        board.hold(s.pid, ID, "стоп теста", "auto");
      }
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
  await runWorker({
    db: s.db,
    board,
    bus,
    projectId: s.pid,
    name: "w1",
    engine: "fake",
    engines: { fake },
    review: false,
    budget: {},
    runStart: "2000-01-01 00:00:00",
    pollMs: 20,
    signal: new AbortController().signal,
    peers: () => [],
    setIdle: () => {},
    log: () => {},
  });
  assert.deepEqual(models, ["m-good"], "задача ушла агенту неотключённой пары");
  const row = s.db.prepare("SELECT model, model_reason, agent_id FROM runs WHERE task_id = ?").get(ID);
  assert.equal(row?.agent_id, s.good.id);
  assert.equal(row?.model_reason, "агент «good»: модель m-good; пропущены из-за сбоев: fake m-bad пропущена: сбои 75% за 7 дн. (3 из 4), порог 20%");
  assert.equal(getTask(s.db, s.pid, ID)?.status, "hold");
});
