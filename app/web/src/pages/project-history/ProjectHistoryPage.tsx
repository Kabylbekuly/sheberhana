import { useMemo, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { FeedItem, FeedKind } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { EmptyState, ErrorState, LoadingState, PersonBadge, SwitchField, TaskId } from "@/components/app";
import { getDashboardFeed, listAgents, qk, type FeedFilters } from "../../api.ts";
import { ago } from "../../format.ts";
import { FEED_KIND_LABEL, taskUrl } from "../dashboard/labels.tsx";
import { t } from "@/i18n";

const LIMIT = 30;

type Group = "all" | "decisions" | "holds" | "runs" | "notes";

/** Те же виды событий, что в ленте главной. */
const GROUPS: { id: Group; label: string; kinds?: FeedKind[] }[] = [
  { id: "all", label: t("Все") },
  { id: "decisions", label: t("Решения"), kinds: ["take", "done", "to_review", "approve", "reject", "merged", "bounced"] },
  { id: "holds", label: t("Паузы"), kinds: ["hold", "hold_owner", "hold_auto", "resume"] },
  { id: "runs", label: t("Запуски"), kinds: ["run_started", "run_finished", "budget_stop"] },
  { id: "notes", label: t("Заметки"), kinds: ["note"] },
];

const SUCCESS: FeedKind[] = ["approve", "merged"];
const WARNING: FeedKind[] = ["reject", "bounced", "budget_stop", "check_failed"];

function kindClass(kind: FeedKind): string {
  if (SUCCESS.includes(kind)) return "border-success/50 bg-success/10 text-success";
  if (WARNING.includes(kind)) return "border-warning/60 bg-warning/10 text-warning";
  return "text-muted-foreground";
}

/** «День» проекта теперь в «Сегодня» с фильтром проекта. */
export const projectDayUrl = (pid: number, date?: string): string =>
  `/today${date ? `/${date}` : ""}?project=${pid}`;

function Row({ item, pid }: { item: FeedItem; pid: number }) {
  const [open, setOpen] = useState(false);
  const text = item.text.trim();
  const long = text.length > 160 || text.split("\n").length > 2;
  return (
    <li
      data-kind={item.kind}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-2 py-1.5 text-ui last:border-b-0"
    >
      <span title={item.time} className="w-24 shrink-0 text-xs whitespace-nowrap text-muted-foreground">
        {ago(item.time)}
      </span>
      <Badge variant="outline" className={cn("shrink-0", kindClass(item.kind))}>
        {t(FEED_KIND_LABEL[item.kind])}
      </Badge>
      <PersonBadge name={item.who} />
      {item.task_id ? (
        <Link to={taskUrl(pid, item.task_id)} className="flex max-w-full min-w-0 items-baseline gap-1.5 no-underline">
          <TaskId id={item.task_id} />
          {item.task_title ? <span className="truncate text-foreground">{item.task_title}</span> : null}
        </Link>
      ) : null}
      {text ? (
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
          <span className={cn("break-words whitespace-pre-wrap text-muted-foreground", !open && "line-clamp-2")}>{text}</span>
          {long ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto min-h-6 self-start p-0 text-xs"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? t("свернуть") : t("ещё")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * Вкладка «История» страницы «Проект»: лента событий проекта с фильтром по виду и агенту.
 * По умолчанию без служебных событий (заметки, продолжения, конец запуска); сверху — переход к дню в «Сегодня».
 */
export function ProjectHistory({ pid }: { pid: number }) {
  const navigate = useNavigate();
  const [agent, setAgent] = useState<string | undefined>(undefined);
  const [group, setGroup] = useState<Group>("all");
  const [service, setService] = useState(false);
  const [seen, setSeen] = useState<string[]>([]);

  const filters: FeedFilters = { project: pid, limit: LIMIT };
  if (agent !== undefined) filters.agent = agent;
  const kinds = GROUPS.find((g) => g.id === group)?.kinds;
  if (kinds) filters.kind = kinds;
  // выбранный вид событий важнее: «Заметки» без служебных были бы всегда пусты
  else if (!service) filters.important = true;

  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const q = useInfiniteQuery({
    queryKey: qk.dashboardFeed(filters),
    queryFn: ({ pageParam }) => getDashboardFeed({ ...filters, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (p) => p.next_before ?? undefined,
  });
  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);

  // имена из ленты (безымянные исполнители) копятся, чтобы выбор не пропадал при фильтрации
  const loadedWho = items.map((i) => i.who);
  if (loadedWho.some((w) => !seen.includes(w))) setSeen([...new Set([...seen, ...loadedWho])]);
  const agentNames = [...new Set([...(agents.data?.map((a) => a.name) ?? []), ...seen, ...(agent ? [agent] : [])])].sort();

  const filtered = agent !== undefined || group !== "all";
  const reset = () => {
    setAgent(undefined);
    setGroup("all");
  };

  return (
    <section aria-labelledby="project-feed-title" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="project-feed-title" className="m-0 text-sm font-semibold">
          {t("Лента событий")}
        </h3>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Link to={projectDayUrl(pid)} className="text-sm">
            {t("День")}
          </Link>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {t("Дата")}
            <input
              type="date"
              aria-label={t("Дата дня")}
              className="h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground"
              onChange={(e) => {
                if (e.target.value) navigate(projectDayUrl(pid, e.target.value));
              }}
            />
          </label>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          size="sm"
          aria-label={t("Агент")}
          value={agent ?? ""}
          onChange={(e) => setAgent(e.target.value === "" ? undefined : e.target.value)}
        >
          <NativeSelectOption value="">{t("Все агенты")}</NativeSelectOption>
          {agentNames.map((n) => (
            <NativeSelectOption key={n} value={n}>
              {n}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          aria-label={t("Вид событий")}
          value={group}
          onValueChange={(v) => v && setGroup(v as Group)}
        >
          {GROUPS.map((g) => (
            <ToggleGroupItem key={g.id} value={g.id}>
              {g.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {group === "all" ? (
          <div className="w-fit">
            <SwitchField label={t("Служебные события")}checked={service} onCheckedChange={setService} />
          </div>
        ) : null}
      </div>
      {q.isPending ? (
        <LoadingState text={t("загружаю…")} rows={3} />
      ) : q.isError ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyState
            title={t("По этому фильтру событий нет")}
            action={
              <Button variant="outline" size="sm" onClick={reset}>
                {t("Сбросить фильтр")}
              </Button>
            }
          />
        ) : (
          <EmptyState title={t("Событий нет")} />
        )
      ) : (
        <>
          <ul className="m-0 list-none rounded-md border border-border p-0">
            {items.map((it) => (
              <Row key={it.id} item={it} pid={pid} />
            ))}
          </ul>
          {q.hasNextPage ? (
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              disabled={q.isFetchingNextPage}
              aria-busy={q.isFetchingNextPage || undefined}
              onClick={() => void q.fetchNextPage()}
            >
              {q.isFetchingNextPage ? t("Загружаю …") : t("Показать раньше")}
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

/** Старый адрес `/p/:pid/history` — вкладка «История» страницы «Проект». */
export function ProjectHistoryRedirect() {
  const pid = useParams().pid ?? "";
  return <Navigate to={`/p/${pid}/overview?tab=history`} replace />;
}
