import { useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ChevronDownIcon, ChevronRightIcon, NetworkIcon } from "lucide-react";
import type { GraphFullNode } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { getGraph, qk } from "../../api.ts";
import { GraphCanvas } from "./GraphCanvas.tsx";
import {
  DEFAULT_DEPTH,
  DEFAULT_GROUPS,
  GROUP_KEYS,
  GROUP_LABEL,
  LOCAL_DEPTHS,
  LOCAL_GRAPH_PARAMS,
  localGraph,
  lockedGroups,
  pickGroups,
  withLocked,
  type GroupKey,
  type LocalDepth,
  type LocalGroups,
} from "./local.ts";
import { nodeUrl } from "./model.ts";
import { kbGraphUrl } from "./url.ts";

export interface LocalGraphProps {
  pid: number;
  /** Ключ узла, вокруг которого строится граф: `task:ID`, `page:12`, `idea:3`, `plan:7`. */
  center: string;
  /** Начальная глубина, 1–3. */
  depth?: LocalDepth;
  /** Блок раскрыт сразу; по умолчанию свёрнут, и граф не запрашивается, пока его не раскроют. */
  defaultOpen?: boolean;
  className?: string;
}

const CHIP =
  "inline-flex h-6 items-center rounded-md border border-border px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-70";
const chip = (on: boolean) => cn(CHIP, on ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50");

/**
 * Блок «Граф» на странице одного объекта: маленький граф вокруг него, как «Local graph» в Obsidian.
 * Свёрнут, пока не раскроют: граф проекта запрашивается только при раскрытии.
 */
export function LocalGraph({ pid, center, depth = DEFAULT_DEPTH, defaultOpen = false, className }: LocalGraphProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <section aria-label={t("Граф")} data-part="local-graph" className={cn("rounded-lg border border-border text-sm", className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {open ? <ChevronDownIcon aria-hidden="true" className="size-4" /> : <ChevronRightIcon aria-hidden="true" className="size-4" />}
        {t("Граф")}
      </button>
      {open ? (
        <div id={bodyId} className="flex flex-col gap-2 px-3 pb-3">
          <LocalGraphBody pid={pid} center={center} initialDepth={depth} />
        </div>
      ) : null}
    </section>
  );
}

function LocalGraphBody({ pid, center, initialDepth }: { pid: number; center: string; initialDepth: LocalDepth }) {
  const navigate = useNavigate();
  const [depth, setDepth] = useState<LocalDepth>(initialDepth);
  const [picked, setPicked] = useState<LocalGroups>(DEFAULT_GROUPS);
  const [selected, setSelected] = useState<string | null>(null);

  const locked = useMemo(() => new Set<GroupKey>(lockedGroups(center)), [center]);
  const groups = useMemo(() => withLocked(picked, center), [picked, center]);

  // один запрос на все переключатели: глубина и «Собрать по» перестраивают граф без нового запроса
  const graph = useQuery({
    queryKey: qk.graph(pid, LOCAL_GRAPH_PARAMS),
    queryFn: () => getGraph(pid, LOCAL_GRAPH_PARAMS),
  });
  const local = useMemo(
    () => (graph.data ? localGraph(pickGroups(graph.data, groups), center, depth) : null),
    [graph.data, groups, center, depth],
  );
  const centre = useMemo(() => new Set([center]), [center]);
  const shownSelected = selected !== null && local?.nodes.some((n) => n.key === selected) ? selected : null;

  const open = (n: GraphFullNode) => void navigate(nodeUrl(pid, n));

  let body;
  if (graph.isPending) {
    body = <LoadingState rows={2} text={t("граф загружается…")} />;
  } else if (graph.isError) {
    body = <ErrorState error={graph.error} title={t("Граф не загрузился")}onRetry={() => void graph.refetch()} />;
  } else if (local === null || local.nodes.length <= 1) {
    body = (
      <EmptyState
        className="p-4 md:p-4"
        title={t("Связей пока нет")}
        description={t(
          "Ссылки [[…]], зависимости, вехи и идеи появятся здесь, когда у этого объекта будут связи. Попробуйте включить другие связи в «Собрать по».",
        )}
      />
    );
  } else {
    body = (
      <GraphCanvas
        graph={local}
        label={t("Граф вокруг объекта")}
        matches={centre}
        selected={shownSelected}
        onSelect={setSelected}
        onOpen={open}
        toolbar={false}
        legend={false}
        className="h-[280px] min-h-[280px]"
      />
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label={t("Глубина")} className="flex items-center gap-1">
          <span aria-hidden="true" className="text-xs text-muted-foreground">
            {t("Глубина")}
          </span>
          {LOCAL_DEPTHS.map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={d === depth}
              aria-label={t("Глубина {n}", { n: d })}
              onClick={() => setDepth(d)}
              className={cn(chip(d === depth), "min-w-6 justify-center tabular-nums")}
            >
              {d}
            </button>
          ))}
        </div>
        <div role="group" aria-label={t("Собрать по")} className="flex flex-wrap items-center gap-1">
          <span aria-hidden="true" className="text-xs text-muted-foreground">
            {t("Собрать по")}
          </span>
          {GROUP_KEYS.map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={groups[k]}
              disabled={locked.has(k)}
              title={locked.has(k) ? t("Без этих связей объекта нет в графе") : undefined}
              onClick={() => setPicked({ ...picked, [k]: !groups[k] })}
              className={chip(groups[k])}
            >
              {GROUP_LABEL[k]}
            </button>
          ))}
        </div>
        <Button asChild size="sm" variant="ghost" className="ml-auto text-foreground! no-underline max-sm:ml-0">
          <Link to={kbGraphUrl(pid, center)}>
            <NetworkIcon aria-hidden="true" />
            {t("Открыть в полном графе")}
          </Link>
        </Button>
      </div>
      {body}
      {local !== null && local.nodes.length > 1 ? (
        <p className="m-0 text-xs text-muted-foreground">
          {t("узлов: {nodes} · связей: {edges} · клик — соседи, двойной клик или Enter — открыть", {
            nodes: local.nodes.length,
            edges: local.edges.length,
          })}
        </p>
      ) : null}
    </>
  );
}
