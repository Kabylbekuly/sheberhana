import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { CreateProjectSchema, CreateTaskSchema, LookAroundSchema } from "@sheberhana/shared";
import type { AttentionItem, PlanProvider, Runner } from "@sheberhana/shared";
import { expireDue } from "../src/autoplay/service.ts";
import { openDb } from "../src/db/index.ts";
import { getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getAutopilot } from "../src/db/autopilot.ts";
import { getTask } from "../src/db/tasks.ts";
import { tripFuse } from "../src/db/fuse.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import type { DoneGuards } from "../src/core/board.ts";
import { registerErrorHandler } from "../src/api/errors.ts";
import { registerLookAround } from "../src/api/look-around.ts";
import { clearStalls, noteStall, recentStalls } from "../src/api/slow-log.ts";
import { collectConflicts, collectFacts } from "../src/look-around/facts.ts";
import type { LookFacts } from "../src/look-around/facts.ts";
import {
  autopilotRule,
  candidates,
  conflictRule,
  engineLimitRule,
  eveningUntil,
  fuseRule,
  holdRule,
  pickTop,
  planLimitRule,
  pruneDismissals,
  queueRule,
  slowRule,
  unmergedRule,
} from "../src/look-around/rules.ts";
import { createLookAround } from "../src/look-around/service.ts";
import type { LookDeps } from "../src/look-around/service.ts";
import { MCP_TOOLS } from "../src/mcp/tools.ts";
import { toolLevel } from "../src/mcp/levels.ts";

const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const OK: DoneGuards = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
/** «Сейчас» осмотра: 9 декабря, полдень по местному времени. */
const NOW = new Date(2026, 11, 9, 12, 0, 0);

// ── подставные факты для чистых правил ──

function facts(over: Partial<LookFacts> = {}): LookFacts {
  return {
    now: NOW,
    attention: [],
    unmerged: [],
    projects: [],
    plans: [],
    threshold: 90,
    stalls: [],
    stallCases: [],
    conflicts: [],
    altLink: () => null,
    pinned: [],
    ...over,
  };
}

function item(over: Partial<AttentionItem> & Pick<AttentionItem, "kind">): AttentionItem {
  return { project_id: 1, project_name: "alpha", task_id: null, title: null, text: "", time: "2026-12-09 11:00:00", who: null, ...over } as AttentionItem;
}

test("правило «закрыта, не влита»: дольше часа, одно предложение на проект, свежие и PR не в счёт", () => {
  const f = facts({
    unmerged: [
      { project_id: 1, project_name: "alpha", task_id: "SPR-1-A-ONE", title: "a", closed: "2026-12-09 00:30", pr: false },
      { project_id: 1, project_name: "alpha", task_id: "SPR-1-A-TWO", title: "b", closed: "2026-12-09 10:00", pr: false },
      { project_id: 1, project_name: "alpha", task_id: "SPR-1-A-NEW", title: "c", closed: "2026-12-09 11:30", pr: false },
      { project_id: 2, project_name: "beta", task_id: "SPR-1-B-PR", title: "d", closed: "2026-12-08 10:00", pr: true },
    ],
  });
  const out = unmergedRule(f);
  assert.equal(out.length, 1);
  const s = out[0]!;
  assert.equal(s.id, "unmerged_stale:1");
  assert.deepEqual(s.action, { kind: "merge", project_id: 1 });
  assert.match(s.title, /^2 задачи «alpha» закрыты, но не влиты$/);
  assert.match(s.why, /11 ч/);
  assert.equal(s.ask, "Влить все 2?");
  assert.equal(s.fingerprint, "SPR-1-A-ONE,SPR-1-A-TWO");
  // одна задача — кнопка на неё
  const one = unmergedRule(facts({ unmerged: [f.unmerged[0]!] }))[0]!;
  assert.deepEqual(one.action, { kind: "merge", project_id: 1, task_id: "SPR-1-A-ONE" });
  // конфликтная задача уходит в своё правило
  const conflicted = unmergedRule(facts({ unmerged: [f.unmerged[0]!], conflicts: [{ project_id: 1, project_name: "alpha", task_id: "SPR-1-A-ONE", title: "a", status: "done", files: ["x"], behind: 1 }] }));
  assert.equal(conflicted.length, 0);
});

