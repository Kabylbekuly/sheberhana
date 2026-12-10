import { test } from "node:test";
import assert from "node:assert/strict";
import { PlanIssueSchema } from "@sheberhana/shared";
import { QUICK_MAX_SUBTASKS, blockedTasks, orderByDeps, planIssues, planWidth, planWidthText, quickTaskShape } from "../src/planning/checks.ts";
import type { PlanCheckTask } from "../src/planning/checks.ts";

const OK_BODY = "## Цель\nx\n\n## Критерии готовности\n- [ ] работает\n\n## Итог\n";

function t(id: string, scope: string[], depends_on: string[] = [], body = OK_BODY, estimate_min?: number): PlanCheckTask {
  return { id, scope, depends_on, body, ...(estimate_min !== undefined ? { estimate_min } : {}) };
}

function kinds(tasks: PlanCheckTask[], known: string[] = []): string[] {
  return planIssues(tasks, known).map((i) => `${i.kind}:${i.task_ids.join(",")}`);
}

test("quickTaskShape: главная и подзадачи", () => {
  const q = (id: string, parent_id?: string) => (parent_id ? { id, parent_id } : { id });
  const ok = quickTaskShape([q("SPR-1-A-PART_B", "SPR-1-A-MAIN"), q("SPR-1-A-MAIN"), q("SPR-1-A-PART_A", "SPR-1-A-MAIN")]);
  assert.ok("main" in ok);
  assert.equal(ok.main.id, "SPR-1-A-MAIN");
  assert.deepEqual(ok.subtasks.map((x) => x.id), ["SPR-1-A-PART_B", "SPR-1-A-PART_A"]);
  const alone = quickTaskShape([q("SPR-1-A-MAIN")]);
  assert.ok("main" in alone);
  assert.deepEqual(alone.subtasks, []);
});

test("quickTaskShape: ошибки — пусто, две главные, нет главной, чужой parent, слишком много подзадач", () => {
  const q = (id: string, parent_id?: string) => (parent_id ? { id, parent_id } : { id });
  const errs = (list: { id: string; parent_id?: string }[]): string[] => {
    const r = quickTaskShape(list);
    assert.ok("errors" in r);
    return r.errors;
  };
  assert.match(errs([]).join(), /ни одной задачи/);
  assert.match(errs([q("SPR-1-A-B"), q("SPR-1-A-A")]).join(), /главная задача должна быть одна, а задач без parent 2: SPR-1-A-A, SPR-1-A-B/);
  assert.match(errs([q("SPR-1-A-X", "SPR-1-A-Y"), q("SPR-1-A-Y", "SPR-1-A-X")]).join(), /нет главной задачи/);
  assert.deepEqual(errs([q("SPR-1-A-MAIN"), q("SPR-1-A-P1", "SPR-1-A-MAIN"), q("SPR-1-A-P2", "SPR-0-OLD-TASK")]), [
    "SPR-1-A-P2: parent SPR-0-OLD-TASK — не главная задача; у подзадачи parent должен быть SPR-1-A-MAIN",
  ]);
  const many = [q("SPR-1-A-MAIN"), ...Array.from({ length: QUICK_MAX_SUBTASKS + 1 }, (_, i) => q(`SPR-1-A-P${i}`, "SPR-1-A-MAIN"))];
  assert.match(errs(many).join(), /подзадач 9, а можно не больше 8/);
});

test("чистый набор — без замечаний", () => {
  const tasks = [
    t("SPR-1-A-A", ["app/a.ts"]),
    t("SPR-1-A-B", ["app/b.ts"], ["SPR-1-A-A", "SPR-0-X-OLD"]),
    t("SPR-1-A-C", ["-"], ["SPR-1-A-B"]),
    t("SPR-1-A-D", ["-"]),
  ];
  assert.deepEqual(planIssues(tasks, ["SPR-0-X-OLD"]), []);
});

test("no_scope: пустой scope; «-» считается заполненным", () => {
  assert.deepEqual(kinds([t("SPR-1-A-A", []), t("SPR-1-A-B", [" "]), t("SPR-1-A-C", ["-"])]), [
    "no_scope:SPR-1-A-A",
    "no_scope:SPR-1-A-B",
  ]);
  const [i] = planIssues([t("SPR-1-A-A", [])], []);
  assert.equal(i!.level, "error");
  assert.match(i!.text, /SPR-1-A-A/);
});

