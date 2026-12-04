import { t } from "@/i18n";
import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { FeedItem, FeedKind } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyState, ErrorState, LoadingState, PersonBadge, TaskId } from "@/components/app";
import { ago, duration, money, tokens } from "../../../format.ts";
import { getDashboard, getDashboardFeed, listAgents, qk, type FeedFilters } from "../../../api.ts";
import { FEED_KIND_LABEL, projectUrl, taskUrl } from "../labels.tsx";

const LIMIT = 30;
/** Текст длиннее этого (или больше двух строк) сворачивается до двух строк с кнопкой «ещё». */
const LONG_TEXT = 160;
const TEXT_LINES = 2;

type Group = "all" | "decisions" | "holds" | "runs" | "notes";

const GROUPS: { id: Group; label: string; kinds?: FeedKind[] }[] = [
  { id: "all", label: t("Все") },
  { id: "decisions", label: t("Решения"), kinds: ["take", "done", "to_review", "approve", "reject", "merged", "bounced"] },
  { id: "holds", label: t("Паузы"), kinds: ["hold", "hold_owner", "hold_auto", "resume"] },
  { id: "runs", label: t("Запуски"), kinds: ["run_started", "run_finished", "budget_stop"] },
  { id: "notes", label: t("Заметки"), kinds: ["note"] },
];

const SUCCESS: FeedKind[] = ["approve", "merged"];
const WARNING: FeedKind[] = ["reject", "bounced", "budget_stop", "check_failed"];
const PAUSE: FeedKind[] = ["hold", "hold_owner", "hold_auto"];

/** Цвет метки вида — токены темы; смысл всегда ещё и в подписи. */
function kindStyle(kind: FeedKind): { variant: "outline" | "secondary"; className?: string } {
  if (SUCCESS.includes(kind)) return { variant: "outline", className: "border-success/50 bg-success/10 text-success" };
  if (WARNING.includes(kind)) return { variant: "outline", className: "border-warning/60 bg-warning/10 text-warning" };
  if (PAUSE.includes(kind)) return { variant: "secondary", className: "font-semibold" };
  return { variant: "outline", className: "text-muted-foreground" };
}

/** Статус завершённого запуска — плашкой; неизвестный статус показываем как есть. */
const RUN_STATUS = new Map<string, { label: string; className: string }>([
  ["ok", { label: t("успешно"), className: "border-success/50 bg-success/10 text-success" }],
  ["error", { label: t("ошибка"), className: "border-destructive/50 bg-destructive/10 text-destructive" }],
  ["stopped", { label: t("остановлен"), className: "border-warning/60 bg-warning/10 text-warning" }],
]);

function runStatus(item: FeedItem): { label: string; className: string } | null {
  const s = item.kind === "run_finished" ? item.run?.status : undefined;
  if (!s) return null;
  return RUN_STATUS.get(s) ?? { label: s, className: "text-muted-foreground" };
}

/** Итог завершённого запуска без статуса: цена, токены, время, движок и модель. */
function runSummary(item: FeedItem): string | null {
  const r = item.run;
  if (!r || item.kind !== "run_finished") return null;
  const parts: string[] = [];
  if (r.cost_usd !== undefined) parts.push(money(r.cost_usd));
  if (r.tokens !== undefined) parts.push(t("{n} ток.", { n: tokens(r.tokens) }));
  if (r.seconds !== undefined) parts.push(duration(r.seconds));
  parts.push(r.model ? `${r.engine} · ${r.model}` : r.engine);
  return parts.join(" · ");
}