test("правило пауз: старше суток; вопрос с вариантами — ответ рекомендуемым, пауза без вариантов — снять", () => {
  const f = facts({
    attention: [
      item({ kind: "question", task_id: "SPR-1-A-Q", time: "2026-12-07 12:00:00", question: "Какой формат?", options: ["ISO", "местный (рекомендую)"], blocks: 2, text: "q" }),
      item({ kind: "hold", task_id: "SPR-1-A-H", time: "2026-12-08 09:00:00", text: "владелец: подождать" }),
      item({ kind: "question", task_id: "SPR-1-A-FRESH", time: "2026-12-09 08:00:00", question: "?", options: ["да"] }),
    ],
  });
  const out = holdRule(f);
  assert.deepEqual(out.map((c) => c.task_id), ["SPR-1-A-Q", "SPR-1-A-H"]);
  assert.deepEqual(out[0]!.action, { kind: "answer", project_id: 1, task_id: "SPR-1-A-Q", option: 2 });
  assert.equal(out[0]!.ask, "Ответить «местный (рекомендую)»?");
  assert.match(out[0]!.why, /зависят ещё 2 задачи/);
  assert.match(out[0]!.title, /2 сут/);
  assert.deepEqual(out[1]!.action, { kind: "resume", project_id: 1, task_id: "SPR-1-A-H" });
  assert.ok(out[0]!.score > out[1]!.score, "блокирующий вопрос важнее");
});

test("правило очереди: автоплей включён — взять следующую; выключен — включить до вечера; живые, предохранитель, лимит — молчим", () => {
  const p = {
    id: 3,
    name: "Jaqyn",
    auto_start: true,
    max_runners: 2,
    live: 0,
    startable: [
      { id: "SPR-9-WEB-ADD_REQUEST_TIMEOUT", title: "t", updated: "2026-12-08 10:00" },
      { id: "SPR-9-WEB-B", title: "b", updated: "2026-12-08 11:00" },
    ],
    fused: false,
    limited: false,
    last_activity: "2026-12-08 14:00",
  };
  const on = queueRule(facts({ projects: [p] }))[0]!;
  assert.equal(on.rule, "queue_idle");
  assert.equal(on.title, "Очередь «Jaqyn» простаивает 22 ч");
  assert.equal(on.ask, "Взять следующую незаблокированную SPR-9-WEB-ADD_REQUEST_TIMEOUT?");
  assert.deepEqual(on.action, { kind: "start_next", project_id: 3, task_id: "SPR-9-WEB-ADD_REQUEST_TIMEOUT" });
  const off = queueRule(facts({ projects: [{ ...p, auto_start: false }] }))[0]!;
  assert.equal(off.rule, "autoplay_off");
  assert.equal(off.ask, "Включить автоплей до 21:00?");
  assert.deepEqual(off.action, { kind: "autoplay_until_evening", project_id: 3 });
  for (const quiet of [{ live: 1 }, { fused: true }, { limited: true }, { startable: [] }, { last_activity: "2026-12-09 11:50" }]) {
    assert.deepEqual(queueRule(facts({ projects: [{ ...p, ...quiet }] })), [], JSON.stringify(quiet));
  }
});

test("правила предохранителя и выключенного автопилота", () => {
  const f = facts({
    attention: [
      item({ kind: "fuse", text: "две задачи подряд: не удалось создать worktree", who: "fuse" }),
      item({ kind: "automation_off", text: "автопилот выключен: 20 решений за час", who: "autopilot" }),
      item({ kind: "automation_off", text: "автоматизация №3 выключена", who: "automation:3" }),
      item({ kind: "hold", task_id: "SPR-1-A-H" }),
    ],
  });
  const fuse = fuseRule(f);
  assert.equal(fuse.length, 1);
  assert.deepEqual(fuse[0]!.action, { kind: "fuse_reset", project_id: 1 });
  assert.equal(fuse[0]!.score, 100);
  const pilot = autopilotRule(f);
  assert.equal(pilot.length, 1);
  assert.deepEqual(pilot[0]!.action, { kind: "autopilot_until_evening", project_id: 1 });
  assert.match(pilot[0]!.why, /Причина: 20 решений за час/);
  assert.match(pilot[0]!.why, /ещё 3 пункта/);
});

