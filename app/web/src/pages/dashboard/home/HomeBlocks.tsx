import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { ChevronRightIcon, SquareIcon } from "lucide-react";
import type { Home } from "@sheberhana/shared";
import { getDashboard, getHome, qk, stopAllRunners, stopRunners } from "../../../api.ts";
import { ago, money, tokens } from "../../../format.ts";
import { cn } from "@/lib/utils";
import { t, tNodes } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ConfirmDialog, ErrorState, IconButton, TaskId, notifyError, notifyOk } from "@/components/app";
import { BarChart, Sparkline } from "@/components/charts";
import { StarsValue } from "../../ratings/Stars.tsx";
import { QuotaTiles } from "../quota/QuotaTiles.tsx";
import { projectUrl, taskUrl } from "../labels.tsx";
import { DAY_KEYS, avgMinutes, dayCountsText, dayLabel, deltaText, minutesText } from "./home-format.ts";
import { useTaskPanelState } from "../../task/panel-navigation.tsx";

const LINK = "underline-offset-4 hover:underline";

/** Данные главной; все блоки делят один запрос. */
function useHome(project?: number) {
  return useQuery({ queryKey: qk.home(project), queryFn: () => getHome(project) });
}

function Section({ id, title, aside, children }: { id: string; title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section aria-labelledby={`${id}-title`} className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 id={`${id}-title`} className="m-0 text-sm font-semibold">
          {title}
        </h2>
        {aside ? <div className="ml-auto">{aside}</div> : null}
      </div>
      {children}
    </section>
  );
}

function BlockState({ q, rows = 1, children }: { q: ReturnType<typeof useHome>; rows?: number; children: (h: Home) => ReactNode }) {
  if (q.isError) return <ErrorState error={q.error} title={t("Не удалось загрузить главную")} onRetry={() => void q.refetch()} />;
  if (!q.data) {
    return (
      <div role="status" aria-live="polite" className="flex flex-col gap-2">
        {Array.from({ length: rows }, (_, i) => (
          <Skeleton key={i} aria-hidden="true" className="h-16 w-full" />
        ))}
        <span className="sr-only">{t("загрузка…")}</span>
      </div>
    );
  }
  return <>{children(q.data)}</>;
}

// --- 1. Строка дня

/**
 * «сегодня: влито 11 · взято 18 · создано 24 · на паузе 4», рядом мелко — вчера к этому же часу.
 * Стрелки — только против того же часа вчера (`yesterday`); весь вчерашний день — лишь подсказкой: утром с ним сравнивать нечестно.
 */
export function DayLine({ project }: { project?: number }) {
  const q = useHome(project);
  if (q.isError) return <ErrorState error={q.error} title={t("Не удалось загрузить строку дня")} onRetry={() => void q.refetch()} />;
  if (!q.data) {
    return (
      <div role="status" aria-live="polite">
        <Skeleton aria-hidden="true" className="h-10 w-full" />
        <span className="sr-only">{t("загрузка…")}</span>
      </div>
    );
  }
  const h = q.data;
  return (
    <section aria-label={t("Сегодня")} data-testid="day-line" className="flex min-w-0 flex-col gap-0.5 text-sm">
      <p className="m-0 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="font-semibold">{t("сегодня:")}</span>
        {DAY_KEYS.map(([key, label], i) => {
          const d = deltaText(h.today[key], h.yesterday[key]);
          // больше пауз — плохо: стрелка вверх у «на паузе» красная
          const good = key === "held" ? d.dir === "down" : d.dir === "up";
          return (
            <span key={key} data-count={key} className="whitespace-nowrap">
              {i > 0 ? <span aria-hidden="true" className="mr-1.5 text-muted-foreground">·</span> : null}
              {t(label)} <span className="font-semibold tabular-nums">{h.today[key]}</span>
              {d.sign ? (
                <span data-delta={d.dir} className={cn("ml-0.5 text-xs font-semibold", good ? "text-success" : "text-destructive")}>
                  <span aria-hidden="true">{d.sign}</span>
                  <span className="sr-only">{d.dir === "up" ? t(" больше на ") : t(" меньше на ")}</span>
                  {d.text}
                </span>
              ) : null}
            </span>
          );
        })}
      </p>
      <p
        className="m-0 text-xs text-muted-foreground"
        title={h.yesterday_full ? t("весь вчерашний день: {counts}", { counts: dayCountsText(h.yesterday_full) }) : undefined}
      >
        {t("вчера к этому часу: {counts}", { counts: dayCountsText(h.yesterday) })}
      </p>
    </section>
  );
}

