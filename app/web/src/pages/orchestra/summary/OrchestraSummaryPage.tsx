import { useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import type { Agent, OrchestraDetail, OrchestraRole, OrchestraTeamModel } from "@sheberhana/shared";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState, ErrorState, InlineError, LoadingState, Page, PageHeader } from "@/components/app";
import { t } from "@/i18n";
import { ApiError, getOrchestra, listAgents, qk } from "../../../api.ts";
import { LinkedMarkdown } from "../../../markdown/LinkedMarkdown.tsx";
import { OrchestraStatusBadge, orchestraUrl, orchestrasUrl } from "../labels.tsx";
import { ResultTasks } from "../detail/result/ResultTasks.tsx";
import { AddRoleForm } from "../detail/team/AddRoleForm.tsx";
import { RoleEditor } from "../detail/team/RoleEditor.tsx";
import { PHASE_LABEL, firstLine } from "../detail/team/team-rules.ts";
import { BuildCompare } from "./BuildCompare.tsx";
import { RebuildPanel } from "./RebuildPanel.tsx";
import { SwarmLaunch } from "./SwarmLaunch.tsx";
import { summaryAccess } from "./summary-rules.ts";

function Section({ part, title, children }: { part: string; title: string; children: ReactNode }) {
  const headId = `summary-${part}-title`;
  return (
    <section data-part={part} aria-labelledby={headId} className="flex min-w-0 flex-col gap-2">
      <h2 id={headId} className="m-0 text-sm font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Doc({ pid, text, empty }: { pid: number; text: string; empty: string }) {
  return text.trim() ? (
    <LinkedMarkdown pid={pid} text={text} />
  ) : (
    <p className="m-0 text-sm text-muted-foreground">{empty}</p>
  );
}

function modelOf(agent: Agent | undefined): OrchestraTeamModel | null {
  return agent && agent.model ? { engine: agent.engine, id: agent.model } : null;
}

/** Роль команды: название, часть, модель, первая строка инструкции; при правке — `RoleEditor` под карточкой. */
function RoleItem({
  orchestraId,
  role,
  model,
  editable,
}: {
  orchestraId: number;
  role: OrchestraRole;
  model: OrchestraTeamModel | null;
  editable: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li data-role={role.key} className="flex flex-col gap-3 rounded-md border border-border bg-card p-3 text-card-foreground">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium [overflow-wrap:anywhere]">{role.title}</span>
          <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {PHASE_LABEL[role.phase]} · {model ? `${model.engine} · ${model.id}` : t("модель не назначена")}
          </span>
          <span className="text-sm [overflow-wrap:anywhere]">{firstLine(role.instruction)}</span>
        </div>
        {editable ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={open}
            aria-label={open ? t("Свернуть правку роли {title}", { title: role.title }) : t("Править роль {title}", { title: role.title })}
            onClick={() => setOpen(!open)}
          >
            {open ? t("Свернуть") : t("Править")}
          </Button>
        ) : null}
      </div>
      {editable && open ? (
        <RoleEditor
          key={`${role.id}-${role.instruction}-${role.phase}-${role.agent_id ?? ""}`}
          orchestraId={orchestraId}
          role={role}
          model={model}
          onSaved={() => setOpen(false)}
          onRemoved={() => setOpen(false)}
        />
      ) : null}
    </li>
  );
}

function Team({ detail, editable }: { detail: OrchestraDetail; editable: boolean }) {
  const [adding, setAdding] = useState(false);
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const id = detail.orchestra.id;
  return (
    <Section part="team" title={t("Команда")}>
      {agents.isError ? <InlineError error={agents.error} title={t("Модели ролей не загрузились")} /> : null}
      {detail.roles.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Ролей нет.")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {detail.roles.map((r) => (
            <RoleItem
              key={r.key}
              orchestraId={id}
              role={r}
              model={modelOf(agents.data?.find((a) => a.id === r.agent_id))}
              editable={editable}
            />
          ))}
        </ul>
      )}
      {editable ? (
        adding ? (
          <div data-part="add-role" className="flex flex-col gap-2 rounded-md border border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="m-0 text-sm font-semibold">{t("Новая роль")}</h3>
              <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>
                {t("Отмена")}
              </Button>
            </div>
            <AddRoleForm orchestraId={id} onAdded={() => setAdding(false)} />
          </div>
        ) : (
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}>
              {t("Добавить роль")}
            </Button>
          </div>
        )
      ) : null}
    </Section>
  );
}