test("правила лимитов: задача на лимите движка и подписка выше порога — отдать другому звену", () => {
  const alt = (_pid: number, engine: string) => (engine === "claude" ? { engine: "codex", model: "gpt-5" } : null);
  const lim = engineLimitRule(
    facts({
      altLink: alt,
      attention: [item({ kind: "engine_limit", task_id: "SPR-1-A-L", engine: "claude", text: "лимит движка claude исчерпан до 2026-12-09 18:00" })],
    }),
  );
  assert.deepEqual(lim[0]!.action, { kind: "switch_engine", project_id: 1, task_id: "SPR-1-A-L", engine: "codex", model: "gpt-5" });
  assert.equal(engineLimitRule(facts({ attention: [item({ kind: "engine_limit", task_id: "X", engine: "claude" })] })).length, 0);

  const provider: PlanProvider = {
    engine: "claude",
    status: "ok",
    windows: [{ id: "seven_day", minutes: 10080, used_pct: 93, resets_at: "2026-12-11 09:00:00", source: "cli" }],
    max_pct: 93,
    as_of: null,
  };
  const noTask = planLimitRule(facts({ plans: [provider] }))[0]!;
  assert.equal(noTask.title, "Подписка claude загружена на 93%");
  assert.match(noTask.why, /93% при пороге 90%, сброс 12-11 09:00/);
  assert.deepEqual(noTask.action, { kind: "open", project_id: 0, href: "/usage" });
  const withTask = planLimitRule(
    facts({ plans: [provider], altLink: alt, pinned: [{ project_id: 1, project_name: "alpha", task_id: "SPR-1-A-P", title: "p", engine: "claude", status: "new" }] }),
  )[0]!;
  assert.deepEqual(withTask.action, { kind: "switch_engine", project_id: 1, task_id: "SPR-1-A-P", engine: "codex", model: "gpt-5" });
  assert.equal(planLimitRule(facts({ plans: [{ ...provider, max_pct: 50 }] })).length, 0);
});

test("правило службы: остановки дольше 5 с за час — перезапустить, когда освободится (без --force)", () => {
  const at = NOW.getTime();
  assert.equal(slowRule(facts({ stalls: [{ at: at - 60_000, ms: 1200 }] })).length, 0);
  assert.equal(slowRule(facts({ stalls: [{ at: at - 2 * 3600_000, ms: 9000 }] })).length, 0);
  const s = slowRule(facts({ stalls: [{ at: at - 60_000, ms: 12_300 }, { at: at - 120_000, ms: 6000 }] }))[0]!;
  assert.deepEqual(s.action, { kind: "restart_when_free", project_id: 0 });
  assert.match(s.why, /2 раза .* 12\.3 с/);
  assert.doesNotMatch(s.ask, /force/);
});

test("правило конфликта: закрытая — перезапустить слияние, возвращённая — запустить агента", () => {
  const c = { project_id: 1, project_name: "alpha", task_id: "SPR-1-A-C", title: "c", status: "done", files: ["a.ts", "b.ts"], behind: 4 };
  const done = conflictRule(facts({ conflicts: [c] }))[0]!;
  assert.deepEqual(done.action, { kind: "retry_merge", project_id: 1, task_id: "SPR-1-A-C" });
  assert.match(done.why, /4 коммита; конфликт в 2 файлах: a\.ts, b\.ts/);
  const bounced = conflictRule(facts({ conflicts: [{ ...c, status: "new" }] }))[0]!;
  assert.deepEqual(bounced.action, { kind: "start_next", project_id: 1, task_id: "SPR-1-A-C" });
});

