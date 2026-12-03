import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CreateProjectSchema } from "@sheberhana/shared";
import { CaseStatusSchema, MemberRoleSchema } from "@sheberhana/shared";
import type { EngineEvent, Topic } from "@sheberhana/shared";
import type { DatabaseSync } from "node:sqlite";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { insertAgent } from "../src/db/agents.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { addMember, createTopic, ensureProjectRoom, getTopic, listMessages } from "../src/db/rooms.ts";
import { updateTask } from "../src/db/tasks.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { roomAgentTurn } from "../src/rooms/agent.ts";
import type { RoomAgentDeps } from "../src/rooms/agent.ts";
import { caseActionsFor } from "../src/rooms/case-agent.ts";
import { watchCases } from "../src/rooms/case-watch.ts";
import { retestCase, takeCase, triageCase } from "../src/rooms/case.ts";
import { REPLY_FILE, THREAD_FILE } from "../src/rooms/prompt.ts";
import {
  NO_SHOTS,
  TESTER_VERDICT_MARK,
  caseShots,
  formatTesterVerdict,
  retestVerdictAction,
  setTesterEnabled,
  shotKey,
  startTester,
  taskSummary,
  testerAlreadyRan,
  testerEnabled,
} from "../src/rooms/tester.ts";

// Агент-тестировщик в цикле обращения (SPR-50-SERVER-ROOM_TESTER_AGENT): поддельный движок, база в памяти,
// настоящий ход обращения (case.ts → case-watch.ts) и настоящий ход агента (roomAgentTurn).

type T = { after: (fn: () => void | Promise<void>) => void };

const T0 = "2026-12-01 10:00:00";
const ITOG = "Кнопка «Сохранить» снова шлёт PATCH /api/profile; добавлен тест profile-save.";

function usage(cost: number): EngineEvent {
  return { type: "usage", status: "ok", turns: 1, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: cost, model: "fake-1" };
}

function setup(t: T, reply: (job: EngineJob) => unknown, opts: { tester?: "agent" | "human" | "none"; enabled?: boolean; shots?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-room-tester-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const filesDir = path.join(root, "files");
  const db = openDb(":memory:");
  const bus = new EventBus();
  const board = createBoard({ db, bus });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "true" }), "2026-12-01 10:00").id;
  const room = ensureProjectRoom(db, pid, "demo", T0);
  const analyst = insertAgent(db, { name: "an", role: "lead", engine: "fake", allowed_commands: [] });
  addMember(db, { room_id: room.id, kind: "agent", agent_id: analyst.id, role: "analyst" });
  const tester = insertAgent(db, { name: "qa-sonnet", role: "lead", engine: "fake", allowed_commands: [] });
  if ((opts.tester ?? "agent") === "agent") addMember(db, { room_id: room.id, kind: "agent", agent_id: tester.id, role: "tester", on_duty: true });
  if (opts.tester === "human") addMember(db, { room_id: room.id, kind: "human", name: "Тимур", role: "tester" });
  if (opts.enabled ?? true) setTesterEnabled(db, room.id, true);

  const jobs: EngineJob[] = [];
  const adapter: EngineAdapter = {
    name: "fake",
    async *run(job) {
      jobs.push(job);
      const r = reply(job);
      if (r !== null && job.outDir) fs.writeFileSync(path.join(job.outDir, REPLY_FILE), JSON.stringify(r));
      yield usage(0.05);
      yield { type: "end", exit_code: 0 };
    },
  };
  const notified: string[] = [];
  const base: RoomAgentDeps = {
    db,
    bus,
    dir: path.join(root, "turns"),
    cases: caseActionsFor({ db, board }),
    engineFor: () => ({ adapter, engine: "fake", model: "fake-1" }),
    notifyOwner: (n) => notified.push(n.title),
  };
  const watch = watchCases({ db, bus, now: () => T0, intervalMs: 0 });
  const tw = startTester({
    db,
    bus,
    filesDir,
    turn: (call, extra) => roomAgentTurn({ ...base, extraActions: extra.extraActions, threadSections: extra.threadSections }, call),
  });
  t.after(async () => {
    tw.stop();
    await tw.idle();
    watch.dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Сигнал → разбор → задача с итогом → влита (→ retest и событие room.topic через case-watch). */
  const toRetest = (): { topic: Topic; taskId: string } => {
    const sig = createTopic(db, { room_id: room.id, kind: "case", title: "Не сохраняется профиль", author: "owner", brief: "Жму «Сохранить» — ничего", time: T0 });
    takeCase(db, sig.id, `agent:${analyst.id}`, T0);
    const { task } = triageCase({ db, board }, sig.id, `agent:${analyst.id}`, { result: "task", title: "Починить сохранение профиля" }, T0);
    const body = String((db.prepare("SELECT body FROM tasks WHERE id = ?").get(task!.id) as { body: string }).body);
    db.prepare("UPDATE tasks SET body = ? WHERE id = ?").run(body.replace("<!-- Заполняет исполнитель при закрытии. -->", ITOG), task!.id);
    if (opts.shots) {
      const dir = path.join(filesDir, String(pid), task!.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "снимок-01-profile-после.png"), "png");
      fs.writeFileSync(path.join(dir, "заметки.txt"), "не снимок");
    }
    updateTask(db, pid, task!.id, { status: "done" });
    board.markMerged(pid, task!.id, "abcdef1234567", "main");
    return { topic: getTopic(db, sig.id)!, taskId: task!.id };
  };
  const msgs = (topicId: number) => listMessages(db, room.id, { topic_id: topicId, limit: 500 });
  return { db, bus, board, pid, room, tester, analyst, jobs, notified, tw, toRetest, msgs, filesDir };
}

