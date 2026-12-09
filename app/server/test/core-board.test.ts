import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema, CreateTaskSchema } from "@sheberhana/shared";
import type { CheckResult, ServerEvent } from "@sheberhana/shared";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { getTask, getTaskDetail, listEvents } from "../src/db/tasks.ts";
import { EventBus } from "../src/core/bus.ts";
import { BoardError } from "../src/core/errors.ts";
import { createBoard, idParts } from "../src/core/board.ts";

const T0 = "2026-11-25 10:00";
const DONE_BODY = "## Цель\nx\n\n## Критерии готовности\n- [x] сделано\n\n## Итог\nСделано всё.";

function setup(check = "npm test") {
  const db = openDb(":memory:");
  const p = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo", check }), T0);
  const bus = new EventBus();
  const seen: ServerEvent[] = [];
  bus.on((e) => seen.push(e));
  const board = createBoard({ db, bus, now: () => T0 });
  const pid = p.id;
  // задачи этих проверок — с галочкой «Тесты»: «Итог», check и предел возвратов как раньше (задача на доверии —
  // test/trust-by-default.test.ts)
  const mk = (id: string, extra: Record<string, unknown> = {}) =>
    board.create(pid, CreateTaskSchema.parse({ id, title: "Задача", scope: [`src/${id}.ts`], strict_tests: true, ...extra }));
  return { db, pid, board, seen, mk };
}

const ok = (output = "ok"): CheckResult => ({ ok: true, skipped: false, output });
const guards = (clean = true, res: CheckResult = ok()) => ({
  isClean: async () => clean,
  check: async () => res,
});

function texts(db: ReturnType<typeof openDb>, pid: number, id: string): string[] {
  return listEvents(db, pid, id).map((e) => `${e.who} · ${e.text}`);
}

function code(c: string) {
  return (err: unknown) => err instanceof BoardError && err.code === c;
}

async function toDone(s: ReturnType<typeof setup>, id: string, agent = "dev-1", review = false) {
  s.board.take(s.pid, id, agent);
  s.board.update(s.pid, id, { body: DONE_BODY });
  return s.board.done(s.pid, id, { review, guards: guards() });
}

test("подзадачи: создание, children, журнал родителя, отвязка", () => {
  const s = setup();
  s.mk("SPR-1-A-PAR");
  for (const n of ["ONE", "TWO", "THREE"]) s.mk(`SPR-1-A-${n}`, { parent_id: "SPR-1-A-PAR" });
  assert.deepEqual(getTask(s.db, s.pid, "SPR-1-A-PAR")?.children, { total: 3, done: 0 });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")?.parent_id, "SPR-1-A-PAR");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-ONE")?.children, undefined);
  s.board.update(s.pid, "SPR-1-A-TWO", { parent_id: null });
  assert.deepEqual(getTask(s.db, s.pid, "SPR-1-A-PAR")?.children, { total: 2, done: 0 });
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")?.parent_id, undefined);
  const log = listEvents(s.db, s.pid, "SPR-1-A-PAR").map((e) => e.text);
  assert.equal(log.filter((t) => t.startsWith("добавлена подзадача")).length, 3);
  assert.ok(log.includes("отвязана подзадача SPR-1-A-TWO"));
});

test("подзадачи: проверки родителя, цикл и третий уровень — bad_request", () => {
  const s = setup();
  s.mk("SPR-1-A-PAR");
  s.mk("SPR-1-A-KID", { parent_id: "SPR-1-A-PAR" });
  s.mk("SPR-1-A-LONE");
  assert.throws(() => s.mk("SPR-1-A-X", { parent_id: "SPR-1-A-NOPE" }), code("bad_request"));
  assert.throws(() => s.mk("SPR-1-A-X", { parent_id: "SPR-1-A-NOPE" }), /не найден/);
  assert.throws(() => s.board.update(s.pid, "SPR-1-A-LONE", { parent_id: "SPR-1-A-LONE" }), /самой себя/);
  assert.throws(() => s.board.update(s.pid, "SPR-1-A-PAR", { parent_id: "SPR-1-A-KID" }), /цикл/);
  assert.throws(() => s.mk("SPR-1-A-DEEP", { parent_id: "SPR-1-A-KID" }), /двух уровней/);
  assert.throws(() => s.board.update(s.pid, "SPR-1-A-LONE", { parent_id: "SPR-1-A-KID" }), code("bad_request"));
  assert.throws(() => s.board.update(s.pid, "SPR-1-A-PAR", { parent_id: "SPR-1-A-LONE" }), /двух уровней/);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-DEEP"), undefined);
});

