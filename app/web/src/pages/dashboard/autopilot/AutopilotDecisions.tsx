import { t } from "@/i18n";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AutopilotAction, DashboardProject } from "@sheberhana/shared";
import { ConfirmDialog, ErrorState, InlineError, LoadingState, TaskId, notifyError, notifyOk } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, listAutopilotActions, qk, undoAutopilotAction } from "../../../api.ts";
import { ago } from "../../../format.ts";
import { useTaskPanelState } from "../../task/panel-navigation.tsx";
import { projectUrl, taskUrl } from "../labels.tsx";

const LIMIT = 10;
const REFETCH_MS = 30_000;

/** На узком экране (телефон, 375 px) кнопки не ниже 44 px (`min-h-11`); на широком — компактные 32 px. */
const BTN = "h-auto min-h-11 sm:h-8 sm:min-h-8";

/** Человекочитаемые подписи действий автопилота (`Map` защищает от имён из прототипа). */
const ACTION_LABEL = new Map<string, string>([
  ["judge_answer", t("Ответ судьи")],
  ["answer_kb_question", t("Ответ в базу знаний")],
  ["approve_plan", t("План утверждён")],
  ["merge", t("Влито")],
  ["approve_merge", t("Принято и влито")],
  ["retry_strong", t("Повтор на сильной модели")],
  ["return_to_source", t("Возврат источнику")],
  ["retry_fallback", t("Повтор на другом движке")],
  ["switch_to_claude", t("Перенос на claude")],
  ["judge_permission", t("Разрешил команду")],
  ["retry_env", t("Повтор на другом движке")],
  ["repair_env", t("Задача-починка")],
  ["rewrite_card", t("Карточка переписана")],
  ["recheck_sandbox", t("Закрыто по правилу")],
  ["close_owner_todo", t("Осталось владельцу")],
]);

/** Выходы из пауз автопилота пауз (SPR-72): успешные записи показываются в «Решено без вас». */
const HOLD_EXIT_KINDS = new Set<string>([
  "judge_permission",
  "retry_env",
  "repair_env",
  "rewrite_card",
  "recheck_sandbox",
  "close_owner_todo",
]);

function actionLabel(kind: string): string {
  return ACTION_LABEL.get(kind) ?? kind;
}

export interface AutopilotDecisionsProps {
  /** Фильтр по проекту (`?project=<id>`), если задан. */
  project?: number;
  /** Список проектов панели для подстановки имён. */
  projects: readonly DashboardProject[];
}

function DecisionRow({
  action,
  projectName,
  rowError,
  onUndo,
  judged = false,
}: {
  action: AutopilotAction;
  projectName: string;
  rowError: unknown;
  onUndo: (a: AutopilotAction) => void;
  judged?: boolean;
}) {
  const panel = useTaskPanelState();
  const failed = action.status === "failed";
  const label = actionLabel(action.action);
  const taskHref = action.task_id ? taskUrl(action.project_id, action.task_id) : null;
  const planHref = action.plan_id !== null ? `/p/${action.project_id}/plans/${action.plan_id}` : null;
  const questionHref = action.question_id !== null ? `/p/${action.project_id}/kb/questions#q-${action.question_id}` : null;

  return (
    <li
      data-action-id={action.id}
      data-status={action.status}
      className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 text-ui last:border-b-0"
    >
      <div className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="secondary" className="max-w-full shrink-0">
          {label}
        </Badge>
        {failed ? (
          <Badge variant="destructive" className="shrink-0">
            {t("Ошибка")}
          </Badge>
        ) : null}
        {action.undone_at ? (
          <Badge
            variant="outline"
            className="shrink-0 text-muted-foreground"
            title={t("Отменил {who} · {time}", { who: action.undone_by ?? t("владелец"), time: action.undone_at })}
          >
            {t("Отменено")}
          </Badge>
        ) : null}
        <Link to={projectUrl(action.project_id)} className="min-w-0 truncate text-muted-foreground">
          {projectName}
        </Link>
        {taskHref && action.task_id ? (
          <Link
            to={taskHref}
            state={panel(taskHref)}
            data-panel-task
            className="inline-flex max-w-full min-w-0 items-baseline overflow-hidden no-underline"
          >
            <TaskId id={action.task_id} className="truncate text-foreground" />
          </Link>
        ) : null}
        {planHref && action.plan_id !== null ? (
          <Link to={planHref} className="min-w-0 truncate text-foreground">
            {t("План #{id}", { id: action.plan_id })}
          </Link>
        ) : null}
        {questionHref && action.question_id !== null ? (
          <Link to={questionHref} className="min-w-0 truncate text-foreground">
            {t("Вопрос #{id}", { id: action.question_id })}
          </Link>
        ) : null}
        <span className="ml-auto shrink-0 whitespace-nowrap" title={action.created}>
          {ago(action.created)}
        </span>
      </div>

      <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {judged && action.judge ? (
            <dl className="m-0 grid min-w-0 gap-1 break-words [overflow-wrap:anywhere]">
              <dt className="text-xs text-muted-foreground">{t("Вопрос")}</dt>
              <dd className="m-0">{action.judge.question}</dd>
              <dt className="text-xs text-muted-foreground">{t("Ответ судьи")}</dt>
              <dd className="m-0">{action.judge.answer}</dd>
              <dt className="text-xs text-muted-foreground">{t("Кто решил")}</dt>
              <dd className="m-0">{[action.judge.engine, action.judge.model].filter(Boolean).join("/")}</dd>
              <dt className="text-xs text-muted-foreground">{t("Причина")}</dt>
              <dd className="m-0">{action.judge.reason}</dd>
              <dt className="text-xs text-muted-foreground">{t("Уверенность")}</dt>
              <dd className="m-0">{Math.round(action.judge.confidence * 100)}%</dd>
            </dl>
          ) : action.text ? <p className="m-0 min-w-0 break-words text-ui text-foreground">{action.text}</p> : null}
          {failed && action.error ? (
            <p className="m-0 min-w-0 break-words text-xs text-destructive">{action.error}</p>
          ) : null}
          {action.undone_at ? (
            <p className="m-0 min-w-0 break-words text-xs text-muted-foreground">
              {t("Отменено {time}", { time: ago(action.undone_at) })}
              {action.undone_by ? ` (${action.undone_by})` : ""}
            </p>
          ) : null}
        </div>
        {action.undoable && !action.undone_at ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`${BTN} w-full shrink-0 sm:w-auto`}
            onClick={() => onUndo(action)}
          >
            {t("Отменить")}
          </Button>
        ) : null}
      </div>

      {rowError ? <InlineError error={rowError} /> : null}
    </li>
  );
}