const verdictFail = { text: "Проверил сохранение профиля.", kind: "message", actions: [{ type: "retest_verdict", ok: false, checked: "код обработчика сохранения и тест profile-save на main", what: "поле «телефон» всё ещё не сохраняется" }] };

test("обращение ушло на перепроверку → тестировщик пишет вывод ✗ в тему, статус и попытки не меняются", async (t) => {
  const s = setup(t, () => verdictFail);
  const { topic } = s.toRetest();
  assert.equal(topic.status, "retest");
  await s.tw.idle();

  assert.equal(s.jobs.length, 1);
  const job = s.jobs[0]!;
  // тред: задачи обращения с итогом и пометка «снимков нет»; промпт: действие вывода и повод
  const thread = fs.readFileSync(path.join(job.outDir!, THREAD_FILE), "utf8");
  assert.ok(thread.includes(ITOG), thread);
  assert.ok(thread.includes("Задачи обращения и их итог"));
  assert.ok(thread.includes(NO_SHOTS));
  assert.match(job.prompt, /retest_verdict/);
  assert.match(job.prompt, /перепроверка BUG-1/);

  const after = getTopic(s.db, topic.id)!;
  assert.equal(after.status, "retest");
  assert.equal(after.attempts, 0);
  // ✗ агента — не попытка: повторной задачи нет
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE topic_id = ?").get(topic.id) as { n: number }).n, 1);

  const verdict = s.msgs(topic.id).find((m) => m.text.startsWith(TESTER_VERDICT_MARK));
  assert.ok(verdict);
  assert.equal(verdict.author, `agent:${s.tester.id}`);
  assert.equal(verdict.author_role, "tester");
  assert.equal(verdict.kind, "action");
  assert.ok(verdict.run_id !== null);
  assert.match(verdict.text, /^перепроверка тестировщика: ✗\n/);
  assert.match(verdict.text, /Проверено: код обработчика/);
  assert.match(verdict.text, /Снимки: снимков нет, проверено по коду и тестам\./);
  assert.match(verdict.text, /Что не так: поле «телефон» всё ещё не сохраняется/);

  // после ✗ агента человек всё ещё может отметить перепроверку — это первая попытка, не вторая
  const r = retestCase({ db: s.db, board: s.board }, topic.id, "owner", { ok: false, what: "да, телефон" }, T0);
  assert.equal(r.topic.status, "fixing");
  assert.equal(r.topic.attempts, 1);
});

