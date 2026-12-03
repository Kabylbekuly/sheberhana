import { Link, Navigate, useParams } from "react-router";
import type { OrchestraDetail } from "@sheberhana/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { useQuery } from "@tanstack/react-query";
import { ApiError, listIdeas, qk } from "../../api.ts";
import { IdeaChain } from "../ideas/detail/IdeaChain.tsx";
import { money } from "../../format.ts";
import { ChatColumn } from "../orchestra/detail/chat/ChatColumn.tsx";
import type { ColumnProps } from "../orchestra/detail/columns.ts";
import { OrchestraToolbar } from "../orchestra/detail/OrchestraToolbar.tsx";
import { StageBar } from "../orchestra/detail/StageBar.tsx";
import { TeamColumn } from "../orchestra/detail/team/TeamColumn.tsx";
import { lastBuild, useOrchestra } from "../orchestra/detail/use-orchestra.ts";
import { OrchestraStatusBadge, orchestraUrl } from "../orchestra/labels.tsx";
import { IdeaSummary } from "./IdeaSummary.tsx";
import { chatUrl, chatsUrl } from "./labels.ts";

function ChatBody({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const { orchestra } = detail;
  // что породил чат — из записи идеи (links), без отдельного поиска оркестров
  const ideas = useQuery({ queryKey: qk.ideas(), queryFn: () => listIdeas(), refetchInterval: 30_000 });
  const idea = ideas.data?.find((i) => i.links.chat === orchestra.id) ?? null;
  // пока список идей грузится — неизвестно, передан ли чат; ошибка — считаем, что нет (сервис сам не даст передать дважды)
  const transferredTo = ideas.isPending ? undefined : (idea?.links.orchestra ?? null);
  const readOnly = detail.build.number !== lastBuild(detail);
  const column: ColumnProps = { pid, detail, readOnly };
  const showSummary = orchestra.status === "summary" || detail.build.summary.trim() !== "";
  return (
    <Page
      header={
        <PageHeader
          meta={
            <>
              <OrchestraStatusBadge status={orchestra.status} />
              <span className="tabular-nums" data-part="spent" title="Расход всего чата">
                {money(detail.spent_total)}
              </span>
            </>
          }
        />
      }
    >
      <p data-part="idea" className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <span className="text-muted-foreground">Идея: </span>
        {orchestra.goal}
      </p>
      <StageBar stage={detail.stage} kind="idea" />
      {idea ? <IdeaChain idea={idea} /> : null}
      {readOnly ? (
        <Alert data-part="read-only">
          <AlertTitle>Старая часть обсуждения {detail.build.number} — только просмотр</AlertTitle>
          <AlertDescription>
            <Link to={chatUrl(pid, orchestra.id)} className="underline">
              Открыть последнюю
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}
      <OrchestraToolbar pid={pid} detail={detail} readOnly={readOnly} />
      <div data-part="columns" className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <TeamColumn {...column} />
        <div className="min-w-0 lg:col-span-2">
          <ChatColumn {...column} />
        </div>
      </div>
      {showSummary ? <IdeaSummary pid={pid} detail={detail} readOnly={readOnly} transferredTo={transferredTo} /> : null}
    </Page>
  );
}

/**
 * Страница чата идеи (`/p/:pid/chats/:id`): идея, полоса «Команда · Обсуждение · Итог», команда и чат
 * (те же колонки, что у оркестра, но без плана, роя и отчёта) и итог идеи с передачей в оркестр.
 */
export function ChatPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = Number(params.id);
  const { query: q } = useOrchestra(id);

  const back = (
    <Button asChild variant="outline">
      <Link to={chatsUrl(pid)}>К списку чатов</Link>
    </Button>
  );
  if (!(pid > 0 && id > 0) || (q.isError && q.error instanceof ApiError && q.error.status === 404)) {
    return (
      <Page header={<PageHeader title="Чат не найден" />}>
        <EmptyState title="Чат не найден" action={back} />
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
        <ErrorState error={q.error} title="Чат не загрузился" onRetry={() => void q.refetch()} />
      </Page>
    );
  }
  // обычный оркестр открывается в своём разделе
  if (q.data.orchestra.kind !== "idea") return <Navigate to={orchestraUrl(pid, id)} replace />;
  return <ChatBody pid={pid} detail={q.data} />;
}
