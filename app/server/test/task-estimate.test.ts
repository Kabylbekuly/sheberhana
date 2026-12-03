import { test } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CreateProjectSchema } from "@sheberhana/shared";
import type { Task } from "@sheberhana/shared";
import { MIGRATIONS } from "../src/db/migrations.ts";
import { openDb } from "../src/db/index.ts";
import { insertProject } from "../src/db/projects.ts";
import { insertPlan } from "../src/db/plans.ts";
import { finishRun, insertRun } from "../src/db/runs.ts";
import { getTask, insertTask, listTasks, updateTask } from "../src/db/tasks.ts";
import { parseTaskFile, renderTaskFile, taskFieldsFromFile } from "../src/core/taskfile.ts";
import { parsePlanTask } from "../src/planning/files.ts";
import { accuracyBlock, estimatesReport, median } from "../src/planning/estimates.ts";
import { planListItem } from "../src/planning/view.ts";
import { leadPrompt, quickTaskPrompt, taskTemplate } from "../src/planning/prompt.ts";
import type { Project } from "@sheberhana/shared";

const T0 = "2026-11-25 10:00";

function setup(): { db: DatabaseSync; pid: number } {
  const db = openDb(":memory:");
  const pid = insertProject(db, CreateProjectSchema.parse({ name: "demo", path: "/tmp/demo" }), T0).id;
  return { db, pid };
}

let seq = 0;
function mk(db: DatabaseSync, pid: number, extra: Partial<Task> = {}, secs: number[] = []): Task {
  const id = extra.id ?? `SPR-9-${extra.area ?? "SERVER"}-T${++seq}`;
  const t = insertTask(
    db,
    {
      id, project_id: pid, title: "Заголовок", sprint: 9, area: "SERVER", priority: "P1", status: "done", branch: `task/${id}`,
      scope: [], depends_on: [], check: "", cost: 0, tokens: 0, returns: 0, created: T0, updated: T0, ...extra,
    },
    "",
  );
  for (const s of secs) {
    const r = insertRun(db, { project_id: pid, task_id: id, agent: "dev-1", role: "worker", engine: "claude", started: "2026-11-25 10:00:00" });
    finishRun(db, r.id, { finished: "2026-11-25 10:10:00", status: "ok", exit_code: 0, seconds: s });
  }
  return t;
}

const PLAIN_FILE = (estimate: string | null) =>
  `---\nid: SPR-9-SERVER-X\ntitle: Задача\n${estimate === null ? "" : `estimate: ${estimate}\n`}scope: a.ts\n---\n\n# SPR-9-SERVER-X — Задача\n\n## Цель\nСделать.\n`;

test("миграция 27: tasks.estimate_min, у старой задачи NULL и поля нет в API", () => {
  assert.equal(MIGRATIONS[26]!.name, "task_estimate");
  const { db, pid } = setup();
  const t = mk(db, pid, { status: "new" });
  assert.ok(!("estimate_min" in t));
  assert.ok(!("actual_min" in t));
  assert.equal(updateTask(db, pid, t.id, { estimate_min: 7 }).estimate_min, 7);
  assert.ok(!("estimate_min" in updateTask(db, pid, t.id, { estimate_min: null })));
});

test("estimate: число, пусто, мусор", () => {
  const ok = parsePlanTask("SPR-9-SERVER-X.md", PLAIN_FILE("8"));
  assert.ok("data" in ok);
  assert.equal(ok.data.estimate_min, 8);

  for (const raw of [null, ""]) {
    const r = parsePlanTask("SPR-9-SERVER-X.md", PLAIN_FILE(raw));
    assert.ok("data" in r, JSON.stringify(r));
    assert.ok(!("estimate_min" in r.data));
  }
  for (const raw of ["быстро", "5 минут", "0", "-3", "2.5"]) {
    const r = parsePlanTask("SPR-9-SERVER-X.md", PLAIN_FILE(raw));
    assert.ok("error" in r, raw);
    assert.match(r.error, /^SPR-9-SERVER-X: неверный estimate «.+» — нужно целое число минут/);
  }
});

test("estimate: файл задачи доски пишет и читает поле", () => {
  const { db, pid } = setup();
  const t = mk(db, pid, { status: "new", estimate_min: 12 });
  const text = renderTaskFile(t, "## Цель\nX\n", []);
  assert.match(text, /^estimate: 12$/m);
  assert.equal(taskFieldsFromFile(parseTaskFile(text).fields).estimate_min, 12);
  assert.ok(!/^estimate:/m.test(renderTaskFile(mk(db, pid, { status: "new" }), "## Цель\nX\n", [])));
});

test("actual_min: сумма запусков исполнителя, округление, у незакрытой нет", () => {
  const { db, pid } = setup();
  const t = mk(db, pid, { status: "done" }, [200, 130]); // 330 с = 5,5 мин → 6
  assert.equal(getTask(db, pid, t.id)!.actual_min, 6);
  assert.equal(listTasks(db, pid).find((x) => x.id === t.id)!.actual_min, 6);
  const r = insertRun(db, { project_id: pid, task_id: t.id, agent: "rev", role: "reviewer", engine: "claude", started: "2026-11-25 10:00:00" });
  finishRun(db, r.id, { finished: "2026-11-25 10:10:00", status: "ok", exit_code: 0, seconds: 6000 });
  assert.equal(getTask(db, pid, t.id)!.actual_min, 6, "проверяющий не считается");
  const open = mk(db, pid, { status: "work" }, [600]);
  assert.ok(!("actual_min" in getTask(db, pid, open.id)!));
  assert.equal(getTask(db, pid, mk(db, pid, { status: "done" }).id)!.actual_min, 0);
});

