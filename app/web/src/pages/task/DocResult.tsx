import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isDocArea } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { InlineError, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { Markdown } from "../../markdown/Markdown.tsx";
import { qk } from "../../api.ts";
import { approveTask } from "../../api/tasks.ts";
import { getTaskPanel, taskPanelKeys } from "../../api/task-panel.ts";
import { useTaskDocument } from "./doc-api.ts";

export interface DocResultProps {
  pid: number;
  task: { id: string; area: string; status: string };
  /** Свёрнутый предпросмотр (карточка чата): текст в рамке с прокруткой. */
  compact?: boolean;
}

/** Итог линзы-редактора: число находок последнего круга; нет кругов — `null`. */
function useEditorFindings(pid: number, id: string, enabled: boolean): number | null {
  const q = useQuery({ queryKey: taskPanelKeys.taskPanel(pid, id), queryFn: () => getTaskPanel(pid, id), enabled });
  const rounds = q.data?.checks?.lenses.rounds ?? [];
  const last = rounds[rounds.length - 1];
  return last ? last.findings : null;
}

/**
 * Результат документной задачи (TEXT, MARKETING): текст документа, путь файла, итог редактора и кнопка «Принять»
 * (только в review). Для остальных областей не рисует ничего.
 */
export function DocResult({ pid, task, compact = false }: DocResultProps) {
  const doc = isDocArea(task.area);
  const review = task.status === "review";
  const client = useQueryClient();
  const q = useTaskDocument(pid, task.id, doc);
  const findings = useEditorFindings(pid, task.id, doc && review);
  const approve = useMutation({
    mutationFn: async () => {
      // одно нажатие — одно принятие, без диалога
      await approveTask(pid, task.id);
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: qk.task(pid, task.id) }),
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
        client.invalidateQueries({ queryKey: ["chat-links"] }),
      ]),
  });
  if (!doc) return null;

  let body;
  if (q.isPending) body = <LoadingState />;
  else if (q.isError) body = <InlineError error={q.error} title={t("Не удалось загрузить документ")} />;
  else if (!q.data.ready || q.data.markdown.trim() === "") {
    body = (
      <p data-part="doc-pending" className="m-0 text-xs text-muted-foreground">
        {t("Документ ещё пишется")}
      </p>
    );
  } else {
    body = (
      <div
        data-part="doc-text"
        className={compact ? "max-h-40 overflow-auto rounded-md border bg-muted/30 p-2 text-xs" : "rounded-md border p-3"}
      >
        <Markdown text={q.data.markdown} />
      </div>
    );
  }
  const ready = q.data?.ready === true && q.data.markdown.trim() !== "";

  return (
    <section data-part="doc-result" aria-label={t("Документ")} className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{t("Документ")}</span>
        {q.data ? <code data-part="doc-path" className="font-mono">{q.data.path}</code> : null}
        {findings !== null ? (
          <span data-part="doc-findings" className="ml-auto">
            {findings === 0 ? t("Редактор: замечаний нет") : t("Редактор: находок {n}", { n: findings })}
          </span>
        ) : null}
      </div>
      {body}
      {review && ready ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={approve.isPending}
            aria-busy={approve.isPending || undefined}
            onClick={() => {
              try {
                approve.mutate();
              } catch {
                // ошибка уйдёт в approve.error
              }
            }}
          >
            {approve.isPending ? <Spinner aria-hidden="true" role="presentation" className="size-3.5" /> : null}
            {t("Принять")}
          </Button>
          {approve.error ? <InlineError error={approve.error} title={t("Не удалось принять")} /> : null}
        </div>
      ) : null}
    </section>
  );
}
