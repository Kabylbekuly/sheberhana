import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ListTreeIcon } from "lucide-react";
import { PLAN_STATUS_LABEL, type ChatLinkView } from "@sheberhana/shared";

import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InlineError } from "@/components/app";
import { approvePlan } from "../../../api/plans.ts";
import { CardFrame, patchLinks, useRefreshLinks, type CardScope } from "./shared.tsx";
import { LinkPending, TaskLine } from "./TaskCard.tsx";

/** Карточка плана из чата: статус плана, задачи плана ссылками; готовый план утверждается одной кнопкой. */
export function PlanCard({ scope, link }: { scope: CardScope; link: ChatLinkView }) {
  const client = useQueryClient();
  const refresh = useRefreshLinks(scope);
  const plan = link.plan;
  const approve = useMutation({
    mutationFn: (id: number) => approvePlan(scope.pid, id),
    onSuccess: () => {
      patchLinks(client, scope, (v) => ({
        ...v,
        links: v.links.map((l) => (l.id === link.id && l.plan ? { ...l, plan: { ...l.plan, status: "approved" } } : l)),
      }));
      refresh();
    },
  });

  return (
    <CardFrame kind="plan" label={t("План из чата")} icon={<ListTreeIcon aria-hidden="true" className="size-3.5" />}>
      {plan ? (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span data-part="card-plan-title" className="min-w-0 truncate font-medium" title={plan.title}>
              {plan.title || t("План {id}", { id: plan.id })}
            </span>
            <span data-part="card-plan-status" data-status={plan.status} className="ml-auto text-xs text-muted-foreground">
              {t(PLAN_STATUS_LABEL[plan.status] ?? plan.status)}
            </span>
          </div>
          {plan.tasks.length > 0 ? (
            <ul data-part="card-plan-tasks" className="m-0 flex list-none flex-col gap-1 border-l border-border pl-2.5">
              {plan.tasks.map((task) => (
                <li key={task.id}>
                  <TaskLine pid={scope.pid} task={task} />
                </li>
              ))}
            </ul>
          ) : null}
          {plan.status === "ready" ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={approve.isPending}
                aria-busy={approve.isPending || undefined}
                onClick={() => approve.mutate(plan.id)}
              >
                {approve.isPending ? <Spinner aria-hidden="true" role="presentation" className="size-3.5" /> : null}
                {t("Утвердить")}
              </Button>
              <span className="text-xs text-muted-foreground">{t("Задачи плана уйдут в очередь исполнителей.")}</span>
            </div>
          ) : null}
        </>
      ) : (
        <LinkPending link={link} />
      )}
      {approve.error ? <InlineError error={approve.error} title={t("Не удалось утвердить план")} /> : null}
    </CardFrame>
  );
}
