import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema, ReturnTaskSchema, formatReturnMessage } from "@sheberhana/shared";
import type { ReturnTaskInput, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { OWNER_RETURN_HOLD, OWNER_RETURN_MAX, createBoard } from "../src/core/board.ts";
import { parseTaskFile, renderTaskFile } from "../src/core/taskfile.ts";

const T0 = "2026-11-26 10:00";
const ID = "SPR-1-A-ONE";
const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";
const INPUT: ReturnTaskInput = {
  text: "Нет теста на пустой ввод.\nИ проверь границы.",
  comments: [
    { path: "src/b.ts", line: 7, side: "old", text: "зачем удалено?" },
    { path: "src/a.ts", line: 12, side: "new", text: "нет проверки" },
  ],
};

function setup() {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check: "" }), T0);
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus, now: () => T0 });
  const pid = p.id;
  // с галочкой «Тесты»: предел возвратов владельца действует (у задачи на доверии его нет)
  board.create(pid, CreateTaskSchema.parse({ id: ID, title: "Задача", scope: ["src/a.ts"], strict_tests: true }));
  return { db, pid, board, seen };
}

type S = ReturnType<typeof setup>;

async function toDone(s: S, agent = "dev-1") {
  s.board.take(s.pid, ID, agent);
  s.board.update(s.pid, ID, { body: DONE_BODY });
  await s.board.done(s.pid, ID, { review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) } });
}

// Повторное закрытие после возврата: body уже с замечаниями — не перетираем его.
async function closeAgain(s: S, agent = "dev-1") {
  s.board.take(s.pid, ID, agent);
  await s.board.done(s.pid, ID, { review: false, guards: { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) } });
}

const ret = (s: S, input: ReturnTaskInput = INPUT) => s.board.returnByOwner(s.pid, ID, ReturnTaskSchema.parse(input));

function code(c: string) {
  return (err: unknown) => err instanceof BoardError && err.code === c;
}

function snapshot(s: S) {
  const d = getTaskDetail(s.db, s.pid, ID)!;
  return JSON.stringify({ ...d, events: listEvents(s.db, s.pid, ID) });
}

test("возврат закрытой невлитой: new, owner пуст, returns +1, одна запись owner_return от owner", async () => {
  const s = setup();
  await toDone(s);
  const before = listEvents(s.db, s.pid, ID).length;
  s.seen.length = 0;
  const t = ret(s);
  assert.equal(t.status, "new");
  assert.equal(t.owner ?? "", "");
  assert.equal(t.reviewer ?? "", "");
  assert.equal(t.returns, 1);
  assert.equal(t.hold_reason ?? "", "");
  const events = listEvents(s.db, s.pid, ID);
  assert.equal(events.length, before + 1);
  const last = events.at(-1)!;
  assert.equal(last.kind, "owner_return");
  assert.equal(last.who, "owner");
  assert.equal(last.text, formatReturnMessage(ReturnTaskSchema.parse(INPUT)));
  assert.deepEqual(s.seen.map((e) => e.type), ["task.event", "task.changed"]);
});

test("раздел замечаний в конце body, переживает круг render → parse", async () => {
  const s = setup();
  await toDone(s);
  ret(s);
  const d = getTaskDetail(s.db, s.pid, ID)!;
  const section = [
    "## Замечания владельца — возврат 1",
    "Исправь каждое замечание, затем заново отметь критерии и обнови «Итог»",
    "",
    "Нет теста на пустой ввод.",
    "И проверь границы.",
    "",
    "- src/a.ts:12 — нет проверки",
    "- src/b.ts:7 (удалённая строка) — зачем удалено?",
  ].join("\n");
  assert.equal(d.body, `${DONE_BODY}\n\n${section}`);
  assert.ok(!d.body.includes("ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ"));
  const { body, events, ...task } = d;
  const parsed = parseTaskFile(renderTaskFile(task, body, events));
  assert.ok(parsed.body.includes(section), parsed.body);
  assert.ok(parsed.events.some((e) => e.who === "owner" && e.text.startsWith("ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ")));
});

test("только замечания к строкам / только общий текст", async () => {
  const s = setup();
  await toDone(s);
  ret(s, { comments: [{ path: "x.ts", line: 1, side: "new", text: "a" }] });
  let body = getTaskDetail(s.db, s.pid, ID)!.body;
  assert.ok(body.endsWith("обнови «Итог»\n\n- x.ts:1 — a"), body);
  await closeAgain(s);
  ret(s, { text: "общее" });
  body = getTaskDetail(s.db, s.pid, ID)!.body;
  assert.ok(body.endsWith("## Замечания владельца — возврат 2\nИсправь каждое замечание, затем заново отметь критерии и обнови «Итог»\n\nобщее"), body);
  // предыдущий раздел на месте
  assert.ok(body.includes("## Замечания владельца — возврат 1\n"), body);
});

