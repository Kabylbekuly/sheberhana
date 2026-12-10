import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import type { RunSearchHit, RunSearchKind } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from "@/components/app";
import { t } from "@/i18n";
import { runSearchKey, searchRuns } from "./api.ts";

/** Пауза перед запросом, мс. */
export const RUN_SEARCH_DELAY = 250;
const FILES_SHOWN = 5;

const FILTERS: { kind: RunSearchKind | null; label: () => string }[] = [
  { kind: null, label: () => t("Всё") },
  { kind: "run", label: () => t("Запуски") },
  { kind: "task", label: () => t("Задачи") },
];

/** Значение `?kind=` → вид; чужое значение — «всё». */
export function parseKind(v: string | null): RunSearchKind | null {
  return v === "run" || v === "task" ? v : null;
}

const taskUrl = (pid: number, id: string) => `/p/${pid}/tasks/${encodeURIComponent(id)}`;

function Card({ pid, hit }: { pid: number; hit: RunSearchHit }) {
  const shown = hit.files.slice(0, FILES_SHOWN);
  const more = hit.files.length - shown.length;
  return (
    <li className="flex flex-col gap-1 rounded-md border p-3" data-kind={hit.kind}>
      <div className="flex flex-wrap items-center gap-2">
        {hit.taskId ? (
          <Link to={taskUrl(pid, hit.taskId)} className="font-medium text-foreground!">
            {hit.title || hit.taskId}
          </Link>
        ) : (
          <span className="font-medium">{hit.title}</span>
        )}
        <Badge variant="secondary">{hit.status}</Badge>
        <span className="text-xs text-muted-foreground">{hit.kind === "run" ? t("запуск") : t("задача")}</span>
      </div>
      {hit.outcome ? <p className="m-0 text-sm">{hit.outcome}</p> : null}
      {hit.snippet ? <p className="m-0 text-sm text-muted-foreground">{hit.snippet}</p> : null}
      {shown.length > 0 ? (
        <ul aria-label={t("Файлы")} className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0 font-mono text-xs">
          {shown.map((f) => (
            <li key={f}>{f}</li>
          ))}
          {more > 0 ? <li className="text-muted-foreground">{t("ещё {n}", { n: more })}</li> : null}
        </ul>
      ) : null}
    </li>
  );
}

/** Поиск по прошлым запускам и задачам: запрос и фильтр живут в адресе (`?q=&kind=`). */
export function RunSearchPage() {
  const pid = Number(useParams().pid);
  const [params, setParams] = useSearchParams();
  const q = (params.get("q") ?? "").trim();
  const kind = parseKind(params.get("kind"));
  const [text, setText] = useState(params.get("q") ?? "");

  // ввод → адрес с задержкой
  useEffect(() => {
    const next = text.trim();
    if (next === q) return;
    const timer = setTimeout(() => {
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (next) p.set("q", next);
          else p.delete("q");
          return p;
        },
        { replace: true },
      );
    }, RUN_SEARCH_DELAY);
    return () => clearTimeout(timer);
  }, [text, q, setParams]);

  const res = useQuery({
    queryKey: runSearchKey(pid, q, kind),
    queryFn: () => searchRuns(pid, q, kind ?? undefined),
    enabled: q !== "",
  });

  const setKind = (k: RunSearchKind | null) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (k) p.set("kind", k);
        else p.delete("kind");
        return p;
      },
      { replace: true },
    );

  let body;
  if (q === "")
    body = <EmptyState title={t("Введите запрос")} description={t("Ищем по заголовкам, итогам, файлам и журналам запусков.")} />;
  else if (res.isPending) body = <LoadingState rows={2} text={t("ищем…")} />;
  else if (res.isError)
    body = <ErrorState error={res.error} title={t("Поиск не удался")} onRetry={() => void res.refetch()} />;
  else if (res.data.hits.length === 0) body = <EmptyState title={t("Ничего не нашлось")} />;
  else
    body = (
      <ul aria-label={t("Результаты поиска")} className="m-0 flex list-none flex-col gap-2 p-0">
        {res.data.hits.map((h, i) => (
          <Card key={`${h.kind}-${h.taskId ?? ""}-${h.runId ?? ""}-${i}`} pid={pid} hit={h} />
        ))}
      </ul>
    );

  const pending = res.data?.pending ?? 0;

  return (
    <Page header={<PageHeader />}>
      <div className="flex max-w-3xl flex-col gap-3">
        <Input
          type="search"
          aria-label={t("Запрос")}
          placeholder={t("Поиск по запускам")}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div role="group" aria-label={t("Что искать")} className="flex gap-1">
          {FILTERS.map((f) => (
            <Button
              key={f.kind ?? "all"}
              size="sm"
              variant={kind === f.kind ? "secondary" : "ghost"}
              aria-pressed={kind === f.kind}
              onClick={() => setKind(f.kind)}
            >
              {f.label()}
            </Button>
          ))}
        </div>
        {pending > 0 ? (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            {t("ещё индексируется {n}", { n: pending })}
          </p>
        ) : null}
        {body}
      </div>
    </Page>
  );
}
