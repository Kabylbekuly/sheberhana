import type { DatabaseSync } from "node:sqlite";
import { ModelAreaReportSchema } from "@sheberhana/shared";
import type { ModelAreaReport, ModelAreaReportRow } from "@sheberhana/shared";
import { nowSecond } from "../core/time.ts";
import { parseSecond } from "../quota/compute.ts";
import { examAreaSummary } from "../db/exams.ts";

type Real = NonNullable<ModelAreaReportRow["real"]>;
type Acc = { tasks: Set<string>; returns: number; cost: number; seconds: number };

const keyOf = (area: string, engine: string, model: string) => `${area}\u0000${engine}\u0000${model}`;
const round = (n: number, k: number) => Math.round(n * k) / k;

/**
 * Отчёт «вид работы × движок × модель»: экзамены (examAreaSummary) и фактические запуски исполнителей проекта.
 * Модель запуска — usage.model, а если её нет, runs.model; запуски без модели и задачи без области не входят.
 * Задача идёт в строку каждой модели, что на ней запускалась; стоимость и секунды — только запусков этой модели.
 */
export function buildModelAreaReport(db: DatabaseSync, projectId: number, now: Date = new Date()): ModelAreaReport {
  const rows = new Map<string, ModelAreaReportRow>();
  for (const e of examAreaSummary(db, projectId)) {
    rows.set(keyOf(e.area, e.engine, e.model), {
      area: e.area,
      engine: e.engine,
      model: e.model,
      exam: { passed: e.passed, total: e.total, avg_file_match: e.avg_file_match, avg_cost_usd: e.avg_cost_usd, avg_seconds: e.avg_seconds },
      real: null,
    });
  }

  const runs = db
    .prepare(
      `SELECT r.id AS id, r.task_id AS task_id, r.engine AS engine, r.finished AS finished,
         COALESCE(NULLIF(u.model, ''), r.model, '') AS model, COALESCE(u.cost_usd, 0) AS cost,
         t.area AS area, t.returns AS returns
       FROM runs r JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
       LEFT JOIN usage u ON u.run_id = r.id
       WHERE r.project_id = ? AND r.role = 'worker' AND t.area != '' AND t.status != 'old'
       ORDER BY r.id`,
    )
    .all(projectId);
  const trans = db.prepare("SELECT state, at FROM agent_transitions WHERE run_id = ? ORDER BY id");
  const nowStr = nowSecond(now);
  const acc = new Map<string, Acc & { area: string; engine: string; model: string }>();
  for (const r of runs) {
    const model = String(r.model);
    if (model === "") continue;
    const k = keyOf(String(r.area), String(r.engine), model);
    const a = acc.get(k) ?? { area: String(r.area), engine: String(r.engine), model, tasks: new Set<string>(), returns: 0, cost: 0, seconds: 0 };
    const tid = String(r.task_id);
    if (!a.tasks.has(tid)) {
      a.tasks.add(tid);
      a.returns += Number(r.returns);
    }
    a.cost += Number(r.cost);
    const ts = trans.all(Number(r.id)) as { state: string; at: string }[];
    const end = r.finished === null ? nowStr : String(r.finished);
    ts.forEach((t, i) => {
      if (t.state !== "working") return;
      const to = i + 1 < ts.length ? ts[i + 1]!.at : end;
      a.seconds += Math.max(0, Math.round((parseSecond(to).getTime() - parseSecond(t.at).getTime()) / 1000));
    });
    acc.set(k, a);
  }
  for (const [k, a] of acc) {
    const n = a.tasks.size;
    const real: Real = { tasks: n, avg_returns: round(a.returns / n, 100), avg_cost_usd: round(a.cost / n, 10000), avg_seconds: round(a.seconds / n, 10) };
    const row = rows.get(k) ?? { area: a.area, engine: a.engine, model: a.model, exam: null, real: null };
    row.real = real;
    rows.set(k, row);
  }

  return ModelAreaReportSchema.parse(
    [...rows.values()].sort((x, y) => x.area.localeCompare(y.area) || x.engine.localeCompare(y.engine) || x.model.localeCompare(y.model)),
  );
}
