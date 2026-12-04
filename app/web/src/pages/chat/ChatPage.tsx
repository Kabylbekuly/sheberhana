import { useState } from "react";
import { Link, useParams } from "react-router";
import { ChartColumnIcon, UsersIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { t } from "@/i18n";
import { ApiError } from "../../api.ts";
import { canWriteIn, useViewer } from "../../auth/viewer.ts";
import { chatPageUrl } from "./labels.ts";
import { MembersDialog } from "./MembersDialog.tsx";
import { isRoomOwner } from "./permissions.ts";
import { Thread } from "./Thread.tsx";
import { TopicCard } from "./TopicCard.tsx";
import { NewTopicDialog, TopicList, type TopicSeed } from "./TopicList.tsx";
import { useRoom } from "./use-room.ts";
import { TelegramButton } from "./telegram/TelegramDialog.tsx";
import { chatReportUrl } from "./report/labels.ts";

/** Номер темы из адреса; нет или мусор — `null` (общий чат). */
function numParam(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

/**
 * Страница «Чат» проекта (`/p/:pid/chat` — общий чат, `/p/:pid/room/:num` — тема): слева темы, в центре
 * тред, справа карточка темы. На телефоне — одна колонка в том же порядке.
 */
export function ChatPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const num = numParam(params.num);
  const badNum = params.num !== undefined && num === null;
  const [mine, setMine] = useState(false);
  const [newTopic, setNewTopic] = useState<{ seed: TopicSeed | null } | null>(null);
  const [membersOpen, setMembersOpen] = useState(false);
  const room = useRoom(pid, num, mine);
  const { overview, topics, topic, messages } = room;
  const viewer = useViewer();
  const canWrite = canWriteIn(viewer, pid > 0 ? pid : null);
  const owner = isRoomOwner(viewer);

  const members = overview.data?.members ?? [];
  const noAgents = overview.isSuccess && !members.some((m) => m.kind === "agent");
  const missing =
    badNum || (num !== null && ((topic.error instanceof ApiError && topic.error.status === 404) || (messages.error instanceof ApiError && messages.error.status === 404)));
  const code = topic.data?.topic.code;

  const header = (
    <PageHeader
      {...(code ? { object: code } : {})}
      actions={
        <>
          {pid > 0 ? (
            <Button asChild variant="outline" size="sm">
              <Link to={chatReportUrl(pid)}>
                <ChartColumnIcon aria-hidden="true" />
                {t("Отчёт")}
              </Link>
            </Button>
          ) : null}
          {pid > 0 && owner ? <TelegramButton pid={pid} disabled={!overview.isSuccess} /> : null}
          {canWrite ? (
            <Button variant="outline" size="sm" onClick={() => setMembersOpen(true)} disabled={!overview.isSuccess}>
              <UsersIcon aria-hidden="true" />
              {t("Участники")}
            </Button>
          ) : null}
        </>
      }
    />
  );

  if (!(pid > 0)) {
    return (
      <Page header={header}>
        <EmptyState title={t("Проект не найден")} />
      </Page>
    );
  }
  if (overview.isError || topics.isError) {
    return (
      <Page header={header}>
        <ErrorState
          error={overview.error ?? topics.error}
          title={t("Чат не загрузился")}
          onRetry={() => {
            void overview.refetch();
            void topics.refetch();
          }}
        />
      </Page>
    );
  }

  let center;
  if (missing) {
    center = (
      <EmptyState
        title={t("Темы №{num} нет", { num: params.num ?? "" })}
        description={t("Тему могли не создать или она в другом проекте.")}
        action={
          <Button asChild variant="outline">
            <Link to={chatPageUrl(pid)}>{t("В общий чат")}</Link>
          </Button>
        }
      />
    );
  } else if (messages.isError) {
    center = <ErrorState error={messages.error} title={t("Сообщения не загрузились")} onRetry={() => void messages.refetch()} />;
  } else if (messages.isPending || (num !== null && topic.isPending)) {
    center = <LoadingState />;
  } else {
    center = (
      <Thread
        pid={pid}
        num={num}
        topic={topic.data?.topic ?? null}
        page={messages.data}
        members={members}
        agents={room.agents}
        writing={room.writing}
        onMakeTopic={canWrite ? (seed) => setNewTopic({ seed }) : undefined}
      />
    );
  }

  return (
    <Page header={header}>
      {noAgents ? (
        <p data-part="no-agents" className="m-0 rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          {t("В чате нет агентов — на сообщения ответит только владелец.")}
          {owner ? (
            <>
              {" "}
              <Button variant="link" className="h-auto p-0" onClick={() => setMembersOpen(true)}>
                {t("Добавить участников")}
              </Button>
            </>
          ) : null}
        </p>
      ) : null}
      <div data-part="columns" className="grid grid-cols-1 gap-4 lg:grid-cols-[16rem_minmax(0,1fr)_18rem]">
        {topics.isPending ? (
          <LoadingState />
        ) : (
          <TopicList pid={pid} topics={topics.data} current={num} mine={mine} onMine={setMine} onNew={() => setNewTopic({ seed: null })} />
        )}
        {center}
        {topic.data && !missing ? (
          <TopicCard pid={pid} detail={topic.data} members={members} />
        ) : (
          <aside data-part="topic-card" aria-label={t("Карточка темы")} className="hidden text-sm text-muted-foreground lg:block">
            {num === null
              ? canWrite
                ? t("Общий чат проекта. Выберите тему слева или сделайте темой сообщение.")
                : t("Общий чат проекта. Выберите тему слева.")
              : null}
          </aside>
        )}
      </div>
      {canWrite && newTopic ? <NewTopicDialog pid={pid} seed={newTopic.seed} onClose={() => setNewTopic(null)} /> : null}
      {canWrite && membersOpen ? <MembersDialog pid={pid} members={members} agents={room.agents} onClose={() => setMembersOpen(false)} /> : null}
    </Page>
  );
}