test("подзадачи: done считает закрытые, архивные не входят; родителя не закрыть при незакрытых", async () => {
  const s = setup();
  s.mk("SPR-1-A-PAR");
  s.mk("SPR-1-A-C1", { parent_id: "SPR-1-A-PAR" });
  s.mk("SPR-1-A-C2", { parent_id: "SPR-1-A-PAR" });
  s.mk("SPR-1-A-C3", { parent_id: "SPR-1-A-PAR" });
  s.board.archive(s.pid, "SPR-1-A-C3", "не нужна", "owner");
  assert.deepEqual(getTask(s.db, s.pid, "SPR-1-A-PAR")?.children, { total: 2, done: 0 });
  s.board.take(s.pid, "SPR-1-A-PAR", "dev-1");
  s.board.update(s.pid, "SPR-1-A-PAR", { body: DONE_BODY });
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-PAR", { review: false, guards: guards() }),
    (e: unknown) => e instanceof BoardError && e.code === "conflict" && /SPR-1-A-C1 \(new\), SPR-1-A-C2 \(new\)/.test(e.message) && !/C3/.test(e.message),
  );
  await toDone(s, "SPR-1-A-C1");
  await toDone(s, "SPR-1-A-C2");
  assert.deepEqual(getTask(s.db, s.pid, "SPR-1-A-PAR")?.children, { total: 2, done: 2 });
  const res = await s.board.done(s.pid, "SPR-1-A-PAR", { review: false, guards: guards() });
  assert.equal(res.task.status, "done");
});

test("idParts: спринт и область из ID, без области — ALL", () => {
  assert.deepEqual(idParts("SPR-3-SERVER-ADD_BOARD_OPS"), { sprint: 3, area: "SERVER" });
  assert.deepEqual(idParts("SPR-1-SLUG"), { sprint: 1, area: "ALL" });
});

test("create: поля из ID, check проекта, тело по умолчанию, черновик, журнал", () => {
  const s = setup();
  const t = s.mk("SPR-3-SERVER-ONE");
  assert.equal(t.sprint, 3);
  assert.equal(t.area, "SERVER");
  assert.equal(t.branch, "task/SPR-3-SERVER-ONE");
  assert.equal(t.check, "npm test");
  assert.equal(t.status, "new");
  assert.match(getTaskDetail(s.db, s.pid, t.id)!.body, /^## Цель/);
  assert.equal(texts(s.db, s.pid, t.id)[0], "lead · создана");
  const d = s.mk("SPR-3-SERVER-TWO", { draft: true, check: "make", body: "## Цель\nсвоё" });
  assert.equal(d.status, "draft");
  assert.equal(d.check, "make");
  assert.equal(getTaskDetail(s.db, s.pid, d.id)!.body, "## Цель\nсвоё");
  assert.throws(() => s.mk("SPR-3-SERVER-ONE"), code("conflict"));
  assert.throws(() => s.board.create(999, CreateTaskSchema.parse({ id: "SPR-1-A-B", title: "x" })), code("not_found"));
});

test("ready снимает черновик без проверки заполненности, all — все", () => {
  const s = setup();
  s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-A-ONE", title: "x", draft: true }));
  s.board.create(s.pid, CreateTaskSchema.parse({ id: "SPR-1-A-TWO", title: "x", draft: true }));
  assert.deepEqual(s.board.ready(s.pid, ["SPR-1-A-ONE"]), ["SPR-1-A-ONE"]);
  assert.deepEqual(s.board.ready(s.pid, "all"), ["SPR-1-A-TWO"]);
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-TWO")!.status, "new");
  assert.ok(texts(s.db, s.pid, "SPR-1-A-TWO").includes("lead · черновик снят, задача доступна исполнителям"));
});

test("из четырёх одновременных take успешен ровно один", async () => {
  const s = setup();
  s.mk("SPR-1-A-RACE");
  const res = await Promise.allSettled(
    ["w1", "w2", "w3", "w4"].map(async (a) => s.board.take(s.pid, "SPR-1-A-RACE", a)),
  );
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of res) if (r.status === "rejected") assert.ok(code("conflict")(r.reason));
  const t = getTask(s.db, s.pid, "SPR-1-A-RACE")!;
  assert.equal(t.status, "work");
  assert.equal(texts(s.db, s.pid, t.id).filter((x) => x.endsWith("взял в работу")).length, 1);
});