test("вывод ✓ со снимком из вложений задачи; ссылка на чужой снимок и ✗ без описания отклоняются", async (t) => {
  let n = 0;
  // ход начинается после await (снимки читаются с диска), к этому времени id задачи уже известен
  let shot = "";
  const s = setup(
    t,
    () => {
      n += 1;
      return {
        text: "Готово.",
        kind: "message",
        actions: [
          { type: "retest_verdict", ok: false, checked: "страница профиля" },
          { type: "retest_verdict", ok: true, checked: "страница профиля", snapshot: "SPR-1-X/снимок-99.png" },
          { type: "retest_verdict", ok: true, checked: "страница профиля на снимке после", snapshot: shot },
        ],
      };
    },
    { shots: true },
  );
  const { topic, taskId } = s.toRetest();
  shot = `${taskId}/снимок-01-profile-после.png`;
  await s.tw.idle();
  assert.equal(n, 1);
  const thread = fs.readFileSync(path.join(s.jobs[0]!.outDir!, THREAD_FILE), "utf8");
  assert.ok(thread.includes(`${taskId}/снимок-01-profile-после.png`));
  assert.ok(!thread.includes("заметки.txt"));

  const all = s.msgs(topic.id);
  const rejected = all.filter((m) => m.kind === "system" && m.text.startsWith("действие отклонено: retest_verdict"));
  assert.equal(rejected.length, 2, rejected.map((m) => m.text).join("\n"));
  assert.match(rejected[0]!.text, /what: при ✗ нужно описать, что не так/);
  assert.match(rejected[1]!.text, /снимка «SPR-1-X\/снимок-99\.png» нет среди вложений/);
  const verdicts = all.filter((m) => m.text.startsWith(TESTER_VERDICT_MARK));
  assert.equal(verdicts.length, 1);
  assert.match(verdicts[0]!.text, /^перепроверка тестировщика: ✓/);
  assert.ok(verdicts[0]!.text.includes(`Снимок: снимок-01-profile-после.png (${taskId}) — /api/projects/${s.pid}/tasks/`));
  assert.doesNotMatch(verdicts[0]!.text, /Что не так|снимков нет/);
  // ✓ агента обращение человека не закрывает
  assert.equal(getTopic(s.db, topic.id)!.status, "retest");
});

test("комната без тестировщика: агент не зовётся (выключено, нет дежурного агента, тестировщик — человек)", async (t) => {
  for (const opts of [{ enabled: false }, { tester: "none" as const }, { tester: "human" as const }]) {
    await t.test(JSON.stringify(opts), async (tt) => {
      const s = setup(tt, () => verdictFail, opts);
      const { topic } = s.toRetest();
      assert.equal(topic.status, "retest");
      assert.equal(s.tw.consider(topic.id), false);
      await s.tw.idle();
      assert.equal(s.jobs.length, 0);
      assert.ok(!s.msgs(topic.id).some((m) => m.author_role === "tester" && (m.author.startsWith("agent:") || m.author === "system")));
    });
  }
});

test("по умолчанию тестировщик выключен; настройка включается и выключается", (t) => {
  const s = setup(t, () => null, { enabled: false });
  assert.equal(testerEnabled(s.db, s.room.id), false);
  setTesterEnabled(s.db, s.room.id, true);
  assert.equal(testerEnabled(s.db, s.room.id), true);
  setTesterEnabled(s.db, s.room.id, false);
  assert.equal(testerEnabled(s.db, s.room.id), false);
});