const PREFIX = /^(HOLD|DONE):\s*/i;
const MERGED = /^влита в ([^\s(,]+)(?:\s*\(коммит\s+([0-9a-f]{4,40})\))?/i;
const MERGE_TAIL = /ветка и рабочая копия удалены/i;
const PUNCT_EDGE = /^[\s,.;:—–-]+|[\s,.;:—–-]+$/g;

/** Текст для показа: префикс вида убран; у слияния — «Влита в …» и хеш отдельно, служебный хвост отброшен. */
function bodyOf(item: FeedItem): { text: string; merged?: { into: string; hash?: string } } {
  const raw = item.text.trim();
  if (item.kind === "merged") {
    const m = MERGED.exec(raw);
    if (m) {
      const rest = raw.slice(m[0].length).replace(MERGE_TAIL, "").replace(PUNCT_EDGE, "");
      return { text: rest, merged: { into: m[1], hash: m[2]?.slice(0, 7) } };
    }
  }
  return { text: raw.replace(PREFIX, "") };
}

function FeedRow({ item }: { item: FeedItem }) {
  const [open, setOpen] = useState(false);
  const body = bodyOf(item);
  const long = body.text.length > LONG_TEXT || body.text.split("\n").length > TEXT_LINES;
  const style = kindStyle(item.kind);
  const summary = runSummary(item);
  const status = runStatus(item);
  return (
    <li
      data-kind={item.kind}
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-2 py-1.5 text-ui last:border-b-0"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            tabIndex={0}
            className="w-24 shrink-0 text-xs whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            {ago(item.time)}
          </span>
        </TooltipTrigger>
        <TooltipContent>{item.time}</TooltipContent>
      </Tooltip>
      <Badge variant={style.variant} className={cn("shrink-0", style.className)}>
        {t(FEED_KIND_LABEL[item.kind])}
      </Badge>
      <PersonBadge name={item.who} />
      <Link to={projectUrl(item.project_id)} className="shrink-0 text-xs text-muted-foreground">
        {item.project_name}
      </Link>
      {item.task_id ? (
        <Link to={taskUrl(item.project_id, item.task_id)} className="flex max-w-full min-w-0 items-baseline gap-1.5 no-underline">
          <TaskId id={item.task_id} />
          {item.task_title ? <span className="truncate text-foreground">{item.task_title}</span> : null}
        </Link>
      ) : null}
      <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5">
        {status || summary ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            {status ? (
              <Badge variant="outline" className={cn("h-5 px-1.5", status.className)}>
                {status.label}
              </Badge>
            ) : null}
            {summary ? <span className="font-medium">{summary}</span> : null}
          </div>
        ) : null}
        {body.merged ? (
          <div className="flex flex-wrap items-baseline gap-2">
            <span>{t("Влита в {branch}", { branch: body.merged.into })}</span>
            {body.merged.hash ? <code className="font-mono text-xs text-muted-foreground">{body.merged.hash}</code> : null}
          </div>
        ) : null}
        {body.text ? (
          <span
            className={cn("break-words whitespace-pre-wrap text-muted-foreground", !open && "line-clamp-2")}
          >
            {body.text}
          </span>
        ) : null}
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
    </li>
  );
}

/** Лента решений по всем проектам: фильтры, подгрузка более ранних по курсору. */
export function DecisionFeed() {
  const [project, setProject] = useState<number | undefined>(undefined);
  const [agent, setAgent] = useState<string | undefined>(undefined);
  const [group, setGroup] = useState<Group>("all");
  const [seen, setSeen] = useState<string[]>([]);

  const filters: FeedFilters = { limit: LIMIT };
  if (project !== undefined) filters.project = project;
  if (agent !== undefined) filters.agent = agent;
  const kinds = GROUPS.find((g) => g.id === group)?.kinds;
  if (kinds) filters.kind = kinds;

  const dash = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  const agents = useQuery({ queryKey: qk.agents(), queryFn: listAgents });
  const q = useInfiniteQuery({
    queryKey: qk.dashboardFeed(filters),
    queryFn: ({ pageParam }) => getDashboardFeed({ ...filters, before: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (p) => p.next_before ?? undefined,
  });

  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data]);

  // Имена, встреченные в ленте (безымянные исполнители), копятся, чтобы выбор не пропадал при фильтрации.
  const loadedWho = items.map((i) => i.who);
  if (loadedWho.some((w) => !seen.includes(w))) setSeen([...new Set([...seen, ...loadedWho])]);
  const agentNames = [...new Set([...(agents.data?.map((a) => a.name) ?? []), ...seen, ...(agent ? [agent] : [])])].sort();

  const filtered = project !== undefined || agent !== undefined || group !== "all";
  const reset = () => {
    setProject(undefined);
    setAgent(undefined);
    setGroup("all");
  };

  return (
    <section aria-labelledby="dashboard-feed-title" className="flex flex-col gap-2">
      <h2 id="dashboard-feed-title" className="m-0 text-sm font-semibold">
        {t("Лента решений")}
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          size="sm"
          aria-label={t("Проект")}
          value={project === undefined ? "" : String(project)}
          onChange={(e) => setProject(e.target.value === "" ? undefined : Number(e.target.value))}
        >
          <NativeSelectOption value="">{t("Все проекты")}</NativeSelectOption>
          {dash.data?.projects.map((p) => (
            <NativeSelectOption key={p.id} value={String(p.id)}>
              {p.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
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
              <FeedRow key={it.id} item={it} />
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
