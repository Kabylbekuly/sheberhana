// Общая карточка задачи (SPR-61): один вид для задачи из чата и задачи из абзаца документа.
import type { ReactNode } from "react";
import type { TaskStatus } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { StatusBadge, TaskId } from "@/components/app";
import { DocResult } from "../../../pages/task/DocResult.tsx";
import { CardFrame, TaskLink } from "./shared.tsx";

/** Что карточке нужно от задачи: ID, заголовок, статус; исполнитель — если известен. */
export interface TaskCardTask {
  id: string;
  title: string;
  status: TaskStatus;
  owner?: string | null;
  /** Область задачи: у документной (TEXT, MARKETING) в карточке виден документ. */
  area?: string;
}

export interface TaskCardViewProps {
  pid: number;
  /** Задача; `null` — задачи нет (ещё не создана или не найдена). */
  task: TaskCardTask | null;
  /** Подпись карточки: «Задача из чата», «Задача из абзаца». */
  label: ReactNode;
  icon?: ReactNode;
  /** Пометка справа в подписи, например «дополнение». */
  note?: ReactNode;
  /** Что показать, когда задачи нет. */
  missing?: ReactNode;
  /** Плотный вид для узкой колонки (поля документа). */
  dense?: boolean;
  /** Кнопки и пояснения под строкой задачи. */
  children?: ReactNode;
  className?: string;
}

/** Строка задачи: название ссылкой (панель поверх страницы), ID и статус как на доске. */
export function TaskLine({ pid, task }: { pid: number; task: TaskCardTask }) {
  return (
    <div data-part="card-task" data-task={task.id} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <TaskLink pid={pid} id={task.id} className="truncate font-medium">
        {task.title.trim() || task.id}
      </TaskLink>
      <TaskId id={task.id} className="text-[11px]" />
      <StatusBadge status={task.status} className="ml-auto" />
      {task.owner ? (
        <span data-part="owner" className="truncate text-xs text-muted-foreground">
          {task.owner}
        </span>
      ) : null}
    </div>
  );
}

/** Та же строка задачи в узкой колонке: название, ниже ID со статусом, ниже исполнитель. */
function TaskLineDense({ pid, task }: { pid: number; task: TaskCardTask }) {
  return (
    <div data-part="card-task" data-task={task.id} className="flex min-w-0 flex-col gap-0.5">
      <TaskLink pid={pid} id={task.id} title={task.title.trim() || task.id} className="truncate font-medium">
        {task.title.trim() || task.id}
      </TaskLink>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <TaskId id={task.id} className="truncate text-[11px]" />
        <StatusBadge status={task.status} className="shrink-0" />
      </span>
      {task.owner ? (
        <span data-part="owner" className="truncate text-muted-foreground">
          {task.owner}
        </span>
      ) : null}
    </div>
  );
}

/** Карточка задачи: рамка с подписью, строка задачи (или `missing`), под ней `children`. */
export function TaskCardView({ pid, task, label, icon, note, missing, dense, children, className }: TaskCardViewProps) {
  const Line = dense ? TaskLineDense : TaskLine;
  return (
    <CardFrame
      kind="task"
      label={
        note ? (
          <>
            {label}
            <span data-part="card-note" className="ml-auto font-normal">
              {note}
            </span>
          </>
        ) : (
          label
        )
      }
      icon={icon}
      className={cn(dense && "gap-1 px-2.5 py-1.5 text-xs", className)}
    >
      {task ? <Line pid={pid} task={task} /> : missing}
      {children}
      {task?.area ? <DocResult pid={pid} task={{ id: task.id, area: task.area, status: task.status }} compact /> : null}
    </CardFrame>
  );
}
