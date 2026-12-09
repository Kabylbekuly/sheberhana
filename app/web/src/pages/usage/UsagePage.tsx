import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { UsageCutEnum, UsagePeriodEnum } from "@sheberhana/shared";
import type { Task, UsageCut, UsageLimit, UsagePeriod, UsageRow } from "@sheberhana/shared";
import { getUsage, listAgents, listAllTasks, listProjects, listTasks, qk } from "../../api.ts";
import { duration, parseTime, pct, tokens } from "../../format.ts";
import { loadLastProject } from "../../layout/project.ts";
import { ArrowDownIcon, ArrowUpIcon, ChevronsUpDownIcon } from "lucide-react";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, SelectField, TaskRef } from "@/components/app";
import { Card } from "@/components/ui/card";
import { t } from "@/i18n";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ComplexityReport } from "./ComplexityReport.tsx";
import { UsageReconcile } from "./UsageReconcile.tsx";
import { PlanUsageSection } from "./PlanUsageSection.tsx";

const CUTS: { by: UsageCut; label: string }[] = [
  { by: "run", label: t("Запуски") },
  { by: "task", label: t("Задачи") },
  { by: "feature", label: t("Фичи") },
  { by: "project", label: t("Проекты") },
  { by: "agent", label: t("Агенты и исполнители") },
  { by: "model", label: t("Модели") },
  { by: "engine", label: t("Движки") },
  { by: "day", label: t("Дни") },
];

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

const WEEKDAY = [t("вс"), t("пн"), t("вт"), t("ср"), t("чт"), t("пт"), t("сб")];

