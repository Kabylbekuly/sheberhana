import type { ReactNode } from "react";
import { Link } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { qk, retryOrchestraResult } from "../../../../api.ts";
import { LinkedMarkdown } from "../../../../markdown/LinkedMarkdown.tsx";
import { planUrl } from "../../../plans/labels.tsx";
import { orchestraSummaryUrl } from "../../labels.tsx";
import { COLUMN_TITLE, type ColumnProps } from "../columns.ts";
import { putOrchestra } from "../use-orchestra.ts";
import { LiveLists } from "./LiveLists.tsx";
import { ResultTasks } from "./ResultTasks.tsx";
import { SopDraftPanel } from "./SopDraftPanel.tsx";

function Doc({ pid, text, empty }: { pid: number; text: string; empty: string }) {
  return text.trim() ? (
    <LinkedMarkdown pid={pid} text={text} />
  ) : (
    <p className="m-0 text-sm text-muted-foreground">{empty}</p>
  );
}

/** «Отчёт» роя: при статусе `done` — первым разделом колонки. */
function Report({ pid, text }: { pid: number; text: string }) {
  return (
    <section data-part="report" aria-labelledby="orchestra-report-title" className="flex flex-col gap-1">
      <h3 id="orchestra-report-title" className="m-0 text-xs font-semibold">
        {t("Отчёт")}
      </h3>
      <Doc pid={pid} text={text} empty={t("Отчёт ещё пишется.")} />
    </section>
  );
}

/** Собранный итог: вкладки ТЗ · Контракт · Задачи, ссылки на план и экран итога. */
function Ready({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const planId = detail.result.plan_id;
  return (
    <div data-part="ready" className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
        <Link to={orchestraSummaryUrl(pid, detail.orchestra.id)} className="underline underline-offset-4">
          {t("Экран итога")}
        </Link>
        {planId !== null ? (
          <Link to={planUrl(pid, planId)} className="underline underline-offset-4">
            {t("План задач")}
          </Link>
        ) : null}
      </div>
      <Tabs defaultValue="spec">
        <TabsList>
          <TabsTrigger value="spec">{t("ТЗ")}</TabsTrigger>
          <TabsTrigger value="contract">{t("Контракт")}</TabsTrigger>
          <TabsTrigger value="tasks">{t("Задачи")}</TabsTrigger>
        </TabsList>
        <TabsContent value="spec">
          <Doc pid={pid} text={detail.build.spec} empty={t("ТЗ пустое.")} />
        </TabsContent>
        <TabsContent value="contract">
          <Doc pid={pid} text={detail.build.contract} empty={t("Контракт пустой.")} />
        </TabsContent>
        <TabsContent value="tasks">
          {planId !== null ? (
            <ResultTasks pid={pid} planId={planId} mainId={detail.orchestra.main_task_id} />
          ) : (
            <p className="m-0 text-sm text-muted-foreground">{t("План задач не найден.")}</p>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** Сбой сборки итога: причина и «Повторить» (кроме старой сборки). */
function Failed({ detail, readOnly }: { detail: OrchestraDetail; readOnly: boolean }) {
  const qc = useQueryClient();
  const id = detail.orchestra.id;
  const retry = useMutation({
    mutationFn: () => retryOrchestraResult(id),
    onSuccess: (d) => {
      qc.setQueryData(qk.orchestra(id), d);
      putOrchestra(qc, d.orchestra);
      void qc.invalidateQueries({ queryKey: ["orchestra", id] });
      notifyOk(t("Итог собирается заново"));
    },
    onError: (e) => notifyError(e, t("Итог не перезапущен")),
  });
  return (
    <Alert variant="destructive" data-part="result-failed">
      <AlertTitle>{t("Итог не собрался")}</AlertTitle>
      <AlertDescription>
        <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{detail.result.error || t("Причина не указана.")}</p>
        {readOnly ? null : (
          <Button size="sm" variant="outline" className="mt-2" disabled={retry.isPending} onClick={() => retry.mutate()}>
            {retry.isPending ? t("Повторяю…") : t("Повторить")}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Колонка «Итог»: пока идёт чат — статус кворума ролей, живой SOP-черновик (ТЗ, контракт, задачи)
 * и растущие решения, поручения и открытые вопросы; итог собирается — «собираю итог…»;
 * сбой — причина и «Повторить»; готов — ТЗ, контракт, задачи.
 * После роя (`done`) первым разделом — отчёт.
 */
export function ResultColumn({ pid, detail, readOnly }: ColumnProps) {
  const { state } = detail.result;
  let body: ReactNode;
  if (state === "ready") {
    body = <Ready pid={pid} detail={detail} />;
  } else {
    body = (
      <>
        {state === "running" ? (
          <p data-part="result-running" aria-live="polite" className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> {t("собираю итог…")}
          </p>
        ) : null}
        {state === "failed" ? <Failed detail={detail} readOnly={readOnly} /> : null}
        {detail.orchestra.kind !== "idea" ? <SopDraftPanel detail={detail} /> : null}
        <LiveLists detail={detail} />
      </>
    );
  }
  return (
    <section data-part="result-column" aria-labelledby="orchestra-result-title" className="flex min-w-0 flex-col gap-3">
      <h2 id="orchestra-result-title" className="m-0 text-sm font-semibold">
        {COLUMN_TITLE.result}
      </h2>
      {detail.orchestra.status === "done" ? <Report pid={pid} text={detail.orchestra.report} /> : null}
      {body}
    </section>
  );
}
