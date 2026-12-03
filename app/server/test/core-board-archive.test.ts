import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard } from "../src/core/board.ts";
import { canTransition } from "../src/core/rules.ts";
import { eventKind } from "../src/core/event-kind.ts";
import { listAttention } from "../src/overview/attention.ts";

const T0 = "2026-11-26 10:00";
const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "npm test" }), T0);
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus, now: () => T0 });
  const pid = p.id;
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача", scope: [`src/${id}.ts`], body: DONE_BODY, ...extra }));
  return { db, pid, board, seen, mk };
}

function conflict(re: RegExp) {
  return (err: unknown) => err instanceof BoardError && err.code === "conflict" && re.test(err.message);
}

function last(s: ReturnType<typeof setup>, id: string) {
  const ev = listEvents(s.db, s.pid, id);
  return ev[ev.length - 1]!;
}

test("переходы в архив: из draft, new и hold можно, из work и review — нет", () => {
  assert.equal(canTransition("draft", "old"), true);
  assert.equal(canTransition("new", "old"), true);
  assert.equal(canTransition("hold", "old"), true);
  assert.equal(canTransition("work", "old"), false);
  assert.equal(canTransition("review", "old"), false);
  assert.equal(canTransition("hold", "new"), true);
});

test("archive из hold, new и draft → old, запись archived с причиной, owner и hold_reason очищены", () => {
  const s = setup();
  s.mk("SPR-1-A-HOLD");
  s.board.take(s.pid, "SPR-1-A-HOLD", "dev-1");
  s.board.hold(s.pid, "SPR-1-A-HOLD", "дубль?", "agent");
  s.mk("SPR-1-A-NEW");
  s.mk("SPR-1-A-DRAFT", { draft: true });

  for (const id of ["SPR-1-A-HOLD", "SPR-1-A-NEW", "SPR-1-A-DRAFT"]) {
    s.seen.length = 0;
    const t = s.board.archive(s.pid, id, "  дубль SPR-1-A-X ", "owner");
    assert.equal(t.status, "old");
    assert.equal(t.owner, undefined);
    assert.equal(t.hold_reason, undefined);
    const stored = getTask(s.db, s.pid, id)!;
    assert.equal(stored.status, "old");
    const ev = last(s, id);
    assert.equal(ev.kind, "archived");
    assert.equal(ev.who, "owner");
    assert.equal(ev.text, "закрыта без выполнения: дубль SPR-1-A-X");
    assert.equal(eventKind(ev.text, ev.who), "archived");
    assert.deepEqual(
      s.seen.map((e) => e.type),
      ["task.event", "task.changed"],
    );
  }
});

test("archive: пустая причина — bad_request, задача не меняется", () => {
  const s = setup();
  s.mk("SPR-1-A-X");
  for (const reason of ["", "   "]) {
    assert.throws(
      () => s.board.archive(s.pid, "SPR-1-A-X", reason, "owner"),
      (err: unknown) => err instanceof BoardError && err.code === "bad_request",
    );
  }
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-X")!.status, "new");
});

test("archive: work, review, done и old — conflict с понятным текстом", async () => {
  const s = setup();
  s.mk("SPR-1-A-W");
  s.board.take(s.pid, "SPR-1-A-W", "dev-1");
  assert.throws(() => s.board.archive(s.pid, "SPR-1-A-W", "не нужна", "owner"), conflict(/в работе.*паузу/));

  s.mk("SPR-1-A-R");
  s.board.take(s.pid, "SPR-1-A-R", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-R", {
    review: true,
    guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) },
  });
  assert.throws(() => s.board.archive(s.pid, "SPR-1-A-R", "не нужна", "owner"), conflict(/на проверке/));

  s.mk("SPR-1-A-D");
  s.board.take(s.pid, "SPR-1-A-D", "dev-1");
  await s.board.done(s.pid, "SPR-1-A-D", {
    review: false,
    guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) },
  });
  assert.throws(() => s.board.archive(s.pid, "SPR-1-A-D", "не нужна", "owner"), conflict(/уже выполнена/));

  s.mk("SPR-1-A-O");
  s.board.archive(s.pid, "SPR-1-A-O", "дубль", "owner");
  assert.throws(() => s.board.archive(s.pid, "SPR-1-A-O", "ещё раз", "owner"), conflict(/уже в архиве/));

  assert.throws(
    () => s.board.archive(s.pid, "SPR-1-A-NOPE", "x", "owner"),
    (err: unknown) => err instanceof BoardError && err.code === "not_found",
  );
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-W")!.status, "work");
});

test("зависевшая от закрытой задача становится доступной для взятия", () => {
  const s = setup();
  s.mk("SPR-1-A-DUP");
  s.board.hold(s.pid, "SPR-1-A-DUP", "похоже на дубль", "owner");
  s.mk("SPR-1-A-NEXT", { depends_on: ["SPR-1-A-DUP"] });
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-NEXT", "dev-2"), conflict(/ждёт: SPR-1-A-DUP/));
  assert.equal(s.board.next(s.pid, "dev-2"), null);

  s.board.archive(s.pid, "SPR-1-A-DUP", "дубль", "owner");
  assert.equal(s.board.next(s.pid, "dev-2")?.id, "SPR-1-A-NEXT");
});

test("закрытая задача пропадает из «ждёт меня»", () => {
  const s = setup();
  s.mk("SPR-1-A-Q");
  s.board.take(s.pid, "SPR-1-A-Q", "dev-1");
  s.board.hold(s.pid, "SPR-1-A-Q", "делать ли это вообще?", "agent");
  const before = listAttention(s.db, { runners: [] }).items.map((i) => i.task_id);
  assert.ok(before.includes("SPR-1-A-Q"));

  s.board.archive(s.pid, "SPR-1-A-Q", "не нужна", "owner");
  const after = listAttention(s.db, { runners: [] }).items.map((i) => i.task_id);
  assert.ok(!after.includes("SPR-1-A-Q"));
});
