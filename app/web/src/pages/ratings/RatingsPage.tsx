import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import type { RatingRow } from "@sheberhana/shared";
import { getRatings, listRoles, qk, type RatingFilters } from "../../api.ts";
import { duration, money } from "../../format.ts";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { Badge } from "@/components/ui/badge";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ExamsSection } from "./Exams.tsx";
import { StarsValue } from "./Stars.tsx";

const PERIODS = [
  { days: 7, label: "7 дней" },
  { days: 30, label: "30 дней" },
  { days: 0, label: "всё время" },
] as const;
const COMPLEXITIES = [
  { value: "", label: "все" },
  { value: "easy", label: "лёгкие" },
  { value: "normal", label: "обычные" },
  { value: "hard", label: "сложные" },
] as const;

/** Лучшим в группе считаем только тех, у кого хватает влитых задач. */
export const BEST_MIN_TASKS = 3;

type SortKey = "label" | "owner" | "first" | "tasks" | "returns" | "seconds" | "cost";
const COLUMNS: { key: SortKey; title: string; align?: "right" }[] = [
  { key: "label", title: "Агент · модель" },
  { key: "owner", title: "Звёзды владельца", align: "right" },
  { key: "first", title: "С первого раза", align: "right" },
  { key: "tasks", title: "Влито", align: "right" },
  { key: "returns", title: "Возвратов на задачу", align: "right" },
  { key: "seconds", title: "Среднее время", align: "right" },
  { key: "cost", title: "Средняя цена", align: "right" },
];

/** Доля влитых с первого раза; нет влитых — null. */
export const firstShare = (r: RatingRow): number | null => (r.tasks > 0 ? r.first_time / r.tasks : null);
const pct = (v: number | null): string => (v === null ? "—" : `${Math.round(v * 100)}%`);

function sortValue(r: RatingRow, key: SortKey): string | number | null {
  switch (key) {
    case "label":
      return r.label;
    case "owner":
      return r.owner_stars;
    case "first":
      return firstShare(r);
    case "tasks":
      return r.tasks;
    case "returns":
      return r.avg_returns;
    case "seconds":
      return r.avg_seconds;
    case "cost":
      return r.avg_cost_usd;
  }
}

function sortRows(rows: RatingRow[], key: SortKey | null, dir: 1 | -1): RatingRow[] {
  if (key === null) return rows;
  return [...rows].sort((a, b) => {
    const x = sortValue(a, key);
    const y = sortValue(b, key);
    if (x === null && y === null) return 0;
    if (x === null) return 1; // пустые всегда внизу
    if (y === null) return -1;
    const c = typeof x === "string" ? x.localeCompare(String(y), "ru") : x - (y as number);
    return c * dir;
  });
}

/** Ключи лучших в группе: наибольший «% с первого раза» среди тех, у кого влито ≥ 3. */
export function bestKeys(rows: RatingRow[]): Set<string> {
  const ok = rows.filter((r) => r.tasks >= BEST_MIN_TASKS);
  if (ok.length < 2) return new Set(); // сравнивать не с кем
  const top = Math.max(...ok.map((r) => firstShare(r) ?? 0));
  return new Set(ok.filter((r) => (firstShare(r) ?? 0) === top).map((r) => r.key));
}

interface Group {
  id: string;
  title: string;
  rows: RatingRow[];
}

const GRID = "md:grid md:grid-cols-[minmax(10rem,2fr)_repeat(6,minmax(5.5rem,1fr))] md:items-center md:gap-3";

function RatingLine({ row, best }: { row: RatingRow; best: boolean }) {
  const first = firstShare(row);
  const name = row.agent_id !== null ? (
    <Link to={`/agents/${row.agent_id}`} className="font-medium">
      {row.label}
    </Link>
  ) : (
    <span className="font-medium">{row.label}</span>
  );
  const cell = (title: string, value: React.ReactNode) => (
    <div role="cell" className="flex items-baseline justify-between gap-2 md:justify-end">
      <span className="text-xs text-muted-foreground md:hidden">{title}</span>
      <span className="text-sm tabular-nums">{value}</span>
    </div>
  );
  return (
    <li
      role="row"
      aria-label={row.label}
      className={`flex flex-col gap-1.5 rounded-lg border bg-card p-3 md:rounded-none md:border-0 md:border-b md:bg-transparent md:px-3 md:py-2 ${GRID}`}
    >
      <div role="rowheader" className="flex min-w-0 flex-wrap items-center gap-2">
        {name}
        {best ? (
          <Badge variant="secondary" title="Больше всего влито с первого раза в группе">
            лучший
          </Badge>
        ) : null}
      </div>
      <div role="cell" className="flex items-center justify-between gap-2 md:justify-end">
        <span className="text-xs text-muted-foreground md:hidden">Звёзды владельца</span>
        <StarsValue value={row.owner_stars} count={row.owner_count} label="Звёзды владельца" />
      </div>
      {cell("С первого раза", pct(first))}
      {cell("Влито", row.tasks)}
      {cell("Возвратов на задачу", row.tasks > 0 ? row.avg_returns.toFixed(1) : "—")}
      {cell("Среднее время", row.tasks > 0 ? duration(row.avg_seconds) : "—")}
      {cell("Средняя цена", row.tasks > 0 ? money(row.avg_cost_usd) : "—")}
    </li>
  );
}

