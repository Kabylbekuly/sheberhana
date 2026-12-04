import type { PlanStatus } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { t } from "@/i18n";
import { PLAN_STATUS_HINT, PlanStatusBadge } from "../labels.tsx";

/** Состояние плана с концом пути: `done` — утверждён и все задачи влиты. */
type PlanEnd = { status: PlanStatus; done?: boolean };

export const PLAN_DONE_HINT = t("Все задачи плана влиты. От вас ничего не нужно.");

/** Фраза «Что сейчас» с учётом конца пути: всё влито — «готово», а не «задачи на доске». */
export function planHint(plan: PlanEnd): string {
  return plan.done ? PLAN_DONE_HINT : PLAN_STATUS_HINT[plan.status];
}

/** Значок плана: всё влито — «готово», а не «утверждён»; иначе обычное состояние. */
export function PlanDoneBadge({ plan }: { plan: PlanEnd }) {
  if (plan.done) {
    return (
      <Badge variant="secondary" data-status="done" className="text-muted-foreground">
        {t("готово")}
      </Badge>
    );
  }
  return <PlanStatusBadge status={plan.status} />;
}