test("no_criteria: нет строки «- [ ] текст» в разделе критериев", () => {
  const empty = "## Цель\nx\n\n## Критерии готовности\n- [ ]\n\n## Что сделать\n- [ ] не критерий";
  const elsewhere = "## Цель\n- [ ] не критерий";
  assert.deepEqual(kinds([t("SPR-1-A-A", ["a"], [], empty), t("SPR-1-A-B", ["b"], [], elsewhere), t("SPR-1-A-C", ["c"])]), [
    "no_criteria:SPR-1-A-A",
    "no_criteria:SPR-1-A-B",
  ]);
});

test("missing_dep: одна запись на задачу, ID перечислены", () => {
  const issues = planIssues([t("SPR-1-A-A", ["a"], ["SPR-9-X-Y", "SPR-9-X-Z", "SPR-0-K-OLD", "SPR-1-A-B"]), t("SPR-1-A-B", ["b"])], ["SPR-0-K-OLD"]);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.kind, "missing_dep");
  assert.equal(issues[0]!.level, "error");
  assert.deepEqual(issues[0]!.task_ids, ["SPR-1-A-A"]);
  assert.match(issues[0]!.text, /SPR-9-X-Y, SPR-9-X-Z/);
  assert.doesNotMatch(issues[0]!.text, /SPR-0-K-OLD/);
});

test("cycle: из двух, из трёх и зависимость на себя", () => {
  const tasks = [
    t("SPR-1-A-A", ["a"], ["SPR-1-A-B"]),
    t("SPR-1-A-B", ["b"], ["SPR-1-A-A"]),
    t("SPR-1-A-C", ["c"], ["SPR-1-A-D"]),
    t("SPR-1-A-D", ["d"], ["SPR-1-A-E"]),
    t("SPR-1-A-E", ["e"], ["SPR-1-A-C"]),
    t("SPR-1-A-F", ["f"], ["SPR-1-A-F"]),
    t("SPR-1-A-G", ["g"], ["SPR-1-A-A"]),
  ];
  const issues = planIssues(tasks, []);
  assert.deepEqual(kinds(tasks), ["cycle:SPR-1-A-A,SPR-1-A-B", "cycle:SPR-1-A-C,SPR-1-A-D,SPR-1-A-E", "cycle:SPR-1-A-F"]);
  for (const i of issues) assert.equal(i.level, "error");
  assert.match(issues[2]!.text, /SPR-1-A-F.*себя/);
});

test("scope_overlap: пара без связи — предупреждение; связанные через цепочку — нет", () => {
  const free = [t("SPR-1-A-A", ["app/x/*"]), t("SPR-1-A-B", ["app/x/y.ts"]), t("SPR-1-A-C", ["-"]), t("SPR-1-A-D", ["app/z.ts"])];
  const issues = planIssues(free, []);
  assert.deepEqual(issues.map((i) => [i.kind, i.level, i.task_ids]), [["scope_overlap", "warning", ["SPR-1-A-A", "SPR-1-A-B"]]]);
  assert.match(issues[0]!.text, /SPR-1-A-A.*SPR-1-A-B/);

  const chain = [
    t("SPR-1-A-A", ["app/x.ts"]),
    t("SPR-1-A-B", ["app/y.ts"], ["SPR-1-A-A"]),
    t("SPR-1-A-C", ["app/x.ts"], ["SPR-1-A-B"]),
  ];
  assert.deepEqual(planIssues(chain, []), []);
});

test("scope_overlap: в тексте пути пересечения; пересечение только по append_only — не предупреждение", () => {
  const tasks = [
    t("SPR-1-A-A", ["app/x/*", "app/shared/src/index.ts"]),
    t("SPR-1-A-B", ["app/x/y.ts", "app/shared/src/index.ts"]),
  ];
  const [w] = planIssues(tasks, []);
  assert.equal(w!.level, "warning");
  assert.match(w!.text, /: app\/x\/\* ↔ app\/x\/y\.ts, app\/shared\/src\/index\.ts$/);
  const ao = ["app/shared/src/index.ts"];
  const [w2] = planIssues(tasks, [], ao);
  assert.match(w2!.text, /: app\/x\/\* ↔ app\/x\/y\.ts$/);
  const onlyIndex = [t("SPR-1-A-A", ["app/a.ts", "app/shared/src/index.ts"]), t("SPR-1-A-B", ["app/b.ts", "app/shared/src/index.ts"])];
  assert.equal(planIssues(onlyIndex, []).length, 1);
  assert.deepEqual(planIssues(onlyIndex, [], ao), []);
});

