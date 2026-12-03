import { useMutation, useQuery } from "@tanstack/react-query";
import { TriangleAlertIcon } from "lucide-react";
import { getProject, getProjectWorkflow, inspectProject, qk } from "../../api.ts";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Markdown } from "../../markdown/Markdown.tsx";
import { WorkflowDraft } from "../projects/WorkflowDraft.tsx";
import { Block } from "./Block.tsx";

const HOOKS = [
  { key: "before_run", label: "Перед запуском агента (before_run)" },
  { key: "after_done", label: "После закрытия, до проверки (after_done)" },
] as const;

const MUTED = "m-0 text-sm text-muted-foreground";

/** Вкладка «Правила»: что сервис прочитал из `.sheberhana/WORKFLOW.md` главной ветки. Сайт файл не пишет. */
export function Workflow({ pid }: { pid: number }) {
  const query = useQuery({ queryKey: qk.projectWorkflow(pid), queryFn: () => getProjectWorkflow(pid) });
  // Черновик отдаёт осмотр папки проекта — тот же, что в мастере подключения.
  const draft = useMutation({
    mutationFn: async () => inspectProject((await getProject(pid)).path),
  });

  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <LoadingState text="Загрузка правил…" />;
  const { path, branch, exists, workflow, errors } = query.data;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {errors.length ? (
        <Alert variant="destructive">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertTitle>Файл правил разобран с ошибками</AlertTitle>
          <AlertDescription>
            <ul className="m-0 list-disc pl-5 break-words">
              {errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
            <p className="m-0">Разобранная часть правил действует.</p>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <p className={MUTED}>
          <span className="font-mono text-xs break-all">{path}</span> · ветка {branch}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
        >
          {query.isFetching ? "Обновление…" : "Обновить"}
        </Button>
      </div>
      {!exists || !workflow ? (
        <>
          <EmptyState
            title={exists ? "Правила не прочитаны" : "Правил нет"}
            description={
              exists
                ? "Файл есть, но разобрать его не удалось — исправьте ошибки выше."
                : "В главной ветке нет файла правил. Сайт в репозиторий не пишет: файл кладёте вы или отдельная задача."
            }
            action={
              exists ? undefined : (
                <Button type="button" variant="outline" disabled={draft.isPending} onClick={() => draft.mutate()}>
                  {draft.isPending ? "Готовим черновик…" : "Предложить черновик"}
                </Button>
              )
            }
          />
          <InlineError error={draft.error} />
          {draft.data?.workflow_draft !== undefined ? (
            <WorkflowDraft key={draft.data.workflow_draft} text={draft.data.workflow_draft} />
          ) : draft.isSuccess ? (
            <p className={MUTED}>Сервис не предложил черновик. Возможно, файл уже появился — обновите правила.</p>
          ) : null}
        </>
      ) : (
        <>
          <Block id="workflow-done" title="Определение готовности">
            <Items items={workflow.done} />
          </Block>
          <Block id="workflow-protected" title="Защищённые пути">
            <Items items={workflow.protected} mono />
          </Block>
          <Block id="workflow-hooks" title="Хуки">
            <dl className="m-0 flex flex-col gap-2">
              {HOOKS.map(({ key, label }) => (
                <div key={key} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="m-0 font-mono text-xs break-words whitespace-pre-wrap">
                    {workflow.hooks[key] || <span className="font-sans text-sm text-muted-foreground">Не задан</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </Block>
          <Block id="workflow-text" title="Текст правил">
            {workflow.text.trim() ? <Markdown text={workflow.text} /> : <p className={MUTED}>Текст не задан</p>}
          </Block>
        </>
      )}
    </div>
  );
}

function Items({ items, mono }: { items: string[]; mono?: boolean }) {
  if (!items.length) return <p className={MUTED}>Не заданы</p>;
  return (
    <ul className={`m-0 list-disc pl-5 text-sm break-words ${mono ? "font-mono text-xs" : ""}`}>
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}