test("take отказывает: черновик, открытая зависимость, занятый scope; force пропускает только scope", async () => {
  const s = setup();
  s.mk("SPR-1-A-DRAFT", { draft: true });
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-DRAFT", "w"), /черновик/);

  s.mk("SPR-1-A-DEP");
  s.mk("SPR-1-A-NEEDS", { depends_on: ["SPR-1-A-DEP"] });
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-NEEDS", "w"), /ждёт: SPR-1-A-DEP/);
  await toDone(s, "SPR-1-A-DEP");
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-NEEDS", "w"), /ждёт слияния SPR-1-A-DEP/);
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-NEEDS", "w", { force: true }), /ждёт слияния/);
  s.board.markMerged(s.pid, "SPR-1-A-DEP", "abc123", "main");
  assert.equal(s.board.take(s.pid, "SPR-1-A-NEEDS", "w").status, "work");

  s.mk("SPR-1-A-X", { scope: ["lib/"] });
  s.mk("SPR-1-A-Y", { scope: ["lib/y.ts"] });
  s.board.take(s.pid, "SPR-1-A-X", "w1");
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-Y", "w2"), /пересекается по scope с SPR-1-A-X/);
  assert.equal(s.board.take(s.pid, "SPR-1-A-Y", "w2", { force: true }).owner, "w2");
  assert.throws(() => s.board.take(s.pid, "SPR-1-A-NONE", "w"), code("not_found"));
});

test("next берёт лучшую свободную, release/hold/resume/note", () => {
  const s = setup();
  s.mk("SPR-1-A-LOW", { priority: "P3" });
  s.mk("SPR-1-B-TOP", { priority: "P0" });
  assert.equal(s.board.next(s.pid, "w", "A")!.id, "SPR-1-A-LOW");
  assert.equal(s.board.next(s.pid, "w2")!.id, "SPR-1-B-TOP");
  assert.equal(s.board.next(s.pid, "w3"), null);

  let t = s.board.release(s.pid, "SPR-1-A-LOW", "движок не запустился");
  assert.equal(t.status, "new");
  assert.equal(t.owner, undefined);
  assert.ok(texts(s.db, s.pid, t.id).includes("sheber · возвращена в new: движок не запустился"));

  t = s.board.hold(s.pid, "SPR-1-B-TOP", "нужен доступ");
  assert.equal(t.status, "hold");
  assert.equal(t.hold_reason, "нужен доступ");
  assert.ok(texts(s.db, s.pid, t.id).includes("w2 · HOLD: нужен доступ"));
  assert.throws(() => s.board.resume(s.pid, "SPR-1-A-LOW"), code("conflict"));
  t = s.board.resume(s.pid, "SPR-1-B-TOP");
  assert.equal(t.status, "new");
  assert.equal(t.owner, undefined);
  assert.equal(t.hold_reason, undefined);
  assert.ok(texts(s.db, s.pid, t.id).includes("lead · снята с hold, вернулась в new"));
  assert.ok(texts(s.db, s.pid, "SPR-1-A-LOW").length > 0);
  t = s.board.hold(s.pid, "SPR-1-A-LOW", "ждём");
  assert.ok(texts(s.db, s.pid, t.id).includes("lead · HOLD: ждём"));

  assert.equal(s.board.note(s.pid, "SPR-1-A-LOW", "dev", "шаг").text, "шаг");
  assert.throws(() => s.board.note(s.pid, "SPR-1-A-LOW", "dev", ""), code("bad_request"));
});