test(`возврат № ${OWNER_RETURN_MAX} — пауза с причиной владельца; номера разделов растут`, async () => {
  const s = setup();
  await toDone(s);
  assert.equal(ret(s).status, "new");
  await closeAgain(s);
  assert.equal(ret(s).status, "new");
  await closeAgain(s);
  const t = ret(s);
  assert.equal(t.status, "hold");
  assert.equal(t.returns, 3);
  assert.equal(t.owner ?? "", "");
  assert.equal(t.hold_reason, OWNER_RETURN_HOLD);
  assert.equal(
    OWNER_RETURN_HOLD,
    "Владелец вернул задачу 3 раза — нужен разбор: задача сформулирована неудачно или модель не справляется",
  );
  const events = listEvents(s.db, s.pid, ID);
  assert.deepEqual(
    events.slice(-2).map((e) => [e.kind, e.who, e.text.split("\n")[0]]),
    [
      ["owner_return", "owner", "ВОЗВРАЩЕНА ВЛАДЕЛЬЦЕМ: Нет теста на пустой ввод."],
      ["hold_auto", "sheber", `HOLD: ${OWNER_RETURN_HOLD}`],
    ],
  );
  assert.equal(events.filter((e) => e.kind === "owner_return").length, 3);
  const body = getTaskDetail(s.db, s.pid, ID)!.body;
  for (const n of [1, 2, 3]) assert.ok(body.includes(`## Замечания владельца — возврат ${n}\n`), body);
  // после снятия с паузы и нового закрытия — четвёртый возврат снова в паузу
  s.board.resume(s.pid, ID);
  await closeAgain(s);
  assert.equal(ret(s).status, "hold");
});

test("считаются только owner_return: возвраты с проверки не приближают паузу", async () => {
  const s = setup();
  s.board.take(s.pid, ID, "dev-1");
  s.board.update(s.pid, ID, { body: DONE_BODY });
  const g = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
  await s.board.done(s.pid, ID, { review: true, guards: g });
  s.board.reviewTake(s.pid, "rev-1", { id: ID });
  s.board.reject(s.pid, ID, "rev-1", "нет теста", 5);
  await closeAgain(s);
  const t = ret(s);
  assert.equal(t.status, "new");
  assert.equal(t.returns, 2);
  assert.ok(getTaskDetail(s.db, s.pid, ID)!.body.includes("## Замечания владельца — возврат 1\n"));
});

test("new, work, review и влитая — conflict, база не меняется", async () => {
  const s = setup();
  let snap = snapshot(s);
  assert.throws(() => ret(s), code("conflict"));
  assert.throws(() => ret(s), /вернуть можно только закрытую задачу/);
  assert.equal(snapshot(s), snap);

  s.board.take(s.pid, ID, "dev-1");
  snap = snapshot(s);
  assert.throws(() => ret(s), code("conflict"));
  assert.equal(snapshot(s), snap);

  s.board.update(s.pid, ID, { body: DONE_BODY });
  const g = { isClean: async () => true, check: async () => ({ ok: true, skipped: false, output: "" }) };
  await s.board.done(s.pid, ID, { review: true, guards: g });
  snap = snapshot(s);
  assert.throws(() => ret(s), code("conflict"));
  assert.equal(snapshot(s), snap);

  s.board.reviewTake(s.pid, "rev-1", { id: ID });
  s.board.approve(s.pid, ID, "rev-1");
  s.board.markMerged(s.pid, ID, "abc123", "main");
  snap = snapshot(s);
  assert.throws(() => ret(s), code("conflict"));
  assert.throws(() => ret(s), /влитую задачу вернуть нельзя/);
  assert.equal(snapshot(s), snap);
});

test("пустой ввод — bad_request, база не меняется; нет задачи — not_found", async () => {
  const s = setup();
  await toDone(s);
  const snap = snapshot(s);
  assert.throws(() => s.board.returnByOwner(s.pid, ID, { text: "  ", comments: [] }), code("bad_request"));
  assert.equal(snapshot(s), snap);
  assert.equal(getTask(s.db, s.pid, ID)!.status, "done");
  assert.throws(() => s.board.returnByOwner(s.pid, "SPR-1-A-NONE", { text: "x", comments: [] }), code("not_found"));
});
