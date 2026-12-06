import { Link, useParams, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState, ErrorState, Page, PageHeader, TaskRef } from "@/components/app";
import { getHome, getProject, qk } from "../../api.ts";
import { ago } from "../../format.ts";
import { taskUrl } from "../dashboard/labels.tsx";
import { ProjectHistory } from "../project-history/ProjectHistoryPage.tsx";
import { Block, Loading } from "./Block.tsx";
import { Estimates } from "./Estimates.tsx";
import { Summary } from "./Summary.tsx";
import { ChatWeek } from "./ChatWeek.tsx";
import { Automations } from "../automations/Automations.tsx";
import { AutopilotSettings } from "../autopilot/AutopilotSettings.tsx";
import { Workflow } from "./Workflow.tsx";
import { Passport } from "../passport/Passport.tsx";
import { ProjectTreeView } from "../tree/ProjectTreeView.tsx";
import { Roadmap } from "../roadmap/Roadmap.tsx";
import { t } from "@/i18n";

type Tab = "summary" | "roadmap" | "tree" | "history" | "agents" | "automations" | "rules";
const TABS: { id: Tab; label: string }[] = [
  { id: "summary", label: t("Сводка") },
  { id: "roadmap", label: t("Дорожная карта") },
  { id: "tree", label: t("Дерево") },
  { id: "history", label: t("История") },
  { id: "agents", label: t("Исполнители") },
  { id: "automations", label: t("Автоматизации") },
  { id: "rules", label: t("Правила") },
];
const isTab = (v: string | null): v is Tab => TABS.some((tab) => tab.id === v);

/** Описание проекта одной строкой в шапке; полное — во всплывающей подсказке. */
function Description({ pid }: { pid: number }) {
  const q = useQuery({ queryKey: qk.project(pid), queryFn: () => getProject(pid) });
  const text = (q.data?.description ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (!q.data) return null;
  if (!text) {
    return <Link to={`/projects/${pid}/edit`}>{t("Добавить описание")}</Link>;
  }
  return (
    <span data-slot="project-description" title={q.data.description} className="block max-w-[min(28rem,40vw)] truncate">
      {text}
    </span>
  );
}

/** Кто сейчас работает в проекте. */
function Live({ pid }: { pid: number }) {
  const q = useQuery({ queryKey: qk.home(pid), queryFn: () => getHome(pid) });
  return (
    <Block id="live" title={t("Кто сейчас работает")} aside={<Link to={`/p/${pid}/agents`}>{t("Запустить и остановить")}</Link>}>
      {q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <Loading />
      ) : q.data.live.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{t("Никто не работает")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
          {q.data.live.map((r) => (
            <li key={r.runner} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-sm">
              <span className="font-medium">{r.label}</span>
              <span aria-hidden="true" className="text-muted-foreground">
                →
              </span>
              {r.task_id ? (
                <TaskRef id={r.task_id} title={r.task_title} to={taskUrl(pid, r.task_id)} />
              ) : (
                <span className="text-muted-foreground">{t("ждёт задачу")}</span>
              )}
              <span className="text-xs text-muted-foreground">{ago(r.since)}</span>
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

/** Вкладка «Исполнители»: кто работает и насколько точны оценки lead. */
function Agents({ pid }: { pid: number }) {
  return (
    <div className="flex flex-col gap-6">
      <Live pid={pid} />
      <Estimates pid={pid} />
    </div>
  );
}

/**
 * «О проекте» — главная страница проекта: сводка из четырёх ответов, кто что делает, паспорт проекта;
 * дорожная карта, история, исполнители и автоматизации — вкладками (`?tab=roadmap|history|agents|automations`).
 */
export function ProjectOverviewPage() {
  const params = useParams();
  const [search, setSearch] = useSearchParams();
  const pid = Number(params.pid);
  if (!Number.isInteger(pid)) {
    return (
      <Page header={<PageHeader />}>
        <EmptyState title={t("Нет такого проекта")} />
      </Page>
    );
  }
  const raw = search.get("tab");
  const tab: Tab = isTab(raw) ? raw : "summary";
  const select = (v: string) => {
    const next = new URLSearchParams(search);
    if (v === "summary") next.delete("tab");
    else next.set("tab", v);
    setSearch(next);
  };
  return (
    <Page header={<PageHeader meta={<Description pid={pid} />} />}>
      <Tabs value={tab} onValueChange={select} className="gap-4">
        <TabsList aria-label={t("Разделы проекта")}>
          {TABS.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="summary" className="flex flex-col gap-4">
          <Summary pid={pid} />
          <Live pid={pid} />
          <Passport key={pid} pid={pid} />
          <ChatWeek key={pid} pid={pid} />
        </TabsContent>
        <TabsContent value="roadmap">
          <Roadmap key={pid} pid={pid} />
        </TabsContent>
        <TabsContent value="tree">
          <ProjectTreeView key={pid} pid={pid} />
        </TabsContent>
        <TabsContent value="history">
          <ProjectHistory pid={pid} />
        </TabsContent>
        <TabsContent value="agents">
          <Agents pid={pid} />
        </TabsContent>
        <TabsContent value="automations" className="flex flex-col gap-6">
          <AutopilotSettings key={`autopilot-${pid}`} pid={pid} />
          <Automations key={`automations-${pid}`} pid={pid} />
        </TabsContent>
        <TabsContent value="rules">
          <Workflow key={pid} pid={pid} />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