test("done отказывает без «Итога», с упавшей check, с грязной копией — задача остаётся в work", async () => {
  const s = setup();
  s.mk("SPR-1-A-D");
  s.board.take(s.pid, "SPR-1-A-D", "dev");
  await assert.rejects(s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: guards() }), /заполни раздел «Итог»/);
  // отказ подсказывает, что критерий «проверка проходит» отмечают до прогона: done прогонит её сам (№ 27)
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: guards() }),
    /Критерий о том, что проверка проходит, тоже отметь: done прогонит её сам/,
  );
  s.board.update(s.pid, "SPR-1-A-D", { body: DONE_BODY });
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: guards(false) }),
    /незакоммиченные изменения/,
  );
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: guards(true, { ok: false, skipped: false, output: "FAIL" }) }),
    code("conflict"),
  );
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-D")!.status, "work");
  assert.ok(texts(s.db, s.pid, "SPR-1-A-D").includes("sheber · закрытие отклонено: проверка из поля check не прошла — FAIL"));

  const r = await s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: guards(true, ok("tests passed")) });
  assert.equal(r.task.status, "done");
  assert.equal(r.check, "tests passed");
  assert.ok(texts(s.db, s.pid, "SPR-1-A-D").includes("dev · готово, проверка check прошла"));
  await assert.rejects(s.board.done(s.pid, "SPR-1-A-D", { review: false, guards: guards() }), /не в work/);
});

test("done с упавшей проверкой: в ответе хвост вывода, в журнале выжимка, вид check_failed", async () => {
  const s = setup();
  s.mk("SPR-1-A-OUT");
  s.board.take(s.pid, "SPR-1-A-OUT", "dev");
  s.board.update(s.pid, "SPR-1-A-OUT", { body: DONE_BODY });
  const output = "\x1b[32mok 1 первый\x1b[0m\r\n\x1b]0;title\x07\n\ninfo • Unused import • lib/a.dart:3:8\n1 issue found.\n";
  const err = await s.board
    .done(s.pid, "SPR-1-A-OUT", { review: false, guards: guards(true, { ok: false, skipped: false, output }) })
    .then(() => null, (e: unknown) => e);
  assert.ok(err instanceof BoardError && err.code === "conflict");
  assert.equal(
    err.message,
    "SPR-1-A-OUT не закрыта. Почини и повтори, либо sheber hold с причиной\nПроверка не прошла, конец её вывода:\n" +
      "ok 1 первый\n\n\ninfo • Unused import • lib/a.dart:3:8\n1 issue found.",
  );
  assert.ok(!/\x1b/.test(err.message), "без управляющих последовательностей");
  const ev = listEvents(s.db, s.pid, "SPR-1-A-OUT").at(-1)!;
  assert.equal(ev.kind, "check_failed");
  assert.equal(ev.text, "закрытие отклонено: проверка из поля check не прошла — ok 1 первый / info • Unused import • lib/a.dart:3:8 / 1 issue found.");
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-OUT")!.status, "work");

  // пустой вывод — тексты как раньше
  await assert.rejects(
    s.board.done(s.pid, "SPR-1-A-OUT", { review: false, guards: guards(true, { ok: false, skipped: false, output: " \n" }) }),
    (e: unknown) => e instanceof BoardError && e.message === "SPR-1-A-OUT не закрыта. Почини и повтори, либо sheber hold с причиной",
  );
  const last = listEvents(s.db, s.pid, "SPR-1-A-OUT").at(-1)!;
  assert.equal(last.text, "закрытие отклонено: проверка из поля check не прошла");
  assert.equal(last.kind, "check_failed");
});