test("потолок расхода чата останавливает тестировщика: сообщение в теме, движок не запускается, повтора нет", async (t) => {
  const s = setup(t, () => verdictFail);
  s.db.prepare("UPDATE rooms SET spend_cap_topic = 0 WHERE id = ?").run(s.room.id);
  const { topic } = s.toRetest();
  await s.tw.idle();
  assert.equal(s.jobs.length, 0);
  const cap = s.msgs(topic.id).filter((m) => m.kind === "system" && m.text.startsWith("потолок расхода темы"));
  assert.equal(cap.length, 1);
  assert.equal(cap[0]!.author_role, "tester");
  assert.equal(s.notified.length, 1);
  assert.equal(getTopic(s.db, topic.id)!.status, "retest");
  // новое событие по той же перепроверке — не новый зов
  assert.equal(testerAlreadyRan(s.db, topic.id), true);
  assert.equal(s.tw.consider(topic.id), false);
});

test("дневной потолок чата тоже останавливает тестировщика", async (t) => {
  const s = setup(t, () => verdictFail);
  s.db.prepare("UPDATE rooms SET spend_cap_day = 0 WHERE id = ?").run(s.room.id);
  const { topic } = s.toRetest();
  await s.tw.idle();
  assert.equal(s.jobs.length, 0);
  assert.ok(s.msgs(topic.id).some((m) => m.kind === "system" && m.author_role === "tester" && m.text.startsWith("потолок расхода чата за день")));
});

test("одна перепроверка — один ход; новое попадание в retest — новый ход", async (t) => {
  const s = setup(t, () => verdictFail);
  const { topic } = s.toRetest();
  // событие пришло дважды подряд — ход один (идёт)
  assert.equal(s.tw.consider(topic.id), false);
  await s.tw.idle();
  assert.equal(s.jobs.length, 1);
  assert.equal(s.tw.consider(topic.id), false);

  // человек отметил ✗ → fixing и задача «Повтор»; её слияние → снова retest → тестировщик зовётся заново
  const { task } = retestCase({ db: s.db, board: s.board }, topic.id, "owner", { ok: false, what: "не работает" }, T0);
  assert.equal(testerAlreadyRan(s.db, topic.id), true);
  updateTask(s.db, s.pid, task!.id, { status: "done" });
  s.board.markMerged(s.pid, task!.id, "fedcba7654321", "main");
  assert.equal(getTopic(s.db, topic.id)!.status, "retest");
  await s.tw.idle();
  assert.equal(s.jobs.length, 2);
  assert.equal(s.msgs(topic.id).filter((m) => m.text.startsWith(TESTER_VERDICT_MARK)).length, 2);
});

/** Пока идёт первый ход: человек ✗ → fixing, задача «Повтор» влита → обращение снова в retest (событие во время хода). */
function retestAgainDuringTurn(s: ReturnType<typeof setup>, topicId: number, before?: () => void) {
  before?.();
  const { task } = retestCase({ db: s.db, board: s.board }, topicId, "owner", { ok: false, what: "не работает" }, T0);
  updateTask(s.db, s.pid, task!.id, { status: "done" });
  s.board.markMerged(s.pid, task!.id, "fedcba7654321", "main");
  assert.equal(getTopic(s.db, topicId)!.status, "retest");
}

test("тема снова ушла в retest, пока идёт ход тестировщика: по окончании хода — новый ход на новый заход", async (t) => {
  let topicId = 0;
  let calls = 0;
  const s = setup(t, () => {
    calls += 1;
    if (calls === 1) retestAgainDuringTurn(s, topicId);
    return verdictFail;
  });
  const { topic } = s.toRetest();
  topicId = topic.id;
  await s.tw.idle();
  assert.equal(s.jobs.length, 2);
  // повод второго хода — тот же заход; оба вывода в теме, статус не тронут
  assert.match(s.jobs[1]!.prompt, /перепроверка BUG-1/);
  assert.equal(s.msgs(topic.id).filter((m) => m.text.startsWith(TESTER_VERDICT_MARK)).length, 2);
  assert.equal(getTopic(s.db, topic.id)!.status, "retest");
  // третьего хода нет: заход уже проверен
  assert.equal(s.tw.consider(topic.id), false);
  await s.tw.idle();
  assert.equal(s.jobs.length, 2);
});