function SummaryBody({ pid, detail }: { pid: number; detail: OrchestraDetail }) {
  const { orchestra, build, result } = detail;
  const access = summaryAccess(detail);
  return (
    <Page
      header={
        <PageHeader
          meta={
            <>
              <OrchestraStatusBadge status={orchestra.status} />
              <span data-part="build" className="tabular-nums">
                {t("Сборка {n}", { n: build.number })}
              </span>
            </>
          }
          actions={
            <Button asChild variant="outline">
              <Link to={orchestraUrl(pid, orchestra.id)}>{t("К оркестру")}</Link>
            </Button>
          }
        />
      }
    >
      <p data-part="goal" className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <span className="text-muted-foreground">{t("Цель: ")}</span>
        {orchestra.goal}
      </p>
      {access.note ? (
        <Alert data-part="view-only">
          <AlertDescription>{access.note}</AlertDescription>
        </Alert>
      ) : null}
      {result.state === "running" ? (
        <p data-part="result-running" aria-live="polite" className="m-0 flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner /> {t("собираю итог…")}
        </p>
      ) : null}
      {result.state === "failed" ? (
        <Alert variant="destructive" data-part="result-failed">
          <AlertDescription>{t("Итог не собрался: {reason}", { reason: result.error || t("причина не указана.") })}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <Section part="spec" title={t("ТЗ")}>
            <Doc pid={pid} text={build.spec} empty={t("ТЗ пока нет.")} />
          </Section>
          <Section part="contract" title={t("Контракт")}>
            <Doc pid={pid} text={build.contract} empty={t("Контракта пока нет.")} />
          </Section>
          <Section part="tasks" title={t("Задачи")}>
            {result.plan_id !== null ? (
              <ResultTasks pid={pid} planId={result.plan_id} mainId={orchestra.main_task_id} />
            ) : (
              <p className="m-0 text-sm text-muted-foreground">{t("Задачи появятся, когда итог соберётся в план.")}</p>
            )}
          </Section>
        </div>
        <div className="flex min-w-0 flex-col gap-6">
          <Team detail={detail} editable={access.edit} />
          {access.rebuild ? <RebuildPanel pid={pid} detail={detail} /> : null}
          {access.launch ? <SwarmLaunch pid={pid} detail={detail} /> : null}
        </div>
      </div>

      <BuildCompare pid={pid} detail={detail} />
    </Page>
  );
}

/**
 * Экран итога (`/p/:pid/orchestras/:id/summary`) — последняя сборка: ТЗ, контракт, задачи, команда с правкой,
 * «Пересобрать чат» и «Запустить рой», сравнение сборок. Вне доступных статусов — только просмотр с пояснением.
 */
export function OrchestraSummaryPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = Number(params.id);
  const q = useQuery({ queryKey: qk.orchestra(id), queryFn: () => getOrchestra(id), enabled: id > 0 });

  if (!(pid > 0 && id > 0) || (q.isError && q.error instanceof ApiError && q.error.status === 404)) {
    return (
      <Page header={<PageHeader title={t("Оркестр не найден")} />}>
        <EmptyState
          title={t("Оркестр не найден")}
          action={
            <Button asChild variant="outline">
              <Link to={orchestrasUrl(pid)}>{t("К списку оркестров")}</Link>
            </Button>
          }
        />
      </Page>
    );
  }
  if (q.isPending) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState />
      </Page>
    );
  }
  if (q.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={q.error} title={t("Итог не загрузился")} onRetry={() => void q.refetch()} />
      </Page>
    );
  }
  return <SummaryBody pid={pid} detail={q.data} />;
}