test("done с упавшей проверкой: длинный вывод обрезается до 40 строк и 4000 символов, выжимка до 300", async () => {
  const s = setup();
  s.mk("SPR-1-A-LONG");
  s.board.take(s.pid, "SPR-1-A-LONG", "dev");
  s.board.update(s.pid, "SPR-1-A-LONG", { body: DONE_BODY });
  const fail = (output: string) =>
    s.board
      .done(s.pid, "SPR-1-A-LONG", { review: false, guards: guards(true, { ok: false, skipped: false, output }) })
      .then(() => "", (e: unknown) => (e as Error).message);
  const tailOf = (msg: string) => msg.split("\n").slice(2).join("\n");

  const many = Array.from({ length: 100 }, (_, i) => `строка ${i + 1}`).join("\n");
  const tail = tailOf(await fail(many));
  const lines = tail.split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines[0], "строка 61");
  assert.equal(lines.at(-1), "строка 100");

  const wide = Array.from({ length: 30 }, (_, i) => `${i}:${"x".repeat(500)}`).join("\n");
  const cut = tailOf(await fail(wide));
  assert.ok(cut.length <= 4000, `длина ${cut.length}`);
  assert.ok(cut.startsWith("…"));
  assert.ok(cut.endsWith(`29:${"x".repeat(500)}`));

  const ev = listEvents(s.db, s.pid, "SPR-1-A-LONG").at(-1)!;
  assert.equal(ev.kind, "check_failed");
  assert.ok(ev.text.startsWith("закрытие отклонено: проверка из поля check не прошла — …"));
  const summary = ev.text.slice("закрытие отклонено: проверка из поля check не прошла — ".length);
  assert.ok(summary.length <= 300, `длина ${summary.length}`);
  assert.ok(summary.endsWith("x".repeat(50)));
});

test("done: review кладёт в review, FORCE и задача без check", async () => {
  const s = setup("");
  s.mk("SPR-1-A-R");
  const r = await toDone(s, "SPR-1-A-R", "dev", true);
  assert.equal(r.task.status, "review");
  assert.equal(r.task.reviewer, undefined);
  assert.ok(texts(s.db, s.pid, "SPR-1-A-R").includes("dev · готово, ждёт проверки (поля check нет, автоматически не проверялось)"));

  s.mk("SPR-1-A-F", { check: "false" });
  s.board.take(s.pid, "SPR-1-A-F", "dev");
  const f = await s.board.done(s.pid, "SPR-1-A-F", {
    force: true,
    review: false,
    guards: { isClean: async () => false, check: async () => assert.fail("FORCE не запускает проверку") },
  });
  assert.equal(f.task.status, "done");
  assert.ok(texts(s.db, s.pid, "SPR-1-A-F").includes("dev · готово (закрыто без проверки, FORCE)"));
});

test("после снятия с паузы по пределу — снова max возвратов; ручная пауза счёт не сбрасывает", async () => {
  const s = setup();
  const id = "SPR-1-A-AGAIN";
  s.mk(id);
  const rejectOnce = async (who: string) => {
    await toDone(s, id, "dev", true);
    s.board.reviewTake(s.pid, who, { id });
    return s.board.reject(s.pid, id, who, "замечание");
  };
  await rejectOnce("rev");
  assert.equal((await rejectOnce("rev")).status, "hold");
  s.board.resume(s.pid, id);
  // ручная пауза и снятие между возвратами не дают ещё попыток
  s.board.hold(s.pid, id, "подожди");
  s.board.resume(s.pid, id);
  let t = await rejectOnce("rev");
  assert.equal(t.status, "new", "первый возврат после снятия — не пауза");
  assert.equal(t.returns, 3, "общий счётчик растёт дальше");
  t = await rejectOnce("rev");
  assert.equal(t.status, "hold");
  assert.equal(t.returns, 4);
  assert.equal(t.hold_reason, "проверка вернула 2 раз");
  assert.ok(texts(s.db, s.pid, id).includes("sheber · HOLD: проверка вернула 2 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека"));
});

