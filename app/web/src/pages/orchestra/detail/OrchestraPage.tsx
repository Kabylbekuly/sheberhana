import { useId } from "react";
import { Link, Navigate, useParams } from "react-router";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { t } from "@/i18n";
import { ApiError } from "../../../api.ts";
import { chatUrl } from "../../chats/labels.ts";
import { money } from "../../../format.ts";
import { OrchestraStatusBadge, orchestraUrl, orchestrasUrl } from "../labels.tsx";
import { ChatColumn } from "./chat/ChatColumn.tsx";
import type { ColumnProps } from "./columns.ts";
import { OrchestraToolbar } from "./OrchestraToolbar.tsx";
import { ResultColumn } from "./result/ResultColumn.tsx";
import { StageBar } from "./StageBar.tsx";
import { TeamColumn } from "./team/TeamColumn.tsx";
import { lastBuild, useOrchestra } from "./use-orchestra.ts";

/** Переключатель «Сборка N»: последняя открывается без `?build`. */
function BuildSwitch({
  detail,
  onChange,
}: {
  detail: OrchestraDetail;
  onChange: (n: number | undefined) => void;
}) {
  const selectId = useId();
  const last = lastBuild(detail);
  const builds = [...detail.builds].sort((a, b) => b.number - a.number);
  return (
    <div className="flex items-center gap-2 text-xs">
      <label htmlFor={selectId} className="sr-only">
        {t("Сборка", "build")}
      </label>
      <Select
        id={selectId}
        size="sm"
        value={String(detail.build.number)}
        disabled={builds.length < 2}
        onValueChange={(v) => {
          const n = Number(v);
          onChange(n === last ? undefined : n);
        }}
        options={builds.map((b) => ({
          value: String(b.number),
          label: b.number === last ? t("Сборка {n} (последняя)", { n: b.number }) : t("Сборка {n}", { n: b.number }),
        }))}
      />
    </div>
  );
}

function OrchestraBody({
  pid,
  detail,
  setBuild,
}: {
  pid: number;
  detail: OrchestraDetail;
  setBuild: (n: number | undefined) => void;
}) {
  const { orchestra } = detail;
  const readOnly = detail.build.number !== lastBuild(detail);
  const column: ColumnProps = { pid, detail, readOnly };
  return (
    <Page
      header={
        <PageHeader
          meta={
            <>
              <OrchestraStatusBadge status={orchestra.status} />
              <span className="tabular-nums" data-part="spent" title={t("Расход всего оркестра")}>
                {money(detail.spent_total)}
              </span>
              <BuildSwitch detail={detail} onChange={setBuild} />
            </>
          }
        />
      }
    >
      <p data-part="goal" className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <span className="text-muted-foreground">{t("Цель: ")}</span>
        {orchestra.goal}
      </p>
      <StageBar stage={detail.stage} />
      {readOnly ? (
        <Alert data-part="read-only">
          <AlertTitle>{t("Старая сборка {n} — только просмотр", { n: detail.build.number })}</AlertTitle>
          <AlertDescription>
            <Link to={orchestraUrl(pid, orchestra.id)} className="underline">
              {t("Открыть последнюю сборку")}
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}
      <OrchestraToolbar pid={pid} detail={detail} readOnly={readOnly} />
      <div data-part="columns" className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <TeamColumn {...column} />
        <ChatColumn {...column} />
        <ResultColumn {...column} />
      </div>
    </Page>
  );
}

/** Страница оркестра (`/p/:pid/orchestras/:id`, `?build=N` — старая сборка): этапы, панель точек, три колонки. */
export function OrchestraPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = Number(params.id);
  const { query: q, setBuild } = useOrchestra(id);

  const back = (
    <Button asChild variant="outline">
      <Link to={orchestrasUrl(pid)}>{t("К списку оркестров")}</Link>
    </Button>
  );
  if (!(pid > 0 && id > 0) || (q.isError && q.error instanceof ApiError && q.error.status === 404)) {
    return (
      <Page header={<PageHeader title={t("Оркестр не найден")} />}>
        <EmptyState title={t("Оркестр не найден")} action={back} />
      </Page>
    );
  }
  if (q.isPending) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState />
      </Page>
    );
  }
  if (q.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={q.error} title={t("Оркестр не загрузился")} onRetry={() => void q.refetch()} />
      </Page>
    );
  }
  // чат идеи живёт в разделе «Чаты»: ссылка на него по адресу оркестра ведёт туда
  if (q.data.orchestra.kind === "idea") return <Navigate to={chatUrl(pid, id)} replace />;
  return <OrchestraBody pid={pid} detail={q.data} setBuild={setBuild} />;
}
