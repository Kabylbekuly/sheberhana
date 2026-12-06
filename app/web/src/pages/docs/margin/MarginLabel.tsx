import { Link } from "react-router";
import { SquareCheckBigIcon } from "lucide-react";
import type { DocMarginLink } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { TaskId } from "@/components/app";
import { TaskCardView } from "@/components/chat";
import { t } from "@/i18n";
import { taskUrl } from "../../dashboard/labels.tsx";
import { planUrl } from "../../plans/labels.tsx";

/** Подписи связей, у которых метки задачи ещё нет. */
export const LINK_STATE_LABEL = {
  queued: t("в очереди документа"),
  planning: t("техлид пишет задачу…"),
  draft: t("черновик: ждёт утверждения"),
  failed: t("не вышло"),
};

const BOX = "flex min-w-0 flex-col gap-0.5 rounded-md border bg-card px-2.5 py-1.5 text-xs shadow-xs";

/**
 * Метка связи на полях документа: у созданной задачи — та же карточка, что задача в чате (`TaskCardView`,
 * плотный вид): название ссылкой (открывает задачу панелью поверх документа), ID, статус и исполнитель;
 * у прочих — состояние связи.
 */
export function MarginLabel({ pid, link }: { pid: number; link: DocMarginLink }) {
  const taskId = link.task?.id ?? link.task_id;

  if (link.status === "created" || taskId !== null) {
    if (taskId === null) return <MarginNote link={link} text={t("задача создана")} />;
    return (
      <div data-link={link.id} data-margin-task={taskId} className="min-w-0">
        <TaskCardView
          dense
          pid={pid}
          task={link.task}
          label={t("Задача из абзаца")}
          icon={<SquareCheckBigIcon aria-hidden="true" className="size-3.5" />}
          note={link.kind === "append" ? t("дополнение") : undefined}
          missing={
            <div data-part="card-task" data-task={taskId} className="flex min-w-0 flex-col gap-0.5">
              <Link to={taskUrl(pid, taskId)} className="min-w-0 truncate underline-offset-4 hover:underline">
                <TaskId id={taskId} className="text-[11px]" />
              </Link>
              <span className="text-muted-foreground">{t("задача не найдена")}</span>
            </div>
          }
        />
      </div>
    );
  }

  if (link.status === "draft") {
    return (
      <div data-link={link.id} data-status={link.status} className={BOX}>
        <span className="text-muted-foreground">{LINK_STATE_LABEL.draft}</span>
        {link.plan_id !== null ? (
          <Link to={planUrl(pid, link.plan_id)} className="underline-offset-4 hover:underline">
            {t("Открыть план")}
          </Link>
        ) : null}
      </div>
    );
  }

  if (link.status === "failed") {
    return (
      <MarginNote
        link={link}
        tone="error"
        text={link.error ? t("не вышло: {error}", { error: link.error }) : LINK_STATE_LABEL.failed}
      />
    );
  }

  return <MarginNote link={link} text={LINK_STATE_LABEL[link.status]} />;
}

function MarginNote({ link, text, tone }: { link: DocMarginLink; text: string; tone?: "error" }) {
  return (
    <div
      data-link={link.id}
      data-status={link.status}
      title={link.variant.title}
      className={cn(BOX, tone === "error" ? "border-destructive/40 text-destructive" : "text-muted-foreground")}
    >
      <span className="line-clamp-3 [overflow-wrap:anywhere]">{text}</span>
      <span className="truncate text-muted-foreground/80">{link.variant.title}</span>
    </div>
  );
}
