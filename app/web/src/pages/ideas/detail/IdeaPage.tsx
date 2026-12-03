import { useState, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ArchiveIcon } from "lucide-react";
import type { Idea, OrchestraDetail, PlanDetail, Task } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, StatusBadge, TaskId } from "@/components/app";
import { getOrchestra, getPlan, listIdeas, listRuns, qk } from "../../../api.ts";
import { money } from "../../../format.ts";
import { LinkedMarkdown } from "../../../markdown/LinkedMarkdown.tsx";
import { chatUrl } from "../../chats/labels.ts";
import { LocalGraph } from "../../kb-graph/LocalGraph.tsx";
import { taskUrl } from "../../dashboard/labels.tsx";
import { OrchestraStatusBadge, orchestraUrl } from "../../orchestra/labels.tsx";
import { PlanWidth, planTitle, planUrl } from "../../plans/labels.tsx";
import { PlanDoneBadge, planHint } from "../../plans/detail/PlanDoneBadge.tsx";
import { ArchiveIdeaDialog, UnarchiveIdeaButton } from "../IdeasPage.tsx";
import { ideaArchivedLine, ideaBadge } from "../labels.ts";
import {
  IDEA_TABS,
  ideaDefaultTab,
  ideaNow,
  ideaTabsOn,
  leftReason,
  liveTasks,
  runsCost,
  splitResult,
  type IdeaTab,
} from "./idea-page-rules.ts";

/** «Что сейчас»: одна фраза и одна главная кнопка. */
function NowBlock({ idea, tasks }: { idea: Idea; tasks: Task[] | null }) {
  const now = ideaNow(idea, tasks);
  const waiting = idea.waiting !== null;
  return (
    <section
      data-part="now"
      data-waiting={waiting || undefined}
      aria-labelledby="idea-now-title"
      className="flex flex-col gap-2 rounded-md border border-primary/40 bg-primary/5 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 id="idea-now-title" className="m-0 text-sm font-semibold">
          Что сейчас
        </h2>
        <p className="m-0 text-sm [overflow-wrap:anywhere]">{now.text}</p>
      </div>
      <Button asChild className="shrink-0">
        <Link to={now.to} className="text-primary-foreground! no-underline">
          {now.label}
        </Link>
      </Button>
    </section>
  );
}

type Detail<T> = { data: T | undefined; isPending: boolean; isError: boolean; error: Error | null; refetch: () => unknown };

/** Загрузка / ошибка части страницы; данные — в `children`. */
function Part<T>({ q, title, children }: { q: Detail<T>; title: string; children: (d: T) => ReactNode }) {
  if (q.isError) return <ErrorState error={q.error} title={title} onRetry={() => void q.refetch()} />;
  if (q.isPending || q.data === undefined) return <LoadingState rows={2} />;
  return <>{children(q.data)}</>;
}

function TalkCard({ kind, id, url, q }: { kind: "chat" | "orchestra"; id: number; url: string; q: Detail<OrchestraDetail> }) {
  const label = kind === "chat" ? "Чат" : "Оркестр";
  return (
    <Card data-part={`talk-${kind}`}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <Link to={url} className="underline-offset-4 hover:underline">
            {label} №{id}
          </Link>
          {q.data ? <OrchestraStatusBadge status={q.data.orchestra.status} /> : null}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Part q={q} title={`${label} не загрузился`}>
          {(d) => {
            const last = d.messages.at(-1);
            return (
              <div className="flex flex-col gap-1 text-sm">
                <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  <span className="text-muted-foreground">Цель: </span>
                  {d.orchestra.goal}
                </p>
                {d.roles.length > 0 ? (
                  <p className="m-0 text-muted-foreground">Роли: {d.roles.map((r) => r.title).join(", ")}</p>
                ) : null}
                {last ? (
                  <p className="m-0 line-clamp-3 [overflow-wrap:anywhere]" data-part="last">
                    <span className="text-muted-foreground">{d.roles.find((r) => r.key === last.author)?.title ?? last.author}: </span>
                    {last.text}
                  </p>
                ) : (
                  <p className="m-0 text-muted-foreground">Сообщений пока нет.</p>
                )}
                <p className="m-0 text-xs text-muted-foreground tabular-nums">
                  сообщений: {d.messages.length} · расход {money(d.spent_total)}
                </p>
              </div>
            );
          }}
        </Part>
      </CardContent>
    </Card>
  );
}

