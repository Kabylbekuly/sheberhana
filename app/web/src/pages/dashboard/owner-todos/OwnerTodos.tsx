import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DashboardProject, OwnerTodo } from "@sheberhana/shared";
import { t } from "@/i18n";
import { ErrorState, InlineError, LoadingState, TaskId, notifyError, notifyOk } from "@/components/app";
import { Button } from "@/components/ui/button";
import { doneOwnerTodo, listOwnerTodos, ownerTodosKeys } from "../../../api/owner-todos.ts";
import { ago } from "../../../format.ts";
import { useTaskPanelState } from "../../task/panel-navigation.tsx";
import { projectUrl, taskUrl } from "../labels.tsx";

const REFETCH_MS = 30_000;

/** На узком экране (телефон, 375 px) кнопки не ниже 44 px (`min-h-11`); на широком — компактные 32 px. */
const BTN = "h-auto min-h-11 sm:h-8 sm:min-h-8";

export interface OwnerTodosProps {
  /** Фильтр по проекту (`?project=<id>`), если задан. */
  project?: number;
  /** Список проектов панели для подстановки имён. */
  projects: readonly DashboardProject[];
}

function TodoRow({
  todo,
  projectName,
  busy,
  rowError,
  onDone,
}: {
  todo: OwnerTodo;
  projectName: string;
  busy: boolean;
  rowError: unknown;
  onDone: (todo: OwnerTodo) => void;
}) {
  const panel = useTaskPanelState();
  const taskHref = todo.task_id ? taskUrl(todo.project_id, todo.task_id) : null;

  return (
    <li
      data-todo-id={todo.id}
      className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 text-ui last:border-b-0"
    >
      <div className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Link to={projectUrl(todo.project_id)} className="min-w-0 truncate text-muted-foreground">
          {projectName}
        </Link>
        {taskHref && todo.task_id ? (
          <Link
            to={taskHref}
            state={panel(taskHref)}
            data-panel-task
            className="inline-flex max-w-full min-w-0 items-baseline overflow-hidden no-underline"
          >
            <TaskId id={todo.task_id} className="truncate text-foreground" />
          </Link>
        ) : null}
        <span className="ml-auto shrink-0 whitespace-nowrap" title={todo.created}>
          {ago(todo.created)}
        </span>
      </div>

      <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <p className="m-0 min-w-0 flex-1 break-words text-ui text-foreground [overflow-wrap:anywhere]">{todo.text}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={`${BTN} w-full shrink-0 sm:w-auto`}
          disabled={busy}
          onClick={() => onDone(todo)}
        >
          {t("Сделано")}
        </Button>
      </div>

      {rowError ? <InlineError error={rowError} /> : null}
    </li>
  );
}

/**
 * Блок «Дела владельца» на «Ждёт меня»: открытые дела, которые автопилот пауз оставил владельцу
 * в реальном мире; «Сделано» закрывает дело. Нет открытых дел — блока нет.
 * Обновляется при фокусе окна и раз в 30 секунд.
 */
export function OwnerTodos({ project, projects }: OwnerTodosProps) {
  const headingId = useId();
  const client = useQueryClient();
  const [rowErrors, setRowErrors] = useState<Map<number, unknown>>(() => new Map());

  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const todos = useQuery({
    queryKey: ownerTodosKeys.ownerTodos(project),
    queryFn: async () => listOwnerTodos(project),
    refetchOnWindowFocus: true,
    refetchInterval: REFETCH_MS,
  });

  const done = useMutation({
    mutationFn: async (id: number) => doneOwnerTodo(id),
    onSuccess: async (_todo, id) => {
      setRowErrors((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      await client.invalidateQueries({ queryKey: ownerTodosKeys.ownerTodos(project) });
      notifyOk(t("Дело отмечено сделанным"));
    },
    onError: (err, id) => {
      notifyError(err);
      setRowErrors((prev) => {
        const next = new Map(prev);
        next.set(id, err);
        return next;
      });
    },
  });

  if (todos.isPending) {
    return (
      <section aria-labelledby={headingId} className="flex w-full min-w-0 flex-col gap-2">
        <h2 id={headingId} className="m-0 text-sm font-semibold">
          {t("Дела владельца")}
        </h2>
        <LoadingState text={t("Загружаю дела владельца…")} rows={2} />
      </section>
    );
  }

  if (todos.isError) {
    return (
      <section aria-labelledby={headingId} className="flex w-full min-w-0 flex-col gap-2">
        <h2 id={headingId} className="m-0 text-sm font-semibold">
          {t("Дела владельца")}
        </h2>
        <ErrorState error={todos.error} title={t("Не удалось загрузить дела владельца")} onRetry={() => void todos.refetch()} />
      </section>
    );
  }

  if (todos.data.length === 0) return null;

  return (
    <section aria-labelledby={headingId} data-testid="owner-todos" className="flex w-full min-w-0 flex-col gap-2">
      <h2 id={headingId} className="m-0 flex items-center gap-2 text-sm font-semibold">
        {t("Дела владельца")}
        <span className="text-xs font-normal text-muted-foreground">{todos.data.length}</span>
      </h2>
      <ul className="m-0 w-full min-w-0 list-none rounded-md border border-border p-0">
        {todos.data.map((todo) => (
          <TodoRow
            key={todo.id}
            todo={todo}
            projectName={projectNames.get(todo.project_id) ?? t("Проект #{id}", { id: todo.project_id })}
            busy={done.isPending && done.variables === todo.id}
            rowError={rowErrors.get(todo.id)}
            onDone={(item) => done.mutate(item.id)}
          />
        ))}
      </ul>
    </section>
  );
}
