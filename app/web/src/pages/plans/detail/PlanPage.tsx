import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlanDetail, PlanStatus, Run } from "@sheberhana/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingState,
  Page,
  PageHeader,
  notifyOk,
} from "@/components/app";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { ApiError, discardPlan, getPlan, qk, stopPlan } from "../../../api.ts";
import { duration, money, parseTime, tokens } from "../../../format.ts";
import { Markdown } from "../../../markdown/Markdown.tsx";
import { RunLog } from "../../task/runs/RunLog.tsx";
import { EstimateFact, PlanSteps, PlanWidth, planStep, planTitle } from "../labels.tsx";
import { plansListUrl as plansUrl } from "./listUrl.ts";
import { PlanDoneBadge, planHint } from "./PlanDoneBadge.tsx";
import { PlanKbSlot } from "./PlanKbSlot.tsx";
import { PlanRename } from "./PlanRename.tsx";
import { PlanQuickSlot } from "./PlanQuickSlot.tsx";
import { PlanReviewSlot } from "./PlanReviewSlot.tsx";

/** Якоря, к которым ведёт кнопка «Что сейчас» (см. `NowBlock`). */
const ANCHOR = { run: "plan-run", reason: "plan-reason", tasks: "plan-tasks" } as const;

/** Секунды идущего запуска от `started` до `now`. */
function elapsed(run: Run, now: number): number {
  const at = parseTime(run.started).getTime();
  return Number.isNaN(at) ? run.seconds : Math.max(0, Math.floor((now - at) / 1000));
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

/** Цель длиннее трёх строк или 300 знаков — сворачивается. */
function isLongGoal(text: string): boolean {
  return text.split("\n").length > 3 || text.length > 300;
}

const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;

/**
 * Разбор цели: строки до первой части «1. …» — вступление, каждая «N. …» (с продолжением
 * на следующих строках) — отдельный пункт списка. Без нумерации — пустой `parts`.
 */
function splitGoal(text: string): { lead: string[]; parts: string[] } {
  const lead: string[] = [];
  const parts: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const m = NUMBERED.exec(raw);
    if (m) {
      parts.push(m[1]!.trim());
    } else if (!line) {
      continue;
    } else if (parts.length > 0) {
      parts[parts.length - 1] += ` ${line}`;
    } else {
      lead.push(line);
    }
  }
  return parts.length > 0 ? { lead, parts } : { lead: [], parts: [] };
}

/** Цель плана: длинная сворачивается до трёх строк; нумерованные части — списком. */
function Goal({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = isLongGoal(text);
  const { lead, parts } = splitGoal(text);
  const body =
    parts.length > 0 ? (
      <>
        {lead.length > 0 ? <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{lead.join("\n")}</p> : null}
        <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 [overflow-wrap:anywhere]">
          {parts.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ol>
      </>
    ) : (
      <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</p>
    );
  return (
    <section data-part="goal" aria-label={t("Цель плана")} className="flex flex-col gap-1">
      <div id="plan-goal" className={cn("flex flex-col gap-2", long && !open && "line-clamp-3")}>
        {body}
      </div>
      {long ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start px-0"
          aria-expanded={open}
          aria-controls="plan-goal"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? t("Свернуть цель") : t("Показать цель полностью")}
        </Button>
      ) : null}
    </section>
  );
}

/** Одно следующее действие по состоянию плана: кнопка ведёт к нужному блоку страницы. */
function nextAction(status: PlanStatus, pid: number): { label: string; href?: string; to?: string } {
  switch (status) {
    case "running":
      return { label: t("Смотреть ход"), href: `#${ANCHOR.run}` };
    case "ready":
      return { label: t("Проверить и утвердить"), href: `#${ANCHOR.tasks}` };
    case "approved":
      return { label: t("Открыть задачи на доске"), to: `/p/${pid}` };
    case "failed":
    case "stopped":
      return { label: t("Посмотреть причину"), href: `#${ANCHOR.reason}` };
    default:
      return { label: t("К списку планов"), to: plansUrl(pid) };
  }
}

/** «Что сейчас»: одна фраза о состоянии и основная кнопка действия. */
function NowBlock({ pid, status, done }: { pid: number; status: PlanStatus; done: boolean }) {
  const next = nextAction(status, pid);
  return (
    <section
      data-part="now"
      aria-labelledby="plan-now-title"
      className="flex flex-col gap-2 rounded-md border border-primary/40 bg-primary/5 p-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 id="plan-now-title" className="m-0 text-sm font-semibold">
          {t("Что сейчас")}
        </h2>
        <p className="m-0 text-sm [overflow-wrap:anywhere]">{planHint({ status, done })}</p>
      </div>
      <Button asChild className="shrink-0">
        {next.to ? <Link to={next.to}>{next.label}</Link> : <a href={next.href}>{next.label}</a>}
      </Button>
    </section>
  );
}