function SummaryTab({ pid, idea, chat, orch }: { pid: number; idea: Idea; chat: Detail<OrchestraDetail> | null; orch: Detail<OrchestraDetail> | null }) {
  const src = orch?.data?.build.summary.trim() ? orch : chat;
  if (!src) return <EmptyState title="Итога нет" description="У этой идеи не было обсуждения — сразу план." />;
  const url = src === orch && idea.links.orchestra !== null ? orchestraUrl(pid, idea.links.orchestra) : chatUrl(pid, idea.links.chat ?? 0);
  return (
    <Part q={src} title="Итог не загрузился">
      {(d) =>
        d.build.summary.trim() ? (
          <div className="flex flex-col gap-2" data-part="summary">
            <LinkedMarkdown pid={pid} text={d.build.summary} />
            <Link to={url} className="text-sm underline underline-offset-4">
              Открыть обсуждение
            </Link>
          </div>
        ) : (
          <EmptyState title="Итога пока нет" description="Итог появится, когда роли закончат обсуждение." />
        )
      }
    </Part>
  );
}

function PlanTab({ pid, plan }: { pid: number; plan: Detail<PlanDetail> }) {
  return (
    <Part q={plan} title="План не загрузился">
      {(p) => (
        <Card data-part="plan">
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              <Link to={planUrl(pid, p.id)} className="underline-offset-4 hover:underline">
                План №{p.id}
              </Link>
              <PlanDoneBadge plan={p} />
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-1 text-sm">
            <p className="m-0 font-medium [overflow-wrap:anywhere]">{planTitle(p)}</p>
            <p className="m-0 text-muted-foreground" data-part="plan-hint">
              {planHint(p)}
            </p>
            <p className="m-0 text-xs text-muted-foreground tabular-nums">
              задач: {liveTasks(p.tasks).length}
              {p.usage ? ` · lead ${money(p.usage.cost_usd)}` : ""}
            </p>
            <PlanWidth detail={p} className="pt-1" />
          </CardContent>
        </Card>
      )}
    </Part>
  );
}

function TaskList({ pid, tasks, reason = false, label }: { pid: number; tasks: Task[]; reason?: boolean; label: string }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label={label}>
      {tasks.map((t) => (
        <li key={t.id} data-task={t.id} className="flex min-w-0 flex-col gap-0.5 text-sm sm:flex-row sm:items-baseline sm:gap-3">
          <Link to={taskUrl(pid, t.id)} className="shrink-0 underline-offset-4 hover:underline" title={t.title}>
            <TaskId id={t.id} />
          </Link>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t.title}</span>
          {reason ? (
            <span className="text-xs text-muted-foreground" data-part="reason">
              {leftReason(t)}
            </span>
          ) : t.merged ? (
            <Badge variant="secondary" className="text-muted-foreground" data-part="merged">
              влита
            </Badge>
          ) : (
            <StatusBadge status={t.status} />
          )}
        </li>
      ))}
    </ul>
  );
}

function TasksTab({ pid, plan }: { pid: number; plan: Detail<PlanDetail> }) {
  return (
    <Part q={plan} title="Задачи не загрузились">
      {(p) => {
        const list = liveTasks(p.tasks);
        if (list.length === 0) return <EmptyState title="В плане нет задач" />;
        return <TaskList pid={pid} tasks={list} label="Задачи плана" />;
      }}
    </Part>
  );
}

function CostRow({ label, value, part }: { label: string; value: number | null; part: string }) {
  return (
    <div className="flex justify-between gap-4" data-part={part}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 tabular-nums">{value === null ? "…" : money(value)}</dd>
    </div>
  );
}

