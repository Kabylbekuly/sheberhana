import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { createBoard } from "../src/core/board.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { depsState, pickNext, scopeConflict, takeBlocker } from "../src/core/rules.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listTasks } from "../src/db/tasks.ts";
import { createUser } from "../src/db/users.ts";

// Задачи для человека (SPR-46-SERVER-HUMAN_TASKS): исполнитель их не берёт; ход взять → готово без слияния.

function setup(t: { after: (fn: () => void) => void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const bus = new EventBus();
  const board = createBoard({ db, bus, now: () => "2026-12-02 10:00" });
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "true", review: false }), "2026-12-02 10:00").id;
  const anya = createUser(db, { name: "Аня", time: "2026-12-02 10:00:00" }).id;
  const bob = createUser(db, { name: "Боб", time: "2026-12-02 10:00:00" }).id;
  const human = (id: string, user: number | null = anya, scope: string[] = ["-"]) => {
    board.create(pid, { id, title: "Проверить на телефоне", priority: "P2", scope });
    return board.assignHuman(pid, id, user, "owner", "Аня");
  };
  return { db, bus, board, pid, anya, bob, human };
}

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof BoardError) return e.code;
    throw e;
  }
  return "ok";
}

test("исполнитель не берёт задачу для человека даже при пустой очереди", (t) => {
  const s = setup(t);
  const h = s.human("SPR-1-OPS-PHONE", s.anya, ["app/x.ts"]);
  assert.equal(h.kind, "human");
  assert.equal(h.status, "new");
  assert.equal(h.assignee_user_id, s.anya);
  const all = listTasks(s.db, s.pid);
  assert.equal(pickNext(all), null);
  assert.match(takeBlocker(h, all)!, /задача для человека/);
  assert.equal(s.board.next(s.pid, "w1"), null);
  assert.equal(code(() => s.board.take(s.pid, h.id, "w1")), "conflict");
  assert.equal(code(() => s.board.take(s.pid, h.id, "w1", { force: true })), "conflict");
  assert.equal(getTask(s.db, s.pid, h.id)!.status, "new");

  // рядом обычная задача — её исполнитель берёт как раньше
  s.board.create(s.pid, { id: "SPR-1-API-FIX", title: "Починить", priority: "P2", scope: ["app/x.ts"] });
  assert.equal(pickNext(listTasks(s.db, s.pid))?.id, "SPR-1-API-FIX");
});

test("ход: взять → готово с комментарием → done без слияния; журнал подписан человеком", (t) => {
  const s = setup(t);
  const h = s.human("SPR-1-OPS-PHONE");
  assert.equal(code(() => s.board.doneHuman(s.pid, h.id, s.anya, "сделал")), "conflict"); // ещё не взята
  const w = s.board.takeHuman(s.pid, h.id, s.anya);
  assert.equal(w.status, "work");
  assert.equal(w.owner, `user:${s.anya}`);
  assert.equal(code(() => s.board.doneHuman(s.pid, h.id, s.anya, "  ")), "bad_request");
  const d = s.board.doneHuman(s.pid, h.id, s.anya, "проверил на iPhone — всё ок");
  assert.equal(d.status, "done");
  assert.equal(d.closed_by, s.anya);
  assert.equal(d.merged, "-");
  assert.equal(d.lenses_pending, undefined);

  const ev = getTaskDetail(s.db, s.pid, h.id)!.events;
  const done = ev.find((e) => e.kind === "done")!;
  assert.equal(done.who, `user:${s.anya}`);
  assert.equal(done.who_name, "Аня");
  assert.match(done.text, /проверил на iPhone/);
  assert.equal(ev.find((e) => e.kind === "take")!.who_name, "Аня");
  assert.ok(!ev.some((e) => e.kind === "merged" || e.kind === "to_review"));

  // зависимая задача не ждёт слияния задачи человека
  s.board.create(s.pid, { id: "SPR-1-API-NEXT", title: "Дальше", priority: "P2", scope: ["app/y.ts"], depends_on: [h.id] });
  const all = listTasks(s.db, s.pid);
  const next = all.find((x) => x.id === "SPR-1-API-NEXT")!;
  assert.deepEqual(depsState(next, all).waiting, []);
  assert.equal(takeBlocker(next, all), null);
});

test("вернуть → new; задача для человека не держит файлы; обычный done и чужие действия отказаны", async (t) => {
  const s = setup(t);
  const h = s.human("SPR-1-OPS-PHONE", s.anya, ["app/x.ts"]);
  s.board.takeHuman(s.pid, h.id, s.anya);
  s.board.create(s.pid, { id: "SPR-1-API-FIX", title: "Починить", priority: "P2", scope: ["app/x.ts"] });
  const all = listTasks(s.db, s.pid);
  assert.equal(scopeConflict(all.find((x) => x.id === "SPR-1-API-FIX")!, all), null);

  await assert.rejects(s.board.done(s.pid, h.id, { guards: {} } as never), (e: unknown) => e instanceof BoardError && e.code === "conflict");
  const back = s.board.releaseHuman(s.pid, h.id, `user:${s.anya}`, "не успеваю");
  assert.equal(back.status, "new");
  assert.equal(back.owner, undefined);
  assert.equal(back.assignee_user_id, s.anya);

  // к задаче агента «человеческие» действия не применяются
  assert.equal(code(() => s.board.takeHuman(s.pid, "SPR-1-API-FIX", s.anya)), "conflict");
});

test("назначение: делает задачу человеческой; переназначение взятой — назад в new; задачу агента в работе — нельзя", (t) => {
  const s = setup(t);
  s.board.create(s.pid, { id: "SPR-1-API-FIX", title: "Починить", priority: "P2", scope: ["app/x.ts"] });
  s.board.take(s.pid, "SPR-1-API-FIX", "w1");
  assert.equal(code(() => s.board.assignHuman(s.pid, "SPR-1-API-FIX", s.anya, "owner")), "conflict");

  const h = s.human("SPR-1-OPS-PHONE");
  s.board.takeHuman(s.pid, h.id, s.anya);
  const re = s.board.assignHuman(s.pid, h.id, s.bob, "owner", "Боб");
  assert.equal(re.status, "new");
  assert.equal(re.assignee_user_id, s.bob);
  assert.equal(re.owner, undefined);
  const un = s.board.assignHuman(s.pid, h.id, null, "owner");
  assert.equal(un.kind, "human");
  assert.equal(un.assignee_user_id, undefined);
});

test("старые задачи без поля kind — для агента", (t) => {
  const s = setup(t);
  const x: Task = s.board.create(s.pid, { id: "SPR-1-API-FIX", title: "Починить", priority: "P2", scope: ["app/x.ts"] });
  assert.equal(x.kind, undefined);
  assert.equal(x.assignee_user_id, undefined);
  assert.equal((s.db.prepare("SELECT kind FROM tasks WHERE id = ?").get(x.id) as { kind: string }).kind, "ai");
});