/** Метаданные запуска: мелкая строка под блоком «Что сейчас». */
function Meta({ detail }: { detail: PlanDetail }) {
  const { run, usage } = detail;
  const live = detail.status === "running" && !!run && !run.finished;
  const now = useNow(live);
  const parts: string[] = [];
  parts.push(detail.model ? `${detail.engine} / ${detail.model}` : detail.engine);
  if (run) parts.push(duration(live ? elapsed(run, now) : run.seconds));
  parts.push(t("ходов: {n}", { n: usage ? usage.turns : "—" }));
  if (usage) {
    parts.push(t("токенов: {n}", { n: tokens(usage.input + usage.output + usage.cache_read + usage.cache_write) }));
    parts.push(money(usage.cost_usd));
  }
  parts.push(t("создан {date}", { date: detail.created.slice(0, 16) }));
  return (
    <div className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-part="meta">
      <p className="m-0 tabular-nums">{parts.join(" · ")}</p>
      {detail.estimate_sum_min !== undefined || detail.actual_sum_min !== undefined ? (
        <p className="m-0" data-part="plan-time">
          {t("Время задач:")}{" "}
          <EstimateFact estimate={detail.estimate_sum_min} actual={detail.actual_sum_min} actualTitle={t("Факт — по готовым задачам")} />
          {detail.actual_sum_min !== undefined ? ` ${t("(по готовым задачам)")}` : null}
        </p>
      ) : null}
      {run?.model_reason ? <p className="m-0">{t("Модель выбрана: {reason}", { reason: run.model_reason })}</p> : null}
    </div>
  );
}

/** Лог запуска; тип строки поднят до 12px (в `RunLog` он 11px). */
function Log({ pid, run }: { pid: number; run: Run }) {
  return (
    <div className="[&_[data-part=type]]:text-xs">
      <RunLog pid={pid} run={run} />
    </div>
  );
}

