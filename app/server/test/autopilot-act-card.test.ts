import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AUTOPILOT_WHO, CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { AutopilotDecision, EngineEvent } from "@sheberhana/shared";
import { actRewriteCard, undoRewriteCard } from "../src/autopilot/act-card.ts";
import type { ActCardDeps } from "../src/autopilot/act-card.ts";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { takeBlocker } from "../src/core/rules.ts";
import { claimAction, finishAction, getAction, markUndone } from "../src/db/autopilot.ts";
import type { StoredAutopilotAction } from "../src/db/autopilot.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listTasks, updateTask } from "../src/db/tasks.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { gitOk } from "../src/git/exec.ts";

// Действие rewrite_card (SPR-72-SERVER-CARD_REWRITE): поддельный движок techlead + настоящий git-репозиторий main.
// Журнал autopilot_actions ведётся как в runner.ts (claimAction → действие → finishAction), отмена — undoRewriteCard.

type T = { after: (fn: () => void | Promise<void>) => void };

const A = "SPR-1-SERVER-CARD";
const T0 = "2026-12-09 09:00";
const NOW = "2026-12-09 12:00:00";
const HOLD_REASON = "в задаче противоречие: экспорт и нужен, и не нужен";
const REPO_FILES = ["README.md", "app/server/src/a.ts", "app/server/test/a.test.ts"];
const OLD_BODY = "## Цель\nСделать экспорт и не делать экспорт.\n\n## Что сделать\n- [ ] кнопка";
const NEW_BODY = "## Цель\nСделать экспорт отчёта в CSV.\n\n## Что сделать\n- [ ] кнопка экспорта";
const NEW_SCOPE = ["app/server/src/a.ts", "app/server/test/a.test.ts"];
const OUT = { body: NEW_BODY, scope: NEW_SCOPE, reason: "Убрал противоречие, заполнил scope по коду.", confidence: 0.9 };
const QUESTION = "Экспорт всё-таки нужен?";
const OPTIONS = ["Да", "Нет"];

function usage(): EngineEvent {
  return { type: "usage", status: "ok", turns: 1, input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.003, model: "fake-lead" };
}

function adapter(seen: EngineJob[], content: () => string | null): EngineAdapter {
  return {
    name: "fake",
    async *run(job) {
      seen.push(job);
      const text = content();
      if (text !== null) yield { type: "text", text };
      yield usage();
      yield { type: "end", exit_code: 0 };
    },
  };
}

