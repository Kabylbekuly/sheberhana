import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { DashboardProject, LastEvent } from "@sheberhana/shared";
import { getDashboard, qk } from "../../../api.ts";
import { ago, money } from "../../../format.ts";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ShareBar, type SharePart } from "@/components/charts";
import { FEED_KIND_LABEL, ProjectStateDot, projectUrl, taskUrl } from "../labels.tsx";

const CARDS_GRID = "m-0 grid list-none grid-cols-1 gap-3 p-0 md:[grid-template-columns:repeat(auto-fill,minmax(320px,1fr))]";

/** Якоря блоков на странице панели. */
export const ANCHOR = { waiting: "dashboard-waiting", agents: "dashboard-agents" } as const;

const LINK_FOCUS = "rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

/** Последнее событие человеческой фразой: без хеша коммита и хвоста журнала. */
export function lastEventPhrase(ev: LastEvent): string {
  if (ev.kind === "merged") {
    const m = /^влита в (\S+)/.exec(ev.text);
    return m ? t("в {branch}", { branch: m[1]! }) : ev.text;
  }
  if (ev.kind === "take") return t("в работу");
  return ev.text;
}

const STATUSES = [
  ["draft", "черновики", "muted"],
  ["new", "новые", "info"],
  ["work", "в работе", "primary"],
  ["review", "на проверке", "review"],
  ["hold", "пауза", "warning"],
  ["done", "готово", "success"],
] as const;

function ProjectCard({ p }: { p: DashboardProject }) {
  const ev = p.last_event;
  const parts: SharePart[] = STATUSES.map(([k, label, tone]) => ({ key: k, label: t(label), value: p.counts[k], tone }));
  return (
    <li className="m-0 list-none p-0">
      <Card className="relative h-full gap-3 py-4 focus-within:ring-2 focus-within:ring-ring hover:bg-accent/40">
        <CardHeader className="gap-1 px-4">
          <div className="flex min-w-0 items-center justify-between gap-2">
            {/* Одна ссылка на карточку: растянута на всю карточку псевдоэлементом */}
            <Link
              to={projectUrl(p.id)}
              className="min-w-0 truncate text-base font-semibold text-foreground outline-none after:absolute after:inset-0"
            >
              {p.name}
            </Link>
            <ProjectStateDot state={p.state} className="shrink-0" />
          </div>
          {!p.path_exists ? <div className="text-xs font-medium text-destructive">{t("папка не найдена")}</div> : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-2 px-4">
          <ShareBar parts={parts} />
          {p.waiting > 0 ? (
            <Link
              to={{ pathname: "/", search: `?project=${p.id}`, hash: ANCHOR.waiting }}
              className={cn("relative z-10 w-fit text-xs font-medium text-warning", LINK_FOCUS)}
            >
              {t("ждёт вас: {n}", { n: p.waiting })}
            </Link>
          ) : (
            <div className="text-xs text-muted-foreground">{t("ждёт вас: {n}", { n: 0 })}</div>
          )}
          <div className="text-xs text-muted-foreground">{t("расход сегодня {cost}", { cost: money(p.usage_today.cost_usd) })}</div>
          {ev ? (
            <div className="flex min-w-0 items-baseline gap-1.5 text-xs">
              <span className="shrink-0 font-medium">{Object.hasOwn(FEED_KIND_LABEL, ev.kind) ? t(FEED_KIND_LABEL[ev.kind]) : ev.kind}</span>
              <span className="shrink-0 text-muted-foreground">{ev.who}</span>
              <span className="min-w-0 flex-1 truncate" title={lastEventPhrase(ev)}>
                {lastEventPhrase(ev)}
              </span>
              <span className="shrink-0 text-muted-foreground">{ago(ev.time)}</span>
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">{t("событий пока нет")}</div>
          )}
          <div className="relative z-10 flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <Link to={projectUrl(p.id)} className="text-foreground! no-underline">
                {t("Доска")}
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${p.id}/day`} className="text-foreground! no-underline">
                {t("День")}
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={`/p/${p.id}/agents`} className="text-foreground! no-underline">
                {t("Запуск")}
              </Link>
            </Button>
          </div>
          {ev?.task_id ? (
            <Link to={taskUrl(p.id, ev.task_id)} className={cn("relative z-10 w-fit font-mono text-xs text-muted-foreground hover:text-foreground hover:underline", LINK_FOCUS)}>
              {ev.task_id}
            </Link>
          ) : null}
        </CardContent>
      </Card>
    </li>
  );
}

/** Карточки проектов. */
export function DashboardProjects() {
  const q = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  if (q.isPending) {
    return (
      <div role="status" aria-live="polite" className={CARDS_GRID}>
        {Array.from({ length: 3 }, (_, i) => (
          <Skeleton key={i} aria-hidden="true" className="h-40 w-full" />
        ))}
        <span className="sr-only">{t("загрузка…")}</span>
      </div>
    );
  }
  if (!q.data) return null;
  return (
    <section aria-labelledby="dashboard-overview-title" className="flex flex-col gap-3">
      <h2 id="dashboard-overview-title" className="m-0 text-sm font-semibold">
        {t("Проекты")}
      </h2>
      <ul className={CARDS_GRID}>
        {q.data.projects.map((p) => (
          <ProjectCard key={p.id} p={p} />
        ))}
      </ul>
    </section>
  );
}
