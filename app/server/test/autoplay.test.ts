import { test } from "node:test";
import assert from "node:assert/strict";
import { CreateProjectSchema } from "@sheberhana/shared";
import { autoplayLapsed, expireDue, expireProject, getAutoplay, migrateLookUntils, resolveUntil, setAutoplay } from "../src/autoplay/service.ts";
import { BoardError } from "../src/core/errors.ts";
import { EventBus } from "../src/core/bus.ts";
import { createBoard } from "../src/core/board.ts";
import { getAutopilot, setAutopilot } from "../src/db/autopilot.ts";
import { openDb } from "../src/db/index.ts";
import { autoplayUntilKey, getProject, insertProject, updateProject } from "../src/db/projects.ts";
import { getSetting, setSetting } from "../src/db/settings.ts";
import { createLookAround } from "../src/look-around/service.ts";
import { eveningUntil } from "../src/look-around/rules.ts";

const NOW = new Date("2026-12-10T12:00:00Z");
const at = (iso: string) => new Date(iso);

function setup() {
  const db = openDb(":memory:");
  const mk = (n: string) => insertProject(db, CreateProjectSchema.parse({ name: n, path: `/tmp/autoplay-${n}` }), "2026-12-01 09:00").id;
  return { db, a: mk("a"), b: mk("b") };
}
const key = (db: ReturnType<typeof setup>["db"], pid: number) => getSetting(db, autoplayUntilKey(pid));
const on = (db: ReturnType<typeof setup>["db"], pid: number) => getProject(db, pid)!.auto_start;

test("срок с часовым поясом хранится как ISO UTC и не зависит от пояса клиента", () => {
  const { db, a } = setup();
  const s = setAutoplay(db, a, { enabled: true, until: "2026-12-10T22:00:00+05:00" }, NOW);
  assert.deepEqual(s, { enabled: true, until: "2026-12-10T17:00:00Z" });
  assert.equal(key(db, a), "2026-12-10T17:00:00Z");
  // тот же момент другой записью — то же значение
  assert.equal(setAutoplay(db, a, { enabled: true, until: "2026-12-10T12:00:00.000-05:00" }, new Date("2026-12-10T00:00:00Z")).until, "2026-12-10T17:00:00Z");
  assert.deepEqual(getAutoplay(db, a), { enabled: true, until: "2026-12-10T17:00:00Z" });
});

test("прошедший, равный now и неверный срок — 400 без побочных эффектов", () => {
  const { db, a } = setup();
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T20:00:00Z" }, NOW);
  for (const until of ["2026-12-10T12:00:00Z", "2026-12-10T11:59:59Z", "2026-12-10T12:00:00+00:00", "22:00", "2026-12-10T22:00:00", "2026-02-30T10:00:00Z", "later"]) {
    assert.throws(() => setAutoplay(db, a, { enabled: true, until }, NOW), (e: unknown) => e instanceof BoardError && e.code === "bad_request", until);
  }
  // прежнее состояние нетронуто
  assert.deepEqual(getAutoplay(db, a), { enabled: true, until: "2026-12-10T20:00:00Z" });
  // выключенный проект не включается неверным сроком
  const fresh = setup();
  assert.throws(() => setAutoplay(fresh.db, fresh.a, { enabled: true, until: "2020-01-01T00:00:00Z" }, NOW));
  assert.equal(on(fresh.db, fresh.a), false);
  assert.equal(key(fresh.db, fresh.a), undefined);
});

test("нет проекта — not_found", () => {
  const { db } = setup();
  assert.throws(() => setAutoplay(db, 999, { enabled: true }, NOW), (e: unknown) => e instanceof BoardError && e.code === "not_found");
  assert.throws(() => getAutoplay(db, 999), (e: unknown) => e instanceof BoardError && e.code === "not_found");
});

test("evening считается прежней eveningUntil", () => {
  const { db, a } = setup();
  const now = new Date(2026, 11, 10, 10, 0);
  assert.equal(resolveUntil({ enabled: true, until: "evening" }, now)!.getTime(), eveningUntil(now).getTime());
  const s = setAutoplay(db, a, { enabled: true, until: "evening" }, now);
  assert.equal(s.until, eveningUntil(now).toISOString().replace(".000Z", "Z"));
  // вечер уже: ещё два часа
  const late = new Date(2026, 11, 10, 20, 30);
  assert.equal(resolveUntil({ enabled: true, until: "evening" }, late)!.getTime() - late.getTime(), 2 * 3600_000);
});