async function setup(t: T, content: () => string | null, opts: { plans?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sheber-act-card-")));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const g = (...args: string[]) => gitOk(repo, args);
  await g("init", "-q", ".");
  await g("config", "user.email", "t@t");
  await g("config", "user.name", "t");
  await g("config", "commit.gpgsign", "false");
  for (const f of REPO_FILES) {
    const full = path.join(repo, f);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "x\n");
  }
  await g("add", "-A");
  await g("commit", "-qm", "init");
  await g("branch", "-M", "main");

  const db = openDb(":memory:");
  let minute = 0;
  const boardNow = () => {
    const m = minute++;
    return `2026-12-09 ${String(10 + Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  };
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: boardNow });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: repo, check: "" }), T0).id;
  const seen: EngineJob[] = [];
  const deps: ActCardDeps = {
    db,
    board,
    bus,
    engines: { fake: adapter(seen, content) },
    ...(opts.plans === false ? {} : { plansDir: path.join(root, "plans") }),
    logsDir: path.join(root, "logs"),
  };
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mk = (id: string, scope: string[], body = OLD_BODY) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: `Задача ${id}`, scope, body }));
  const decision = (id: string, key = "1"): AutopilotDecision => ({
    action: "rewrite_card",
    item_kind: "hold",
    item_key: `hold:${id}:${key}`,
    project_id: pid,
    task_id: id,
    reason: "карточка неясна — техлид перепишет",
    engine: "fake",
    model: "fake-lead",
  });
  /** Один пункт как в runner.ts: claim, действие, итог; повтор item_key — null. */
  const run = async (d: AutopilotDecision): Promise<StoredAutopilotAction | null> => {
    const claimed = claimAction(db, {
      project_id: d.project_id,
      item_kind: d.item_kind,
      action: d.action,
      item_key: d.item_key,
      task_id: d.task_id ?? null,
      text: d.reason,
      created: NOW,
    });
    if (!claimed) return null;
    try {
      const res = await actRewriteCard(deps, d);
      return finishAction(db, claimed.id, "ok", res.text, res.undo, "")!;
    } catch (e) {
      return finishAction(db, claimed.id, "failed", `автопилот: не удалось — ${d.reason}`, null, e instanceof Error ? e.message : String(e))!;
    }
  };
  const undo = (a: StoredAutopilotAction) => {
    const res = undoRewriteCard(deps, a);
    markUndone(db, a.id, "owner", NOW);
    return res;
  };
  const events = (id: string) => getTaskDetail(db, pid, id)!.events;
  const auto = (id: string) => events(id).filter((e) => e.who === AUTOPILOT_WHO).map((e) => e.text);
  const questionRow = (id: string) =>
    db.prepare("SELECT question, options FROM task_questions WHERE project_id = ? AND task_id = ?").get(pid, id) as
      | { question: string; options: string }
      | undefined;
  return { db, pid, board, deps, seen, root, mk, decision, run, undo, events, auto, questionRow };
}

const conflict = (re: RegExp) => (e: unknown) => e instanceof BoardError && e.code === "conflict" && re.test(e.message);

test("пауза «в задаче противоречие»: карточка обновлена, задача new, заметка и запись rewrite_card с отменой", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  assert.ok(a);
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "new");
  assert.ok(!task.owner);
  assert.equal(task.incomplete, null);
  const detail = getTaskDetail(s.db, s.pid, A)!;
  assert.equal(detail.body, NEW_BODY);
  assert.deepEqual(detail.scope, NEW_SCOPE);
  assert.deepEqual(s.auto(A), ["техлид переписал карточку: Убрал противоречие, заполнил scope по коду."]);
  assert.equal(s.events(A).at(-1)!.kind, "resume");
  assert.equal(a.action, "rewrite_card");
  assert.equal(a.status, "ok");
  assert.equal(a.task_id, A);
  assert.equal(a.undoable, true);
  assert.match(a.text, /^автопилот: техлид fake\/fake-lead переписал карточку: Убрал противоречие/);
  assert.deepEqual(a.undo, { task_id: A, body: OLD_BODY, scope: ["README.md"], status: "hold", hold_reason: HOLD_REASON });
  // техлид видел причину паузы и файлы main
  const prompt = s.seen[0]!.prompt;
  assert.ok(prompt.includes(HOLD_REASON));
  for (const f of REPO_FILES) assert.ok(prompt.includes(f), f);
  // повтор того же ключа пункта второй раз не исполняется
  assert.equal(await s.run(s.decision(A)), null);
  assert.equal(s.seen.length, 1);
});

test("new с пустым scope: scope заполнен, задачу может взять исполнитель (takeBlocker = null)", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, []);
  assert.ok(takeBlocker(getTask(s.db, s.pid, A)!, listTasks(s.db, s.pid)));
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "ok");
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "new");
  assert.deepEqual(task.scope, NEW_SCOPE);
  assert.equal(takeBlocker(task, listTasks(s.db, s.pid)), null);
  const undo = a!.undo as { status: string; hold_reason: string };
  assert.equal(undo.status, "new");
  assert.equal(undo.hold_reason, "");
  assert.ok(s.seen[0]!.prompt.includes("карточка не заполнена: пустой scope"));
});

test("путь вне репозитория: действие failed, карточка не изменена", async (t) => {
  for (const [scope, re] of [
    [["/etc/passwd"], /^оставлено владельцу: абсолютный путь в scope: \/etc\/passwd$/],
    [["../outside.ts"], /^оставлено владельцу: путь с «\.\.» в scope/],
    [["ghost/dir/new.ts"], /^оставлено владельцу: пути ghost\/dir\/new\.ts нет в main/],
  ] as [string[], RegExp][]) {
    const s = await setup(t, () => JSON.stringify({ ...OUT, scope }));
    s.mk(A, ["README.md"]);
    s.board.hold(s.pid, A, HOLD_REASON);
    const a = await s.run(s.decision(A));
    assert.equal(a!.status, "failed");
    assert.match(a!.error, re);
    assert.equal(a!.undoable, false);
    assert.equal(a!.undo, null);
    const task = getTask(s.db, s.pid, A)!;
    assert.equal(task.status, "hold");
    assert.equal(task.hold_reason, HOLD_REASON);
    assert.deepEqual(task.scope, ["README.md"]);
    assert.equal(getTaskDetail(s.db, s.pid, A)!.body, OLD_BODY);
    assert.deepEqual(s.auto(A), []);
  }
});

test("пустой scope в ответе техлида: действие failed, карточка не изменена", async (t) => {
  const s = await setup(t, () => JSON.stringify({ ...OUT, scope: [] }));
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: scope пуст$/);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, OLD_BODY);
});

test("ответ не JSON: действие failed, карточка не изменена", async (t) => {
  const s = await setup(t, () => "простите, я не понял задание");
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: ответ техлида не разобран: ответ не JSON-объект$/);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.deepEqual(getTask(s.db, s.pid, A)!.scope, ["README.md"]);
});

test("уверенность 0.4: карточка не изменена, задача остаётся hold", async (t) => {
  const s = await setup(t, () => JSON.stringify({ ...OUT, confidence: 0.4 }));
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: уверенность техлида 0\.4 ниже 0\.7$/);
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, HOLD_REASON);
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, OLD_BODY);
  assert.deepEqual(s.auto(A), []);
});

test("undo: body и scope прежние, задача снова hold с той же причиной; запись отменена", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  s.undo(a!);
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "hold");
  assert.equal(task.hold_reason, HOLD_REASON);
  assert.deepEqual(task.scope, ["README.md"]);
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, OLD_BODY);
  assert.equal(s.events(A).at(-1)!.kind, "hold");
  assert.ok(s.auto(A).includes("автопилот: правка карточки отменена владельцем"));
  const after = getAction(s.db, a!.id)!;
  assert.equal(after.undone_by, "owner");
  assert.equal(after.undone_at, NOW);
  assert.equal(after.undoable, false);
});

test("undo вопроса паузы: тот же вопрос и варианты возвращаются через board.ask", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, ["README.md"]);
  s.board.ask(s.pid, A, { question: QUESTION, options: OPTIONS });
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "ok");
  assert.equal(s.questionRow(A), undefined);
  assert.ok(s.seen[0]!.prompt.includes(QUESTION));
  s.undo(a!);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  const row = s.questionRow(A)!;
  assert.equal(row.question, QUESTION);
  assert.deepEqual(JSON.parse(row.options), OPTIONS);
});

test("undo взятой задачи — conflict, карточка остаётся новой", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  s.board.take(s.pid, A, "dev-2");
  assert.throws(() => undoRewriteCard(s.deps, a!), conflict(/уже в work — отменить правку карточки нельзя/));
  assert.equal(getTask(s.db, s.pid, A)!.status, "work");
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, NEW_BODY);
  assert.equal(getAction(s.db, a!.id)!.undone_at, null);

  // задача ещё в new, но уже с исполнителем — та же защита
  const s2 = await setup(t, () => JSON.stringify(OUT));
  s2.mk(A, ["README.md"]);
  s2.board.hold(s2.pid, A, HOLD_REASON);
  const a2 = await s2.run(s2.decision(A));
  updateTask(s2.db, s2.pid, A, { owner: "dev-3" });
  assert.throws(() => undoRewriteCard(s2.deps, a2!), conflict(/уже взята dev-3 — отменить правку карточки нельзя/));
  assert.equal(getTaskDetail(s2.db, s2.pid, A)!.body, NEW_BODY);
});

test("undo new с пустым scope: задача остаётся new, тело и scope прежние", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, []);
  const a = await s.run(s.decision(A));
  s.undo(a!);
  const task = getTask(s.db, s.pid, A)!;
  assert.equal(task.status, "new");
  assert.deepEqual(task.scope, []);
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, OLD_BODY);
  assert.ok(task.incomplete);
});

test("карточка изменилась, пока техлид думал: правка не применена, правка владельца сохранена", async (t) => {
  const ownerBody = "## Цель\nВладелец уже устранил противоречие сам.";
  const s = await setup(t, () => {
    s.board.update(s.pid, A, { body: ownerBody });
    return JSON.stringify(OUT);
  });
  s.mk(A, ["README.md"]);
  s.board.hold(s.pid, A, HOLD_REASON);
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /карточка изменилась, пока техлид думал — правка не применена/);
  assert.equal(getTask(s.db, s.pid, A)!.status, "hold");
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, ownerBody);
});

test("задачу взяли, пока техлид думал: правка не применена", async (t) => {
  const s = await setup(t, () => {
    updateTask(s.db, s.pid, A, { owner: "dev-4" });
    return JSON.stringify(OUT);
  });
  s.mk(A, []);
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /карточка изменилась, пока техлид думал — правка не применена/);
  assert.deepEqual(getTask(s.db, s.pid, A)!.scope, []);
  assert.equal(getTaskDetail(s.db, s.pid, A)!.body, OLD_BODY);
});

test("задача в work или new с непустым scope — отказ без запуска техлида", async (t) => {
  const s = await setup(t, () => JSON.stringify(OUT));
  s.mk(A, ["README.md"]);
  s.board.take(s.pid, A, "dev-1");
  const a = await s.run(s.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /не на паузе и не в new с пустым scope — карточку переписывать не нужно/);
  assert.equal(s.seen.length, 0);

  const s2 = await setup(t, () => JSON.stringify(OUT));
  s2.mk(A, ["README.md"]);
  const a2 = await s2.run(s2.decision(A));
  assert.equal(a2!.status, "failed");
  assert.match(a2!.error, /не на паузе и не в new с пустым scope/);
  assert.equal(s2.seen.length, 0);
});

test("сбой хода и недоступный main: действие failed с причиной, карточка не изменена", async (t) => {
  const noPlans = await setup(t, () => JSON.stringify(OUT), { plans: false });
  noPlans.mk(A, ["README.md"]);
  noPlans.board.hold(noPlans.pid, A, HOLD_REASON);
  const a = await noPlans.run(noPlans.decision(A));
  assert.equal(a!.status, "failed");
  assert.match(a!.error, /^оставлено владельцу: планирование не настроено$/);
  assert.equal(getTask(noPlans.db, noPlans.pid, A)!.status, "hold");

  const s = await setup(t, () => JSON.stringify(OUT));
  const plain = path.join(s.root, "not-a-repo");
  fs.mkdirSync(plain);
  const pid2 = insertProject(s.db, CreateProjectSchema.parse({ name: "plain", path: plain, check: "" }), T0).id;
  s.board.create(pid2, CreateTaskSchema.parse({ id: A, title: "Задача", scope: ["README.md"], body: OLD_BODY }));
  s.board.hold(pid2, A, HOLD_REASON);
  const a2 = await s.run({ ...s.decision(A), project_id: pid2 });
  assert.equal(a2!.status, "failed");
  assert.match(a2!.error, /^оставлено владельцу: git ls-tree main:/);
  assert.equal(getTask(s.db, pid2, A)!.status, "hold");
});