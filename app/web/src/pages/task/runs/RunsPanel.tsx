import { Fragment, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";
import { MODEL_SOURCE_LABEL, type Run, type Usage } from "@sheberhana/shared";

import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ComplexityBadge, EmptyState, ErrorState, LoadingState, PersonBadge } from "@/components/app";
import { t, tNodes } from "@/i18n";
import { listRuns, qk } from "../../../api.ts";
import type { RunWithUsage } from "../../../api.ts";
import { duration, money, parseTime, pct, tokens } from "../../../format.ts";
import { Button } from "@/components/ui/button";
import { RunFeed } from "./RunFeed.tsx";
import { RunLog } from "./RunLog.tsx";

const ROLE_LABEL: Record<Run["role"], string> = {
  lead: "ведущий",
  worker: "исполнитель",
  reviewer: "проверка",
};

function usageTokens(u: Usage | null): number {
  return u ? u.input + u.output + u.cache_read + u.cache_write : 0;
}

function tokensTitle(u: Usage): string {
  return t("вход {input}, выход {output}, чтение кэша {cacheRead}, запись кэша {cacheWrite}", {
    input: u.input,
    output: u.output,
    cacheRead: u.cache_read,
    cacheWrite: u.cache_write,
  });
}

/** Секунды идущего запуска от `started` до `now`. */
function elapsed(run: Run, now: number): number {
  const startedAt = parseTime(run.started).getTime();
  return Number.isNaN(startedAt) ? run.seconds : Math.max(0, Math.floor((now - startedAt) / 1000));
}

/** Текущее время, обновляемое раз в секунду, пока `on`. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

function Outcome({ run }: { run: Run }) {
  if (!run.finished) {
    return (
      <Badge variant="outline" data-outcome="running" className="border-success/40 text-success">
        <i
          aria-hidden="true"
          className="size-1.5 shrink-0 animate-pulse rounded-full bg-success motion-reduce:animate-none"
        />
        {t("идёт")}
      </Badge>
    );
  }
  const bad = run.exit_code !== 0 || run.status === "error" || run.status === "stopped";
  return (
    <Badge
      variant="outline"
      data-outcome={bad ? "bad" : "ok"}
      className={bad ? "border-destructive/40 text-destructive" : "border-success/40 text-success"}
    >
      {t("{status}, код {code}", { status: run.status, code: run.exit_code ?? "—" })}
    </Badge>
  );
}

type DetailsView = "feed" | "log";
const VIEW_LABEL: Record<DetailsView, string> = { feed: "Лента", log: "Лог" };

/** Раскрытый запуск: переключатель «Лента | Лог», по умолчанию — лента. */
function RunDetails({ pid, run }: { pid: number; run: Run }) {
  const [view, setView] = useState<DetailsView>("feed");
  return (
    <div className="flex flex-col gap-2">
      <div role="group" aria-label={t("Вид запуска {id}", { id: run.id })} className="inline-flex gap-1 self-start">
        {(["feed", "log"] as const).map((v) => (
          <Button
            key={v}
            type="button"
            size="sm"
            variant={view === v ? "secondary" : "ghost"}
            aria-pressed={view === v}
            onClick={() => setView(v)}
          >
            {t(VIEW_LABEL[v])}
          </Button>
        ))}
      </div>
      {view === "feed" ? <RunFeed pid={pid} run={run} /> : <RunLog pid={pid} run={run} />}
    </div>
  );
}

/** Числовая колонка: справа, цифры одной ширины. */
const NUM = "text-right tabular-nums";
/** Плотная ячейка: строка ~32px. */
const CELL = "py-1";
const HEAD = "h-8";

