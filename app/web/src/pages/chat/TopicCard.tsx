import type { ReactNode } from "react";
import { Link } from "react-router";
import type { RoomMemberView, TaskStatus, TopicDetail, TopicLinkKind } from "@sheberhana/shared";
import { TaskStatusSchema } from "@sheberhana/shared";

import { StatusBadge } from "@/components/app";
import { t } from "@/i18n";
import { useViewer } from "../../auth/viewer.ts";
import { CaseActions } from "./CaseActions.tsx";
import { SplitButton } from "./assign/SplitDialog.tsx";
import { Discussion } from "./discussion/Discussion.tsx";
import { KIND_LABEL, STATUS_LABEL, roomTopicUrl } from "./labels.ts";
import { displayActor } from "./permissions.ts";

const LINK_LABEL: Record<TopicLinkKind, { out: string; in: string }> = {
  spawned: { out: t("выросла из"), in: t("породила") },
  duplicate: { out: t("дубликат"), in: t("оригинал для") },
  reopen: { out: t("повтор"), in: t("открыта заново как") },
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-2 text-sm">
      <dt className="w-24 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * Карточка темы справа: код, статус, кто ведёт, срок, попытки, связанные задачи со статусами, связи тем
 * и кнопки хода обращения.
 */
export function TopicCard({ pid, detail, members = [] }: { pid: number; detail: TopicDetail; members?: readonly RoomMemberView[] }) {
  const viewer = useViewer();
  const { topic, tasks, links } = detail;
  return (
    <aside aria-label={t("Карточка {code}", { code: topic.code })} data-part="topic-card" className="flex min-w-0 flex-col gap-3 rounded-md border border-border p-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono font-semibold text-foreground" data-part="code">
            {topic.code}
          </span>
          <span>{KIND_LABEL[topic.kind]}</span>
        </div>
        <h2 className="m-0 text-base font-semibold [overflow-wrap:anywhere]">{topic.title}</h2>
      </div>
      <dl className="m-0 flex flex-col gap-1.5">
        <Row label={t("Статус")}>
          <span data-part="status" data-status={topic.status}>
            {STATUS_LABEL[topic.status]}
          </span>
        </Row>
        <Row label={t("Ведёт")}>{topic.owner ? displayActor(topic.owner, viewer) : "—"}</Row>
        <Row label={t("Открыл")}>{displayActor(topic.author, viewer)}</Row>
        {topic.due ? <Row label={t("Срок")}>{topic.due}</Row> : null}
        {topic.kind === "case" ? <Row label={t("Попытки")}>{topic.attempts}</Row> : null}
      </dl>
      {topic.brief ? <p className="m-0 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{topic.brief}</p> : null}
      <CaseActions pid={pid} topic={topic} members={members} />
      <SplitButton pid={pid} topic={topic} />
      <Discussion pid={pid} detail={detail} />
      {tasks.length > 0 ? (
        <section aria-label={t("Задачи")} className="flex flex-col gap-1">
          <h3 className="m-0 text-xs font-semibold text-muted-foreground">{t("Задачи")}</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {tasks.map((task) => {
              const status = TaskStatusSchema.safeParse(task.status);
              return (
                <li key={task.id} data-part="topic-task" className="flex flex-wrap items-center gap-2 text-sm">
                  <Link to={`/p/${pid}/tasks/${encodeURIComponent(task.id)}`} className="font-mono text-xs underline-offset-4 hover:underline">
                    {task.id}
                  </Link>
                  {status.success ? <StatusBadge status={status.data as TaskStatus} /> : <span className="text-xs">{task.status}</span>}
                  <span className="basis-full truncate text-xs text-muted-foreground">{task.title}</span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {links.length > 0 ? (
        <section aria-label={t("Связи")} className="flex flex-col gap-1">
          <h3 className="m-0 text-xs font-semibold text-muted-foreground">{t("Связи")}</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {links.map((l) => (
              <li key={`${l.direction}:${l.kind}:${l.topic.id}`} className="text-sm">
                <span className="text-muted-foreground">{LINK_LABEL[l.kind][l.direction]} </span>
                <Link to={roomTopicUrl(pid, l.topic.num)} className="underline-offset-4 hover:underline">
                  {l.topic.code} {l.topic.title}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </aside>
  );
}
