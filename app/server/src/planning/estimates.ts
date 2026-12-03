import type { DatabaseSync } from "node:sqlite";
import { COMPLEXITY_ORDER } from "@sheberhana/shared";
import type { Complexity, EstimateGroup, EstimateMiss, EstimatesReport } from "@sheberhana/shared";

// Точность оценок lead: оценка задачи (tasks.estimate_min) против факта (сумма runs.seconds исполнителя).

/** Сколько последних закрытых задач с оценкой учитывается. */
export const ESTIMATE_WINDOW = 50;
/** Блок точности попадает в задание lead, только если задач с оценкой не меньше. */
export const MIN_FOR_PROMPT = 5;
/** Допуск «попал»: факт в пределах ±30% оценки. */
const TOLERANCE = 0.3;
const WORST = 5;

interface Item {
  task_id: string;
  area: string;
  complexity: Complexity;
  estimate_min: number;
  actual_min: number;
  ratio: number;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

function group(items: Item[]): EstimateGroup {
  const within = items.filter((i) => Math.abs(i.ratio - 1) <= TOLERANCE + 1e-9).length;
  return {
    count: items.length,
    median_ratio: round2(median(items.map((i) => i.ratio))),
    within_30: round2(within / items.length),
    median_estimate_min: median(items.map((i) => i.estimate_min)),
    median_actual_min: median(items.map((i) => i.actual_min)),
  };
}

function by<K>(items: Item[], keyOf: (i: Item) => K): Map<K, Item[]> {
  const m = new Map<K, Item[]>();
  for (const i of items) {
    const k = keyOf(i);
    const list = m.get(k);
    if (list) list.push(i);
    else m.set(k, [i]);
  }
  return m;
}

/** Закрытые задачи проекта с оценкой, новые первыми. Задачи без оценки не участвуют. */
function loadItems(db: DatabaseSync, projectId: number): Item[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.area, t.complexity, t.estimate_min,
         COALESCE((SELECT SUM(r.seconds) FROM runs r
                   WHERE r.project_id = t.project_id AND r.task_id = t.id AND r.role = 'worker'), 0) AS secs
       FROM tasks t
       WHERE t.project_id = ? AND t.status = 'done' AND t.estimate_min IS NOT NULL AND t.estimate_min > 0
       ORDER BY t.updated DESC, t.id DESC LIMIT ?`,
    )
    .all(projectId, ESTIMATE_WINDOW);
  return rows.map((r) => {
    const estimate = Number(r.estimate_min);
    const secs = Number(r.secs);
    return {
      task_id: String(r.id),
      area: String(r.area),
      complexity: (r.complexity ?? "normal") as Complexity,
      estimate_min: estimate,
      actual_min: Math.round(secs / 60),
      // отношение считается по точным секундам, а не по округлённой минуте
      ratio: secs / 60 / estimate,
    };
  });
}

export function estimatesReport(db: DatabaseSync, projectId: number): EstimatesReport {
  const items = loadItems(db, projectId);
  if (items.length === 0) {
    return { count: 0, overall: null, by_area: [], by_complexity: [], by_area_complexity: [], worst: [] };
  }
  const areas = [...by(items, (i) => i.area)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const levels = [...by(items, (i) => i.complexity)].sort(
    ([a], [b]) => COMPLEXITY_ORDER.indexOf(a) - COMPLEXITY_ORDER.indexOf(b),
  );
  const cells = [...by(items, (i) => `${i.area}\u0000${i.complexity}`)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const miss = (i: Item): number => Math.abs(Math.log(Math.max(i.ratio, 0.01)));
  const worst: EstimateMiss[] = [...items]
    .sort((a, b) => miss(b) - miss(a) || (a.task_id < b.task_id ? -1 : 1))
    .slice(0, WORST)
    .map((i) => ({ ...i, ratio: round2(i.ratio) }));
  return {
    count: items.length,
    overall: group(items),
    by_area: areas.map(([area, list]) => ({ area, ...group(list) })),
    by_complexity: levels.map(([complexity, list]) => ({ complexity, ...group(list) })),
    by_area_complexity: cells.map(([, list]) => ({ area: list[0]!.area, complexity: list[0]!.complexity, ...group(list) })),
    worst,
  };
}

const num = (x: number) => String(Math.round(x * 10) / 10).replace(".", ",");

/**
 * Блок «Твоя точность оценок» для задания lead. Пусто, если задач с оценкой меньше MIN_FOR_PROMPT.
 */
export function accuracyBlock(report: EstimatesReport): string {
  const all = report.overall;
  if (!all || report.count < MIN_FOR_PROMPT) return "";
  const r = all.median_ratio;
  const verdict =
    r > 1 + TOLERANCE
      ? `в среднем занижаешь в ${num(r)} раза`
      : r < 1 - TOLERANCE
        ? `в среднем завышаешь в ${num(1 / r)} раза`
        : "в среднем оцениваешь близко к факту";
  const lines = [
    `ТВОЯ ТОЧНОСТЬ ОЦЕНОК (по ${report.count} последним закрытым задачам с оценкой):`,
    `${verdict[0]!.toUpperCase()}${verdict.slice(1)}; в пределах ±30% — ${Math.round(all.within_30 * 100)}% задач.`,
  ];
  const cells = report.by_area_complexity.filter((c) => c.count >= 2).slice(0, 6);
  if (cells.length > 0) {
    lines.push(
      ...cells.map(
        (c) => `- ${c.area} ${c.complexity}: оценка ${num(c.median_estimate_min)} мин → факт ${num(c.median_actual_min)} (задач: ${c.count})`,
      ),
    );
  }
  lines.push("Поправь оценки на эту ошибку.");
  return lines.join("\n");
}

/** Суммы оценок и фактов закрытых задач плана; нет оценок/закрытых — поля нет. */
export function planEstimateSums(
  db: DatabaseSync,
  projectId: number,
  planId: number,
): { estimate_sum_min?: number; actual_sum_min?: number } {
  const e = db
    .prepare("SELECT SUM(estimate_min) AS s, COUNT(estimate_min) AS n FROM tasks WHERE project_id = ? AND plan_id = ? AND status != 'old'")
    .get(projectId, planId);
  const a = db
    .prepare(
      `SELECT SUM(r.seconds) AS s, COUNT(DISTINCT t.id) AS n FROM tasks t
       JOIN runs r ON r.project_id = t.project_id AND r.task_id = t.id AND r.role = 'worker'
       WHERE t.project_id = ? AND t.plan_id = ? AND t.status = 'done'`,
    )
    .get(projectId, planId);
  const out: { estimate_sum_min?: number; actual_sum_min?: number } = {};
  if (Number(e?.n ?? 0) > 0) out.estimate_sum_min = Number(e?.s ?? 0);
  if (Number(a?.n ?? 0) > 0) out.actual_sum_min = Math.round(Number(a?.s ?? 0) / 60);
  return out;
}
