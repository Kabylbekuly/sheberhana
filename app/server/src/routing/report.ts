import type { DatabaseSync } from "node:sqlite";
import { COMPLEXITY_ORDER, ComplexityUsageSchema, engineProvider } from "@sheberhana/shared";
import type { Complexity, ComplexityUsage, ComplexityUsageRow } from "@sheberhana/shared";
import { catalogCost, hasPrices } from "../core/budget.ts";
import { getModelByKey } from "../db/agents.ts";
import { examSummary } from "../db/exams.ts";
import { effectiveRouting, getProjectRouting, getRouting } from "../db/routing.ts";

// Отчёт «окупается ли выбор модели по сложности»: срез по трём уровням и оценка «всё на сильной модели».

const NOT_CLOSED = "завершился, не закрыв задачу";
const TOKENS = "(u.input + u.output + u.cache_read + u.cache_write)";
const LEVEL = "COALESCE(t.complexity, 'normal')";

function num(v: unknown): number {
  return v === null || v === undefined ? 0 : Number(v);
}

/** Разрез расхода по уровням сложности и оценка стоимости, если бы всё шло на сильной модели. */
export function complexityUsage(db: DatabaseSync, projectId?: number): ComplexityUsage {
  const pf = projectId === undefined ? "" : "AND t.project_id = ?";
  const pp = projectId === undefined ? [] : [projectId];

  const byLevel = new Map<Complexity, ComplexityUsageRow>();
  for (const level of COMPLEXITY_ORDER) {
    byLevel.set(level, { level, tasks: 0, closed_tasks: 0, first_try_tasks: 0, first_try_share: null, escalated_tasks: 0, runs: 0, tokens: 0, cost_usd: 0 });
  }

  const taskRows = db
    .prepare(
      `SELECT ${LEVEL} AS level, t.status AS status,
         (SELECT COUNT(*) FROM runs r WHERE r.project_id = t.project_id AND r.task_id = t.id AND r.role = 'worker') AS workers,
         (SELECT COUNT(*) FROM task_events e WHERE e.project_id = t.project_id AND e.task_id = t.id
            AND (e.kind IN ('reject', 'bounced', 'owner_return') OR (e.kind = 'hold_auto' AND instr(e.text, ?) > 0))) AS failures,
         (SELECT COUNT(*) FROM runs r WHERE r.project_id = t.project_id AND r.task_id = t.id AND r.role = 'worker'
            AND r.model_source IN ('project_rule', 'global_rule') AND r.complexity IS NOT NULL
            AND r.complexity != ${LEVEL}) AS escalated
       FROM tasks t WHERE t.status != 'old' ${pf}`,
    )
    .all(NOT_CLOSED, ...pp);
  for (const t of taskRows) {
    const row = byLevel.get(String(t.level) as Complexity)!;
    row.tasks += 1;
    if (t.status === "done") {
      row.closed_tasks += 1;
      if (num(t.workers) === 1 && num(t.failures) === 0) row.first_try_tasks += 1;
    }
    if (num(t.escalated) > 0) row.escalated_tasks += 1;
  }

  const runRows = db
    .prepare(
      `SELECT ${LEVEL} AS level, COUNT(DISTINCT r.id) AS runs, SUM(${TOKENS}) AS tokens, SUM(u.cost_usd) AS cost
       FROM runs r JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
       LEFT JOIN usage u ON u.run_id = r.id
       WHERE t.status != 'old' ${pf} GROUP BY level`,
    )
    .all(...pp);
  for (const r of runRows) {
    const row = byLevel.get(String(r.level) as Complexity)!;
    row.runs = num(r.runs);
    row.tokens = num(r.tokens);
    row.cost_usd = num(r.cost);
  }

  const rows = COMPLEXITY_ORDER.map((l) => {
    const row = byLevel.get(l)!;
    row.first_try_share = row.closed_tasks === 0 ? null : row.first_try_tasks / row.closed_tasks;
    return row;
  });

  const rule =
    projectId === undefined
      ? getRouting(db).rules.hard
      : effectiveRouting(getRouting(db), getProjectRouting(db, projectId)).rules.hard.rule;

  const actual = num(
    (
      db
        .prepare(
          `SELECT SUM(u.cost_usd) AS c FROM runs r JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
           JOIN usage u ON u.run_id = r.id WHERE t.status != 'old' ${pf}`,
        )
        .get(...pp) as { c: unknown }
    ).c,
  );

  let strong: ComplexityUsage["strong"];
  if (!rule) {
    strong = { engine: null, model: null, actual_cost_usd: actual, cost_usd: null, note: "для сложных задач правила нет — сравнивать не с чем" };
  } else {
    const m = getModelByKey(db, engineProvider(rule.engine), rule.model);
    if (!hasPrices(m)) {
      strong = { engine: rule.engine, model: rule.model, actual_cost_usd: actual, cost_usd: null, note: `нет цен в каталоге для ${rule.model}` };
    } else {
      const s = db
        .prepare(
          `SELECT SUM(u.input) AS i, SUM(u.output) AS o, SUM(u.cache_read) AS cr, SUM(u.cache_write) AS cw
           FROM runs r JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
           JOIN usage u ON u.run_id = r.id WHERE t.status != 'old' ${pf}`,
        )
        .get(...pp) as Record<string, unknown>;
      const cost = catalogCost({ input: num(s.i), output: num(s.o), cache_read: num(s.cr), cache_write: num(s.cw) }, m);
      strong = {
        engine: rule.engine,
        model: rule.model,
        actual_cost_usd: actual,
        cost_usd: cost,
        note: `оценка: те же токены по ценам ${rule.model}; другая модель потратила бы иначе`,
      };
    }
  }
  // экзамены моделей — рядом с реальными запусками; не было экзаменов — поля нет (как раньше)
  const exams = examSummary(db, projectId === undefined ? {} : { projectId });
  return ComplexityUsageSchema.parse({ rows, strong, ...(exams.length > 0 ? { exams } : {}) });
}
