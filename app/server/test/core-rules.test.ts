import { test } from "node:test";
import assert from "node:assert/strict";
import type { Task } from "@sheberhana/shared";
import { BoardError } from "../src/core/errors.ts";
import {
  appendOnlyOf,
  canTransition,
  chainBaseOf,
  chainPaused,
  setAppendOnly,
  setChainMode,
  depsMessage,
  depsState,
  isFreeScope,
  pickNext,
  scopeConflict,
  scopesOverlap,
  takeBlocker,
} from "../src/core/rules.ts";
import { nowMinute, nowSecond } from "../src/core/time.ts";

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    project_id: 1,
    title: id,
    sprint: 3,
    area: "SERVER",
    priority: "P2",
    status: "new",
    branch: `task/${id}`,
    scope: [],
    depends_on: [],
    check: "",
    cost: 0,
    tokens: 0,
    returns: 0,
    created: "2026-01-01 00:00",
    updated: "2026-01-01 00:00",
    ...over,
  };
}

test("scopesOverlap: таблица", () => {
  const rows: [string[], string[], boolean][] = [
    [["a/**"], ["a/x/**"], true],
    [["a/x/**"], ["a/**"], true],
    [["a/**"], ["b/**"], false],
    [["-"], ["a/**"], false],
    [["a/**"], ["-"], false],
    [["-"], ["-"], false],
    [["", "a/f.ts"], ["a/f.ts"], true],
    [[""], ["a/**"], false],
    [["a/f.ts"], ["a/g.ts"], false],
    [[], ["a/**"], false],
  ];
  for (const [a, b, want] of rows) assert.equal(scopesOverlap(a, b), want, `${a} ~ ${b}`);
});

test("isFreeScope", () => {
  assert.equal(isFreeScope([]), true);
  assert.equal(isFreeScope(["-"]), true);
  assert.equal(isFreeScope(["a/**"]), false);
});

test("scopeConflict: work, review, невлитая done", () => {
  const me = task("A", { scope: ["a/**"] });
  assert.equal(scopeConflict(me, [me, task("B", { status: "work", scope: ["a/x"] })]), "B");
  assert.equal(scopeConflict(me, [me, task("C", { status: "review", scope: ["a/y"] })]), "C");
  assert.equal(scopeConflict(me, [me, task("D", { status: "done", scope: ["a/z"] })]), "D");
  assert.equal(scopeConflict(me, [me, task("D", { status: "done", scope: ["a/z"], merged: "2026-01-02 00:00" })]), null);
  assert.equal(scopeConflict(me, [me, task("E", { status: "work", scope: ["b/**"] })]), null);
  assert.equal(scopeConflict(task("F", { scope: ["-"] }), [task("B", { status: "work", scope: ["a/x"] })]), null);
});

test("append_only: пересечение только по такому пути не конфликт, по другому — блок как раньше", () => {
  const ao = ["app/shared/src/index.ts"];
  const a = task("A", { scope: ["app/server/src/x.ts", "app/shared/src/index.ts"] });
  const b = task("B", { status: "work", scope: ["app/server/src/y.ts", " app/shared/src/index.ts"] });
  // без настройки — как раньше
  assert.equal(scopeConflict(a, [a, b]), "B");
  assert.equal(scopeConflict(a, [a, b], ao), null);
  assert.equal(takeBlocker(a, [a, b], ao), null);
  assert.equal(pickNext([a, b], { appendOnly: ao })?.id, "A");
  // папка, в которой лежит append_only-файл: A трогает в ней только index.ts — не блок; задача на ту же папку — блок
  const dir = task("D", { status: "work", scope: ["app/shared/src/"] });
  assert.equal(scopeConflict(a, [a, dir], ao), null);
  const sameDir = task("S", { scope: ["app/shared/src/project.ts", "app/shared/src/index.ts"] });
  assert.equal(scopeConflict(sameDir, [sameDir, dir], ao), "D");
  // пересечение по другому пути при общем append_only-файле — блок
  const c = task("C", { status: "review", scope: ["app/server/src/x.ts", "app/shared/src/index.ts"] });
  assert.equal(scopeConflict(a, [a, c], ao), "C");
  // невлитая done с одним только append_only-файлом не держит
  const d = task("E", { status: "done", scope: ["app/shared/src/index.ts"] });
  assert.equal(scopeConflict(a, [a, d], ao), null);
  // задача из одного append_only-файла: свободна, но не «пустой scope»
  const only = task("O", { scope: ["app/shared/src/index.ts"] });
  assert.equal(takeBlocker(only, [only, b], ao), null);
  assert.equal(scopeConflict(a, [a, b], []), "B");
});

test("append_only из реестра проекта: обе задачи берутся без параметра; другой проект не затронут", () => {
  const a = task("A", { scope: ["x.ts", "index.ts"] });
  const b = task("B", { status: "work", scope: ["y.ts", "index.ts"] });
  const other = task("A2", { project_id: 2, scope: ["x.ts", "index.ts"] });
  const otherB = task("B2", { project_id: 2, status: "work", scope: ["y.ts", "index.ts"] });
  setAppendOnly(1, ["index.ts"]);
  try {
    assert.deepEqual(appendOnlyOf(1), ["index.ts"]);
    assert.equal(takeBlocker(a, [a, b]), null);
    assert.equal(pickNext([a, b])?.id, "A");
    assert.equal(scopeConflict(other, [other, otherB]), "B2");
    setAppendOnly(1, ["index.ts"]); // повторный вызов — то же
    assert.equal(scopeConflict(a, [a, b]), null);
  } finally {
    setAppendOnly(1, []);
  }
  assert.deepEqual(appendOnlyOf(1), []);
  assert.equal(scopeConflict(a, [a, b]), "B");
});

