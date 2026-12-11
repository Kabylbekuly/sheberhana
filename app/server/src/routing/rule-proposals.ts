import type { ByArea, ModelAreaReport, ModelAreaReportRow, RoutingRule, RuleProposal } from "@sheberhana/shared";

export const MIN_EXAMS = 3;
export const MIN_PASS_SHARE = 0.7;
export const MAX_RETURNS = 1;

type Exam = NonNullable<ModelAreaReportRow["exam"]>;

function describeRule(rule: RoutingRule | null): string {
  return rule ? `${rule.engine} / ${rule.model}` : "правила нет";
}

function reasonOf(exam: Exam, real: ModelAreaReportRow["real"], current: RoutingRule | null): string {
  const returns = real ? `возвратов ${real.avg_returns}` : "возвратов нет данных";
  return `прошла ${exam.passed} из ${exam.total}, $${exam.avg_cost_usd.toFixed(2)} за задачу, ${returns}; сейчас: ${describeRule(current)}`;
}

/**
 * Предложения правил by_area по отчёту. Кандидат области: экзаменов не меньше 3, доля passed ≥ 0.7,
 * фактических возвратов на задачу не больше 1; из кандидатов — самая дешёвая по avg_cost_usd.
 * Совпадает с текущим правилом области — предложения нет.
 */
export function proposeRules(report: ModelAreaReport, currentRules: ByArea | undefined): RuleProposal[] {
  const best = new Map<string, ModelAreaReportRow & { exam: Exam }>();
  for (const row of report) {
    const exam = row.exam;
    if (!exam || exam.total < MIN_EXAMS || exam.passed / exam.total < MIN_PASS_SHARE) continue;
    if (row.real && row.real.avg_returns > MAX_RETURNS) continue;
    const prev = best.get(row.area);
    if (!prev || exam.avg_cost_usd < prev.exam.avg_cost_usd) best.set(row.area, { ...row, exam });
  }
  const out: RuleProposal[] = [];
  for (const [area, row] of [...best].sort((a, b) => a[0].localeCompare(b[0]))) {
    const current = currentRules?.[area.toUpperCase()] ?? null;
    if (current && current.engine === row.engine && current.model === row.model) continue;
    out.push({ area, engine: row.engine, model: row.model, current, reason: reasonOf(row.exam, row.real, current) });
  }
  return out;
}