function RatingGroup({ group, sort }: { group: Group; sort: { key: SortKey | null; dir: 1 | -1 } }) {
  const rows = sortRows(group.rows, sort.key, sort.dir);
  const best = bestKeys(group.rows);
  return (
    <section aria-label={group.title} className="flex flex-col gap-2">
      <h3 className="m-0 text-sm font-semibold">{group.title}</h3>
      <ul role="rowgroup" className="m-0 flex list-none flex-col gap-2 p-0 md:gap-0 md:overflow-hidden md:rounded-lg md:border">
        {rows.map((r) => (
          <RatingLine key={r.key} row={r} best={best.has(r.key)} />
        ))}
      </ul>
    </section>
  );
}

export function RatingsPage() {
  const [days, setDays] = useState<number>(30);
  const [complexity, setComplexity] = useState<"" | "easy" | "normal" | "hard">("");
  const [sort, setSort] = useState<{ key: SortKey | null; dir: 1 | -1 }>({ key: null, dir: -1 });

  const filters: RatingFilters = { days, ...(complexity ? { complexity } : {}) };
  const ratings = useQuery({ queryKey: qk.ratings(filters), queryFn: () => getRatings(filters) });
  const roles = useQuery({ queryKey: qk.roles(), queryFn: listRoles });

  const groups = useMemo<Group[]>(() => {
    const rows = ratings.data ?? [];
    const out: Group[] = [];
    const used = new Set<string>();
    for (const role of [...(roles.data ?? [])].sort((a, b) => a.position - b.position)) {
      const mine = rows.filter((r) => r.kind === "agent" && r.role === role.key);
      if (mine.length) out.push({ id: role.key, title: role.title, rows: mine });
      mine.forEach((r) => used.add(r.key));
    }
    const other = rows.filter((r) => r.kind === "agent" && !used.has(r.key));
    if (other.length) out.push({ id: "no-role", title: "Без роли", rows: other });
    const anon = rows.filter((r) => r.kind === "model");
    if (anon.length) out.push({ id: "anonymous", title: "Без агента", rows: anon });
    return out;
  }, [ratings.data, roles.data]);

  function toggleSort(key: SortKey) {
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === "label" ? 1 : -1 }));
  }

  const ariaSort = (key: SortKey) =>
    sort.key === key ? (sort.dir === 1 ? ("ascending" as const) : ("descending" as const)) : ("none" as const);

  return (
    <Page header={<PageHeader />}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end gap-4">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Период
            <NativeSelect value={String(days)} onChange={(e) => setDays(Number(e.target.value))} aria-label="Период">
              {PERIODS.map((p) => (
                <NativeSelectOption key={p.days} value={p.days}>
                  {p.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Сложность
            <NativeSelect
              value={complexity}
              onChange={(e) => setComplexity(e.target.value as typeof complexity)}
              aria-label="Сложность"
            >
              {COMPLEXITIES.map((c) => (
                <NativeSelectOption key={c.value} value={c.value}>
                  {c.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground md:hidden">
            Сортировка
            <NativeSelect
              value={sort.key ?? ""}
              onChange={(e) => setSort({ key: (e.target.value || null) as SortKey | null, dir: e.target.value === "label" ? 1 : -1 })}
              aria-label="Сортировка карточек"
            >
              <NativeSelectOption value="">как есть</NativeSelectOption>
              {COLUMNS.map((c) => (
                <NativeSelectOption key={c.key} value={c.key}>
                  {c.title}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        </div>

        {ratings.isPending ? <LoadingState rows={4} /> : null}
        {ratings.isError ? (
          <ErrorState error={ratings.error} title="Не удалось загрузить рейтинг:" onRetry={() => void ratings.refetch()} />
        ) : null}
        {ratings.data && groups.length === 0 ? (
          <EmptyState
            title="Оценок пока нет"
            description="Агенты появятся в рейтинге, когда исполнителя запускают как агента (страница «Исполнители»); анонимные исполнители — в группе «Без агента»."
          />
        ) : null}
        {groups.length > 0 ? (
          <div role="table" aria-label="Рейтинг агентов" className="flex flex-col gap-5">
            <div role="row" className={`hidden border-b px-3 pb-1 text-xs text-muted-foreground ${GRID}`}>
              {COLUMNS.map((c) => (
                <div key={c.key} role="columnheader" aria-sort={ariaSort(c.key)} className={c.align ? "text-right" : ""}>
                  <button
                    type="button"
                    onClick={() => toggleSort(c.key)}
                    className="inline-flex cursor-pointer items-center gap-0.5 border-0 bg-transparent p-0 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {c.title}
                    {sort.key === c.key ? (
                      sort.dir === 1 ? (
                        <ArrowUpIcon aria-hidden="true" className="size-3" />
                      ) : (
                        <ArrowDownIcon aria-hidden="true" className="size-3" />
                      )
                    ) : null}
                  </button>
                </div>
              ))}
            </div>
            {groups.map((g) => (
              <RatingGroup key={g.id} group={g} sort={sort} />
            ))}
          </div>
        ) : null}

        <ExamsSection />
      </div>
    </Page>
  );
}