test("проверка: автор не одобряет свою, approve, reject дважды при max 2 → hold", async () => {
  const s = setup();
  s.mk("SPR-1-A-REV");
  await toDone(s, "SPR-1-A-REV", "dev", true);
  assert.throws(() => s.board.approve(s.pid, "SPR-1-A-REV", "dev"), code("forbidden"));
  assert.throws(() => s.board.reviewTake(s.pid, "dev", { id: "SPR-1-A-REV" }), code("forbidden"));
  assert.equal(s.board.reviewTake(s.pid, "dev"), null);
  assert.equal(s.board.reviewTake(s.pid, "rev")!.reviewer, "rev");
  assert.throws(() => s.board.approve(s.pid, "SPR-1-A-REV", "other"), code("forbidden"));
  assert.throws(() => s.board.reject(s.pid, "SPR-1-A-REV", "rev", ""), code("bad_request"));

  let t = s.board.reject(s.pid, "SPR-1-A-REV", "rev", "нет тестов");
  assert.equal(t.status, "new");
  assert.equal(t.returns, 1);
  assert.equal(t.owner, undefined);
  assert.equal(t.reviewer, undefined);
  await toDone(s, "SPR-1-A-REV", "dev", true);
  t = s.board.reject(s.pid, "SPR-1-A-REV", "rev2", "всё ещё нет тестов");
  assert.equal(t.status, "hold");
  assert.equal(t.hold_reason, "проверка вернула 2 раз");
  const log = texts(s.db, s.pid, "SPR-1-A-REV");
  assert.ok(log.includes("rev2 · ВОЗВРАЩЕНА С ПРОВЕРКИ: всё ещё нет тестов"));
  assert.ok(log.includes("sheber · HOLD: проверка вернула 2 раз (SHEBER_REVIEW_MAX=2) — нужно решение человека"));

  s.mk("SPR-1-A-OK");
  await toDone(s, "SPR-1-A-OK", "dev", true);
  t = s.board.approve(s.pid, "SPR-1-A-OK", "rev");
  assert.equal(t.status, "done");
  assert.equal(t.reviewer, "rev");
  assert.ok(texts(s.db, s.pid, "SPR-1-A-OK").includes("rev · ОДОБРЕНО: без замечаний"));
  assert.throws(() => s.board.approve(s.pid, "SPR-1-A-OK", "rev"), code("conflict"));
});

test("слияние: markMerged, bounce после done, sendToReview", async () => {
  const s = setup();
  s.mk("SPR-1-A-M");
  await toDone(s, "SPR-1-A-M");
  let t = s.board.markMerged(s.pid, "SPR-1-A-M", "abc1234", "main");
  assert.equal(t.merged, "abc1234");
  assert.ok(texts(s.db, s.pid, t.id).includes("sheber · влита в main (коммит abc1234), ветка и рабочая копия удалены"));

  s.mk("SPR-1-A-B");
  await toDone(s, "SPR-1-A-B");
  t = s.board.bounce(s.pid, "SPR-1-A-B", "конфликт с основной веткой", "main");
  assert.equal(t.status, "new");
  assert.equal(t.owner, undefined);
  assert.ok(
    texts(s.db, s.pid, t.id).includes(
      "sheber · СЛИЯНИЕ НЕ ПРОШЛО: конфликт с основной веткой. Задача возвращена в new. Исполнителю: в своей рабочей копии влей основную ветку (git merge main), почини, добейся проверки и закрой заново",
    ),
  );
  assert.throws(() => s.board.bounce(s.pid, "SPR-1-A-B", "x", "main"), code("conflict"));

  await toDone(s, "SPR-1-A-B");
  t = s.board.sendToReview(s.pid, "SPR-1-A-B");
  assert.equal(t.status, "review");
  assert.ok(
    texts(s.db, s.pid, t.id).includes(
      "sheber · переведена на проверку: закрыта без проверки, а исполнители работают с проверкой",
    ),
  );
});

