import { Link } from "react-router";
import { DECISION_STATUS_LABEL, decisionLabel } from "@sheberhana/shared";
import type { Decision, DecisionStatus } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { t, tNodes } from "@/i18n";
import { enc } from "../../api/client.ts";
import { planUrl } from "../plans/labels.tsx";

/** Адрес журнала решений проекта. */
export function decisionsUrl(pid: number): string {
  return `/p/${pid}/kb/decisions`;
}
export function decisionUrl(pid: number, num: number): string {
  return `/p/${pid}/kb/decisions/${num}`;
}
export function decisionNewUrl(pid: number): string {
  return `/p/${pid}/kb/decisions/new`;
}

export const STATUS_VARIANT: Record<DecisionStatus, "default" | "secondary" | "outline" | "destructive"> = {
  proposed: "default",
  accepted: "secondary",
  rejected: "destructive",
  superseded: "outline",
};

export function DecisionStatusBadge({ status }: { status: DecisionStatus }) {
  return <Badge variant={STATUS_VARIANT[status]}>{t(DECISION_STATUS_LABEL[status])}</Badge>;
}

/** Откуда решение: ссылка на задачу, план или идею; вручную — просто слово. */
export function DecisionSource({ pid, d }: { pid: number; d: Pick<Decision, "source_kind" | "source_ref"> }) {
  if (d.source_kind === "manual") return <span>{t("вручную")}</span>;
  if (d.source_kind === "question") {
    const task = d.source_ref.split("#")[0] ?? "";
    return (
      <span>
        {task
          ? tNodes("ответ на вопрос агента · задача {link}", {
              link: (
                <Link key="link" to={`/p/${pid}/tasks/${enc(task)}`} className="underline">
                  {task}
                </Link>
              ),
            })
          : t("ответ на вопрос агента")}
      </span>
    );
  }
  if (d.source_kind === "plan") {
    const m = /^plan:(\d+)/.exec(d.source_ref);
    return (
      <span>
        {m
          ? tNodes("утверждённый план {link}", {
              link: (
                <Link key="link" to={planUrl(pid, Number(m[1]))} className="underline">
                  {t("№{num}", { num: m[1]! })}
                </Link>
              ),
            })
          : t("утверждённый план")}
      </span>
    );
  }
  return <span>{d.source_ref ? t("идея · {ref}", { ref: d.source_ref }) : t("идея")}</span>;
}

/** Ссылка «ADR-N» на страницу решения. */
export function DecisionLink({ pid, num }: { pid: number; num: number }) {
  return (
    <Link to={decisionUrl(pid, num)} className="underline">
      {decisionLabel({ num })}
    </Link>
  );
}

/** Область решения одной строкой; пусто — весь проект. */
export function ScopeText({ scope }: { scope: string[] }) {
  if (scope.length === 0) return <span>{t("весь проект")}</span>;
  return <span className="font-mono [overflow-wrap:anywhere]">{scope.join(", ")}</span>;
}
