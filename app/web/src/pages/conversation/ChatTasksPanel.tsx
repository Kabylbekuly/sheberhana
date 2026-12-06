import type { ReactNode } from "react";
import { Link } from "react-router";
import { CircleHelpIcon, ListTreeIcon, SquareCheckBigIcon } from "lucide-react";
import { PLAN_STATUS_LABEL, type ChatLinkTask, type ChatLinkView } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Spinner } from "@/components/ui/spinner";
import { ErrorState, LoadingState, StatusBadge, TaskId } from "@/components/app";
import { LINK_STATUS_TEXT, useChatLinks } from "@/components/chat";
import { t } from "@/i18n";
import { useTaskPanelState } from "../task/panel-navigation.tsx";

/** Ссылка на задачу: обычный клик — панель поверх чата, Cmd/Ctrl+клик — новая вкладка. */
function TaskAnchor({ pid, id, children, className }: { pid: number; id: string; children: ReactNode; className?: string }) {
  const state = useTaskPanelState();
  const url = `/p/${pid}/tasks/${encodeURIComponent(id)}`;
  return (
    <Link to={url} state={state(url)} data-panel-task className={cn("min-w-0 underline-offset-4 hover:underline", className)}>
      {children}
    </Link>
  );
}

function QuestionMark({ question }: { question?: ChatLinkTask["question"] }) {
  if (!question) return null;
  return (
    <span
      data-part="chat-task-question"
      title={question.question}
      className="inline-flex items-center gap-1 rounded-full border border-amber-500/50 px-1.5 py-px text-[11px] text-amber-700 dark:text-amber-400"
    >
      <CircleHelpIcon aria-hidden="true" className="size-3" />
      {t("вопрос")}
    </span>
  );
}

function TaskRow({ pid, task }: { pid: number; task: ChatLinkTask }) {
  return (
    <div data-part="chat-task" data-task={task.id} className="flex min-w-0 flex-col gap-0.5">
      <TaskAnchor pid={pid} id={task.id} className="truncate text-sm font-medium">
        {task.title.trim() || task.id}
      </TaskAnchor>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <TaskId id={task.id} className="text-[11px]" />
        <StatusBadge status={task.status} />
        <QuestionMark question={task.question} />
      </div>
    </div>
  );
}

/** Связь ещё без задачи или плана: что происходит. */
function Pending({ link }: { link: ChatLinkView }) {
  if (link.status === "failed") {
    return (
      <p data-part="chat-link-pending" className="text-xs text-destructive">
        {LINK_STATUS_TEXT.failed}
        {link.error ? `: ${link.error}` : ""}
      </p>
    );
  }
  return (
    <p data-part="chat-link-pending" className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {link.status !== "linked" ? <Spinner aria-hidden="true" role="presentation" className="size-3" /> : null}
      {link.status === "linked" ? (link.kind === "plan" ? t("План удалён") : t("Задача удалена")) : LINK_STATUS_TEXT[link.status]}
    </p>
  );
}

function LinkItem({ pid, link }: { pid: number; link: ChatLinkView }) {
  const Icon = link.kind === "plan" ? ListTreeIcon : SquareCheckBigIcon;
  const label = link.kind === "plan" ? t("План") : t("Задача");
  return (
    <li data-part="chat-link" data-id={link.id} data-kind={link.kind} data-status={link.status} className="flex flex-col gap-1.5 border-b border-border/60 py-2.5 last:border-b-0">
      <span className="flex items-center gap-1 text-[11px] text-muted-foreground uppercase">
        <Icon aria-hidden="true" className="size-3" />
        {label}
      </span>
      {link.kind === "task" ? (
        link.task ? <TaskRow pid={pid} task={link.task} /> : <Pending link={link} />
      ) : link.plan ? (
        <PlanBlock pid={pid} plan={link.plan} />
      ) : (
        <Pending link={link} />
      )}
    </li>
  );
}

function PlanBlock({ pid, plan }: { pid: number; plan: NonNullable<ChatLinkView["plan"]> }) {
  const merged = plan.tasks.filter((task) => !!task.merged).length;
  const asked = plan.tasks.find((task) => task.question)?.question;
  return (
    <div data-part="chat-plan" data-plan={plan.id} className="flex min-w-0 flex-col gap-1.5">
      <span className="truncate text-sm font-medium" title={plan.title}>
        {plan.title || t("План {id}", { id: plan.id })}
      </span>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
        <span data-part="chat-plan-status" data-status={plan.status}>
          {Object.hasOwn(PLAN_STATUS_LABEL, plan.status) ? t(PLAN_STATUS_LABEL[plan.status]) : plan.status}
        </span>
        {plan.tasks.length > 0 ? (
          <span data-part="chat-plan-merged">
            {t("влито {merged} из {total}", { merged, total: plan.tasks.length })}
          </span>
        ) : null}
        <QuestionMark question={asked} />
      </div>
      {plan.tasks.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 border-l border-border pl-2.5">
          {plan.tasks.map((task) => (
            <li key={task.id}>
              <TaskRow pid={pid} task={task} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * «Задачи чата»: задачи и планы, родившиеся в этом чате, с живым статусом и отметкой вопроса.
 * Данные — тот же запрос `links`, что у карточек ленты (второго запроса нет).
 * Нажатие на задачу открывает её панелью поверх чата.
 */
export function ChatTasksPanel({ pid, chatId, onOpenTask, className }: { pid: number; chatId: number; onOpenTask?: () => void; className?: string }) {
  const view = useChatLinks({ pid, chatId });
  const links = view.data?.links ?? [];

  return (
    <section
      aria-label={t("Задачи чата")}
      data-slot="chat-tasks"
      className={cn("flex min-h-0 flex-col", className)}
      onClick={(e) => {
        // обычный клик по задаче (не новая вкладка) — закрыть выезжающую панель на узком экране
        const plain = e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
        if (plain && (e.target as Element).closest("a[data-panel-task]")) onOpenTask?.();
      }}
    >
      <h2 className="px-3 pt-3 pb-1 text-xs font-semibold text-muted-foreground">{t("Задачи чата")}</h2>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {view.isPending ? (
          <LoadingState rows={2} text={t("Загрузка задач чата…")} />
        ) : view.isError ? (
          <ErrorState error={view.error} title={t("Не удалось загрузить задачи чата")} onRetry={() => void view.refetch()} />
        ) : links.length === 0 ? (
          <p data-part="chat-tasks-empty" className="py-2 text-xs text-muted-foreground">
            {t("Выделите сообщения → Создать задачу")}
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col p-0">
            {[...links].reverse().map((l) => (
              <LinkItem key={l.id} pid={pid} link={l} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