/** «пт 17:00» — когда сбросится лимит. */
function resetLabel(at: string): string {
  const d = parseTime(at);
  if (Number.isNaN(d.getTime())) return at;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${WEEKDAY[d.getDay()]} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const engineName = (e: string) => e.charAt(0).toUpperCase() + e.slice(1);

/** Недельный лимит по движкам: «Claude: за неделю использовано 66%, осталось 34%, сброс пт 17:00». */
function LimitsBlock({ limits }: { limits: UsageLimit[] }) {
  return (
    <section aria-label={t("Лимит недели")} className="flex flex-col gap-3">
      {limits.map((l) => {
        const name = engineName(l.engine);
        const used = l.used_pct === null ? null : Math.min(100, l.used_pct);
        const text =
          l.used_pct === null
            ? t("{name}: лимит недели не известен", { name })
            : t("{name}: за неделю использовано {used}", { name, used: pct(l.used_pct) }) +
              (l.left_pct === null ? "" : t(", осталось {left}", { left: pct(l.left_pct) })) +
              (l.resets_at ? t(", сброс {when}", { when: resetLabel(l.resets_at) }) : "");
        return (
          <div key={l.engine} data-engine={l.engine} className="flex flex-col gap-1">
            <p className="m-0 text-sm">
              {text}
              {l.source === "estimate" && used !== null ? <span className="text-muted-foreground">{t(" (оценка)")}</span> : null}
            </p>
            {used !== null ? (
              <div className="h-2 w-full max-w-md overflow-hidden rounded-full bg-muted">
                <div
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(used)}
                  aria-label={t("{name}: использовано за неделю", { name })}
                  className={
                    used >= 100
                      ? "h-full rounded-full bg-destructive"
                      : used >= 80
                        ? "h-full rounded-full bg-warning"
                        : "h-full rounded-full bg-primary"
                  }
                  style={{ width: `${used}%` }}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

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

export function UsagePage() {
  const [params, setParams] = useSearchParams();
  const rawBy = UsageCutEnum.safeParse(params.get("by"));
  const by: UsageCut = rawBy.success ? rawBy.data : "task";
  const rawPeriod = UsagePeriodEnum.safeParse(params.get("period"));
  const period: UsagePeriod = rawPeriod.success ? rawPeriod.data : "week";

  const rawProject = params.get("project");
  let project: number | undefined;
  if (rawProject === null) project = loadLastProject() ?? undefined;
  else if (/^\d+$/.test(rawProject)) project = Number(rawProject);

  const rawAgent = params.get("agent");
  const agentId = rawAgent !== null && /^\d+$/.test(rawAgent) ? Number(rawAgent) : undefined;

  const [sort, setSort] = useState<Sort>(null);

  const projects = useQuery({ queryKey: qk.projects(), queryFn: listProjects });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  // Названия задач для разрезов «Задачи» и «Фичи»: расход приходит только с ID.
  const taskList = useQuery({
    queryKey: project === undefined ? qk.allTasks() : qk.tasks(project),
    queryFn: () => (project === undefined ? listAllTasks() : listTasks(project)),
    enabled: by === "task" || by === "feature",
  });
  // «Эта неделя» — по умолчанию на сервисе: в запрос и в адрес не добавляется
  const apiPeriod = period === "week" ? undefined : period;
  const usage = useQuery({
    queryKey: qk.usage(by, project, agentId, apiPeriod),
    queryFn: () => getUsage(by, project, agentId, apiPeriod),
  });

  const update = (next: { by?: UsageCut; project?: number | null; agent?: number | null; period?: UsagePeriod }) => {
    const p = new URLSearchParams(params);
    p.set("by", next.by ?? by);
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

  const taskById = tasksById(taskList.data);

  const data = usage.data;
  const rows = data ? sortRows(data.rows, by, sort) : [];
  const eff = sort ?? defaultSort(by);
  const maxPct = data ? Math.max(0, ...data.rows.map((r) => r.week_pct ?? 0)) : 0;
  const totalPct = data?.total.week_pct ?? 0;
  const pctText = (v: number | null | undefined, estimate: boolean | undefined) =>
    v === null || v === undefined ? "—" : `${estimate ? "≈" : ""}${pct(v)}`;

  const totals = data
    ? [
        { label: t("Запусков"), value: String(data.total.runs) },
        { label: t("Неудачных"), value: String(data.failed) },
        { label: t("% недели"), value: pctText(data.total.week_pct, data.total.estimate) },
        { label: t("Токенов"), value: tokens(data.total.tokens) },
        { label: t("Выход"), value: tokens(data.total.output) },
        { label: t("Время"), value: duration(data.total.seconds) },
      ]
    : [];

  return (
    <Page header={<PageHeader />}>
      <PlanUsageSection />
      <div className="flex flex-wrap items-end gap-3">
        <div className="max-w-full overflow-x-auto">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            aria-label={t("Разрез")}
            value={by}
            onValueChange={(v) => {
              if (v) update({ by: v as UsageCut });
            }}
          >
            {CUTS.map((c) => (
              <ToggleGroupItem key={c.by} value={c.by}>
                {c.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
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

      {usage.isPending ? <LoadingState /> : null}
      {usage.error ? (
        <ErrorState error={usage.error} title={t("Не удалось загрузить расход")} onRetry={() => void usage.refetch()} />
      ) : null}

      {data ? (
        <>
          {data.limits && data.limits.length > 0 ? <LimitsBlock limits={data.limits} /> : null}
          {agentId !== undefined ? (
            <p className="m-0 flex items-center gap-2">
              <span>{t("Расход агента {name}", { name: selectedAgent ? selectedAgent.name : `#${agentId}` })}</span>
              <Link to={`/agents/${agentId}`} className="text-primary underline-offset-4 hover:underline">
                {t("Открыть агента")}
              </Link>
            </p>
          ) : null}
          <dl className="m-0 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            {totals.map((tile) => (
              <Card key={tile.label} className="flex flex-col gap-1 px-4 py-3">
                <dd className="m-0 text-xl font-semibold tabular-nums">{tile.value}</dd>
                <dt className="text-xs text-muted-foreground">{tile.label}</dt>
              </Card>
            ))}
          </dl>
          <p className="m-0 text-xs text-muted-foreground">
            {t("Расход запусков приложения, включая планирование, без задач старой доски.")}
          </p>
          <p className="m-0 text-xs text-muted-foreground">
            {t("% недели — доля недельного лимита подписки; «≈» — оценка, когда снимка лимита от движка нет.")}
          </p>

          {data.rows.length === 0 ? (
            <EmptyState title={t("расхода пока нет")} />
          ) : (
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
                    const taskLike = by === "task" || by === "feature";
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
                          ) : by === "agent" && agentByName.has(r.key) ? (
                            <Link to={`/agents/${agentByName.get(r.key)!.id}`}>{r.key}</Link>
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
                          <div
                            role="presentation"
                            title={`${share.toFixed(0)}%`}
                            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          >
                            <div className="h-full rounded-full bg-primary" style={{ width: `${width}%` }} />
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </table>
            </div>
          )}
        </>
      ) : null}

      <ComplexityReport project={project} />
      <UsageReconcile />
    </Page>
  );
}