test("reap возвращает задачу умершего и освобождает проверку", async () => {
  const s = setup();
  s.mk("SPR-1-A-DEAD");
  s.mk("SPR-1-A-LIVE");
  s.mk("SPR-1-A-REVD");
  s.board.take(s.pid, "SPR-1-A-DEAD", "dead");
  s.board.take(s.pid, "SPR-1-A-LIVE", "live");
  await toDone(s, "SPR-1-A-REVD", "live", true);
  s.board.reviewTake(s.pid, "dead");
  const ids = s.board.reap(s.pid, (agent) => (agent === "dead" ? "процесс dead остановился" : null));
  assert.deepEqual(ids.sort(), ["SPR-1-A-DEAD", "SPR-1-A-REVD"]);
  const d = getTask(s.db, s.pid, "SPR-1-A-DEAD")!;
  assert.equal(d.status, "new");
  assert.equal(d.owner, undefined);
  assert.ok(
    texts(s.db, s.pid, d.id).includes("sheber · возвращена в new: процесс dead остановился (ветка task/SPR-1-A-DEAD сохранена)"),
  );
  const r = getTask(s.db, s.pid, "SPR-1-A-REVD")!;
  assert.equal(r.status, "review");
  assert.equal(r.reviewer, undefined);
  assert.ok(texts(s.db, s.pid, r.id).includes("sheber · проверка освобождена: процесс dead остановился"));
  assert.equal(getTask(s.db, s.pid, "SPR-1-A-LIVE")!.status, "work");
});

test("шина получает task.changed на каждую операцию и task.event на каждую запись", async () => {
  const s = setup();
  const changed = () => s.seen.filter((e) => e.type === "task.changed").length;
  const events = () => s.seen.filter((e) => e.type === "task.event").length;
  const ops: [string, () => unknown][] = [
    ["create", () => s.mk("SPR-1-A-BUS")],
    ["update", () => s.board.update(s.pid, "SPR-1-A-BUS", { body: DONE_BODY })],
    ["take", () => s.board.take(s.pid, "SPR-1-A-BUS", "dev")],
    ["note", () => s.board.note(s.pid, "SPR-1-A-BUS", "dev", "шаг")],
    ["done", () => s.board.done(s.pid, "SPR-1-A-BUS", { review: true, guards: guards() })],
    ["reviewTake", () => s.board.reviewTake(s.pid, "rev")],
    ["approve", () => s.board.approve(s.pid, "SPR-1-A-BUS", "rev", "хорошо")],
    ["markMerged", () => s.board.markMerged(s.pid, "SPR-1-A-BUS", "abc", "main")],
    ["hold", () => s.board.hold(s.pid, "SPR-1-A-BUS", "стоп")],
    ["resume", () => s.board.resume(s.pid, "SPR-1-A-BUS")],
  ];
  for (const [name, run] of ops) {
    const c = changed();
    await run();
    assert.equal(changed(), c + 1, `task.changed после ${name}`);
  }
  assert.equal(events(), listEvents(s.db, s.pid, "SPR-1-A-BUS").length);
  const before = s.seen.length;
  assert.throws(() => s.board.resume(s.pid, "SPR-1-A-BUS"), code("conflict"));
  assert.equal(s.seen.length, before, "неудачная операция ничего не шлёт");
});

test("модуль не импортирует child_process и git", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/core/board.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /child_process|from "\.\.\/git\//);
});

