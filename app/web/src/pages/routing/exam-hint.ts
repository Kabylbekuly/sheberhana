import type { Complexity, ExamSummaryRow, Model, RoutingRules } from "@sheberhana/shared";
import { t } from "@/i18n";
import { money } from "../../format.ts";
import { COMPLEXITY_OF_MANY, modelLabel } from "../ratings/exam-bits.ts";

/** Сколько моделей показывать в подсказке одной строки. */
export const EXAM_HINT_LIMIT = 3;

const share = (r: ExamSummaryRow): number => (r.total > 0 ? r.passed / r.total : 0);

/**
 * Подсказка из экзаменов для строки «сложность → модель»: «экзамен: Sonnet прошёл 9 из 10 обычных за $0.40 в среднем».
 * Первой идёт модель из правила, дальше — кто прошёл больше и дешевле; экзаменов этой сложности нет — `null`.
 */
export function examHint(
  rows: readonly ExamSummaryRow[] | undefined,
  level: Complexity,
  rule: RoutingRules[Complexity],
  models: readonly Model[] | undefined,
): string | null {
  const mine = (rows ?? []).filter((r) => r.complexity === level && r.total > 0);
  if (mine.length === 0) return null;
  const inRule = (r: ExamSummaryRow) => (rule && r.engine === rule.engine && r.model === rule.model ? 1 : 0);
  const sorted = [...mine].sort((a, b) => inRule(b) - inRule(a) || share(b) - share(a) || a.avg_cost_usd - b.avg_cost_usd);
  const parts = sorted
    .slice(0, EXAM_HINT_LIMIT)
    .map((r) =>
      t("{model} прошёл {passed} из {total} {level} за {cost} в среднем", {
        model: modelLabel(models, r.model),
        passed: r.passed,
        total: r.total,
        level: COMPLEXITY_OF_MANY[level],
        cost: money(r.avg_cost_usd),
      }),
    );
  return t("экзамен: {parts}", { parts: parts.join("; ") });
}
