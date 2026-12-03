import { useMutation, useQueryClient } from "@tanstack/react-query";
import { SquareCheckBigIcon } from "lucide-react";
import type { ChatLinkStatus, ChatLinkView } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InlineError } from "@/components/app";
import { readyTasks } from "../../../api/tasks.ts";
import { patchLinks, useRefreshLinks, type CardScope } from "./shared.tsx";
import { TaskCardView, TaskLine } from "./TaskCardView.tsx";

/** Подпись связи, пока задачи ещё нет. */
export const LINK_STATUS_TEXT: Record<ChatLinkStatus, string> = {
  drafting: "Модель пишет черновик…",
  linked: "Готово",
  queued: "В очереди планирования…",
  planning: "Идёт планирование…",
  failed: "Не вышло",
};

export { TaskLine };

/** Ссылка ещё без задачи или с ошибкой: что происходит. */
export function LinkPending({ link }: { link: ChatLinkView }) {
  if (link.status === "failed") {
    return (
      <p data-part="card-error" className="text-xs text-destructive">
        {LINK_STATUS_TEXT.failed}
        {link.error ? `: ${link.error}` : ""}
      </p>
    );
  }
  return (
    <p data-part="card-pending" className="flex items-center gap-1.5 text-xs text-muted-foreground">
      {link.status !== "linked" ? <Spinner aria-hidden="true" role="presentation" className="size-3" /> : null}
      {link.status === "linked" ? (link.kind === "plan" ? "План удалён" : "Задача удалена") : LINK_STATUS_TEXT[link.status]}
    </p>
  );
}

/** Карточка задачи из чата: живой статус; черновик публикуется одной кнопкой «Создать». */
export function TaskCard({ scope, link }: { scope: CardScope; link: ChatLinkView }) {
  const client = useQueryClient();
  const refresh = useRefreshLinks(scope);
  const task = link.task;
  const publish = useMutation({
    mutationFn: (id: string) => readyTasks(scope.pid, [id]),
    onSuccess: (saved) => {
      const next = saved.find((t) => t.id === task?.id);
      if (next) {
        patchLinks(client, scope, (v) => ({
          ...v,
          links: v.links.map((l) => (l.id === link.id && l.task ? { ...l, task: { ...l.task, status: next.status } } : l)),
        }));
      }
      refresh();
    },
  });

  return (
    <TaskCardView
      pid={scope.pid}
      task={task}
      label="Задача из чата"
      icon={<SquareCheckBigIcon aria-hidden="true" className="size-3.5" />}
      missing={<LinkPending link={link} />}
    >
      {task?.status === "draft" ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={publish.isPending}
            aria-busy={publish.isPending || undefined}
            onClick={() => publish.mutate(task.id)}
          >
            {publish.isPending ? <Spinner aria-hidden="true" role="presentation" className="size-3.5" /> : null}
            Создать
          </Button>
          <span className="text-xs text-muted-foreground">Черновик: «Создать» отправит задачу в очередь исполнителей.</span>
        </div>
      ) : null}
      {publish.error ? <InlineError error={publish.error} title="Не удалось создать задачу" /> : null}
    </TaskCardView>
  );
}