test("повторное включение заменяет срок; выключение и бессрочное включение очищают", () => {
  const { db, a } = setup();
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  assert.equal(setAutoplay(db, a, { enabled: true, until: "2026-12-10T18:00:00Z" }, NOW).until, "2026-12-10T18:00:00Z");
  assert.deepEqual(setAutoplay(db, a, { enabled: true }, NOW), { enabled: true, until: null });
  assert.equal(key(db, a), undefined);
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  assert.deepEqual(setAutoplay(db, a, { enabled: false }, NOW), { enabled: false, until: null });
  assert.equal(key(db, a), undefined);
  assert.equal(on(db, a), false);
  // ручное выключение и новое включение: старый срок не возвращается
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  setAutoplay(db, a, { enabled: false }, NOW);
  assert.deepEqual(setAutoplay(db, a, { enabled: true }, NOW), { enabled: true, until: null });
  assert.equal(expireDue(db, at("2026-12-10T15:00:00Z")).length, 0);
  assert.equal(on(db, a), true);
});

test("старый PATCH auto_start (updateProject) не оставляет срок; прочие поля срок не трогают", () => {
  const { db, a } = setup();
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  updateProject(db, a, { description: "x", max_runners: 2 });
  assert.equal(key(db, a), "2026-12-10T14:00:00Z");
  updateProject(db, a, { auto_start: true });
  assert.equal(key(db, a), undefined, "включение старым PATCH — бессрочное");
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  updateProject(db, a, { auto_start: false });
  assert.equal(key(db, a), undefined);
  updateProject(db, a, { auto_start: true });
  assert.equal(expireDue(db, at("2026-12-10T20:00:00Z")).length, 0, "старый срок не вернулся");
  assert.equal(on(db, a), true);
});

test("expireDue: до границы включён, на границе и позже выключен; два проекта независимы", () => {
  const { db, a, b } = setup();
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  setAutoplay(db, b, { enabled: true, until: "2026-12-10T16:00:00Z" }, NOW);
  assert.deepEqual(expireDue(db, at("2026-12-10T13:59:59Z")), []);
  assert.equal(on(db, a) && on(db, b), true);
  assert.equal(autoplayLapsed(db, a, at("2026-12-10T13:59:59Z")), false);
  assert.equal(autoplayLapsed(db, a, at("2026-12-10T14:00:00Z")), true, "граница включительно");
  assert.deepEqual(expireDue(db, at("2026-12-10T14:00:00Z")), [a]);
  assert.equal(on(db, a), false);
  assert.equal(key(db, a), undefined);
  assert.equal(on(db, b), true);
  assert.equal(key(db, b), "2026-12-10T16:00:00Z");
  assert.deepEqual(expireDue(db, at("2026-12-10T14:00:01Z")), [], "повтор — ничего");
  assert.deepEqual(expireDue(db, at("2026-12-10T16:30:00Z")), [b]);
});

test("перенос срока вперёд до тика сохраняет автоплей; бессрочный проект тик не трогает", () => {
  const { db, a, b } = setup();
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  setAutoplay(db, b, { enabled: true }, NOW);
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T18:00:00Z" }, at("2026-12-10T13:00:00Z"));
  assert.deepEqual(expireDue(db, at("2026-12-10T15:00:00Z")), []);
  assert.equal(on(db, a) && on(db, b), true);
  assert.deepEqual(expireDue(db, at("2026-12-11T00:00:00Z")), [a]);
  assert.equal(on(db, b), true);
});

test("рестарт: просроченный срок в базе виден как lapsed сразу; нечитаемая запись считается истёкшей", () => {
  const { db, a } = setup();
  updateProject(db, a, { auto_start: true });
  setSetting(db, autoplayUntilKey(a), "2026-12-10T10:00:00Z");
  assert.equal(autoplayLapsed(db, a, NOW), true);
  setSetting(db, autoplayUntilKey(a), "мусор");
  assert.equal(autoplayLapsed(db, a, NOW), true);
  assert.deepEqual(getAutoplay(db, a), { enabled: true, until: null });
  assert.equal(expireProject(db, a, NOW), true);
  assert.equal(on(db, a), false);
  assert.equal(key(db, a), undefined);
  assert.equal(expireProject(db, a, NOW), false);
});