test("median", () => {
  assert.equal(median([]), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test("отчёт точности: медиана, ±30%, разбивка, худшие промахи; старые задачи без оценки не мешают", () => {
  const { db, pid } = setup();
  mk(db, pid, { area: "WEB", estimate_min: 4 }, [420]); // 7 мин → 1.75
  mk(db, pid, { area: "WEB", estimate_min: 4 }, [240]); // 1.0
  mk(db, pid, { area: "SERVER", estimate_min: 10, complexity: "hard" }, [1200]); // 2.0
  mk(db, pid, { area: "SERVER", estimate_min: 10, complexity: "hard" }, [660]); // 1.1
  mk(db, pid, { area: "SERVER", estimate_min: 20 }, [480]); // 0.4
  mk(db, pid, { area: "SERVER" }, [900]); // без оценки
  mk(db, pid, { area: "SERVER", status: "work", estimate_min: 5 }, [60]); // не закрыта
  const r = estimatesReport(db, pid);
  assert.equal(r.count, 5);
  assert.equal(r.overall!.median_ratio, 1.1);
  assert.equal(r.overall!.within_30, 0.4);
  assert.deepEqual(r.by_area.map((a) => [a.area, a.count, a.median_ratio]), [["SERVER", 3, 1.1], ["WEB", 2, 1.38]]);
  assert.deepEqual(r.by_complexity.map((c) => [c.complexity, c.count]), [["normal", 3], ["hard", 2]]);
  const web = r.by_area_complexity.find((c) => c.area === "WEB" && c.complexity === "normal")!;
  assert.equal(web.median_estimate_min, 4);
  assert.equal(web.median_actual_min, 5.5);
  assert.deepEqual(r.worst.map((w) => w.ratio), [0.4, 2, 1.75, 1.1, 1]);
  assert.equal(r.worst[0]!.actual_min, 8);
});

test("отчёт точности: пусто, и окно — последние 50", () => {
  const { db, pid } = setup();
  assert.deepEqual(estimatesReport(db, pid), { count: 0, overall: null, by_area: [], by_complexity: [], by_area_complexity: [], worst: [] });
  for (let i = 0; i < 55; i++) mk(db, pid, { estimate_min: 5, updated: `2026-11-26 10:${String(i).padStart(2, "0")}` }, [300]);
  assert.equal(estimatesReport(db, pid).count, 50);
});

test("блок точности: только при ≥ 5 задач с оценкой", () => {
  const { db, pid } = setup();
  for (let i = 0; i < 4; i++) mk(db, pid, { area: "WEB", estimate_min: 4 }, [420]);
  assert.equal(accuracyBlock(estimatesReport(db, pid)), "");
  mk(db, pid, { area: "WEB", estimate_min: 4 }, [420]);
  const block = accuracyBlock(estimatesReport(db, pid));
  assert.match(block, /Твоя точность оценок|ТВОЯ ТОЧНОСТЬ ОЦЕНОК/);
  assert.match(block, /занижаешь в 1,8 раза/);
  assert.match(block, /WEB normal: оценка 4 мин → факт 7/);
});

const project = { name: "Демо", path: "/repo/demo", main_branch: "main", check: "npm test", conflict_zones: [] } as unknown as Project;

test("задание lead: правило оценки, блок точности только когда передан", () => {
  const base = { project, planDir: "/p", sprint: 9 };
  for (const text of [leadPrompt({ goal: "g", ...base }), quickTaskPrompt({ text: "t", ...base })]) {
    assert.match(text, /estimate — целые минуты/);
    assert.match(text, /задача дольше 15 минут — режь/);
    assert.ok(!text.includes("ТВОЯ ТОЧНОСТЬ ОЦЕНОК"));
  }
  const acc = "ТВОЯ ТОЧНОСТЬ ОЦЕНОК: тест";
  assert.match(leadPrompt({ goal: "g", ...base, accuracy: acc }), /ТВОЯ ТОЧНОСТЬ ОЦЕНОК: тест/);
  assert.match(quickTaskPrompt({ text: "t", ...base, accuracy: acc }), /ТВОЯ ТОЧНОСТЬ ОЦЕНОК: тест/);
  assert.match(taskTemplate({ sprint: 9, check: "x" }), /^estimate: \d+$/m);
});

test("план: суммы оценок и фактов; без оценок полей нет", () => {
  const { db, pid } = setup();
  const plan = insertPlan(db, { project_id: pid, goal: "цель", engine: "claude", max_turns: 10, created: "2026-11-25 10:00:00" } as never);
  assert.ok(!("estimate_sum_min" in planListItem(db, plan)));
  mk(db, pid, { plan_id: plan.id, estimate_min: 4 }, [300]);
  mk(db, pid, { plan_id: plan.id, estimate_min: 6, status: "new" });
  mk(db, pid, { plan_id: plan.id });
  const item = planListItem(db, plan);
  assert.equal(item.estimate_sum_min, 10);
  assert.equal(item.actual_sum_min, 5);
});