// --- 3. Кто что делает

/** «сколько идёт»: пересчёт раз в минуту. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function WhoDoesWhat({ project, onShowFeed }: { project?: number; onShowFeed: () => void }) {
  const client = useQueryClient();
  const now = useNow();
  const q = useHome(project);
  const dash = useQuery({ queryKey: qk.dashboard(), queryFn: getDashboard });
  const [confirm, setConfirm] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: ["dashboard"] });

  const stopOne = useMutation({
    mutationFn: (r: { project_id: number; runner: string }) => stopRunners(r.project_id, r.runner),
    onMutate: (r) => setStopping(`${r.project_id}:${r.runner}`),
    onSuccess: (_d, r) => {
      notifyOk(t("{who} остановлен", { who: r.runner }));
      void refresh();
    },
    onError: (e) => notifyError(e),
    onSettled: () => setStopping(null),
  });
  const stopAll = useMutation({
    mutationFn: stopAllRunners,
    onSuccess: (r) => {
      notifyOk(t("Остановлено: {n}", { n: r.stopped.length }));
      void refresh();
    },
    onError: (e) => notifyError(e),
    onSettled: () => setConfirm(false),
  });

  // Почему проекты стоят; «Запустить» — только если есть проект с новыми задачами, который не стоит,
  // и ведёт к исполнителям того из них, где позже всего было событие.
  const panel = useTaskPanelState();
  const stalls = (dash.data?.stalls ?? []).filter((s) => project === undefined || s.project_id === project);
  const stalled = new Set(stalls.map((s) => s.project_id));
  const launchable = (dash.data?.projects ?? []).filter(
    (p) => p.counts.new > 0 && !stalled.has(p.id) && (project === undefined || p.id === project),
  );
  const last = [...launchable].sort((a, b) => (b.last_event?.time ?? "").localeCompare(a.last_event?.time ?? ""))[0];

  return (
    <Section
      id="home-live"
      title={t("Кто что делает")}
      aside={
        q.data && q.data.live.length > 0 ? (
          <Button size="sm" variant="destructive" disabled={stopAll.isPending} onClick={() => setConfirm(true)}>
            {t("Остановить всё")}
          </Button>
        ) : null
      }
    >
      <BlockState q={q} rows={2}>
        {(h) =>
          h.live.length === 0 ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <p className="m-0 text-sm text-muted-foreground">{t("Никто не работает")}</p>
                {last ? (
                  <Button asChild size="sm" variant="outline">
                    <Link to={`/p/${last.id}/agents`} className="text-foreground! no-underline">
                      {t("Запустить")}
                    </Link>
                  </Button>
                ) : null}
              </div>
              {stalls.length > 0 ? (
                <ul aria-label={t("Почему стоит")} className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                  {stalls.map((s) => (
                    <li key={s.project_id} data-stall={s.reason} className="min-w-0 break-words">
                      {tNodes("{project} стоит: {reason}", {
                        project: (
                          <Link key="project" to={projectUrl(s.project_id)} className={cn("font-medium", LINK)}>
                            {s.project_name}
                          </Link>
                        ),
                        reason: s.task_id ? (
                          <Link
                            key="reason"
                            to={taskUrl(s.project_id, s.task_id)}
                            state={panel(taskUrl(s.project_id, s.task_id))}
                            data-panel-task
                            className={LINK}
                          >
                            {s.text}
                          </Link>
                        ) : (
                          <span key="reason" className="text-muted-foreground">
                            {s.text}
                          </span>
                        ),
                      })}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
              {h.live.map((r) => {
                const k = `${r.project_id}:${r.runner}`;
                const busy = stopping === k;
                return (
                  <li key={k} data-runner={r.runner} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                    <span className="font-medium">{r.agent_id !== null ? <Link to={`/agents/${r.agent_id}`} className={LINK}>{r.label}</Link> : r.label}</span>
                    <span aria-hidden="true" className="text-muted-foreground">→</span>
                    {r.task_id ? (
                      <Link to={taskUrl(r.project_id, r.task_id)} className={cn("min-w-0 truncate", LINK)} title={r.task_title ?? undefined}>
                        <TaskId id={r.task_id} />
                      </Link>
                    ) : (
                      <span className="text-muted-foreground">{t("ждёт задачу")}</span>
                    )}
                    <Link to={projectUrl(r.project_id)} className={cn("text-xs text-muted-foreground", LINK)}>
                      {r.project_name}
                    </Link>
                    <span className="text-xs text-muted-foreground">{ago(r.since, now)}</span>
                    <span className="ml-auto">
                      <IconButton
                        label={t("Остановить {who}", { who: r.label })}
                        icon={busy ? <Spinner /> : <SquareIcon />}
                        disabled={busy}
                        aria-busy={busy || undefined}
                        onClick={() => stopOne.mutate({ project_id: r.project_id, runner: r.runner })}
                      />
                    </span>
                  </li>
                );
              })}
            </ul>
          )
        }
      </BlockState>
      <button
        type="button"
        onClick={onShowFeed}
        className="w-fit cursor-pointer rounded-sm border-0 bg-transparent p-0 text-xs text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {t("Вся лента")}
      </button>
      <ConfirmDialog
        open={confirm}
        title={t("Остановить всё?")}
        text={t("Остановить всех исполнителей ({n}) во всех проектах?", { n: q.data?.live.length ?? 0 })}
        confirmLabel={t("Остановить всё")}
        danger
        busy={stopAll.isPending}
        onConfirm={() => stopAll.mutate()}
        onClose={() => setConfirm(false)}
      />
    </Section>
  );
}

// --- 4. За 14 дней

export const DAYS_OPEN_KEY = "sheberhana.home.days-open";

/** График за 14 дней — в конце страницы, свёрнут; раскрытие запоминается в браузере. */
export function Days14({ project }: { project?: number }) {
  return (
    <Fold id="home-days" title={t("За 14 дней")} storeKey={DAYS_OPEN_KEY}>
      <Days14Body project={project} />
    </Fold>
  );
}