/**
 * Блок «Решил автопилот» на «Ждёт меня»: последние решения с возможностью отмены при `undoable`.
 * Обновляется при фокусе окна и раз в 30 секунд.
 */
export function AutopilotDecisions({ project, projects, judged = false }: AutopilotDecisionsProps & { judged?: boolean }) {
  const title = judged ? t("Решено без вас") : t("Решил автопилот");
  const headingId = useId();
  const client = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [confirming, setConfirming] = useState<AutopilotAction | null>(null);
  const [dialogError, setDialogError] = useState<unknown>(null);
  const [rowErrors, setRowErrors] = useState<Map<number, unknown>>(() => new Map());

  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  const actions = useQuery({
    queryKey: qk.autopilotActions(project),
    queryFn: async () => listAutopilotActions(project),
    refetchOnWindowFocus: true,
    refetchInterval: REFETCH_MS,
  });

  const undo = useMutation({
    mutationFn: async (id: number) => undoAutopilotAction(id),
    onSuccess: async (_undone, id) => {
      setConfirming(null);
      setDialogError(null);
      setRowErrors((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.autopilotActions(project) }),
        client.invalidateQueries({ queryKey: qk.dashboard() }),
      ]);
      notifyOk(t("Решение автопилота отменено"));
    },
    onError: (err, id) => {
      notifyError(err);
      if (judged || (err instanceof ApiError && err.status === 409)) {
        setConfirming(null);
        setDialogError(null);
        setRowErrors((prev) => {
          const next = new Map(prev);
          next.set(id, err);
          return next;
        });
        void client.invalidateQueries({ queryKey: qk.autopilotActions(project) });
      } else {
        setDialogError(err);
      }
    },
  });

  if (actions.isPending) {
    return (
      <section aria-labelledby={headingId} className="flex w-full min-w-0 flex-col gap-2">
        <h2 id={headingId} className="m-0 text-sm font-semibold">
          {title}
        </h2>
        <LoadingState text={judged ? t("Загружаю ответы судьи…") : t("Загружаю решения автопилота…")} rows={2} />
      </section>
    );
  }

  if (actions.isError) {
    return (
      <section aria-labelledby={headingId} className="flex w-full min-w-0 flex-col gap-2">
        <h2 id={headingId} className="m-0 text-sm font-semibold">
          {title}
        </h2>
        <ErrorState
          error={actions.error}
          title={judged ? t("Не удалось загрузить ответы судьи") : t("Не удалось загрузить решения автопилота")}
          onRetry={() => void actions.refetch()}
        />
      </section>
    );
  }

  const items = judged
    ? actions.data.filter((a) => a.status === "ok" && ((a.action === "judge_answer" && a.judge) || HOLD_EXIT_KINDS.has(a.action)))
    : actions.data;
  if (items.length === 0) {
    if (judged) return null;
    return (
      <p data-testid="autopilot-decisions-empty" className="m-0 min-w-0 break-words text-sm text-muted-foreground">
        {t("Автопилот пока ничего не решал")}
      </p>
    );
  }

  const visible = showAll ? items : items.slice(0, LIMIT);

  return (
    <section aria-labelledby={headingId} data-testid={judged ? "judged-questions" : "autopilot-decisions"} className="flex w-full min-w-0 flex-col gap-2">
      <h2 id={headingId} className="m-0 flex items-center gap-2 text-sm font-semibold">
        {title}
        <span className="text-xs font-normal text-muted-foreground">{items.length}</span>
      </h2>
      <ul className="m-0 w-full min-w-0 list-none rounded-md border border-border p-0">
        {visible.map((item) => (
          <DecisionRow
            key={item.id}
            action={item}
            judged={judged}
            projectName={projectNames.get(item.project_id) ?? t("Проект #{id}", { id: item.project_id })}
            rowError={rowErrors.get(item.id)}
            onUndo={(a) => {
              setDialogError(null);
              setConfirming(a);
            }}
          />
        ))}
      </ul>
      {!showAll && items.length > LIMIT ? (
        <Button type="button" variant="ghost" size="sm" className={`${BTN} self-start`} onClick={() => setShowAll(true)}>
          {t("Показать все ({n})", { n: items.length })}
        </Button>
      ) : null}
      <ConfirmDialog
        open={confirming !== null}
        title={judged ? t("Отменить ответ судьи?") : t("Отменить решение автопилота?")}
        text={
          confirming
            ? t("{text}. Пункт вернётся в «Ждёт меня».", { text: confirming.text || actionLabel(confirming.action) })
            : ""
        }
        confirmLabel={t("Отменить решение")}
        busy={undo.isPending}
        error={dialogError}
        onConfirm={() => {
          if (confirming) undo.mutate(confirming.id);
        }}
        onClose={() => {
          setDialogError(null);
          setConfirming(null);
        }}
      />
    </section>
  );
}