function ResultTab({
  pid,
  idea,
  chat,
  orch,
  plan,
}: {
  pid: number;
  idea: Idea;
  chat: Detail<OrchestraDetail> | null;
  orch: Detail<OrchestraDetail> | null;
  plan: Detail<PlanDetail> | null;
}) {
  const tasks = plan?.data ? liveTasks(plan.data.tasks) : [];
  const runs = useQueries({
    queries: tasks.map((t) => ({ queryKey: qk.runs(pid, t.id), queryFn: () => listRuns(pid, t.id) })),
  });
  const runsReady = runs.every((r) => r.data !== undefined);
  const runsFailed = runs.find((r) => r.isError);
  const cost = runsCost(runs.flatMap((r) => r.data ?? []));
  const split = splitResult(plan?.data?.tasks ?? []);

  return (
    <div className="flex flex-col gap-4" data-part="result">
      {plan ? (
        <Part q={plan} title="Задачи не загрузились">
          {() => (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <section aria-labelledby="idea-merged" className="flex flex-col gap-2" data-part="merged-list">
                <h3 id="idea-merged" className="m-0 text-sm font-semibold">
                  Влито <span className="font-normal text-muted-foreground tabular-nums">{split.merged.length}</span>
                </h3>
                {split.merged.length > 0 ? (
                  <TaskList pid={pid} tasks={split.merged} label="Влито" />
                ) : (
                  <p className="m-0 text-sm text-muted-foreground">Пока ничего не влито.</p>
                )}
              </section>
              <section aria-labelledby="idea-left" className="flex flex-col gap-2" data-part="left-list">
                <h3 id="idea-left" className="m-0 text-sm font-semibold">
                  Не вошло <span className="font-normal text-muted-foreground tabular-nums">{split.left.length}</span>
                </h3>
                {split.left.length > 0 ? (
                  <TaskList pid={pid} tasks={split.left} reason label="Не вошло" />
                ) : (
                  <p className="m-0 text-sm text-muted-foreground">Всё вошло.</p>
                )}
              </section>
            </div>
          )}
        </Part>
      ) : (
        <EmptyState title="Плана нет" description="Результат появится, когда по идее будут влиты задачи." />
      )}

      <section aria-labelledby="idea-cost" className="flex flex-col gap-2" data-part="cost">
        <h3 id="idea-cost" className="m-0 text-sm font-semibold">
          Цена
        </h3>
        <dl className="m-0 flex max-w-sm flex-col gap-1 text-sm">
          {chat ? <CostRow label="Чат" part="cost-chat" value={chat.data?.spent_total ?? null} /> : null}
          {orch ? <CostRow label="Оркестр" part="cost-orchestra" value={orch.data?.spent_total ?? null} /> : null}
          {plan ? <CostRow label="Lead (план)" part="cost-lead" value={plan.data ? (plan.data.usage?.cost_usd ?? 0) : null} /> : null}
          {plan ? <CostRow label="Задачи" part="cost-tasks" value={runsReady ? cost.tasks : null} /> : null}
          {plan ? <CostRow label="Проверки" part="cost-checks" value={runsReady ? cost.checks : null} /> : null}
          <div className="flex justify-between gap-4 border-t pt-1 font-medium" data-part="cost-total">
            <dt>Всего</dt>
            <dd className="m-0 tabular-nums">{money(idea.cost_total)}</dd>
          </div>
        </dl>
        {runsFailed ? <ErrorState error={runsFailed.error} title="Расход задач не загрузился" onRetry={() => void runsFailed.refetch()} /> : null}
      </section>
    </div>
  );
}

