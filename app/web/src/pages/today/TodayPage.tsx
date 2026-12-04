import { useEffect, useState, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DayDateSchema } from "@sheberhana/shared";
import type { AllDayProject, AllDayReport, DayTask, DayUsageRow } from "@sheberhana/shared";
import { getAllDay, listAllDays, listDays, listProjects, qk } from "../../api.ts";
import { loadLastProject } from "../../layout/project.ts";
import { subscribeEvents } from "../../events.ts";
import { useTaskPanelClick } from "../task/panel-navigation.tsx";
import { money, tokens } from "../../format.ts";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, PersonBadge, TaskRef } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { Launch, LaunchTaskRef } from "@sheberhana/shared";
import { InLaunchBadge, LaunchControls, LaunchError, LaunchProgressSection, PickBox, launchTaskKeys, pickKey, useLaunch } from "./launch.tsx";
import { locale, t } from "@/i18n";

const LIST_LIMIT = 30;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Сегодняшняя дата по местному времени, `YYYY-MM-DD`. */
function todayDate(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function utc(date: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
}

/** Дата `date` со сдвигом на `days` дней. */
function shift(date: string, days: number): string {
  const d = utc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** «среда, 25 ноября». */
function longDate(date: string): string {
  return utc(date).toLocaleDateString(locale(), { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}

/** «25 ноября». */
function shortDate(date: string): string {
  return utc(date).toLocaleDateString(locale(), { day: "numeric", month: "long", timeZone: "UTC" });
}

function hhmm(time: string): string {
  return time.slice(11, 16);
}

/** Адрес «Сегодня»: без даты — сегодняшний день; `pid` — фильтр «этот проект» (`?project=`). */
function todayUrl(date?: string, pid?: number | null): string {
  return `/today${date ? `/${date}` : ""}${pid != null ? `?project=${pid}` : ""}`;
}

/** День одного проекта в «Сегодня» — тот же день с фильтром проекта. */
const projectDayUrl = (pid: number, date?: string) => todayUrl(date, pid);

/** Проект из `?project=`; битое значение — без фильтра. */
function projectFilter(raw: string | null): number | null {
  return raw && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

/** Отчёт дня только по проекту `pid`: его задачи, итоги — по его отчёту. */
function scopeReport(report: AllDayReport, pid: number): AllDayReport {
  const projects = report.projects.filter((p) => p.project_id === pid);
  const one = projects[0]?.report;
  const usage = one?.usage ?? { tokens: 0, cost_usd: 0, runs: 0, by_agent: [], by_model: [] };
  return {
    ...report,
    projects,
    totals: { done: one?.done.length ?? 0, merged: one?.merged.length ?? 0, bounced: one?.bounced.length ?? 0, usage },
  };
}

const SCOPE_ITEM =
  "inline-flex h-[calc(100%-1px)] items-center rounded-md border border-transparent px-2 text-xs font-medium whitespace-nowrap text-foreground! no-underline hover:bg-background/60 aria-[current=page]:bg-background aria-[current=page]:shadow-sm dark:text-muted-foreground! dark:aria-[current=page]:border-input dark:aria-[current=page]:bg-input/30 dark:aria-[current=page]:text-foreground!";

/** Переключатель «Все проекты / Этот проект»; без известного проекта «Этот проект» недоступен. */
function TodayScope({ date, filter, pid, name }: { date?: string; filter: number | null; pid: number | null; name?: string }) {
  return (
    <div
      role="group"
      aria-label={t("Какие проекты")}
      data-slot="today-scope"
      className="inline-flex h-7 items-center rounded-lg bg-muted p-[3px] text-muted-foreground"
    >
      <Link to={todayUrl(date)} aria-current={filter === null ? "page" : undefined} className={SCOPE_ITEM}>
        {t("Все проекты")}
      </Link>
      {pid === null ? (
        <span aria-disabled="true" title={t("Сначала выберите проект")} className={`${SCOPE_ITEM} cursor-not-allowed opacity-50`}>
          {t("Этот проект")}
        </span>
      ) : (
        <Link
          to={todayUrl(date, pid)}
          aria-current={filter !== null ? "page" : undefined}
          title={name}
          className={SCOPE_ITEM}
        >
          {t("Этот проект")}
        </Link>
      )}
    </div>
  );
}

function ProjectLink({ project, date }: { project: AllDayProject; date?: string }) {
  return (
    <Link
      to={projectDayUrl(project.project_id, date)}
      className="inline-flex items-center rounded-md border border-border px-1.5 py-0.5 text-xs font-medium no-underline hover:bg-muted"
    >
      {project.project_name}
    </Link>
  );
}

function TaskLine({
  pid,
  task,
  note,
  extra,
  lead,
}: {
  pid: number;
  task: DayTask;
  note?: string;
  extra?: ReactNode;
  lead?: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
      {lead}
      <TaskRef id={task.id} title={task.title} area={task.area} to={`/p/${pid}/tasks/${task.id}`} />
      {task.owner ? <PersonBadge name={task.owner} /> : null}
      {extra}
      {note ? (
        <span className="w-full truncate text-sm text-muted-foreground" title={note}>
          {note}
        </span>
      ) : null}
    </li>
  );
}

function Block({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h4 className="m-0 text-sm font-semibold">
        {title}
        {count !== undefined ? <span className="font-normal text-muted-foreground"> · {count}</span> : null}
      </h4>
      {children}
    </section>
  );
}

type PlanKey = "in_work" | "in_review" | "ready" | "blocked";

/** Отметка задач «Можно брать» для запуска дня; живёт в состоянии страницы. */
interface Picking {
  picked: Set<string>;
  setPicked: (next: Set<string>) => void;
  /** Задачи идущего дня (`pickKey`); пока день идёт, флажки недоступны. */
  inLaunch: Set<string>;
  running: boolean;
}

/** Все задачи «Можно брать» по проектам, по порядку. */
function readyRefs(report: AllDayReport): LaunchTaskRef[] {
  return report.projects.flatMap((p) => (p.report.plan?.ready ?? []).map((t) => ({ project_id: p.project_id, task_id: t.id })));
}

/** Блок плана, сгруппированный по проектам; проекты без задач в блоке пропускаются. */
function GroupedBlock({
  title,
  projects,
  kind,
  picking,
  before,
}: {
  title: string;
  projects: AllDayProject[];
  kind: PlanKey;
  picking?: Picking;
  before?: ReactNode;
}) {
  const groups = projects
    .map((p) => ({ p, tasks: (p.report.plan?.[kind] ?? []) as (DayTask & { reason?: string })[] }))
    .filter((g) => g.tasks.length > 0);
  const count = groups.reduce((n, g) => n + g.tasks.length, 0);
  if (count === 0) return null;
  return (
    <Block title={title} count={count}>
      {before}
      <div className="flex flex-col gap-3">
        {groups.map(({ p, tasks }) => (
          <div key={p.project_id} className="flex flex-col gap-1">
            <div>
              <ProjectLink project={p} />
            </div>
            <ul className="m-0 list-none p-0">
              {tasks.map((task, i) => {
                const key = pickKey(p.project_id, task.id);
                return (
                  <TaskLine
                    key={task.id}
                    pid={p.project_id}
                    task={task}
                    note={kind === "blocked" ? task.reason : undefined}
                    lead={
                      picking ? (
                        <PickBox
                          label={t("Отметить {id} ({project})", { id: task.id, project: p.project_name })}
                          checked={picking.picked.has(key)}
                          disabled={picking.running}
                          onChange={(on) => {
                            const next = new Set(picking.picked);
                            if (on) next.add(key);
                            else next.delete(key);
                            picking.setPicked(next);
                          }}
                        />
                      ) : undefined
                    }
                    extra={
                      kind === "ready" ? (
                        <>
                          <span className="text-xs text-muted-foreground">{t("{n}-я в очереди", { n: i + 1 })}</span>
                          {picking?.inLaunch.has(key) ? <InLaunchBadge /> : null}
                        </>
                      ) : undefined
                    }
                  />
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </Block>
  );
}

function PlanSection({ report, picking }: { report: AllDayReport; picking?: Picking }) {
  const waiting = report.projects.flatMap((p) => (p.report.plan?.waiting_owner ?? []).map((task) => ({ p, task })));
  return (
    <section aria-label={t("План на сегодня")} className="flex flex-col gap-4">
      <Block title={t("Ждёт меня")} count={waiting.length}>
        {waiting.length ? (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {waiting.map(({ p, task }) => (
              <li key={`${p.project_id}/${task.id}`} className="flex flex-col gap-1.5 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <ProjectLink project={p} />
                  <TaskRef
                    id={task.id}
                    title={task.title}
                    area={task.area}
                    to={`/p/${p.project_id}/tasks/${task.id}`}
                  />
                </div>
                <p className="m-0 whitespace-pre-line text-sm">{task.reason}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-sm text-muted-foreground">{t("Ничего не ждёт вас")}</p>
        )}
      </Block>
      <div className="grid gap-4 lg:grid-cols-2">
        <GroupedBlock title={t("В работе")} projects={report.projects} kind="in_work" />
        <GroupedBlock title={t("На проверке")} projects={report.projects} kind="in_review" />
        <GroupedBlock
          title={t("Можно брать")}
          projects={report.projects}
          kind="ready"
          picking={picking}
          before={
            picking ? (
              <LaunchControls ready={readyRefs(report)} picked={picking.picked} setPicked={picking.setPicked} running={picking.running} />
            ) : undefined
          }
        />
        <GroupedBlock title={t("Ждёт другого")}projects={report.projects} kind="blocked" />
      </div>
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold">{value}</span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

function UsageTable({ title, rows }: { title: string; rows: DayUsageRow[] }) {
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <Table aria-label={title}>
        <TableHeader>
          <TableRow>
            <TableHead>{title}</TableHead>
            <TableHead>{t("Запусков")}</TableHead>
            <TableHead>{t("Токены")}</TableHead>
            <TableHead>{t("Расход")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.key}>
              <TableCell>{r.key}</TableCell>
              <TableCell>{r.runs}</TableCell>
              <TableCell>{tokens(r.tokens)}</TableCell>
              <TableCell>{money(r.cost_usd)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function Summary({ report }: { report: AllDayReport }) {
  const totals = report.totals;
  const u = totals.usage;
  return (
    <section aria-label={t("Сводка")} className="flex flex-col gap-3">
      <h3 className="m-0 text-base font-semibold">{t("Сводка")}</h3>
      <div aria-label={t("Итого")} role="group" className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Figure label={t("Готово")} value={totals.done} />
        <Figure label={t("Влито")} value={totals.merged} />
        <Figure label={t("Возвратов")} value={totals.bounced} />
        <Figure
          label={t("Расход")}
          value={money(u.cost_usd)}
          hint={t("{tokens} токенов · запусков: {runs}", { tokens: tokens(u.tokens), runs: u.runs })}
        />
      </div>
      <div className="overflow-x-auto rounded-md border border-border">
        <Table aria-label={t("По проектам")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("Проект")}</TableHead>
              <TableHead>{t("Готово")}</TableHead>
              <TableHead>{t("Влито")}</TableHead>
              <TableHead>{t("Возвратов")}</TableHead>
              <TableHead>{t("Расход")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {report.projects.map((p) => (
              <TableRow key={p.project_id}>
                <TableCell>
                  <Link to={projectDayUrl(p.project_id, report.today ? undefined : report.date)} className="underline underline-offset-4">
                    {p.project_name}
                  </Link>
                </TableCell>
                <TableCell>{p.report.done.length}</TableCell>
                <TableCell>{p.report.merged.length}</TableCell>
                <TableCell>{p.report.bounced.length}</TableCell>
                <TableCell>{money(p.report.usage.cost_usd)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {u.by_agent.length || u.by_model.length ? (
        <div className="grid gap-4 md:grid-cols-2">
          {u.by_agent.length ? <UsageTable title={t("Исполнитель")} rows={u.by_agent} /> : null}
          {u.by_model.length ? <UsageTable title={t("Модель")} rows={u.by_model} /> : null}
        </div>
      ) : null}
    </section>
  );
}

/** План сегодняшнего дня с отметкой задач и блок «Ход дня» (если день запускали). */
function TodayLaunch({
  report,
  names: all,
  launch,
  today,
  picked,
  setPicked,
}: {
  report: AllDayReport;
  /** Все проекты дня — для имён в «Ходе дня»: запуск идёт по всем проектам и при фильтре. */
  names: AllDayProject[];
  launch: Launch | null;
  today: string;
  picked: Set<string>;
  setPicked: (next: Set<string>) => void;
}) {
  const running = launch?.status === "running";
  const picking: Picking = { picked, setPicked, inLaunch: launchTaskKeys(launch), running };
  const names = new Map(all.map((p) => [p.project_id, p.project_name] as const));
  return (
    <>
      {launch ? <LaunchProgressSection launch={launch} today={today} projectNames={names} /> : null}
      <PlanSection report={report} picking={picking} />
    </>
  );
}

function isEmptyDay(r: AllDayReport): boolean {
  return (
    r.totals.usage.runs === 0 &&
    r.projects.every((p) => {
      const d = p.report;
      return d.done.length === 0 && d.merged.length === 0 && d.bounced.length === 0 && d.held.length === 0 && d.created.length === 0;
    })
  );
}

function DoneSection({ report }: { report: AllDayReport }) {
  if (isEmptyDay(report)) {
    return (
      <section aria-label={t("Сделано")} className="flex flex-col gap-2">
        <h3 className="m-0 text-base font-semibold">{t("Сделано")}</h3>
        <p className="m-0 text-sm">{t("В этот день ничего не происходило")}</p>
      </section>
    );
  }
  const groups = report.projects.filter((p) => p.report.done.length > 0);
  return (
    <section aria-label={t("Сделано")} className="flex flex-col gap-3">
      <h3 className="m-0 text-base font-semibold">{t("Сделано")}</h3>
      {groups.length === 0 ? <p className="m-0 text-sm text-muted-foreground">{t("Готовых задач нет")}</p> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {groups.map((p) => (
          <div key={p.project_id} className="flex flex-col gap-1">
            <h4 className="m-0 text-sm font-semibold">
              <Link to={projectDayUrl(p.project_id, report.today ? undefined : report.date)} className="underline underline-offset-4">
                {p.project_name}
              </Link>
              <span className="font-normal text-muted-foreground"> · {p.report.done.length}</span>
            </h4>
            <ul className="m-0 list-none p-0">
              {p.report.done.map((task) => (
                <TaskLine
                  key={task.id}
                  pid={p.project_id}
                  task={task}
                  extra={
                    <span className="text-xs text-muted-foreground">
                      {hhmm(task.time)} · {task.merged ? t("влита") : t("не влита")}
                    </span>
                  }
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

function DaysList({ days, current, pid }: { days: { date: string; done: number; cost_usd: number }[]; current: string; pid: number | null }) {
  return (
    <nav aria-label={t("Последние дни")} className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">{t("Последние {n} дней", { n: LIST_LIMIT })}</h3>
      <ul className="m-0 flex list-none flex-col p-0">
        {days.map((d) => (
          <li key={d.date}>
            <Link
              to={todayUrl(d.date, pid)}
              aria-current={d.date === current ? "page" : undefined}
              className="flex items-baseline justify-between gap-3 rounded-md px-2 py-1 text-sm no-underline hover:bg-muted aria-[current=page]:bg-muted aria-[current=page]:font-semibold"
            >
              <span>{shortDate(d.date)}</span>
              <span className="text-muted-foreground">
                {t("готово {n}", { n: d.done })} · {money(d.cost_usd)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function TodayPage() {
  const onTaskClick = useTaskPanelClick();
  const params = useParams();
  const today = todayDate();
  const date = params.date ?? today;
  const dateOk = DayDateSchema.safeParse(date).success;
  const isToday = date === today;
  const client = useQueryClient();
  const [search] = useSearchParams();
  // «Этот проект»: проект из `?project=`; без фильтра переключатель ведёт в последний открытый проект
  const filter = projectFilter(search.get("project"));
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  const last = loadLastProject();
  const scopePid = filter ?? (last !== null && projects.data?.some((p) => p.id === last && !p.archived) ? last : null);
  const scopeName = scopePid === null ? undefined : projects.data?.find((p) => p.id === scopePid)?.name;

  const report = useQuery({ queryKey: qk.allDay(date), queryFn: () => getAllDay(date), enabled: dateOk });
  const allDays = useQuery({ queryKey: qk.allDays(), queryFn: () => listAllDays(LIST_LIMIT), enabled: filter === null });
  const projectDays = useQuery({
    queryKey: qk.days(filter ?? 0),
    queryFn: () => listDays(filter ?? 0, LIST_LIMIT),
    enabled: filter !== null,
  });
  const days = filter === null ? allDays : projectDays;
  const shown = report.data && filter !== null ? scopeReport(report.data, filter) : report.data;
  const launch = useLaunch(dateOk && isToday);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  // отметки скрытых фильтром задач не уходят в запуск: при смене фильтра отметки сбрасываются
  const [pickedFor, setPickedFor] = useState(filter);
  if (pickedFor !== filter) {
    setPickedFor(filter);
    setPicked(new Set());
  }

  // живое обновление сегодняшнего дня: любое событие по задачам и запускам перечитывает сводку и список
  useEffect(() => {
    if (!isToday) return;
    return subscribeEvents((e) => {
      if (e.type === "run.event") return;
      void client.invalidateQueries({ queryKey: qk.allDay(date) });
      void client.invalidateQueries({ queryKey: qk.allDays() });
      if (filter !== null) void client.invalidateQueries({ queryKey: qk.days(filter) });
    });
  }, [client, isToday, date, filter]);

  if (!dateOk) {
    return (
      <Page header={<PageHeader />}>
        <EmptyState
          title={t("Такой даты нет")}
          description={t("Адрес вида /today/2026-11-25.")}
          action={
            <Button asChild>
              <Link to="/today" className="text-primary-foreground! no-underline">
                {t("К сегодняшнему дню")}
              </Link>
            </Button>
          }
        />
      </Page>
    );
  }

  const later = shift(date, 1);
  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      <TodayScope date={params.date} filter={filter} pid={scopePid} name={scopeName} />
      <Button asChild variant="outline" size="sm">
        <Link to={todayUrl(shift(date, -1), filter)} className="text-foreground! no-underline">
          {t("← Раньше")}
        </Link>
      </Button>
      {date >= today ? (
        <Button variant="outline" size="sm" disabled>
          {t("Позже →")}
        </Button>
      ) : (
        <Button asChild variant="outline" size="sm">
          <Link to={todayUrl(later >= today ? undefined : later, filter)} className="text-foreground! no-underline">
            {t("Позже →")}
          </Link>
        </Button>
      )}
      <Button asChild variant="outline" size="sm">
        <Link to={todayUrl(undefined, filter)} className="text-foreground! no-underline">
          {t("Сегодня")}
        </Link>
      </Button>
    </div>
  );

  const when = isToday ? t("сегодня") : date === shift(today, -1) ? t("вчера") : null;
  // с фильтром — имя проекта в приписке: «среда, 25 ноября · alpha»
  const only =
    filter === null
      ? null
      : (scopeName ?? report.data?.projects.find((p) => p.project_id === filter)?.project_name ?? t("проект {pid}", { pid: filter }));
  const meta = (text: string | null) => [text, only].filter(Boolean).join(" · ") || null;

  // `/today` — «Сегодня» с датой в приписке; `/today/<дата>` — дата и есть объект пути: «Сегодня › 26 ноября»
  const header = params.date ? (
    <PageHeader object={longDate(date)} meta={meta(when)} actions={actions} />
  ) : (
    <PageHeader meta={meta(longDate(date))} actions={actions} />
  );
  const missing = filter !== null && report.data !== undefined && shown?.projects.length === 0;

  return (
    <Page header={header}>
      <div className="flex min-w-0 flex-col gap-6" onClickCapture={onTaskClick}>
        {report.isPending ? <LoadingState rows={4} /> : null}
        {report.error ? (
          <ErrorState error={report.error} title={t("Не удалось загрузить день")}onRetry={() => void report.refetch()} />
        ) : null}
        {missing ? (
          <EmptyState
            title={t("Этого проекта нет в дне")}
            description={t("Проект отключён или не найден. Посмотрите день по всем проектам.")}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to={todayUrl(params.date)} className="text-foreground! no-underline">
                  {t("Все проекты")}
                </Link>
              </Button>
            }
          />
        ) : null}
        {report.data && shown && !missing ? (
          <>
            {shown.today ? (
              <TodayLaunch
                report={shown}
                names={report.data.projects}
                launch={launch.data?.launch ?? null}
                today={date}
                picked={picked}
                setPicked={setPicked}
              />
            ) : null}
            {shown.today && launch.error ? <LaunchError error={launch.error} onRetry={() => void launch.refetch()} /> : null}
            <Summary report={shown} />
            <DoneSection report={shown} />
          </>
        ) : null}
        {days.isPending ? <LoadingState rows={3} /> : null}
        {days.error ? (
          <ErrorState error={days.error} title={t("Не удалось загрузить список дней")}onRetry={() => void days.refetch()} />
        ) : null}
        {days.data ? <DaysList days={days.data} current={date} pid={filter} /> : null}
      </div>
    </Page>
  );
}