test("create без сложности: оценка, complexity_auto и запись в журнале", () => {
  const s = setup();
  const t = s.mk("SPR-3-SERVER-AUTO");
  assert.ok(t.complexity === "easy" || t.complexity === "normal" || t.complexity === "hard");
  assert.equal(t.complexity_auto, true);
  const log = texts(s.db, s.pid, t.id);
  assert.equal(log.length, 2);
  assert.equal(log[0], "lead · создана");
  assert.match(log[1]!, /^sheber · сложность предложена автоматически: (лёгкая|обычная|сложная)/);
  assert.equal(listEvents(s.db, s.pid, t.id)[1]!.kind, "note");
  assert.equal(getTask(s.db, s.pid, t.id)!.complexity, t.complexity);
});

test("create со сложностью: как задана, без записи об оценке", () => {
  const s = setup();
  const t = s.mk("SPR-3-SERVER-HAND", { complexity: "hard" });
  assert.equal(t.complexity, "hard");
  assert.ok(!("complexity_auto" in t));
  assert.deepEqual(texts(s.db, s.pid, t.id), ["lead · создана"]);
});

test("update сложности: new/hold/draft пишут журнал и снимают auto, work — conflict, null убирает", () => {
  const s = setup();
  const t = s.mk("SPR-3-SERVER-CHG", { complexity: "easy" });
  const u = s.board.update(s.pid, t.id, { complexity: "hard" });
  assert.equal(u.complexity, "hard");
  assert.deepEqual(texts(s.db, s.pid, t.id).slice(-1), ["lead · сложность: лёгкая → сложная"]);
  const before = texts(s.db, s.pid, t.id).length;
  s.board.update(s.pid, t.id, { complexity: "hard" });
  assert.equal(texts(s.db, s.pid, t.id).length, before, "без изменения — без записи");

  const a = s.mk("SPR-3-SERVER-AUTO2");
  assert.equal(a.complexity_auto, true);
  const a2 = s.board.update(s.pid, a.id, { complexity: a.complexity === "easy" ? "hard" : "easy" });
  assert.ok(!("complexity_auto" in a2));

  const d = s.mk("SPR-3-SERVER-DRAFT", { draft: true });
  assert.equal(s.board.update(s.pid, d.id, { complexity: "normal" }).complexity, "normal");

  const h = s.mk("SPR-3-SERVER-HOLD", { complexity: "easy" });
  s.board.hold(s.pid, h.id, "жду");
  assert.equal(s.board.update(s.pid, h.id, { complexity: "normal" }).complexity, "normal");

  const cleared = s.board.update(s.pid, t.id, { complexity: null });
  assert.ok(!("complexity" in cleared));
  assert.equal(texts(s.db, s.pid, t.id).slice(-1)[0], "lead · сложность: сложная → не задана");
  s.board.update(s.pid, t.id, { complexity: "easy" });
  assert.equal(texts(s.db, s.pid, t.id).slice(-1)[0], "lead · сложность: не задана → лёгкая");

  const w = s.mk("SPR-3-SERVER-WORK", { complexity: "easy" });
  s.board.take(s.pid, w.id, "dev-1");
  assert.throws(() => s.board.update(s.pid, w.id, { complexity: "hard" }), code("conflict"));
  assert.throws(() => s.board.update(s.pid, w.id, { complexity: null }), code("conflict"));
  assert.equal(getTask(s.db, s.pid, w.id)!.complexity, "easy");
});

test("noteRun пишет run_id", () => {
  const s = setup();
  const t = s.mk("SPR-3-SERVER-RUN", { complexity: "easy" });
  const e = s.board.noteRun(s.pid, t.id, "sheber", "выбрана модель", 42);
  assert.equal(e.kind, "note");
  const row = s.db.prepare("SELECT run_id, text FROM task_events WHERE id = ?").get(e.id) as
    { run_id: number | null; text: string };
  assert.equal(row.run_id, 42);
  assert.equal(row.text, "выбрана модель");
  const plain = s.board.note(s.pid, t.id, "dev-1", "обычная");
  const prow = s.db.prepare("SELECT run_id FROM task_events WHERE id = ?").get(plain.id) as { run_id: number | null };
  assert.equal(prow.run_id, null);
  assert.throws(() => s.board.noteRun(s.pid, t.id, "sheber", " ", 1), code("bad_request"));
});