function FileErrors({ detail }: { detail: PlanDetail }) {
  if (detail.file_errors.length === 0) return null;
  return (
    <Card data-part="file-errors">
      <CardHeader>
        <CardTitle>{t("Файлы с ошибками")}</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {detail.file_errors.map((f, i) => (
            <li key={`${f.file}-${i}`}>
              <code className="font-mono text-xs">{f.file}</code> — {f.text}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function PlanBody({ pid, detail }: { pid: number; detail: PlanDetail }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [dialog, setDialog] = useState<"stop" | "discard" | null>(null);

  const stop = useMutation({
    mutationFn: () => stopPlan(pid, detail.id),
    onSuccess: () => {
      setDialog(null);
      notifyOk(t("Планирование остановлено"));
      void qc.invalidateQueries({ queryKey: qk.plan(pid, detail.id) });
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
    },
  });
  const discard = useMutation({
    mutationFn: () => discardPlan(pid, detail.id),
    onSuccess: () => {
      setDialog(null);
      notifyOk(t("План убран"));
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      void navigate(plansUrl(pid));
    },
  });

  const close = () => {
    setDialog(null);
    stop.reset();
    discard.reset();
  };

  const { status, run } = detail;
  const title = planTitle(detail);
  const failedLike = status === "failed" || status === "stopped";
  const isQuick = detail.kind === "task";
  // готовая быстрая задача — две колонки «Вы написали / Техлид предлагает»
  const quickReady = isQuick && !!detail.quick?.main && (status === "ready" || status === "approved");

  let actions = null;
  if (status === "running") {
    actions = (
      <Button variant="outline" onClick={() => setDialog("stop")}>
        {t("Остановить")}
      </Button>
    );
  } else if (failedLike) {
    actions = (
      <Button variant="outline" onClick={() => setDialog("discard")}>
        {t("Убрать план")}
      </Button>
    );
  }

  return (
    <Page
      header={
        <PageHeader
          title={title}
          meta={
            <>
              <PlanRename pid={pid} id={detail.id} title={title} />
              <span className="tabular-nums">№{detail.id}</span>
              <PlanDoneBadge plan={detail} />
            </>
          }
          actions={actions}
        />
      }
    >
      <div className="flex flex-col gap-4 text-ui">
        <PlanSteps current={planStep(status)} />
        <NowBlock pid={pid} status={status} done={detail.done === true} />
        <Meta detail={detail} />
        {isQuick ? null : <PlanWidth detail={detail} overlaps={false} />}
        {quickReady ? null : <Goal text={detail.goal} />}

        {status === "running" ? (
          <Card data-part="running" id={ANCHOR.run} className="scroll-mt-4">
            <CardHeader>
              <CardTitle>{isQuick ? t("Техлид переписывает задачу…") : t("Идёт планирование")}</CardTitle>
            </CardHeader>
            <CardContent>{run ? <Log pid={pid} run={run} /> : <LoadingState />}</CardContent>
          </Card>
        ) : null}

        {failedLike ? (
          <>
            <Alert variant="destructive" data-part="reason" id={ANCHOR.reason} className="scroll-mt-4">
              <AlertTitle>{status === "failed" ? t("Планирование не удалось") : t("Планирование остановлено")}</AlertTitle>
              <AlertDescription>{detail.error || t("причина не указана")}</AlertDescription>
            </Alert>
            {run ? (
              <Card data-part="log">
                <CardHeader>
                  <CardTitle>{t("Лог запуска")}</CardTitle>
                </CardHeader>
                <CardContent>
                  <Log pid={pid} run={run} />
                </CardContent>
              </Card>
            ) : null}
          </>
        ) : null}

        {!failedLike && status !== "running" ? (
          <>
            {quickReady ? <PlanQuickSlot pid={pid} detail={detail} /> : null}
            {quickReady ? null : (
            <>
            <Card data-part="summary">
              <CardHeader>
                <CardTitle>{t("Итог lead")}</CardTitle>
              </CardHeader>
              <CardContent>
                {detail.summary.trim() ? (
                  <Markdown text={detail.summary} />
                ) : (
                  <p className="m-0 text-muted-foreground">{t("lead не оставил итога")}</p>
                )}
              </CardContent>
            </Card>
            {detail.questions.trim() ? (
              <Card data-part="questions" className="border-primary/40 bg-primary/5">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    {t("Вопросы владельцу")} <Badge variant="outline">{t("нужен ответ")}</Badge>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <Markdown text={detail.questions} />
                </CardContent>
              </Card>
            ) : null}
            {detail.error.trim() ? (
              <Alert data-part="warning">
                <AlertTitle>{t("Предупреждение")}</AlertTitle>
                <AlertDescription>{detail.error}</AlertDescription>
              </Alert>
            ) : null}
            </>
            )}
            {quickReady && detail.error.trim() ? (
              <Alert data-part="warning">
                <AlertTitle>{t("Предупреждение")}</AlertTitle>
                <AlertDescription>{detail.error}</AlertDescription>
              </Alert>
            ) : null}
            {quickReady ? null : <PlanReviewSlot pid={pid} detail={detail} />}
            <PlanKbSlot pid={pid} detail={detail} />
            {run ? (
              <details data-part="log" className="rounded-md border p-3">
                <summary className="cursor-pointer text-sm font-medium">{t("Лог запуска")}</summary>
                <div className="mt-2">
                  <Log pid={pid} run={run} />
                </div>
              </details>
            ) : null}
          </>
        ) : null}

        <FileErrors detail={detail} />
      </div>

      <ConfirmDialog
        open={dialog === "stop"}
        title={t("Остановить планирование?")}
        text={t("Запуск lead будет прерван, предложенные им задачи могут остаться неполными.")}
        confirmLabel={t("Остановить")}
        danger
        busy={stop.isPending}
        error={stop.error}
        onConfirm={() => stop.mutate()}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "discard"}
        title={t("Убрать план?")}
        text={t("План и его черновики задач будут удалены.")}
        confirmLabel={t("Убрать план")}
        danger
        busy={discard.isPending}
        error={discard.error}
        onConfirm={() => discard.mutate()}
        onClose={close}
      />
    </Page>
  );
}

/** Страница плана: ход планирования, лог, остановка, итог lead. */
export function PlanPage() {
  const params = useParams();
  const pid = Number(params.pid);
  const id = Number(params.id);
  const q = useQuery({ queryKey: qk.plan(pid, id), queryFn: () => getPlan(pid, id), enabled: pid > 0 && id > 0 });

  const back = (
    <Button asChild variant="outline">
      <Link to={plansUrl(pid)}>{t("К списку планов")}</Link>
    </Button>
  );
  if (!(pid > 0 && id > 0) || (q.isError && q.error instanceof ApiError && q.error.status === 404)) {
    return (
      <Page header={<PageHeader title={t("План не найден")} />}>
        <EmptyState title={t("План не найден")} action={back} />
      </Page>
    );
  }
  if (q.isPending) {
    return (
      <Page header={<PageHeader />}>
        <LoadingState />
      </Page>
    );
  }
  if (q.isError) {
    return (
      <Page header={<PageHeader />}>
        <ErrorState error={q.error} title={t("План не загрузился")} onRetry={() => void q.refetch()} />
      </Page>
    );
  }
  return <PlanBody pid={pid} detail={q.data} />;
}