function Days14Body({ project }: { project?: number }) {
  const q = useHome(project);
  return (
    <BlockState q={q} rows={2}>
        {(h) => {
          const avg = avgMinutes(h.days);
          const total = h.days.reduce((s, d) => s + d.merged, 0);
          const returned = h.days.reduce((s, d) => s + d.returned, 0);
          return (
            <Card className="gap-2 py-3">
              <CardContent className="flex flex-col gap-3 px-4">
                <div>
                  <div className="text-xs font-medium">{t("Влито по дням")}</div>
                  <BarChart
                    data={h.days.map((d) => ({
                      key: d.date,
                      label: dayLabel(d.date),
                      value: d.merged,
                      hint: t("{day}: влито {n}", { day: dayLabel(d.date), n: d.merged }),
                    }))}
                    selectedKey={h.days[h.days.length - 1]!.date}
                    height={110}
                    empty={t("За 14 дней ничего не влито")}
                  />
                </div>
                <div>
                  <div className="text-xs font-medium">{t("Возвраты по дням")}</div>
                  <div className="h-8">
                    <Sparkline values={h.days.map((d) => d.returned)} label={t("Возвраты по дням за 14 дней")} />
                  </div>
                </div>
                <div className="text-xs text-muted-foreground">
                  {tNodes("влито: {merged} · возвратов: {returned} · среднее время до слияния: {avg}", {
                    merged: (
                      <span key="merged" className="font-medium text-foreground">
                        {total}
                      </span>
                    ),
                    returned: (
                      <span key="returned" className="font-medium text-foreground">
                        {returned}
                      </span>
                    ),
                    avg: (
                      <span key="avg" data-testid="avg-minutes" className="font-medium text-foreground">
                        {minutesText(avg)}
                      </span>
                    ),
                  })}
                </div>
              </CardContent>
            </Card>
          );
        }}
    </BlockState>
  );
}

