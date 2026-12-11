import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { UsageCutEnum, UsagePeriodEnum } from "@sheberhana/shared";
import type { Agent, Task, UsageCut, UsagePeriod, UsageRow, UsageSummary as UsageCutData } from "@sheberhana/shared";
import { getUsage, getUsageOverview, listAgents, listAllTasks, listProjects, listTasks, qk } from "../../api.ts";
import { duration, pct, tokens } from "../../format.ts";
import { loadLastProject } from "../../layout/project.ts";
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, ChevronRightIcon, ChevronsUpDownIcon } from "lucide-react";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, SelectField, TaskRef } from "@/components/app";
import { Button } from "@/components/ui/button";
import { t } from "@/i18n";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { AgentStats } from "./AgentStats.tsx";
import { ComplexityReport } from "./ComplexityReport.tsx";
import { ModelAreaReport } from "./ModelAreaReport.tsx";
import { UsageReconcile } from "./UsageReconcile.tsx";
import { PlanUsageSection } from "./PlanUsageSection.tsx";
import { UsageSummary } from "./UsageSummary.tsx";

type Cut = { by: UsageCut; label: string };

/** Разрезы на виду. */
const MAIN_CUTS: Cut[] = [
  { by: "task", label: t("Задачи") },
  { by: "model", label: t("Модели") },
  { by: "engine", label: t("Движки") },
  { by: "project", label: t("Проекты") },
];

/** Разрезы под «Ещё разрезы». */
const MORE_CUTS: Cut[] = [
  { by: "run", label: t("Запуски") },
  { by: "feature", label: t("Фичи") },
  { by: "agent", label: t("Агенты и исполнители") },
  { by: "day", label: t("Дни") },
];

const isMoreCut = (by: UsageCut | undefined) => by !== undefined && MORE_CUTS.some((c) => c.by === by);

const PERIODS: { period: UsagePeriod; label: string }[] = [
  { period: "week", label: t("Эта неделя") },
  { period: "prev_week", label: t("Прошлая неделя") },
  { period: "all", label: t("Всё время") },
];

type SortKey = "key" | "runs" | "tokens" | "output" | "week_pct" | "seconds";
type Sort = { key: SortKey; desc: boolean } | null;

/** Заголовок первого столбца зависит от разреза: в «Задачах» это задача, в «Днях» — день. */
const KEY_LABEL: Record<UsageCut, string> = {
  run: t("Запуск", "usage"),
  task: t("Задача"),
  feature: t("Фича"),
  project: t("Проект"),
  agent: t("Агент"),
  engine: t("Движок"),
  model: t("Модель"),
  day: t("День"),
};

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "key", label: t("Ключ") },
  { key: "runs", label: t("Запусков") },
  { key: "week_pct", label: t("% недели") },
  { key: "tokens", label: t("Токены") },
  { key: "output", label: t("Выход") },
  { key: "seconds", label: t("Время") },
];

/** Порядок по умолчанию: «Дни» — новые сверху, остальное — по доле недели, больше сверху. */
export function defaultSort(by: UsageCut): NonNullable<Sort> {
  return by === "day" ? { key: "key", desc: true } : { key: "week_pct", desc: true };
}

/** Порядок строк; без выбранного столбца — по умолчанию. Строки без процента (null) — в конце. */
export function sortRows(rows: UsageRow[], by: UsageCut, sort: Sort): UsageRow[] {
  const eff = sort ?? defaultSort(by);
  const dir = eff.desc ? -1 : 1;
  const out = [...rows];
  out.sort((a, b) => {
    if (eff.key === "key") {
      if (by === "run" || by === "project") return dir * (Number(a.key) - Number(b.key));
      return dir * a.key.localeCompare(b.key);
    }
    if (eff.key === "week_pct") {
      const x = a.week_pct ?? null;
      const y = b.week_pct ?? null;
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      return dir * (x - y);
    }
    return dir * (a[eff.key] - b[eff.key]);
  });
  return out;
}

const pctText = (v: number | null | undefined, estimate: boolean | undefined) =>
  v === null || v === undefined ? "—" : `${estimate ? "≈" : ""}${pct(v)}`;

