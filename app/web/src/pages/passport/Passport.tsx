import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Passport as PassportData } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import { ErrorState, InlineError } from "@/components/app";
import { t } from "@/i18n";
import { getPassport, getPassportDraft, qk, startPassportDraft } from "../../api.ts";
import { Block, Loading } from "../project-overview/Block.tsx";
import { PassportDraftCompare } from "./PassportDraft.tsx";
import { PassportField } from "./PassportField.tsx";
import { STALE_MERGED, freshnessText, isEmptyPassport, isStale, type EditableField } from "./text.ts";

const LIST = "m-0 flex list-none flex-col gap-1 p-0";
const NONE = <span className="text-sm text-muted-foreground">{t("не задано")}</span>;

function Text({ value }: { value: string }) {
  return value.trim() ? <p className="m-0 text-sm whitespace-pre-wrap">{value}</p> : NONE;
}

/** Подзаголовок части карточки, справа — подпись. */
function Part({ id, title, note, children }: { id: string; title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div data-part={id} className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-xs text-muted-foreground">{title}</span>
        {note ? <span className="text-xs text-muted-foreground italic">{note}</span> : null}
      </div>
      {children}
    </div>
  );
}

/** Команды проверки и подготовки. */
function Commands({ p }: { p: PassportData }) {
  const rows = [
    [t("Проверка"), p.commands.check],
    [t("Быстрая проверка"), p.commands.check_fast],
    [t("Подготовка"), p.commands.setup],
  ].filter(([, v]) => v);
  return (
    <Part id="commands" title={t("Команды проверки")}>
      {rows.length === 0 ? (
        <span className="text-sm text-muted-foreground">{t("не заданы — задайте в форме проекта")}</span>
      ) : (
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-xs text-muted-foreground">{k}</dt>
              <dd className="m-0 min-w-0">
                <code className="text-xs break-all">{v}</code>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </Part>
  );
}

/** «Готово, когда» и защищённые пути — только чтение, из WORKFLOW.md главной ветки. */
function Workflow({ p }: { p: PassportData }) {
  const w = p.workflow;
  const note = t("из .sheberhana/WORKFLOW.md");
  return (
    <div data-slot="passport-workflow" className="flex flex-col gap-3">
      {!w.exists ? (
        <p className="m-0 text-sm text-muted-foreground">
          {t("Файла .sheberhana/WORKFLOW.md в ветке {branch} нет — «Готово, когда» и защищённые пути не заданы.", {
            branch: w.branch,
          })}
        </p>
      ) : (
        <>
          <Part id="done" title={t("Готово, когда")} note={note}>
            {w.done.length === 0 ? (
              NONE
            ) : (
              <ul className={`${LIST} list-disc pl-5 text-sm`}>
                {w.done.map((d, i) => (
                  <li key={i}>{d}</li>
                ))}
              </ul>
            )}
          </Part>
          <Part id="protected" title={t("Защищённые пути")} note={note}>
            {w.protected.length === 0 ? (
              NONE
            ) : (
              <ul className={`${LIST} flex-row flex-wrap gap-1.5`}>
                {w.protected.map((x) => (
                  <li key={x}>
                    <code className="text-xs">{x}</code>
                  </li>
                ))}
              </ul>
            )}
          </Part>
        </>
      )}
      {w.errors.length > 0 ? (
        <ul data-slot="workflow-errors" className={`${LIST} text-xs text-warning`}>
          {w.errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Паспорт проекта наверху «Сводки»: что идёт в каждое задание агента, правка на месте и черновик от модели. */
export function Passport({ pid }: { pid: number }) {
  const client = useQueryClient();
  const q = useQuery({ queryKey: qk.passport(pid), queryFn: () => getPassport(pid) });
  const hasDraft = q.data?.has_draft === true;
  // черновик меняется только отсюда (запуск, применение, отклонение) — перечитывать его незачем
  const draft = useQuery({
    queryKey: qk.passportDraft(pid),
    queryFn: () => getPassportDraft(pid),
    enabled: hasDraft,
    staleTime: Infinity,
  });
  const [editing, setEditing] = useState<EditableField | null>(null);
  const [fill, setFill] = useState(false);
  const run = useMutation({
    mutationFn: () => startPassportDraft(pid),
    onSuccess: (d) => {
      client.setQueryData(qk.passportDraft(pid), d);
      client.setQueryData<PassportData>(qk.passport(pid), (p) => (p ? { ...p, has_draft: true } : p));
    },
  });

  if (q.isError) {
    return (
      <Block id="passport" title={t("Паспорт проекта")}>
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      </Block>
    );
  }
  if (!q.data) {
    return (
      <Block id="passport" title={t("Паспорт проекта")}>
        <Loading />
      </Block>
    );
  }
  const p = q.data;
  const empty = isEmptyPassport(p);

  const runButton = (
    <Button size="sm" variant="outline" onClick={() => run.mutate()} disabled={run.isPending}>
      {run.isPending ? t("Модель читает репозиторий…") : t("Черновик от модели")}
    </Button>
  );
  const running = run.isPending ? (
    <p role="status" data-slot="draft-running" className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner aria-hidden="true" /> {t("Модель читает репозиторий и составляет черновик — это может занять несколько минут.")}
    </p>
  ) : null;
  const draftView = hasDraft ? (
    draft.isError ? (
      <ErrorState title={t("Не удалось загрузить черновик")}error={draft.error} onRetry={() => void draft.refetch()} />
    ) : draft.data ? (
      <PassportDraftCompare key={draft.data.created} pid={pid} passport={p} draft={draft.data} />
    ) : (
      <Loading />
    )
  ) : null;
  const field = (f: EditableField, view: ReactNode) => (
    <PassportField
      pid={pid}
      passport={p}
      field={f}
      editing={editing === f}
      onEdit={() => setEditing(f)}
      onClose={() => setEditing(null)}
    >
      {view}
    </PassportField>
  );

  const fresh = (
    <span data-slot="passport-freshness" className="text-muted-foreground">
      {freshnessText(p)}
    </span>
  );

  if (empty && !fill && editing === null && !hasDraft) {
    return (
      <Card className="gap-0 py-3">
        <CardContent className="px-4">
          <Block id="passport" title={t("Паспорт проекта")} aside={fresh}>
            <div data-slot="passport-empty" className="flex flex-col gap-3 rounded-md border border-dashed border-border p-4">
              <p className="m-0 text-sm">
                {t(
                  "Паспорт пуст. Описание, стек, цель и правила из паспорта идут в каждое задание агента — без них исполнители угадывают, что за проект и как в нём принято работать.",
                )}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  onClick={() => {
                    setFill(true);
                    setEditing("description");
                  }}
                >
                  {t("Заполнить")}
                </Button>
                {runButton}
              </div>
              {running}
              <InlineError error={run.error} title={t("Черновик не составлен")} />
            </div>
          </Block>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="gap-0 py-3">
      <CardContent className="px-4">
        <Block id="passport" title={t("Паспорт проекта")} aside={fresh}>
          {isStale(p) && !hasDraft && !run.isPending ? (
            <div
              role="status"
              data-slot="passport-stale"
              className="flex flex-wrap items-center gap-2 rounded-md border border-warning/60 bg-warning/10 px-3 py-1.5 text-sm text-warning"
            >
              <span>
                {empty
                  ? t("Обновить паспорт: он пуст, агенты получают задание без описания проекта.")
                  : t("Обновить паспорт: с последней правки влито больше {n} задач.", { n: STALE_MERGED })}
              </span>
              <span className="ml-auto">{runButton}</span>
            </div>
          ) : null}
          {running}
          <InlineError error={run.error} title={t("Черновик не составлен")} />
          {draftView}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-3">
              {field("description", <Text value={p.description} />)}
              {field(
                "stack",
                p.stack.length === 0 ? (
                  NONE
                ) : (
                  <ul className={`${LIST} flex-row flex-wrap gap-1.5`} data-slot="passport-stack">
                    {p.stack.map((s) => (
                      <li key={s}>
                        <Badge variant="secondary">{s}</Badge>
                      </li>
                    ))}
                  </ul>
                ),
              )}
              {field("goal", <Text value={p.goal} />)}
              {field("rules", <Text value={p.rules} />)}
              {field(
                "links",
                p.links.length === 0 ? (
                  NONE
                ) : (
                  <ul className={LIST}>
                    {p.links.map((l) => (
                      <li key={l.url} className="text-sm">
                        <a href={l.url} target="_blank" rel="noreferrer">
                          {l.label}
                        </a>
                      </li>
                    ))}
                  </ul>
                ),
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-3">
              <Commands p={p} />
              <Workflow p={p} />
              <Part id="conflict-zones" title={t("Конфликтные зоны")}>
                {p.conflict_zones.length === 0 ? (
                  NONE
                ) : (
                  <ul className={`${LIST} flex-row flex-wrap gap-1.5`}>
                    {p.conflict_zones.map((z) => (
                      <li key={z}>
                        <code className="text-xs">{z}</code>
                      </li>
                    ))}
                  </ul>
                )}
              </Part>
              {!hasDraft && !isStale(p) ? <div>{runButton}</div> : null}
            </div>
          </div>
        </Block>
      </CardContent>
    </Card>
  );
}