/** Запуски моделей по задаче: расход, итог и лог каждого. Сигнатуру не менять. */
export function RunsPanel({ pid, taskId }: { pid: number; taskId: string }) {
  const q = useQuery({ queryKey: qk.runs(pid, taskId), queryFn: () => listRuns(pid, taskId) });
  const [open, setOpen] = useState<number | null>(null);
  const items: RunWithUsage[] = (q.data ?? []).slice().sort((a, b) => b.run.id - a.run.id);
  const anyRunning = items.some((x) => !x.run.finished);
  const now = useNow(anyRunning);

  let body;
  if (q.isPending) body = <LoadingState />;
  else if (q.isError)
    body = <ErrorState error={q.error} title={t("Запуски не загрузились")} onRetry={() => void q.refetch()} />;
  else if (items.length === 0) body = <EmptyState title={t("запусков не было")} />;
  else {
    const totalTokens = items.reduce((s, x) => s + usageTokens(x.usage), 0);
    const totalCost = items.reduce((s, x) => s + (x.usage?.cost_usd ?? 0), 0);
    // сервис прислал проценты недели — показываем их вместо цены; старый сервис — цена, как раньше
    const byPct = items.some((x) => x.run.week_pct !== undefined);
    const totalPct = items.reduce((s, x) => s + (x.run.week_pct ?? 0), 0);
    const totalEstimate = items.some((x) => x.run.estimate);
    const runPct = (r: Run) =>
      r.week_pct === null || r.week_pct === undefined ? "—" : `${r.estimate ? "≈" : ""}${pct(r.week_pct)}`;
    const stat = "font-semibold text-foreground";
    body = (
      <>
        <p className="m-0 mb-2 text-xs text-muted-foreground tabular-nums">
          {byPct
            ? tNodes("Всего: запусков {runs} · токенов {tokens} · % недели {total}", {
                runs: (
                  <b key="runs" className={stat}>
                    {items.length}
                  </b>
                ),
                tokens: (
                  <b key="tokens" className={stat}>
                    {tokens(totalTokens)}
                  </b>
                ),
                total: (
                  <b key="total" className={stat}>
                    {`${totalEstimate ? "≈" : ""}${pct(totalPct)}`}
                  </b>
                ),
              })
            : tNodes("Всего: запусков {runs} · токенов {tokens} · цена {total}", {
                runs: (
                  <b key="runs" className={stat}>
                    {items.length}
                  </b>
                ),
                tokens: (
                  <b key="tokens" className={stat}>
                    {tokens(totalTokens)}
                  </b>
                ),
                total: (
                  <b key="total" className={stat}>
                    {money(totalCost)}
                  </b>
                ),
              })}
        </p>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={HEAD}>{t("№")}</TableHead>
              <TableHead className={HEAD}>{t("Исполнитель")}</TableHead>
              <TableHead className={HEAD}>{t("Движок")}</TableHead>
              <TableHead className={HEAD}>{t("Начало")}</TableHead>
              <TableHead className={cn(HEAD, NUM)}>{t("Длительность")}</TableHead>
              <TableHead className={HEAD}>{t("Итог")}</TableHead>
              <TableHead className={cn(HEAD, NUM)}>{t("Шаги")}</TableHead>
              <TableHead className={cn(HEAD, NUM)}>{t("Токены")}</TableHead>
              <TableHead className={cn(HEAD, NUM)}>{byPct ? t("% недели") : t("Цена")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map(({ run, usage }, i) => {
              const isOpen = open === run.id;
              const running = !run.finished;
              const toggle = () => setOpen(isOpen ? null : run.id);
              return (
                <Fragment key={run.id}>
                  <TableRow
                    data-run={run.id}
                    data-state={isOpen ? "selected" : undefined}
                    tabIndex={0}
                    aria-expanded={isOpen}
                    onClick={toggle}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggle();
                      }
                    }}
                    className="h-8 cursor-pointer outline-none focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <TableCell className={cn(CELL, "tabular-nums")} title={t("запуск {id}", { id: run.id })}>
                      <span className="inline-flex items-center gap-1">
                        <ChevronRightIcon
                          aria-hidden="true"
                          className={cn(
                            "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                            isOpen && "rotate-90",
                          )}
                        />
                        {items.length - i}
                      </span>
                    </TableCell>
                    <TableCell className={CELL}>
                      <span className="inline-flex items-center gap-1.5">
                        <PersonBadge name={run.agent} live={running} />
                        <span className="text-xs text-muted-foreground">{t(ROLE_LABEL[run.role])}</span>
                      </span>
                    </TableCell>
                    <TableCell
                      className={CELL}
                      title={run.model_source ? t(MODEL_SOURCE_LABEL[run.model_source]) : undefined}
                    >
                      {run.engine}
                      {run.model ? <span className="text-muted-foreground"> / {run.model}</span> : null}
                      {run.model_reason || run.complexity ? (
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                          {run.complexity ? <ComplexityBadge level={run.complexity} /> : null}
                          {run.model_reason ? (
                            <span className="text-xs text-muted-foreground">{run.model_reason}</span>
                          ) : null}
                        </div>
                      ) : null}
                    </TableCell>
                    <TableCell className={cn(CELL, "font-mono text-xs text-muted-foreground")} title={run.started}>
                      {run.started.slice(0, 16)}
                    </TableCell>
                    <TableCell className={cn(CELL, NUM)}>
                      {duration(running ? elapsed(run, now) : run.seconds)}
                    </TableCell>
                    <TableCell className={CELL}>
                      <Outcome run={run} />
                    </TableCell>
                    <TableCell className={cn(CELL, NUM)}>{usage ? usage.turns : "—"}</TableCell>
                    <TableCell className={cn(CELL, NUM)} title={usage ? tokensTitle(usage) : undefined}>
                      {usage ? tokens(usageTokens(usage)) : "—"}
                    </TableCell>
                    <TableCell className={cn(CELL, NUM)}>{byPct ? runPct(run) : usage ? money(usage.cost_usd) : "—"}</TableCell>
                  </TableRow>
                  {isOpen ? (
                    <TableRow data-log-row={run.id} className="bg-muted/30 hover:bg-muted/30">
                      <TableCell colSpan={9} className="p-2 whitespace-normal">
                        <RunDetails pid={pid} run={run} />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </>
    );
  }

  return (
    <section className="flex flex-col text-ui" data-pid={pid} data-task={taskId}>
      <h2 className="sr-only">{t("Запуски")}</h2>
      {body}
    </section>
  );
}