/** ID → задача; ID, встреченный в нескольких проектах, — `null` (непонятно, чья). */
function tasksById(list: Task[] | undefined): Map<string, Task | null> {
  const out = new Map<string, Task | null>();
  for (const task of list ?? []) out.set(task.id, out.has(task.id) ? null : task);
  return out;
}

/** Строка разреза «Задачи» и «Фичи»: название и ID; ссылка — когда понятен проект задачи. */
function UsageTaskRef({ id, task, project }: { id: string; task: Task | null | undefined; project: number | undefined }) {
  const pid = project ?? task?.project_id;
  return (
    <TaskRef
      id={id}
      title={task?.title}
      area={task?.area}
      to={pid === undefined ? undefined : `/p/${pid}/tasks/${encodeURIComponent(id)}`}
    />
  );
}

/** Вкладки разреза: группа радиокнопок с выбранным пунктом (или без него). */
function CutGroup({ label, cuts, by, onPick }: { label: string; cuts: Cut[]; by: UsageCut | undefined; onPick: (by: UsageCut) => void }) {
  const value = by !== undefined && cuts.some((c) => c.by === by) ? by : "";
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      aria-label={label}
      value={value}
      onValueChange={(v) => {
        if (v) onPick(v as UsageCut);
      }}
    >
      {cuts.map((c) => (
        <ToggleGroupItem key={c.by} value={c.by}>
          {c.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

type CutTableProps = {
  by: UsageCut;
  data: UsageCutData;
  sort: Sort;
  onSort: (key: SortKey) => void;
  project: number | undefined;
  taskById: Map<string, Task | null>;
  agentByName: Map<string, Agent>;
  projectName: Map<string, string>;
};

/** Таблица выбранного разреза с сортировкой по столбцам. */
function CutTable({ by, data, sort, onSort, project, taskById, agentByName, projectName }: CutTableProps) {
  if (data.rows.length === 0) return <EmptyState title={t("расхода пока нет")} />;
  const rows = sortRows(data.rows, by, sort);
  const eff = sort ?? defaultSort(by);
  const maxPct = Math.max(0, ...data.rows.map((r) => r.week_pct ?? 0));
  const totalPct = data.total.week_pct ?? 0;
  const taskLike = by === "task" || by === "feature";

  return (
    <div className="max-h-[70vh] shrink-0 overflow-auto rounded-md border border-border">
      <table className="w-full caption-bottom border-collapse text-ui max-md:block">
        <TableHeader className="sticky top-0 z-10 bg-background max-md:sr-only">
          <TableRow>
            {COLUMNS.map((c) => {
              const active = eff.key === c.key;
              const Icon = active ? (eff.desc ? ArrowDownIcon : ArrowUpIcon) : ChevronsUpDownIcon;
              return (
                <TableHead
                  key={c.key}
                  className={c.key === "key" ? undefined : "text-right"}
                  aria-sort={active ? (eff.desc ? "descending" : "ascending") : undefined}
                >
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => onSort(c.key)}
                  >
                    {c.key === "key" ? KEY_LABEL[by] : c.label}
                    <Icon aria-hidden="true" className={active ? "size-3.5" : "size-3.5 opacity-40"} />
                  </button>
                </TableHead>
              );
            })}
            <TableHead>{t("Доля недели")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="max-md:block max-md:space-y-3 max-md:p-3">
          {rows.map((r) => {
            const share = totalPct > 0 ? ((r.week_pct ?? 0) / totalPct) * 100 : 0;
            const width = maxPct > 0 ? ((r.week_pct ?? 0) / maxPct) * 100 : 0;
            const agent = by === "agent" ? agentByName.get(r.key) : undefined;
            return (
              <TableRow key={r.key} className="max-md:grid max-md:grid-cols-2 max-md:rounded-md max-md:border max-md:p-2">
                <TableCell className={`max-md:col-span-2 max-md:min-w-0 max-md:whitespace-normal max-md:break-words ${taskLike ? "max-w-[28rem]" : "font-mono text-xs"}`}>
                  {taskLike && r.key === "" ? (
                    <span className="text-muted-foreground">{t("без задачи (планирование)")}</span>
                  ) : taskLike ? (
                    <UsageTaskRef id={r.key} task={taskById.get(r.key)} project={project} />
                  ) : by === "run" ? (
                    t("Запуск #{id}", { id: r.key })
                  ) : by === "project" ? (
                    (projectName.get(r.key) ?? t("Проект #{id}", { id: r.key }))
                  ) : agent ? (
                    <Link to={`/agents/${agent.id}`}>{r.key}</Link>
                  ) : (
                    r.key
                  )}
                </TableCell>
                {[
                  [t("Запусков"), String(r.runs), ""],
                  [t("% недели"), pctText(r.week_pct, r.estimate), "font-medium"],
                  [t("Токены"), tokens(r.tokens), "text-xs text-muted-foreground"],
                  [t("Выход"), tokens(r.output), "text-xs text-muted-foreground"],
                  [t("Время"), duration(r.seconds), ""],
                ].map(([label, value, cls]) => (
                  <TableCell key={label} className="text-right tabular-nums max-md:min-w-0 max-md:text-left max-md:whitespace-normal max-md:break-words">
                    <span className="block text-xs text-muted-foreground md:hidden">{label}</span>
                    <span className={cls}>{value}</span>
                  </TableCell>
                ))}
                <TableCell className="w-40 max-md:col-span-2 max-md:w-full">
                  <div role="presentation" title={`${share.toFixed(0)}%`} className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary" style={{ width: `${width}%` }} />
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </table>
    </div>
  );
}

export function UsagePage() {
  const [params, setParams] = useSearchParams();
  // Разрез — только из адреса: без ?by= таблицы и её запроса нет
  const rawBy = UsageCutEnum.safeParse(params.get("by"));
  const by: UsageCut | undefined = rawBy.success ? rawBy.data : undefined;
  const rawPeriod = UsagePeriodEnum.safeParse(params.get("period"));
  const period: UsagePeriod = rawPeriod.success ? rawPeriod.data : "week";

  const rawProject = params.get("project");
  let project: number | undefined;
  if (rawProject === null) project = loadLastProject() ?? undefined;
  else if (/^\d+$/.test(rawProject)) project = Number(rawProject);

  const rawAgent = params.get("agent");
  const agentId = rawAgent !== null && /^\d+$/.test(rawAgent) ? Number(rawAgent) : undefined;

  const [sort, setSort] = useState<Sort>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // выбранный разрез из «Ещё» держит раскрытие открытым
  const showMore = moreOpen || isMoreCut(by);

  const projects = useQuery({ queryKey: qk.projects(), queryFn: listProjects });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  // «Эта неделя» — по умолчанию на сервисе: в запрос и в адрес не добавляется
  const apiPeriod = period === "week" ? undefined : period;
  const overview = useQuery({
    queryKey: qk.usageOverview(project, agentId, apiPeriod),
    queryFn: () => getUsageOverview(project, agentId, apiPeriod),
  });
  const taskLike = by === "task" || by === "feature";
  // Названия задач для разрезов «Задачи» и «Фичи»: расход приходит только с ID.
  const taskList = useQuery({
    queryKey: project === undefined ? qk.allTasks() : qk.tasks(project),
    queryFn: () => (project === undefined ? listAllTasks() : listTasks(project)),
    enabled: taskLike,
  });
  const cut = useQuery({
    queryKey: qk.usage(by ?? "task", project, agentId, apiPeriod),
    queryFn: () => getUsage(by ?? "task", project, agentId, apiPeriod),
    enabled: by !== undefined,
  });

  const update = (next: { by?: UsageCut; project?: number | null; agent?: number | null; period?: UsagePeriod }) => {
    const p = new URLSearchParams(params);
    const nb = next.by ?? by;
    if (nb === undefined) p.delete("by");
    else p.set("by", nb);
    const pe = next.period ?? period;
    if (pe === "week") p.delete("period");
    else p.set("period", pe);
    const pr = next.project === undefined ? project : (next.project ?? undefined);
    p.set("project", pr === undefined ? "all" : String(pr));
    const ag = next.agent === undefined ? agentId : (next.agent ?? undefined);
    if (ag === undefined) p.delete("agent");
    else p.set("agent", String(ag));
    setParams(p);
  };

  const onSort = (key: SortKey) => {
    if (by === undefined) return;
    setSort((s) => {
      const cur = s ?? defaultSort(by);
      return cur.key === key ? { key, desc: !cur.desc } : { key, desc: key !== "key" };
    });
  };

  const options = [
    { value: "all", label: t("Все проекты") },
    ...(projects.data ?? []).map((p) => ({ value: String(p.id), label: p.name })),
  ];

  const agentOptions = [
    { value: "all", label: t("Все") },
    ...(agents.data ?? []).map((a) => ({ value: String(a.id), label: a.name })),
  ];
  const agentByName = new Map((agents.data ?? []).map((a) => [a.name, a]));
  const selectedAgent = agentId === undefined ? undefined : agents.data?.find((a) => a.id === agentId);
  const projectName = new Map((projects.data ?? []).map((p) => [String(p.id), p.name]));

  return (
    <Page header={<PageHeader />}>
      <PlanUsageSection />
      <div className="flex flex-wrap items-end gap-3">
        <div className="max-w-full overflow-x-auto">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label={t("Период")}
            value={period}
            onValueChange={(v) => {
              if (v) update({ period: v as UsagePeriod });
            }}
          >
            {PERIODS.map((c) => (
              <ToggleGroupItem key={c.period} value={c.period}>
                {c.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        <div className="flex min-w-0 max-w-full gap-3 [&>div]:w-auto [&>div]:min-w-0 [&>div]:max-w-[280px] [&_[data-slot=select-trigger]]:w-full [&_[data-slot=select-trigger]]:min-w-0">
          <SelectField
            label={t("Расход по проекту")}
            value={project === undefined ? "all" : String(project)}
            options={options}
            onValueChange={(v) => update({ project: v === "all" ? null : Number(v) })}
          />
          <SelectField
            label={t("Агент")}
            value={agentId === undefined ? "all" : String(agentId)}
            options={agentOptions}
            onValueChange={(v) => update({ agent: v === "all" ? null : Number(v) })}
          />
        </div>
      </div>

      {agentId !== undefined ? (
        <p className="m-0 flex items-center gap-2">
          <span>{t("Расход агента {name}", { name: selectedAgent ? selectedAgent.name : `#${agentId}` })}</span>
          <Link to={`/agents/${agentId}`} className="text-primary underline-offset-4 hover:underline">
            {t("Открыть агента")}
          </Link>
        </p>
      ) : null}

      {overview.isPending ? <LoadingState /> : null}
      {overview.error ? (
        <ErrorState error={overview.error} title={t("Не удалось загрузить расход")} onRetry={() => void overview.refetch()} />
      ) : null}
      {/* Полосы лимитов подписок уже показаны выше в PlanUsageSection — не дублируем их в сводке */}
      {overview.data ? <UsageSummary data={overview.data} showLimits={false} /> : null}

      <section aria-label={t("Разрезы расхода")} className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="max-w-full overflow-x-auto">
            <CutGroup label={t("Разрез")} cuts={MAIN_CUTS} by={by} onPick={(v) => update({ by: v })} />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={showMore}
            aria-controls="usage-more-cuts"
            onClick={() => setMoreOpen(!showMore)}
          >
            {showMore ? <ChevronDownIcon aria-hidden="true" /> : <ChevronRightIcon aria-hidden="true" />}
            {t("Ещё разрезы")}
          </Button>
          {showMore ? (
            <div id="usage-more-cuts" className="max-w-full overflow-x-auto">
              <CutGroup label={t("Ещё разрезы")} cuts={MORE_CUTS} by={by} onPick={(v) => update({ by: v })} />
            </div>
          ) : null}
        </div>

        {by === undefined ? (
          <p className="m-0 text-sm text-muted-foreground">{t("Выберите разрез, чтобы увидеть таблицу.")}</p>
        ) : null}
        {by !== undefined && cut.isPending ? <LoadingState /> : null}
        {by !== undefined && cut.error ? (
          <ErrorState error={cut.error} title={t("Не удалось загрузить разрез")} onRetry={() => void cut.refetch()} />
        ) : null}
        {by !== undefined && cut.data ? (
          <CutTable
            by={by}
            data={cut.data}
            sort={sort}
            onSort={onSort}
            project={project}
            taskById={tasksById(taskList.data)}
            agentByName={agentByName}
            projectName={projectName}
          />
        ) : null}
      </section>

      <ComplexityReport project={project} />
      <ModelAreaReport project={project} />
      <AgentStats period={period} project={project} />
      {overview.data?.reconcile_available ? <UsageReconcile /> : null}
    </Page>
  );
}