function IdeaBody({ idea }: { idea: Idea }) {
  const pid = idea.project_id;
  const { chat: chatId, orchestra: orchId, plan: planId } = idea.links;
  const chatQ = useQuery({ queryKey: qk.orchestra(chatId ?? 0), queryFn: () => getOrchestra(chatId!), enabled: chatId !== null });
  const orchQ = useQuery({ queryKey: qk.orchestra(orchId ?? 0), queryFn: () => getOrchestra(orchId!), enabled: orchId !== null });
  const planQ = useQuery({ queryKey: qk.plan(pid, planId ?? 0), queryFn: () => getPlan(pid, planId!), enabled: planId !== null });
  const chat = chatId !== null ? chatQ : null;
  const orch = orchId !== null ? orchQ : null;
  const plan = planId !== null ? planQ : null;

  const on = ideaTabsOn(idea);
  const [picked, setPicked] = useState<IdeaTab | null>(null);
  const tab = picked !== null && on[picked] ? picked : ideaDefaultTab(idea);
  const badge = ideaBadge(idea);
  const archivedLine = ideaArchivedLine(idea);
  const [archiving, setArchiving] = useState(false);
  const graphCenter = chatId !== null ? `idea:${chatId}` : planId !== null ? `plan:${planId}` : null;

  return (
    <Page
      header={
        <PageHeader
          object={idea.title}
          actions={
            archivedLine ? null : (
              <Button variant="outline" onClick={() => setArchiving(true)} data-part="archive">
                <ArchiveIcon />
                В архив
              </Button>
            )
          }
          meta={
            <>
              <Badge variant="outline" className="text-muted-foreground" data-part="project">
                {idea.project_name}
              </Badge>
              <Badge variant={badge.tone === "failed" ? "destructive" : badge.tone === "attention" ? "default" : "secondary"} data-part="badge">
                {badge.text}
              </Badge>
              <span className="tabular-nums" title="Полная цена: чат, оркестр, план и задачи">
                {money(idea.cost_total)}
              </span>
            </>
          }
        />
      }
    >
      <div className="flex flex-col gap-4 text-ui">
        {archivedLine ? (
          <section
            data-part="archived"
            aria-label="Идея в архиве"
            className="flex flex-col gap-2 rounded-md border bg-muted/50 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
          >
            <p className="m-0 text-sm">
              <span className="font-semibold">{archivedLine}</span>
              <span className="text-muted-foreground"> — её нет в списке идей и в «Ждёт меня». Чат, план, задачи и расход сохранены.</span>
            </p>
            <UnarchiveIdeaButton idea={idea} size="default" />
          </section>
        ) : null}
        <NowBlock idea={idea} tasks={plan?.data?.tasks ?? null} />
        <Tabs value={tab} onValueChange={(v) => setPicked(v as IdeaTab)}>
          <TabsList aria-label="Этапы идеи" className="max-w-full flex-wrap h-auto">
            {IDEA_TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id} disabled={!on[t.id]} data-tab={t.id} title={on[t.id] ? undefined : "Идея ещё не дошла до этого этапа"}>
                {t.title}
                {t.id === "tasks" && idea.tasks_total > 0 ? (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {idea.tasks_merged}/{idea.tasks_total}
                  </span>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="talk" className="flex flex-col gap-3 pt-2">
            {chat && chatId !== null ? <TalkCard kind="chat" id={chatId} url={chatUrl(pid, chatId)} q={chat} /> : null}
            {orch && orchId !== null ? <TalkCard kind="orchestra" id={orchId} url={orchestraUrl(pid, orchId)} q={orch} /> : null}
            {!chat && !orch ? <EmptyState title="Обсуждения не было" description="Идея сразу пошла в план." /> : null}
          </TabsContent>
          <TabsContent value="summary" className="pt-2">
            <SummaryTab pid={pid} idea={idea} chat={chat} orch={orch} />
          </TabsContent>
          <TabsContent value="plan" className="pt-2">
            {plan ? <PlanTab pid={pid} plan={plan} /> : <EmptyState title="Плана пока нет" />}
          </TabsContent>
          <TabsContent value="tasks" className="pt-2">
            {plan ? <TasksTab pid={pid} plan={plan} /> : <EmptyState title="Задач пока нет" />}
          </TabsContent>
          <TabsContent value="result" className="pt-2">
            <ResultTab pid={pid} idea={idea} chat={chat} orch={orch} plan={plan} />
          </TabsContent>
        </Tabs>
        {/* граф вокруг идеи: идея → план → задачи; у идеи без чата центр — её план */}
        {graphCenter !== null ? <LocalGraph pid={pid} center={graphCenter} /> : null}
      </div>
      {archiving ? <ArchiveIdeaDialog idea={idea} open onClose={() => setArchiving(false)} /> : null}
    </Page>
  );
}

/**
 * Страница идеи (`/ideas/:key`): «Что сейчас» с одной главной кнопкой и вкладки по этапам —
 * Обсуждение, Итог, План, Задачи, Результат; до чего идея не дошла — серое.
 */
export function IdeaPage() {
  const key = useParams().key ?? "";
  const active = useQuery({ queryKey: qk.ideas(), queryFn: () => listIdeas(), refetchInterval: 30_000 });
  // нет среди актуальных — ищем в архиве: архивная идея открывается по прямой ссылке
  const missing = active.isSuccess && !active.data.some((i) => i.key === key);
  const archived = useQuery({ queryKey: qk.archivedIdeas(), queryFn: () => listIdeas({ archived: true }), enabled: missing });
  const q = missing ? archived : active;
  const back = (
    <Button asChild variant="outline">
      <Link to="/ideas" className="text-foreground! no-underline">
        К идеям
      </Link>
    </Button>
  );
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
        <ErrorState error={q.error} title="Идея не загрузилась" onRetry={() => void q.refetch()} />
      </Page>
    );
  }
  const idea = q.data.find((i) => i.key === key);
  if (!idea) {
    return (
      <Page header={<PageHeader title="Идея не найдена" />}>
        <EmptyState title="Идея не найдена" description="Возможно, её убрали. Вернитесь к списку идей." action={back} />
      </Page>
    );
  }
  return <IdeaBody key={idea.key} idea={idea} />;
}
