import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PlanDetailSchema, PlanSchema, SWARM_ASSEMBLE_SUFFIX, TaskDetailSchema } from "@sheberhana/shared";
import type { EngineEvent, PlanDetail } from "@sheberhana/shared";
import { createFakeAdapter } from "../src/engines/fake.ts";
import type { EngineAdapter, EngineJob } from "../src/engines/types.ts";
import { SWARM_DONE_TEXT } from "../src/runner/swarm.ts";
import { makeScenario } from "./helpers/scenario.ts";
import type { Scenario } from "./helpers/scenario.ts";

// «Рой» на поддельном движке, только через API: быстрая задача с parallel = 5 → техлид пишет главную,
// контракт и 4 части → утверждение → части после контракта идут одновременно → сборка → главная закрывается сама.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Секунды между двумя «YYYY-MM-DD HH:MM:SS» (местное время) — как в метриках роя. */
function secondsBetween(from: string, to: string): number {
  return Math.round((new Date(to.replace(" ", "T")).getTime() - new Date(from.replace(" ", "T")).getTime()) / 1000);
}

// третий сегмент ID «V» — поддельный исполнитель пишет свой файл, коммитит, отчитывается и закрывает
const MAIN = "SPR-1-V-PAGE";
const CONTRACT = "SPR-1-V-CONTRACT";
const PARTS = ["SPR-1-V-PART_A", "SPR-1-V-PART_B", "SPR-1-V-PART_C", "SPR-1-V-PART_D"];
const ASSEMBLE = `${MAIN}${SWARM_ASSEMBLE_SUFFIX}`;

function taskFile(id: string, o: { parent?: string; scope: string; depends?: string }): string {
  return [
    "---",
    `id: ${id}`,
    `title: Задача ${id}`,
    ...(o.parent !== undefined ? [`parent: ${o.parent}`] : []),
    "priority: P1",
    `scope: ${o.scope}`,
    `depends_on: ${o.depends ?? ""}`,
    "check:",
    "complexity: easy",
    "---",
    "",
    `# ${id}`,
    "",
    "## Цель",
    `Текст задачи ${id}.`,
    "",
    "## Что сделать",
    "- [ ] сделать",
    "",
    "## Критерии готовности",
    "- [ ] работает",
    "",
    "## Итог",
    "<!-- Заполняет исполнитель при закрытии. -->",
    "",
  ].join("\n");
}

const USAGE: Extract<EngineEvent, { type: "usage" }> = {
  type: "usage",
  status: "ok",
  turns: 1,
  input: 1,
  output: 1,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0,
  model: "lead-1",
};

/** Поддельный техлид роя; SWARM_OVERLAP в тексте — две части с пересекающимся scope. */
function leadAdapter(prompts: string[]): EngineAdapter {
  return {
    name: "lead",
    async *run(job: EngineJob): AsyncGenerator<EngineEvent> {
      prompts.push(job.prompt);
      const put = (id: string, text: string) => fs.writeFileSync(path.join(job.outDir!, `${id}.md`), text);
      put(MAIN, taskFile(MAIN, { scope: "web/pages/page/**" }));
      put(CONTRACT, taskFile(CONTRACT, { parent: MAIN, scope: "shared/page.ts" }));
      const overlap = job.prompt.includes("SWARM_OVERLAP");
      PARTS.forEach((id, i) => {
        let scope = `web/pages/page/${"abcd"[i]}.tsx`;
        if (overlap && i === 0) scope = "web/pages/page/a/**";
        if (overlap && i === 1) scope = "web/pages/page/a/x.tsx, web/pages/page/b.tsx";
        put(id, taskFile(id, { parent: MAIN, scope, depends: CONTRACT }));
      });
      yield USAGE;
      yield { type: "end", exit_code: 0 };
    },
  };
}

const open: Scenario[] = [];
after(async () => {
  for (const s of open) await s.close();
});

const PART_SET = new Set<string>(PARTS);

/**
 * Последовательные подзадачи (контракт, сборка) идут быстро, а 4 параллельные части — с паузой 3.6 с:
 * интервалы частей надёжно пересекаются, и общий отрезок частей заметно короче суммы их запусков
 * даже под нагрузкой CPU, при этом сам тест идёт не дольше прежнего.
 */
