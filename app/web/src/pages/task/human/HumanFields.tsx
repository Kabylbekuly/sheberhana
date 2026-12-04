import { UserIcon } from "lucide-react";
import type { Task } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { personName, useAssignees } from "./people.ts";

// Карточка задачи для человека (SPR-46-WEB-HUMAN_ASSIGN): кто делает и кто закрыл, значок на доске.

const LABEL = "py-1 text-xs text-muted-foreground";

/** Значок «задача для человека» — на доске и в карточке. */
export function HumanBadge({ className }: { className?: string }) {
  return (
    <span
      data-part="human-task"
      title={t("Задача для человека: исполнители-агенты её не берут")}
      className={cn("inline-flex items-center gap-1 rounded-md border border-border px-1.5 text-xs text-muted-foreground", className)}
    >
      <UserIcon aria-hidden="true" className="size-3" />
      {t("человек")}
    </span>
  );
}

/** Строки «Кто делает», «Исполнитель», «Закрыл» — в список полей задачи (`<dl>` двумя колонками). */
export function HumanRows({ pid, task }: { pid: number; task: Task }) {
  const people = useAssignees(pid);
  const name = (id: number) => personName(people.data, id);
  return (
    <>
      <dt className={LABEL}>{t("Кто делает")}</dt>
      <dd className="m-0 min-w-0 py-1">
        <HumanBadge />
      </dd>
      <dt className={LABEL}>{t("Исполнитель")}</dt>
      <dd className="m-0 min-w-0 py-1" data-part="assignee">
        {task.assignee_user_id === undefined ? <span className="text-muted-foreground">{t("не назначена")}</span> : name(task.assignee_user_id)}
      </dd>
      {task.closed_by !== undefined ? (
        <>
          <dt className={LABEL}>{t("Закрыл(а)")}</dt>
          <dd className="m-0 min-w-0 py-1">{name(task.closed_by)}</dd>
        </>
      ) : null}
    </>
  );
}