test("сбой выключения не теряет срок: следующий проход повторяет попытку", (t) => {
  const { db, a, b } = setup();
  setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  setAutoplay(db, b, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW);
  db.exec(`CREATE TRIGGER fail_off BEFORE UPDATE ON projects WHEN NEW.id = ${a} BEGIN SELECT RAISE(ABORT, 'диск'); END`);
  const errors: string[] = [];
  t.mock.method(console, "error", (m: string) => errors.push(String(m)));
  assert.deepEqual(expireDue(db, at("2026-12-10T15:00:00Z")), [b], "соседний проект выключен");
  assert.match(errors.join("\n"), new RegExp(`проект ${a}.*диск`));
  assert.equal(on(db, a), true);
  assert.equal(key(db, a), "2026-12-10T14:00:00Z", "срок остался");
  db.exec("DROP TRIGGER fail_off");
  assert.deepEqual(expireDue(db, at("2026-12-10T15:01:00Z")), [a]);
  assert.equal(on(db, a), false);
  assert.equal(key(db, a), undefined);
});

test("запись срока и флага атомарна: сбой записи срока откатывает включение", () => {
  const { db, a } = setup();
  db.exec("CREATE TRIGGER fail_key BEFORE INSERT ON settings WHEN NEW.key LIKE 'autoplay_until:%' BEGIN SELECT RAISE(ABORT, 'нет места'); END");
  assert.throws(() => setAutoplay(db, a, { enabled: true, until: "2026-12-10T14:00:00Z" }, NOW), /нет места/);
  assert.equal(on(db, a), false, "флаг без срока не остался");
  assert.equal(db.isTransaction, false);
});

// ── Осмотр ──

const LOOK = "look_around_state";
function putLook(db: ReturnType<typeof setup>["db"], v: Record<string, unknown>) {
  setSetting(db, LOOK, JSON.stringify(v));
}
const readLook = (db: ReturnType<typeof setup>["db"]) => JSON.parse(getSetting(db, LOOK)!) as Record<string, unknown> & { untils: Record<string, unknown>[] };

test("перенос старых untils Осмотра: срок автоплея уходит в settings, автопилот и прочие поля остаются; идемпотентно", () => {
  const { db, a, b } = setup();
  updateProject(db, a, { auto_start: true });
  const local = new Date(2026, 11, 10, 21, 0, 0);
  putLook(db, {
    runs: [{ at: "x" }],
    hidden: 3,
    restart_pending: true,
    untils: [
      { kind: "autoplay", project_id: a, until: "2026-12-10 21:00:00" },
      { kind: "autoplay", project_id: b, until: "2026-12-10 21:00:00" }, // автоплей уже выключен вручную — не воскрешаем
      { kind: "autopilot", project_id: a, until: "2026-12-10 21:00:00" },
    ],
  });
  assert.equal(migrateLookUntils(db), 1);
  assert.equal(key(db, a), local.toISOString().replace(".000Z", "Z"));
  assert.equal(key(db, b), undefined);
  const st = readLook(db);
  assert.deepEqual(st.untils, [{ kind: "autopilot", project_id: a, until: "2026-12-10 21:00:00" }]);
  assert.equal(st.hidden, 3);
  assert.equal(st.restart_pending, true);
  assert.deepEqual(st.runs, [{ at: "x" }]);
  assert.equal(migrateLookUntils(db), 0, "повтор ничего не делает");
  assert.equal(key(db, a), local.toISOString().replace(".000Z", "Z"));
  // срок, уже выставленный через API, старая запись не затирает
  setAutoplay(db, a, { enabled: true, until: "2030-01-01T00:00:00Z" }, NOW);
  putLook(db, { untils: [{ kind: "autoplay", project_id: a, until: "2026-12-10 21:00:00" }] });
  migrateLookUntils(db);
  assert.equal(key(db, a), "2030-01-01T00:00:00Z");
  assert.deepEqual(readLook(db).untils, []);
});

test("перенос: нет состояния, мусор, чужие записи — не падает", () => {
  const { db } = setup();
  assert.equal(migrateLookUntils(db), 0);
  setSetting(db, LOOK, "{мусор");
  assert.equal(migrateLookUntils(db), 0);
  putLook(db, { untils: "нет" });
  assert.equal(migrateLookUntils(db), 0);
});