function swarmWorker(): EngineAdapter {
  const seq = createFakeAdapter({ delayMs: 200 });
  const parallel = createFakeAdapter({ delayMs: 3600 });
  return {
    ...seq,
    run: (job) => (job.taskId !== null && PART_SET.has(job.taskId) ? parallel : seq).run(job),
  };
}

async function swarmScenario(prompts: string[]): Promise<Scenario> {
  const s = await makeScenario({
    plans: true,
    engines: { claude: swarmWorker(), lead: leadAdapter(prompts) },
    project: { auto_merge: true },
  });
  open.push(s);
  return s;
}

async function readyPlan(s: Scenario, text: string): Promise<PlanDetail> {
  const res = await s.api("POST", "plans/quick-task", { text, engine: "lead", parallel: 5 });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const created = PlanSchema.parse(res.body);
  assert.equal(created.parallel, 5);
  for (let i = 0; i < 200; i++) {
    const d = PlanDetailSchema.parse((await s.api("GET", `plans/${created.id}`)).body);
    if (d.status !== "running") return d;
    await sleep(25);
  }
  throw new Error("план не готов");
}

test("рой: главная + контракт + 4 части при parallel = 5 — части идут одновременно, главная закрывается сама, метрики посчитаны", async () => {
  const prompts: string[] = [];
  const s = await swarmScenario(prompts);
  const plan = await readyPlan(s, "Сделать страницу X");
  assert.equal(plan.status, "ready", plan.error);
  assert.match(prompts[0]!, /РОЙ: эту работу будут делать 5 исполнителей одновременно/);
  assert.deepEqual(plan.issues.filter((i) => i.level === "error"), []);

  const ok = await s.api("POST", `plans/${plan.id}/approve`);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.plan.status, "approved");

  // сборка добавлена сервисом и зависит от всех частей; главная ждёт подзадачи
  const asm = await s.task(ASSEMBLE);
  assert.equal(asm.parent_id, MAIN);
  assert.deepEqual([...asm.depends_on].sort(), [CONTRACT, ...PARTS].sort());

  const t0 = Date.now();
  for (;;) {
    const main = await s.task(MAIN);
    if (main.status === "done") break;
    if (Date.now() - t0 > 60_000) throw new Error(`главная не закрылась: ${main.status}`);
    await sleep(100);
  }
  await s.waitIdle();

  const runs = s.db
    .prepare("SELECT task_id, started, finished, seconds FROM runs WHERE project_id = ? AND task_id IS NOT NULL ORDER BY id")
    .all(s.projectId) as { task_id: string; started: string; finished: string; seconds: number }[];
  const of = (id: string) => runs.filter((r) => r.task_id === id);
  for (const id of [CONTRACT, ...PARTS, ASSEMBLE]) assert.equal(of(id).length, 1, `${id}: один запуск`);
  assert.equal(of(MAIN).length, 0, "главную никто не брал");

  const parts = PARTS.map((id) => of(id)[0]!);
  const contract = of(CONTRACT)[0]!;
  const assemble = of(ASSEMBLE)[0]!;
  // интервалы запусков частей пересекаются: последний старт раньше первого окончания
  const lastStart = parts.map((r) => r.started).sort().at(-1)!;
  const firstEnd = parts.map((r) => r.finished).sort()[0]!;
  assert.ok(lastStart < firstEnd, `части идут одновременно: последний старт ${lastStart}, первое окончание ${firstEnd}`);
  for (const r of parts) assert.ok(r.started >= contract.finished, "части — после контракта");
  for (const r of parts) assert.ok(assemble.started >= r.finished, "сборка — после всех частей");

  // главная закрылась сама после последнего слияния
  const main = await s.task(MAIN);
  assert.equal(main.status, "done");
  assert.ok(main.merged, "главная не висит «не влитой»");
  assert.ok(main.events.some((e) => e.text === SWARM_DONE_TEXT));
  for (const id of [CONTRACT, ...PARTS, ASSEMBLE]) assert.ok((await s.task(id)).merged, `${id} влита`);
  const lastMerge = (await s.task(ASSEMBLE)).events.find((e) => e.kind === "merged")!;
  const closed = main.events.find((e) => e.text === SWARM_DONE_TEXT)!;
  assert.ok(closed.time >= lastMerge.time && closed.id > lastMerge.id, "главная закрыта после последнего слияния");

  // метрики в карточке главной задачи
  const card = TaskDetailSchema.parse((await s.api("GET", `tasks/${MAIN}`)).body);
  const m = card.swarm!;
  assert.ok(m, "у главной есть метрики роя");
  assert.equal(m.plan_id, plan.id);
  assert.equal(m.parallel, 5);
  assert.equal(m.subtasks_total, 6);
  assert.equal(m.subtasks_merged, 6);
  assert.equal(m.runs, 6);
  const runSeconds = runs.reduce((sum, r) => sum + Number(r.seconds), 0);
  assert.ok(m.finished !== null && m.finished >= m.started);
  assert.equal(m.agent_seconds, runSeconds, "работы агентов — сумма секунд запусков подзадач");
  assert.ok(m.agent_seconds >= 12, `работы агентов ${m.agent_seconds} с`);
  assert.ok(m.wall_seconds > 0, `по часам ${m.wall_seconds} с`);
  // «по часам» — от утверждения до последнего слияния и покрывает все запуски подзадач (±1 с округления).
  // Сравнивать wall_seconds с agent_seconds нельзя: под нагрузкой накладные расходы вне запусков
  // (worktree, слияния, опрос роя) съедают выигрыш параллельности, и проверка зависит от машины.
  assert.equal(m.wall_seconds, secondsBetween(m.started, m.finished!), "по часам — от утверждения до последнего слияния");
  const runsSpan = secondsBetween(runs.map((r) => r.started).sort()[0]!, runs.map((r) => r.finished).sort().at(-1)!);
  assert.ok(m.wall_seconds + 1 >= runsSpan, `по часам ${m.wall_seconds} с покрывают запуски подзадач ${runsSpan} с`);
  // выигрыш параллельности — на самих частях: их общий отрезок короче суммы их запусков
  const partsSpan = secondsBetween(parts.map((r) => r.started).sort()[0]!,parts.map((r) => r.finished).sort().at(-1)!);
  const partsSeconds = parts.reduce((sum, r) => sum + Number(r.seconds), 0);
  assert.ok(partsSpan < partsSeconds, `части за ${partsSpan} с по часам при ${partsSeconds} с работы`);

  // у подзадачи метрик нет; исполнители роя завершились
  assert.equal((await s.task(PARTS[0]!)).swarm, undefined);
  assert.ok((await s.runners()).every((r) => !r.alive && r.name.startsWith("swarm-")));
  assert.ok((await s.runners()).length >= 4, "поднято не меньше четырёх исполнителей роя");
});

test("рой: план с пересекающимся scope частей отклоняется с указанием файлов и не публикуется", async () => {
  const s = await swarmScenario([]);
  const plan = await readyPlan(s, "Сделать страницу X SWARM_OVERLAP");
  assert.equal(plan.status, "ready", plan.error);
  const err = plan.issues.find((i) => i.kind === "scope_overlap" && i.level === "error");
  assert.ok(err, JSON.stringify(plan.issues));
  assert.deepEqual(err.task_ids, [PARTS[0], PARTS[1]]);
  assert.match(err.text, /web\/pages\/page\/a\/\*\* ↔ web\/pages\/page\/a\/x\.tsx/);
  assert.doesNotMatch(err.text, /b\.tsx/, "в тексте только пересекающиеся пути");

  const res = await s.api("POST", `plans/${plan.id}/approve`);
  assert.equal(res.status, 409);
  assert.match(res.body.message, /не утверждён/);
  assert.match(res.body.message, /web\/pages\/page\/a\/\*\*/);
  for (const id of [MAIN, CONTRACT, ...PARTS]) assert.equal((await s.task(id)).status, "draft", `${id} остался черновиком`);
  assert.equal((await s.runners()).length, 0, "исполнители не запускались");
});