test("отбор: не больше трёх по важности, одна задача — одно предложение, «Не сейчас» держится до смены фактов", () => {
  const f = facts({
    attention: [
      item({ kind: "fuse", text: "сбой" }),
      item({ kind: "hold", task_id: "SPR-1-A-H", time: "2026-12-01 10:00:00", text: "пауза" }),
      item({ kind: "automation_off", text: "автопилот выключен: петля", who: "autopilot" }),
      item({ kind: "engine_limit", task_id: "SPR-1-A-H", engine: "claude", text: "лимит" }),
    ],
    altLink: () => ({ engine: "codex" }),
    unmerged: [{ project_id: 1, project_name: "alpha", task_id: "SPR-1-A-U", title: "u", closed: "2026-12-09 01:00", pr: false }],
    stalls: [{ at: NOW.getTime() - 1000, ms: 8000 }],
  });
  const all = candidates(f);
  assert.equal(all.filter((c) => c.task_id === "SPR-1-A-H").length, 1, "пауза и лимит одной задачи — одно предложение");
  const { top, hidden } = pickTop(all, {});
  assert.equal(top.length, 3);
  assert.deepEqual(top.map((c) => c.rule), ["fuse", "unmerged_stale", "hold_stale"]);
  assert.equal(hidden, 0);

  const dismissed = { [top[0]!.id]: { fp: top[0]!.fingerprint, at: "2026-12-09 12:00:00", why: "dismissed" as const } };
  const after = pickTop(all, dismissed);
  assert.equal(after.hidden, 1);
  assert.ok(!after.top.some((c) => c.id === top[0]!.id));
  // факты изменились — отпечаток другой, предложение возвращается
  const changed = candidates({ ...f, attention: [item({ kind: "fuse", text: "другой сбой" }), ...f.attention.slice(1)] });
  assert.ok(pickTop(changed, dismissed).top.some((c) => c.id === top[0]!.id));
  // факт ушёл — отказ забывается
  const gone = candidates({ ...f, attention: f.attention.slice(1) });
  assert.deepEqual(pruneDismissals(gone, dismissed), {});
});

test("«до вечера» — сегодня 21:00, а вечером — ещё два часа", () => {
  assert.equal(eveningUntil(NOW).getHours(), 21);
  const late = new Date(2026, 11, 9, 20, 30);
  assert.equal(eveningUntil(late).getTime() - late.getTime(), 2 * 3600_000);
});

// ── факты и служба на подставной базе ──

function setup() {
  const db = openDb(":memory:");
  let clock = "2026-12-08 10:00";
  const board = createBoard({ db, bus: new EventBus(), now: () => clock });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "alpha", path: "/tmp/alpha", check: "npm test", auto_merge: false }), "2026-12-01 09:00").id;
  const mk = (id: string) => board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope: [`src/${id}.ts`], body: DONE_BODY, strict_tests: true }));
  const setClock = (c: string) => {
    clock = c;
  };
  return { db, board, pid, mk, setClock };
}

function deps(s: ReturnType<typeof setup>, over: Partial<LookDeps> = {}): LookDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    db: s.db,
    board: s.board,
    listRunners: () => [] as Runner[],
    mergeAll: async (pid, id) => {
      calls.push(`merge ${pid} ${id ?? "*"}`);
      return [{ id: id ?? "SPR-1-A-D", result: "merged", message: "" }];
    },
    startTask: (pid, id) => {
      calls.push(`start ${pid} ${id}`);
      return { runner: "auto-1" };
    },
    resetFuse: (pid) => {
      calls.push(`fuse ${pid}`);
      return { resumed: [] };
    },
    kickProject: (pid) => calls.push(`kick ${pid}`),
    probe: async () => null,
    now: () => NOW,
    ...over,
  };
}

test("факты с базы: невлитая, пауза, запускаемые, предохранитель; конфликт — подставной пробой git", async () => {
  const s = setup();
  s.mk("SPR-1-A-D");
  s.board.take(s.pid, "SPR-1-A-D", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: OK });
  s.mk("SPR-1-A-H");
  s.board.take(s.pid, "SPR-1-A-H", "dev-2");
  s.board.ask(s.pid, "SPR-1-A-H", { question: "Какой формат?", options: ["ISO", "местный"] });
  s.mk("SPR-1-A-N");
  const f = collectFacts({ db: s.db, runners: [], stalls: [], now: NOW });
  assert.deepEqual(f.unmerged.map((u) => u.task_id), ["SPR-1-A-D"]);
  assert.ok(f.attention.some((i) => i.kind === "question" && i.task_id === "SPR-1-A-H"));
  assert.deepEqual(f.projects[0]!.startable.map((t) => t.id), ["SPR-1-A-N"]);
  assert.equal(f.projects[0]!.fused, false);
  tripFuse(s.db, { project_id: s.pid, cause: "worktree", reason: "не удалось создать worktree", tasks: [], tripped: "2026-12-09 11:00:00" });
  assert.equal(collectFacts({ db: s.db, runners: [], stalls: [], now: NOW }).projects[0]!.fused, true);

  const conflicts = await collectConflicts(s.db, f, async (_repo, main, branch) => {
    assert.equal(main, "main");
    return branch === "task/SPR-1-A-D" ? { behind: 3, files: ["src/x.ts"] } : null;
  });
  assert.deepEqual(conflicts.map((c) => [c.task_id, c.files, c.behind]), [["SPR-1-A-D", ["src/x.ts"], 3]]);
});