test("наблюдатель остановлен во время хода: новый заход в retest хода не запускает", async (t) => {
  let topicId = 0;
  let calls = 0;
  const s = setup(t, () => {
    calls += 1;
    if (calls === 1) retestAgainDuringTurn(s, topicId, () => s.tw.stop());
    return verdictFail;
  });
  const { topic } = s.toRetest();
  topicId = topic.id;
  await s.tw.idle();
  assert.equal(s.jobs.length, 1);
  assert.equal(s.tw.consider(topic.id), false);
});

test("сбой хода тестировщика не ломает наблюдатель и не роняет шину", async (t) => {
  const s = setup(t, () => null);
  const { topic } = s.toRetest();
  await s.tw.idle();
  assert.equal(s.jobs.length, 1);
  const fail = s.msgs(topic.id).find((m) => m.kind === "system" && m.author_role === "tester");
  assert.match(fail?.text ?? "", /не ответил: файл ответа не создан/);
  assert.equal(getTopic(s.db, topic.id)!.status, "retest");
});

test("итог задачи: раздел «## Итог» без комментариев, до следующего заголовка", () => {
  assert.equal(taskSummary("## Цель\n\nx\n\n## Итог\n<!-- c -->\nсделано\nещё\n\n## Журнал\n- y"), "сделано\nещё");
  assert.equal(taskSummary("## Цель\n\nx"), "");
  assert.equal(taskSummary("## Итог\n<!-- Заполняет исполнитель при закрытии. -->\n"), "");
});

test("итог задачи длиннее 3000 символов обрезается с «…», суррогатная пара на границе не рвётся", () => {
  const long = "а".repeat(3500);
  assert.equal(taskSummary(`## Итог\n${long}`), `${"а".repeat(3000)}…`);
  // эмодзи (две половины UTF-16) занимает символы 3000–3001: режем до него, а не посередине
  const emoji = taskSummary(`## Итог\n${"б".repeat(2999)}😀${"в".repeat(10)}`);
  assert.equal(emoji, `${"б".repeat(2999)}…`);
  // ровно 3000 — без многоточия
  assert.equal(taskSummary(`## Итог\n${"г".repeat(3000)}`), "г".repeat(3000));
});

test("вывод без выбранного снимка: перечислены снимки задач, больше четырёх — с «…»", () => {
  const shots = [1, 2, 3, 4, 5].map((i) => ({ task_id: "SPR-1-A", name: `снимок-0${i}.png`, url: `/u/${i}` }));
  const five = formatTesterVerdict({ ok: true, checked: "страница", what: "" }, shots);
  assert.match(five, /^Снимки задач: SPR-1-A\/снимок-01\.png, SPR-1-A\/снимок-02\.png, SPR-1-A\/снимок-03\.png, SPR-1-A\/снимок-04\.png …$/m);
  assert.ok(!five.includes("снимок-05"));
  assert.doesNotMatch(five, /снимков нет|^Снимок:/m);
  const two = formatTesterVerdict({ ok: false, checked: "страница", what: "кнопка серая" }, shots.slice(0, 2));
  assert.match(two, /^Снимки задач: SPR-1-A\/снимок-01\.png, SPR-1-A\/снимок-02\.png$/m);
  assert.match(two, /^Что не так: кнопка серая$/m);
  // ссылка на снимок, которого нет в списке, — как без выбора
  const miss = formatTesterVerdict({ ok: true, checked: "x", what: "", snapshot: "SPR-1-A/снимок-99.png" }, shots.slice(0, 1));
  assert.match(miss, /^Снимки задач: SPR-1-A\/снимок-01\.png$/m);
});

test("гейт retest_verdict: только роль tester и только обращение в retest", () => {
  const act = retestVerdictAction([]);
  const topic = { kind: "case", status: "retest" } as Topic;
  assert.equal(act.allowed("tester", topic), true);
  for (const role of MemberRoleSchema.options.filter((r) => r !== "tester")) assert.equal(act.allowed(role, topic), false, role);
  for (const status of CaseStatusSchema.options.filter((x) => x !== "retest")) assert.equal(act.allowed("tester", { ...topic, status } as Topic), false, status);
  assert.equal(act.allowed("tester", { ...topic, kind: "discussion" } as Topic), false);
  assert.equal(act.allowed("tester", null), false);
});