test("planWidth: 4 независимых — ширина 4; цепочка из 3 — ширина 1, уровней 3", () => {
  const four = ["A", "B", "C", "D"].map((x) => t(`SPR-1-A-${x}`, [`app/${x}.ts`]));
  assert.deepEqual(planWidth(four), { width: 4, levels: 1, critical_path: 1, critical_minutes: 0 });
  const chain = [
    t("SPR-1-A-C", ["app/c.ts"], ["SPR-1-A-B"]),
    t("SPR-1-A-A", ["app/a.ts"]),
    t("SPR-1-A-B", ["app/b.ts"], ["SPR-1-A-A"]),
  ];
  assert.deepEqual(planWidth(chain), { width: 1, levels: 3, critical_path: 3, critical_minutes: 0 });
  assert.equal(planWidthText(planWidth(four)), "параллельно: до 4 задач, критический путь: 1 задача, уровней: 1");
  assert.equal(planWidthText(planWidth(chain)), "параллельно: до 1 задачи, критический путь: 3 задачи, уровней: 3");
});

test("planWidth: контракт → 3 части — critical_path 2; минуты — по самой длинной по минутам цепочке", () => {
  const wide = [
    t("SPR-1-A-CONTRACT", ["app/shared/src/x.ts"], [], OK_BODY, 5),
    t("SPR-1-A-SERVER", ["app/server/x.ts"], ["SPR-1-A-CONTRACT"], OK_BODY, 10),
    t("SPR-1-A-WEB", ["app/web/x.tsx"], ["SPR-1-A-CONTRACT"], OK_BODY, 20),
    t("SPR-1-A-DOCS", ["docs/x.md"], ["SPR-1-A-CONTRACT"]),
  ];
  assert.deepEqual(planWidth(wide), { width: 3, levels: 2, critical_path: 2, critical_minutes: 25 });
  assert.equal(planWidthText(planWidth(wide)), "параллельно: до 3 задач, критический путь: 2 задачи (~25 мин), уровней: 2");
  // длиннее по задачам и длиннее по минутам — разные цепочки: A→B→C (3 задачи, 3 мин) и D→E (2 задачи, 40 мин)
  const split = [
    t("SPR-1-A-A", ["a.ts"], [], OK_BODY, 1),
    t("SPR-1-A-B", ["b.ts"], ["SPR-1-A-A"], OK_BODY, 1),
    t("SPR-1-A-C", ["c.ts"], ["SPR-1-A-B"], OK_BODY, 1),
    t("SPR-1-A-D", ["d.ts"], [], OK_BODY, 20),
    t("SPR-1-A-E", ["e.ts"], ["SPR-1-A-D"], OK_BODY, 20),
  ];
  const w = planWidth(split);
  assert.equal(w.critical_path, 3);
  assert.equal(w.critical_minutes, 40);
});

test("planWidth: задачи в цикле не считаются в критическом пути; текст без минут при нуле, склонение задач", () => {
  const cyc = [
    t("SPR-1-A-A", ["a.ts"], ["SPR-1-A-B"], OK_BODY, 100),
    t("SPR-1-A-B", ["b.ts"], ["SPR-1-A-A"], OK_BODY, 100),
    t("SPR-1-A-C", ["c.ts"], ["SPR-1-A-A"], OK_BODY, 100),
    t("SPR-1-A-D", ["d.ts"], [], OK_BODY, 7),
  ];
  assert.deepEqual(planWidth(cyc), { width: 1, levels: 1, critical_path: 1, critical_minutes: 7 });
  assert.equal(planWidthText(planWidth([])), "параллельно: до 0 задач, критический путь: 0 задач, уровней: 0");
  const word = (n: number) => planWidthText({ width: n, levels: 1, critical_path: n, critical_minutes: 0 });
  assert.ok(word(1).includes("критический путь: 1 задача,"));
  assert.ok(word(2).includes("критический путь: 2 задачи,"));
  assert.ok(word(5).includes("критический путь: 5 задач,"));
  assert.ok(word(11).includes("критический путь: 11 задач,"));
  assert.ok(word(21).includes("критический путь: 21 задача,"));
  assert.ok(!word(5).includes("мин"));
});

test("planWidth: пересечение scope делит уровень на волны; append_only не уменьшает ширину", () => {
  const ao = ["app/shared/src/index.ts"];
  const tasks = ["A", "B", "C", "D"].map((x) => t(`SPR-1-A-${x}`, [`app/${x}.ts`, "app/shared/src/index.ts"]));
  assert.deepEqual(planWidth(tasks), { width: 1, levels: 4, critical_path: 1, critical_minutes: 0 });
  assert.deepEqual(planWidth(tasks, ao), { width: 4, levels: 1, critical_path: 1, critical_minutes: 0 });
  // A и B делят файл: волны {A, C}, {B}
  const split = [t("SPR-1-A-A", ["app/x.ts"]), t("SPR-1-A-B", ["app/x.ts"]), t("SPR-1-A-C", ["app/c.ts"])];
  assert.deepEqual(planWidth(split), { width: 2, levels: 2, critical_path: 1, critical_minutes: 0 });
});