test("служба: осмотр, «Не сейчас» до смены фактов, повторное появление, кэш без «Ждёт меня»", async () => {
  const s = setup();
  s.mk("SPR-1-A-D");
  s.board.take(s.pid, "SPR-1-A-D", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: OK });
  const look = createLookAround(deps(s));
  const v = await look.run("owner");
  assert.equal(v.running, false, "ответ прохода — уже не «идёт»");
  assert.equal(v.last_run?.by, "owner");
  assert.equal(v.last_run?.error, "");
  const merge = v.suggestions.find((x) => x.rule === "unmerged_stale");
  assert.ok(merge, JSON.stringify(v.suggestions));
  assert.equal(merge.status, "open");

  const d = look.dismiss(merge.id);
  assert.equal(d.hidden, 1);
  assert.ok(!d.suggestions.some((x) => x.id === merge.id));
  const again = await look.run("schedule");
  assert.ok(!again.suggestions.some((x) => x.id === merge.id), "те же факты — скрыто");

  // ещё одна невлитая задача — факты изменились
  s.mk("SPR-1-A-E");
  s.board.take(s.pid, "SPR-1-A-E", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-E", { review: false, guards: OK });
  const back = await look.run("schedule");
  const m2 = back.suggestions.find((x) => x.id === merge.id);
  assert.ok(m2, "новый факт — предложение вернулось");
  assert.match(m2.title, /2 задачи/);

  // кэш: просмотр не делает новых выборок «Ждёт меня» — время прохода то же
  assert.equal(look.view().last_run?.at, back.last_run?.at);
  // состояние переживает новую службу (settings)
  assert.equal(createLookAround(deps(s)).view().suggestions.length, back.suggestions.length);
});

test("действия: ответ на вопрос, автоплей до вечера и выключение обратно, слияние, отказ — failed с причиной", async () => {
  const s = setup();
  s.setClock("2026-12-07 10:00");
  s.mk("SPR-1-A-H");
  s.board.take(s.pid, "SPR-1-A-H", "dev-2");
  s.board.ask(s.pid, "SPR-1-A-H", { question: "Какой формат?", options: ["ISO (рекомендую)", "местный"] });
  s.mk("SPR-1-A-N");
  s.setClock("2026-12-08 10:00");
  let now = NOW;
  const d = deps(s, { now: () => now });
  const look = createLookAround(d);
  const v = await look.run();
  const hold = v.suggestions.find((x) => x.rule === "hold_stale")!;
  assert.deepEqual(hold.action, { kind: "answer", project_id: s.pid, task_id: "SPR-1-A-H", option: 1 });
  const r = await look.act(hold.id);
  assert.equal(r.ok, true, r.text);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-H")!.status, "new");
  assert.equal(r.look.suggestions.find((x) => x.id === hold.id)!.status, "done");
  // повторное нажатие — задача уже не на паузе: отказ с причиной
  const twice = await look.act(hold.id);
  assert.equal(twice.ok, false);
  assert.match(twice.text, /уже не на паузе/);
  assert.equal(twice.look.suggestions.find((x) => x.id === hold.id)!.status, "failed");

  const play = v.suggestions.find((x) => x.rule === "autoplay_off")!;
  assert.ok(play, JSON.stringify(v.suggestions.map((x) => x.rule)));
  const p = await look.act(play.id);
  assert.equal(p.ok, true, p.text);
  assert.match(p.text, /до 21:00/);
  assert.equal(getProject(s.db, s.pid)!.auto_start, true);
  assert.ok(d.calls.includes(`kick ${s.pid}`));
  look.tick();
  assert.equal(getProject(s.db, s.pid)!.auto_start, true, "до вечера ещё включён");
  now = new Date(2026, 11, 9, 21, 1);
  look.tick();
  // срок автоплея снимает таймер autoplay/service.ts (не тик Осмотра): тик его не трогает
  assert.equal(getProject(s.db, s.pid)!.auto_start, true);
  assert.deepEqual(expireDue(s.db, now), [s.pid]);
  assert.equal(getProject(s.db, s.pid)!.auto_start, false, "вечером выключен обратно");
});