// --- 5. Оценки агентов

export function TopAgents({ project }: { project?: number }) {
  const q = useHome(project);
  return (
    <Section
      id="home-top"
      title={t("Оценки агентов")}
      aside={
        <Link to="/ratings" className="text-xs">
          {t("Весь рейтинг")}
        </Link>
      }
    >
      <BlockState q={q} rows={2}>
        {(h) =>
          h.top_agents.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">{t("Оценок пока нет — поставьте звёзды влитой задаче, и здесь появятся агенты")}</p>
          ) : (
            <ol className="m-0 flex list-none flex-col divide-y divide-border rounded-md border border-border p-0">
              {h.top_agents.slice(0, 5).map((a) => (
                <li key={a.key} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {a.agent_id !== null ? (
                      <Link to={`/agents/${a.agent_id}`} className={LINK}>
                        {a.label}
                      </Link>
                    ) : (
                      a.label
                    )}
                  </span>
                  <StarsValue value={a.owner_stars} label={a.label} />
                  <span className="text-xs text-muted-foreground tabular-nums">{t("{n}% с первого раза", { n: Math.round(a.first_time_pct) })}</span>
                </li>
              ))}
            </ol>
          )
        }
      </BlockState>
    </Section>
  );
}

// --- 7. Расход и токены (свёрнут)

export const USAGE_OPEN_KEY = "sheberhana.home.usage-open";

function readOpen(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Свёрнутый блок: заголовок-кнопка, содержимое строится только раскрытым. */
function Fold({ id, title, storeKey, children }: { id: string; title: string; storeKey: string; children: ReactNode }) {
  const [open, setOpen] = useState(() => readOpen(storeKey));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(storeKey, next ? "1" : "0");
    } catch {
      /* браузер не помнит — не страшно */
    }
  };
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-2">
      <h2 id={`${id}-title`} className="m-0 text-sm font-semibold">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-body`}
          onClick={toggle}
          className="inline-flex cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent p-0 text-sm font-semibold text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <ChevronRightIcon aria-hidden="true" className={cn("size-4 transition-transform motion-reduce:transition-none", open && "rotate-90")} />
          {title}
        </button>
      </h2>
      {open ? (
        <div id={`${id}-body`} className="flex flex-col gap-3">
          {children}
        </div>
      ) : null}
    </section>
  );
}

export function UsageFold({ project }: { project?: number }) {
  return (
    <Fold id="home-usage" title={t("Расход и токены")} storeKey={USAGE_OPEN_KEY}>
      <UsageBody project={project} />
    </Fold>
  );
}

function UsageBody({ project }: { project?: number }) {
  const q = useHome(project);
  return (
    <>
          <BlockState q={q}>
            {(h) => (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {(
                  [
                    [t("Сегодня"), h.usage_today],
                    [t("За 14 дней"), h.usage_14d],
                  ] as const
                ).map(([label, u]) => (
                  <Card key={label} className="gap-1 py-3">
                    <CardContent className="flex flex-col gap-0.5 px-4">
                      <div className="text-sm font-medium">{label}</div>
                      <div className="text-2xl font-semibold tabular-nums">{money(u.cost_usd)}</div>
                      <div className="text-xs text-muted-foreground">{t("{n} токенов", { n: tokens(u.tokens) })}</div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </BlockState>
          <QuotaTiles />
          <Link to="/usage" className="w-fit text-xs">
            {t("Подробнее о расходе")}
          </Link>
    </>
  );
}