test("planWidth: границы — пусто, свободный scope, зависимость вне плана, цикл, повтор ID", () => {
  assert.deepEqual(planWidth([]), { width: 0, levels: 0, critical_path: 0, critical_minutes: 0 });
  assert.deepEqual(planWidth([t("SPR-1-A-A", ["-"]), t("SPR-1-A-B", []), t("SPR-1-A-C", ["app/c.ts"], ["SPR-0-X-OLD"])]), { width: 3, levels: 1, critical_path: 1, critical_minutes: 0 });
  const cyc = [t("SPR-1-A-A", ["a"], ["SPR-1-A-B"]), t("SPR-1-A-B", ["b"], ["SPR-1-A-A"]), t("SPR-1-A-C", ["c"], ["SPR-1-A-A"]), t("SPR-1-A-D", ["d"])];
  assert.deepEqual(planWidth(cyc), { width: 1, levels: 1, critical_path: 1, critical_minutes: 0 });
  assert.deepEqual(planWidth([t("SPR-1-A-A", ["a"]), t("SPR-1-A-A", ["b"])]), { width: 1, levels: 1, critical_path: 1, critical_minutes: 0 });
  // ромб: A → B, C → D
  const diamond = [
    t("SPR-1-A-A", ["a"]),
    t("SPR-1-A-B", ["b"], ["SPR-1-A-A"]),
    t("SPR-1-A-C", ["c"], ["SPR-1-A-A"]),
    t("SPR-1-A-D", ["d"], ["SPR-1-A-B", "SPR-1-A-C"]),
  ];
  assert.deepEqual(planWidth(diamond), { width: 2, levels: 3, critical_path: 3, critical_minutes: 0 });
});

test("порядок: по виду, затем по ID; все записи проходят схему", () => {
  const tasks = [
    t("SPR-1-A-Z", [], ["SPR-1-A-Z"], "## Цель\n"),
    t("SPR-1-A-B", ["app/x.ts"], ["SPR-9-N-O"]),
    t("SPR-1-A-A", ["app/x.ts"], [], "## Цель\n"),
  ];
  assert.deepEqual(kinds(tasks), [
    "no_scope:SPR-1-A-Z",
    "no_criteria:SPR-1-A-A",
    "no_criteria:SPR-1-A-Z",
    "missing_dep:SPR-1-A-B",
    "cycle:SPR-1-A-Z",
    "scope_overlap:SPR-1-A-A,SPR-1-A-B",
  ]);
  for (const i of planIssues(tasks, [])) assert.ok(PlanIssueSchema.safeParse(i).success);
});

test("blockedTasks: только ошибки, тексты через «; »", () => {
  const issues = planIssues(
    [t("SPR-1-A-A", [], ["SPR-9-N-O"]), t("SPR-1-A-B", ["app/x.ts"]), t("SPR-1-A-C", ["app/x.ts"])],
    [],
  );
  const blocked = blockedTasks(issues);
  assert.deepEqual([...blocked.keys()], ["SPR-1-A-A"]);
  const text = blocked.get("SPR-1-A-A")!;
  assert.equal(text.split("; ").length, 2);
  assert.match(text, /scope/);
  assert.match(text, /SPR-9-N-O/);
});

const ids = (xs: { id: string }[]): string[] => xs.map((x) => x.id);

test("orderByDeps: цепочка", () => {
  const out = orderByDeps([
    { id: "C", depends_on: ["B"] },
    { id: "A", depends_on: ["OUT"] },
    { id: "B", depends_on: ["A"] },
  ]);
  assert.deepEqual(ids(out), ["A", "B", "C"]);
});

test("orderByDeps: ромб, при равенстве — по ID", () => {
  const out = orderByDeps([
    { id: "D", depends_on: ["C", "B"] },
    { id: "C", depends_on: ["A"] },
    { id: "B", depends_on: ["A"] },
    { id: "A", depends_on: [] },
    { id: "E", depends_on: [] },
  ]);
  assert.deepEqual(ids(out), ["A", "B", "C", "D", "E"]);
});

test("orderByDeps: участники цикла — в конце по ID", () => {
  const out = orderByDeps([
    { id: "Y", depends_on: ["X"] },
    { id: "X", depends_on: ["Y"] },
    { id: "B", depends_on: ["A"] },
    { id: "A", depends_on: [] },
  ]);
  assert.deepEqual(ids(out), ["A", "B", "X", "Y"]);
});
