import { useMutation, useQuery } from "@tanstack/react-query";
import { TriangleAlertIcon } from "lucide-react";
import { getProject, getProjectWorkflow, inspectProject, qk } from "../../api.ts";
import { EmptyState, ErrorState, InlineError, LoadingState } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Markdown } from "../../markdown/Markdown.tsx";
import { WorkflowDraft } from "../projects/WorkflowDraft.tsx";
import { Block } from "./Block.tsx";
import { t, tNodes } from "@/i18n";

const HOOKS = [
  { key: "before_run", label: t("Перед запуском агента (before_run)") },
  { key: "after_done", label: t("После закрытия, до проверки (after_done)") },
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
  if (!query.data) return <LoadingState text={t("Загрузка правил…")} />;
  const { path, branch, exists, workflow, errors } = query.data;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {errors.length ? (
        <Alert variant="destructive">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertTitle>{t("Файл правил разобран с ошибками")}</AlertTitle>
          <AlertDescription>
            <ul className="m-0 list-disc pl-5 break-words">
              {errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
            <p className="m-0">{t("Разобранная часть правил действует.")}</p>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <p className={MUTED}>
          {tNodes("{path} · ветка {branch}", {
            path: (
              <span key="path" className="font-mono text-xs break-all">
                {path}
              </span>
            ),
            branch,
          })}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
        >
          {query.isFetching ? t("Обновление…") : t("Обновить")}
        </Button>
      </div>
      {!exists || !workflow ? (
        <>
          <EmptyState
            title={exists ? t("Правила не прочитаны") : t("Правил нет")}
            description={
              exists
                ? t("Файл есть, но разобрать его не удалось — исправьте ошибки выше.")
                : t("В главной ветке нет файла правил. Сайт в репозиторий не пишет: файл кладёте вы или отдельная задача.")
            }
            action={
              exists ? undefined : (
                <Button type="button" variant="outline" disabled={draft.isPending} onClick={() => draft.mutate()}>
                  {draft.isPending ? t("Готовим черновик…") : t("Предложить черновик")}
                </Button>
              )
            }
          />
          <InlineError error={draft.error} />
          {draft.data?.workflow_draft !== undefined ? (
            <WorkflowDraft key={draft.data.workflow_draft} text={draft.data.workflow_draft} />
          ) : draft.isSuccess ? (
            <p className={MUTED}>{t("Сервис не предложил черновик. Возможно, файл уже появился — обновите правила.")}</p>
          ) : null}
        </>
      ) : (
        <>
          <Block id="workflow-done" title={t("Определение готовности")}>
            <Items items={workflow.done} />
          </Block>
          <Block id="workflow-protected" title={t("Защищённые пути")}>
            <Items items={workflow.protected} mono />
          </Block>
          <Block id="workflow-hooks" title={t("Хуки")}>
            <dl className="m-0 flex flex-col gap-2">
              {HOOKS.map(({ key, label }) => (
                <div key={key} className="flex min-w-0 flex-col gap-0.5">
                  <dt className="text-sm text-muted-foreground">{label}</dt>
                  <dd className="m-0 font-mono text-xs break-words whitespace-pre-wrap">
                    {workflow.hooks[key] || <span className="font-sans text-sm text-muted-foreground">{t("Не задан")}</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </Block>
          <Block id="workflow-text" title={t("Текст правил")}>
            {workflow.text.trim() ? <Markdown text={workflow.text} /> : <p className={MUTED}>{t("Текст не задан")}</p>}
          </Block>
        </>
      )}
    </div>
  );
}

function Items({ items, mono }: { items: string[]; mono?: boolean }) {
  if (!items.length) return <p className={MUTED}>{t("Не заданы")}</p>;
  return (
    <ul className={`m-0 list-disc pl-5 text-sm break-words ${mono ? "font-mono text-xs" : ""}`}>
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}