test("гейт в ходе: тема ушла из retest до действия — вывод отклонён; аналитик не может дать вывод", async (t) => {
  const ref: { db?: DatabaseSync; topicId: number } = { topicId: 0 };
  const s = setup(t, () => {
    // пока агент думал, человек уже отметил перепроверку
    ref.db!.prepare("UPDATE topics SET status = 'fixing' WHERE id = ?").run(ref.topicId);
    return verdictFail;
  });
  ref.db = s.db;
  const { topic } = s.toRetest();
  ref.topicId = topic.id;
  await s.tw.idle();
  assert.equal(s.jobs.length, 1);
  const all = s.msgs(topic.id);
  assert.ok(all.some((m) => m.kind === "system" && /действие отклонено: retest_verdict.*роли tester здесь не разрешено/.test(m.text)), all.map((m) => m.text).join("\n"));
  assert.ok(!all.some((m) => m.text.startsWith(TESTER_VERDICT_MARK)));

  // аналитик на теме в retest с тем же действием — отказ
  s.db.prepare("UPDATE topics SET status = 'retest' WHERE id = ?").run(topic.id);
  const adapter: EngineAdapter = {
    name: "fake",
    async *run(job) {
      if (job.outDir) fs.writeFileSync(path.join(job.outDir, REPLY_FILE), JSON.stringify(verdictFail));
      yield usage(0.01);
      yield { type: "end", exit_code: 0 };
    },
  };
  const base: RoomAgentDeps = {
    db: s.db,
    bus: s.bus,
    dir: path.join(s.filesDir, "..", "turns2"),
    cases: caseActionsFor({ db: s.db, board: s.board }),
    engineFor: () => ({ adapter, engine: "fake", model: "fake-1" }),
  };
  await roomAgentTurn({ ...base, extraActions: [retestVerdictAction([])] }, { room_id: s.room.id, topic_id: topic.id, role: "analyst", agent_id: s.analyst.id, reason: "проба" });
  const after = s.msgs(topic.id);
  assert.ok(after.some((m) => m.kind === "system" && /действие отклонено: retest_verdict.*роли analyst здесь не разрешено/.test(m.text)), after.map((m) => m.text).join("\n"));
  assert.ok(!after.some((m) => m.text.startsWith(TESTER_VERDICT_MARK)));
});

test("ход тестировщика бросил исключение: в журнал, ход снят, следующий зов снова возможен", async (t) => {
  const s = setup(t, () => verdictFail, { enabled: false });
  const { topic } = s.toRetest();
  setTesterEnabled(s.db, s.room.id, true);
  const logs: string[] = [];
  let calls = 0;
  const tw = startTester({
    db: s.db,
    bus: new EventBus(),
    log: (l) => logs.push(l),
    turn: async () => {
      calls += 1;
      throw new Error("движок упал");
    },
  });
  t.after(() => tw.stop());
  assert.equal(tw.consider(topic.id), true);
  await tw.idle();
  assert.equal(calls, 1);
  assert.deepEqual(logs, ["тестировщик BUG-1: движок упал"]);
  // ход снят из «идущих»: новый зов разрешён
  assert.equal(tw.consider(topic.id), true);
  await tw.idle();
  assert.equal(calls, 2);
  assert.equal(getTopic(s.db, topic.id)!.status, "retest");
});

test("без папки файлов снимков нет, даже если вложения на диске есть", async (t) => {
  const s = setup(t, () => verdictFail, { shots: true, enabled: false });
  const { topic, taskId } = s.toRetest();
  const withDir = await caseShots(s.db, s.pid, topic.id, s.filesDir);
  assert.deepEqual(withDir.map((x) => shotKey(x)), [`${taskId}/снимок-01-profile-после.png`]);
  assert.deepEqual(await caseShots(s.db, s.pid, topic.id, undefined), []);
  assert.deepEqual(await caseShots(s.db, s.pid, topic.id, ""), []);
});