test("действия: автопилот до вечера, предохранитель, следующая задача, слияние, перезапуск только когда свободно", async () => {
  const s = setup();
  let busy = ["исполнитель dev-1"];
  let restarted = 0;
  const d = deps(s, { busy: () => busy, restart: () => restarted++ });
  const look = createLookAround(d);
  // подставляем предложения прямо в состояние: действия не зависят от правил
  const put = (rule: string, action: Record<string, unknown>) => {
    const raw = JSON.parse((s.db.prepare("SELECT value FROM settings WHERE key = 'look_around_state'").get() as { value?: string } | undefined)?.value ?? "{}");
    raw.suggestions = [
      { id: `${rule}:x`, rule, project_id: s.pid, project_name: "alpha", task_id: null, title: "t", why: "w", ask: "a", action, score: 1, fingerprint: "f", status: "open", created: "2026-12-09 12:00:00" },
    ];
    s.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('look_around_state', ?, '2026-12-09 12:00:00') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(raw));
    return `${rule}:x`;
  };
  await look.run();
  assert.equal((await look.act(put("autopilot_off", { kind: "autopilot_until_evening", project_id: s.pid }))).ok, true);
  assert.equal(getAutopilot(s.db, s.pid).enabled, true);
  assert.equal((await look.act(put("fuse", { kind: "fuse_reset", project_id: s.pid }))).ok, true);
  assert.equal((await look.act(put("queue_idle", { kind: "start_next", project_id: s.pid, task_id: "SPR-1-A-N" }))).ok, false, "задачи нет — отказ");
  s.mk("SPR-1-A-N");
  assert.equal((await look.act(put("queue_idle", { kind: "start_next", project_id: s.pid, task_id: "SPR-1-A-N" }))).ok, true);
  assert.equal((await look.act(put("unmerged_stale", { kind: "merge", project_id: s.pid }))).ok, true);
  assert.deepEqual(d.calls, [`fuse ${s.pid}`, `start ${s.pid} SPR-1-A-N`, `merge ${s.pid} *`]);

  const r = await look.act(put("slow_service", { kind: "restart_when_free", project_id: 0 }));
  assert.equal(r.ok, true);
  assert.equal(r.look.restart_pending, true);
  assert.equal(restarted, 0, "очередь занята — ждём");
  look.tick();
  assert.equal(restarted, 0);
  busy = [];
  look.tick();
  assert.equal(restarted, 1, "освободилась — перезапуск");
  assert.equal(look.view().restart_pending, false);

  // служба не под launchd — перезапуск не обещаем
  const noLaunchd = createLookAround(deps(s, { restart: null }));
  const r2 = await noLaunchd.act(put("slow_service", { kind: "restart_when_free", project_id: 0 }));
  assert.equal(r2.ok, false);
  assert.match(r2.text, /sheberhana restart \(без --force\)/);
});

