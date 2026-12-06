import { useState } from "react";
import { useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ORCHESTRA_SWARM_PARALLEL, type OrchestraDetail } from "@sheberhana/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, notifyOk } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { ApiError, getPlan, launchOrchestraSwarm, qk } from "../../../api.ts";
import { orchestraUrl } from "../labels.tsx";
import { putOrchestra } from "../detail/use-orchestra.ts";
import { planErrors, swarmTaskCount } from "./summary-rules.ts";

/** «Запустить рой» с подтверждением (сколько задач, сколько исполнителей); 409 — списком ошибок плана. */
export function SwarmLaunch({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const id = detail.orchestra.id;
  const planId = detail.result.plan_id;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const plan = useQuery({
    queryKey: qk.plan(pid, planId ?? 0),
    queryFn: () => getPlan(pid, planId!),
    enabled: planId !== null,
  });

  const launch = useMutation({
    mutationFn: () => launchOrchestraSwarm(id),
    onSuccess: (d) => {
      qc.setQueryData(qk.orchestra(id), d);
      putOrchestra(qc, d.orchestra);
      void qc.invalidateQueries({ queryKey: ["orchestra", id] });
      void qc.invalidateQueries({ queryKey: ["orchestras"] });
      void qc.invalidateQueries({ queryKey: ["tasks", pid] });
      setConfirm(false);
      notifyOk(t("Рой запущен"));
      void navigate(orchestraUrl(pid, id));
    },
  });

  const conflict = launch.error instanceof ApiError && launch.error.status === 409 ? planErrors(launch.error.message) : null;
  const count = plan.data ? String(swarmTaskCount(plan.data.tasks)) : plan.isError ? "?" : "…";

  return (
    <section data-part="swarm-launch" aria-labelledby="summary-swarm-title" className="flex flex-col gap-2">
      <h2 id="summary-swarm-title" className="m-0 text-sm font-semibold">
        {t("Рой")}
      </h2>
      <p className="m-0 text-sm text-muted-foreground">
        {t("Задачи итога уйдут на доску, ТЗ и контракт — страницами базы знаний.")}
      </p>
      <div>
        <Button type="button" onClick={() => setConfirm(true)}>
          {t("Запустить рой")}
        </Button>
      </div>
      <ConfirmDialog
        open={confirm}
        title={t("Запустить рой?")}
        text={
          <span data-part="swarm-confirm-text">
            {tNodes("Задач: {count}, одновременно — до {parallel} исполнителей. После запуска итог не пересобрать.", {
              count: (
                <span key="count" className="tabular-nums">
                  {count}
                </span>
              ),
              parallel: ORCHESTRA_SWARM_PARALLEL,
            })}
          </span>
        }
        confirmLabel={t("Запустить")}
        busy={launch.isPending}
        error={conflict ? undefined : launch.error}
        onConfirm={() => launch.mutate()}
        onClose={() => {
          setConfirm(false);
          launch.reset();
        }}
      >
        {conflict ? (
          <Alert variant="destructive" data-part="plan-errors">
            <AlertTitle>{t("Рой не запущен")}</AlertTitle>
            <AlertDescription>
              <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                {conflict.map((e) => (
                  <li key={e} className="[overflow-wrap:anywhere]">
                    {e}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}
      </ConfirmDialog>
    </section>
  );
}