function look(db: ReturnType<typeof setup>["db"], now: () => Date, over: Record<string, unknown> = {}) {
  return createLookAround({
    db,
    board: createBoard({ db, bus: new EventBus() }),
    listRunners: () => [],
    mergeAll: async () => [{ id: "x", result: "merged", message: "" }],
    startTask: () => ({ runner: "r" }),
    resetFuse: () => ({ resumed: [] }),
    probe: async () => null,
    now,
    ...over,
  });
}

test("Осмотр при создании переносит старые сроки; tick автоплей сам не выключает, но и записи не теряет", () => {
  const { db, a } = setup();
  updateProject(db, a, { auto_start: true });
  putLook(db, { untils: [{ kind: "autoplay", project_id: a, until: "2026-12-10 21:00:00" }] });
  const l = look(db, () => new Date(2026, 11, 10, 22, 0));
  assert.deepEqual(readLook(db).untils, []);
  l.tick();
  assert.equal(on(db, a), true);
  assert.ok(key(db, a));
});

test("autoplay_until_evening: срок пишется через общий сервис только при false → true; бессрочный не трогается", async () => {
  const { db, a } = setup();
  const now = new Date(2026, 11, 10, 10, 0);
  const l = look(db, () => now);
  const put = (id: string) => {
    const raw = (getSetting(db, LOOK) ? readLook(db) : {}) as Record<string, unknown>;
    raw.suggestions = [
      { id, rule: "autoplay_off", project_id: a, project_name: "a", task_id: null, title: "t", why: "w", ask: "a", action: { kind: "autoplay_until_evening", project_id: a }, score: 1, fingerprint: "f", status: "open", created: "2026-12-10 09:00:00" },
    ];
    putLook(db, raw);
    return id;
  };
  assert.equal((await l.act(put("p1"))).ok, true);
  assert.equal(getAutoplay(db, a).until, eveningUntil(now).toISOString().replace(".000Z", "Z"));
  assert.deepEqual(readLook(db).untils ?? [], [], "в состоянии Осмотра срок автоплея больше не хранится");
  setAutoplay(db, a, { enabled: true }, now);
  assert.equal((await l.act(put("p2"))).ok, true);
  assert.deepEqual(getAutoplay(db, a), { enabled: true, until: null }, "бессрочный автоплей остался бессрочным");
});

test("долгий проход Осмотра не восстанавливает снятый срок автопилота и не затирает срок автоплея", async () => {
  const { db, a } = setup();
  updateProject(db, a, { auto_start: true });
  setAutopilot(db, a, { enabled: true });
  putLook(db, { untils: [{ kind: "autopilot", project_id: a, until: "2026-12-10 21:00:00" }] });
  const l = look(db, () => new Date(2026, 11, 10, 10, 0), {
    // listRunners вызывается внутри прохода после чтения состояния: имитируем действия владельца во время него
    listRunners: () => {
      const st = readLook(db);
      st.untils = [];
      putLook(db, st);
      setAutoplay(db, a, { enabled: true, until: "2030-01-01T00:00:00Z" }, NOW);
      return [];
    },
  });
  await l.run();
  assert.deepEqual(readLook(db).untils, [], "снятый срок не вернулся");
  assert.equal(key(db, a), "2030-01-01T00:00:00Z");
  assert.equal(getAutopilot(db, a).enabled, true);
});

test("act, завершившийся позже, не затирает срок автопилота, записанный за время действия", async () => {
  const { db, a } = setup();
  const l = look(db, () => new Date(2026, 11, 10, 10, 0), {
    mergeAll: async () => {
      const st = readLook(db);
      st.untils = [{ kind: "autopilot", project_id: a, until: "2026-12-10 21:00:00" }];
      putLook(db, st);
      return [{ id: "x", result: "merged", message: "" }];
    },
  });
  putLook(db, {
    suggestions: [
      { id: "m", rule: "unmerged_stale", project_id: a, project_name: "a", task_id: null, title: "t", why: "w", ask: "a", action: { kind: "merge", project_id: a }, score: 1, fingerprint: "f", status: "open", created: "2026-12-10 09:00:00" },
    ],
  });
  assert.equal((await l.act("m")).ok, true);
  assert.deepEqual(readLook(db).untils, [{ kind: "autopilot", project_id: a, until: "2026-12-10 21:00:00" }]);
});