test("маршрут: GET отдаёт кэш, run/act/dismiss/settings — только владелец; MCP-инструмент look_around — чтение", async () => {
  const s = setup();
  s.mk("SPR-1-A-D");
  s.board.take(s.pid, "SPR-1-A-D", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: OK });
  const app = Fastify();
  registerErrorHandler(app);
  registerLookAround(app, deps(s), { tickMs: null });
  await app.ready();

  const first = LookAroundSchema.parse((await app.inject({ url: "/api/look-around" })).json());
  assert.equal(first.running, true, "прохода не было — начат в фоне");
  const ran = LookAroundSchema.parse((await app.inject({ method: "POST", url: "/api/look-around/run" })).json());
  assert.ok(ran.suggestions.length >= 1 && ran.suggestions.length <= 3);
  const id = ran.suggestions[0]!.id;
  const acted = (await app.inject({ method: "POST", url: "/api/look-around/act", payload: { id } })).json();
  assert.equal(acted.ok, true);
  const dis = await app.inject({ method: "POST", url: "/api/look-around/dismiss", payload: { id: "нет-такого" } });
  assert.equal(dis.statusCode, 404);
  const bad = await app.inject({ method: "POST", url: "/api/look-around/act", payload: {} });
  assert.equal(bad.statusCode, 400);
  const set = LookAroundSchema.parse((await app.inject({ method: "PUT", url: "/api/look-around/settings", payload: { interval_min: 15, llm: false } })).json());
  assert.equal(set.interval_min, 15);
  await app.close();

  const tool = MCP_TOOLS.find((t) => t.name === "look_around");
  assert.ok(tool);
  assert.equal(toolLevel("look_around"), "read");
  assert.deepEqual(tool.call({}), { method: "GET", url: "/api/look-around" });
  assert.deepEqual(tool.shape!({ last_run: { at: "2026-12-09 12:00:00" }, suggestions: [{ title: "T", why: "W", ask: "A", project_name: "alpha", task_id: null, action: {} }] }), {
    last_run: "2026-12-09 12:00:00",
    suggestions: [{ title: "T", why: "W", ask: "A", project: "alpha", task_id: null }],
  });
});

test("журнал службы помнит остановки за сутки", () => {
  clearStalls();
  const t0 = NOW.getTime();
  noteStall(1500, t0 - 25 * 3600_000);
  noteStall(7000, t0 - 1000);
  assert.deepEqual(recentStalls(undefined, t0).map((x) => x.ms), [7000]);
  clearStalls();
});

test("служба под расписанием: due по периоду; updateProject auto_start вне осмотра не трогается тиком", async () => {
  const s = setup();
  let now = NOW;
  const look = createLookAround(deps(s, { now: () => now }));
  assert.equal(look.due(), true);
  await look.run("schedule");
  assert.equal(look.due(), false);
  now = new Date(NOW.getTime() + 31 * 60_000);
  assert.equal(look.due(), true);
  updateProject(s.db, s.pid, { auto_start: true });
  now = new Date(2026, 11, 9, 22, 0);
  look.tick();
  assert.equal(getProject(s.db, s.pid)!.auto_start, true, "включал не осмотр — не выключаем");
});

test("проба git: ветка, отставшая от основной с конфликтом, — файлы и отставание; без конфликта — пусто", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { gitConflictProbe } = await import("../src/look-around/facts.ts");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sheberhana-look-git-"));
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, stdio: "pipe" });
  try {
    g("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
    g("add", ".");
    g("commit", "-qm", "init");
    g("branch", "task/SPR-1-A-C");
    g("branch", "task/SPR-1-A-OK");
    g("checkout", "-q", "task/SPR-1-A-C");
    fs.writeFileSync(path.join(repo, "a.txt"), "ветка\n");
    g("commit", "-qam", "branch");
    g("checkout", "-q", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "основная\n");
    g("commit", "-qam", "main");
    assert.deepEqual(await gitConflictProbe(repo, "main", "task/SPR-1-A-C"), { behind: 1, files: ["a.txt"] });
    assert.deepEqual(await gitConflictProbe(repo, "main", "task/SPR-1-A-OK"), { behind: 1, files: [] });
    assert.equal(await gitConflictProbe(repo, "main", "task/SPR-1-A-NONE"), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("маршрут: телефону — только просмотр, кнопки осмотра закрыты", async () => {
  const { setAuditMeta } = await import("../src/core/audit.ts");
  const { PHONE_ACTOR } = await import("../src/api/pair.ts");
  const s = setup();
  const app = Fastify();
  registerErrorHandler(app);
  app.addHook("onRequest", async (req) => setAuditMeta(req, { actor: PHONE_ACTOR }));
  registerLookAround(app, deps(s), { tickMs: null });
  assert.equal((await app.inject({ url: "/api/look-around" })).statusCode, 200);
  for (const url of ["/api/look-around/run", "/api/look-around/act", "/api/look-around/dismiss"]) {
    const r = await app.inject({ method: "POST", url, payload: { id: "x" } });
    assert.equal(r.statusCode, 403, url);
  }
  await app.close();
});