test("зависимости", () => {
  const t = task("A", { depends_on: ["X"] });
  let st = depsState(t, [t]);
  assert.deepEqual(st, { waiting: ["X"], unmerged: [] });
  assert.equal(depsMessage(t, st), "A ждёт: X");

  st = depsState(t, [t, task("X", { status: "done" })]);
  assert.deepEqual(st, { waiting: ["X"], unmerged: ["X"] });
  assert.equal(depsMessage(t, st), "A ждёт слияния X (sheber merge)");

  st = depsState(t, [t, task("X", { status: "done", merged: "2026-01-02 00:00" })]);
  assert.equal(depsMessage(t, st), null);
  st = depsState(t, [t, task("X", { status: "old" })]);
  assert.equal(depsMessage(t, st), null);
  st = depsState(t, [t, task("X", { status: "work" })]);
  assert.equal(depsMessage(t, st), "A ждёт: X");
  st = depsState(t, [t, task("X", { status: "hold" })]);
  assert.deepEqual(st, { waiting: ["X"], unmerged: [] });
  assert.equal(depsMessage(t, st), "A ждёт: X");
});

test("зависимости в chain_mode: звено в hold не держит, в new/work/review держит", (t) => {
  setChainMode(1, true);
  t.after(() => setChainMode(1, false));
  const dep = task("X", { status: "hold" });
  const a = task("A", { depends_on: ["X"] });
  assert.equal(chainPaused(dep, [dep, a]), true);
  assert.equal(chainBaseOf(a, [dep, a]), "X");
  assert.deepEqual(depsState(a, [dep, a]), { waiting: [], unmerged: [], paused: ["X"], chain: "X" });
  assert.equal(takeBlocker(a, [dep, a]), null);
  // влитая задача на паузе звеном на паузе не считается
  const mergedHold = task("X", { status: "hold", merged: "abc1234" });
  assert.equal(chainPaused(mergedHold, [mergedHold, a]), false);
  assert.equal(chainBaseOf(a, [mergedHold, a]), null);
  // new, work, review — держат
  for (const status of ["new", "work", "review"] as const) {
    const busy = task("X", { status });
    assert.equal(chainBaseOf(a, [busy, a]), null, status);
    assert.deepEqual(depsState(a, [busy, a]), { waiting: ["X"], unmerged: [] }, status);
    assert.match(takeBlocker(a, [busy, a]) ?? "", /ждёт: X/, status);
  }
});

test("takeBlocker", () => {
  assert.match(takeBlocker(task("A", { status: "draft" }), [])!, /A — черновик, lead ещё заполняет её/);
  assert.match(takeBlocker(task("A", { status: "work" }), [])!, /нет в new/);
  const me = task("A", { scope: ["a/**"] });
  assert.equal(
    takeBlocker(me, [me, task("B", { status: "work", scope: ["a/"] })]),
    "A пересекается по scope с B (в работе или закрыта, но не влита)",
  );
  assert.equal(takeBlocker(me, [me]), null);
});

test("pickNext", () => {
  const all = [
    task("S-2", { priority: "P2" }),
    task("S-0", { priority: "P0" }),
    task("S-d", { priority: "P0", status: "draft" }),
  ];
  assert.equal(pickNext(all)?.id, "S-0");
  assert.equal(pickNext([task("W", { area: "WEB" }), task("S")], { area: "SERVER" })?.id, "S");
  assert.equal(pickNext([task("W", { area: "WEB" })], { area: "SERVER" }), null);
  const busy = [task("B", { status: "work", scope: ["a/"] }), task("N", { priority: "P0", scope: ["a/x"] }), task("M", { scope: ["m/"] })];
  assert.equal(pickNext(busy)?.id, "M");
  const dep = [task("N", { priority: "P0", depends_on: ["Q"] }), task("M")];
  assert.equal(pickNext(dep)?.id, "M");
  assert.equal(pickNext([]), null);
});

test("пустой scope: takeBlocker отказывает с причиной, pickNext пропускает; шаблон тела при scope не блокирует", () => {
  const empty = task("E", { scope: [], incomplete: "пустой scope" });
  assert.match(takeBlocker(empty, [empty])!, /E: карточка не заполнена: пустой scope/);
  const good = task("G", { scope: ["g/"] });
  assert.equal(pickNext([empty, good])?.id, "G");
  assert.equal(pickNext([empty]), null);
  const warn = task("W", { scope: ["a/"], incomplete: "в «Цель» только комментарий шаблона" });
  assert.equal(takeBlocker(warn, [warn]), null);
  assert.equal(pickNext([warn])?.id, "W");
});

test("переходы", () => {
  assert.equal(canTransition("draft", "new"), true);
  assert.equal(canTransition("new", "work"), true);
  assert.equal(canTransition("work", "review"), true);
  assert.equal(canTransition("review", "done"), true);
  assert.equal(canTransition("done", "new"), true);
  assert.equal(canTransition("done", "old"), true);
  assert.equal(canTransition("hold", "new"), true);
  assert.equal(canTransition("new", "done"), false);
  assert.equal(canTransition("hold", "work"), false);
  assert.equal(canTransition("old", "new"), false);
  assert.equal(canTransition("old", "hold"), false);
});

test("время и ошибки", () => {
  const d = new Date(2026, 0, 5, 7, 3, 9);
  assert.equal(nowMinute(d), "2026-01-05 07:03");
  assert.equal(nowSecond(d), "2026-01-05 07:03:09");
  assert.match(nowMinute(), /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
  const e = new BoardError("not_found", "нет");
  assert.equal(e.code, "not_found");
  assert.equal(e.message, "нет");
  assert.ok(e instanceof Error);
});
