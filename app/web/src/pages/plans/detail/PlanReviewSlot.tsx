import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { COMPLEXITY_ORDER } from "@sheberhana/shared";
import type { PlanApproveResult, PlanDetail, PlanIssue, ProjectRoutingView, Task } from "@sheberhana/shared";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ComplexityBadge, ConfirmDialog, StatusBadge, TaskId, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { approvePlan, discardPlan, getProjectRouting, qk } from "../../../api.ts";
import { plansListUrl as plansUrl } from "./listUrl.ts";

const SCOPE_SHOWN = 2;

const taskUrl = (pid: number, id: string) => `/p/${pid}/tasks/${id}`;

/** Модель задачи: своя, по правилу сложности или «по умолчанию». */
function ModelCell({ task, routing }: { task: Task; routing: ProjectRoutingView | undefined }) {
  if (task.model) {
    return (
      <span>
        <span className="font-mono text-xs">{task.model}</span>
        <span className="block text-xs text-muted-foreground">{t("задана в задаче")}</span>
      </span>
    );
  }
  if (!routing) return <span className="text-muted-foreground">—</span>;
  const level = task.complexity && COMPLEXITY_ORDER.includes(task.complexity) ? task.complexity : "normal";
  const eff = routing.effective.rules[level];
  if (!eff.rule) return <span className="text-muted-foreground">{t("по умолчанию")}</span>;
  return (
    <span>
      <span className="font-mono text-xs">{eff.rule.model}</span>
      <span className="block text-xs text-muted-foreground">{t("по правилу")}</span>
    </span>
  );
}

function ScopeCell({ scope }: { scope: string[] }) {
  if (scope.length === 0) return <span className="text-muted-foreground">—</span>;
  const shown = scope.slice(0, SCOPE_SHOWN);
  const rest = scope.length - shown.length;
  return (
    <span className="font-mono text-xs [overflow-wrap:anywhere]" title={scope.join("\n")}>
      {shown.join(", ")}
      {rest > 0 ? <span className="text-muted-foreground"> {t("и ещё {n}", { n: rest })}</span> : null}
    </span>
  );
}

function IssueGroup({ title, issues, part }: { title: string; issues: PlanIssue[]; part: string }) {
  if (issues.length === 0) return null;
  return (
    <div data-part={part} className="flex flex-col gap-1">
      <h3 className="m-0 text-sm font-semibold">
        {title} ({issues.length})
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
        {issues.map((it, i) => (
          <li key={`${it.kind}-${i}`}>
            {it.text}{" "}
            <span className="font-mono text-xs text-muted-foreground">{it.task_ids.join(", ")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ApproveResult({ pid, result, approved }: { pid: number; result: PlanApproveResult; approved: boolean }) {
  return (
    <Alert data-part="approve-result">
      <AlertTitle>{t("Опубликовано {n}", { n: result.published.length })}</AlertTitle>
      <AlertDescription>
        {result.left.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="m-0">{t("Остались черновиками: {n}", { n: result.left.length })}</p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {result.left.map((l) => (
                <li key={l.id}>
                  <TaskId id={l.id} /> — {l.text}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {approved ? (
          <Button asChild variant="outline" className="mt-2">
            <Link to={`/p/${pid}`}>{t("Открыть доску")}</Link>
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/** Предложенные задачи плана, проверки, утверждение и отклонение. */
export function PlanReviewSlot({ pid, detail }: { pid: number; detail: PlanDetail }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [dialog, setDialog] = useState<"approve" | "discard" | null>(null);
  const [result, setResult] = useState<PlanApproveResult | null>(null);
  const routingQ = useQuery({ queryKey: qk.projectRouting(pid), queryFn: () => getProjectRouting(pid) });

  const approve = useMutation({
    mutationFn: () => approvePlan(pid, detail.id),
    onSuccess: (r) => {
      setDialog(null);
      setResult(r);
      notifyOk(t("Опубликовано задач: {n}", { n: r.published.length }));
      void qc.invalidateQueries({ queryKey: qk.plan(pid, detail.id) });
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
    },
  });
  const discard = useMutation({
    mutationFn: () => discardPlan(pid, detail.id),
    onSuccess: () => {
      setDialog(null);
      notifyOk(t("План отклонён"));
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      void navigate(plansUrl(pid));
    },
  });
  const close = () => {
    setDialog(null);
    approve.reset();
    discard.reset();
  };

  const errorsBy = new Map<string, string[]>();
  for (const it of detail.issues) {
    if (it.level !== "error") continue;
    for (const id of it.task_ids) errorsBy.set(id, [...(errorsBy.get(id) ?? []), it.text]);
  }
  const errors = detail.issues.filter((i) => i.level === "error");
  const warnings = detail.issues.filter((i) => i.level === "warning");

  const drafts = detail.tasks.filter((task) => task.status === "draft");
  const blocked = drafts.filter((task) => errorsBy.has(task.id)).length;
  const ok = drafts.length - blocked;

  const status = detail.status;
  const ready = status === "ready";
  const board = `/p/${pid}`;

  return (
    <div className="flex flex-col gap-4" data-part="review">
      {result ? <ApproveResult pid={pid} result={result} approved={status === "approved"} /> : null}

      <Card data-part="tasks" id="plan-tasks" className="scroll-mt-4">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>{t("Предложенные задачи")}</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {status === "approved" ? (
              <Button asChild variant="outline">
                <Link to={board}>{t("Открыть доску")}</Link>
              </Button>
            ) : null}
            {ready ? (
              <>
                <Button variant="outline" onClick={() => setDialog("discard")}>
                  {t("Отклонить план")}
                </Button>
                <Button onClick={() => setDialog("approve")}>{t("Утвердить всё")}</Button>
              </>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {detail.tasks.length === 0 ? (
            <p className="m-0 text-muted-foreground">{t("В плане нет задач")}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>{t("Заголовок")}</TableHead>
                  <TableHead>{t("Приоритет")}</TableHead>
                  <TableHead>{t("Сложность")}</TableHead>
                  <TableHead>{t("Модель")}</TableHead>
                  <TableHead>{t("Зависит от")}</TableHead>
                  <TableHead>Scope</TableHead>
                  <TableHead>{t("Состояние")}</TableHead>
                  <TableHead>{t("Действие")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.tasks.map((task) => {
                  const errs = errorsBy.get(task.id);
                  return (
                    <TableRow key={task.id} data-task={task.id} data-error={errs ? "true" : undefined}>
                      <TableCell>
                        <Link to={taskUrl(pid, task.id)} className="hover:underline">
                          <TaskId id={task.id} />
                        </Link>
                      </TableCell>
                      <TableCell className="max-w-64 whitespace-normal [overflow-wrap:anywhere]">
                        {task.title}
                        {errs ? (
                          <Badge variant="destructive" className="mt-1 flex w-fit" title={errs.join("\n")}>
                            {t("ошибка проверки")}
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell>{task.priority}</TableCell>
                      <TableCell>
                        <ComplexityBadge level={task.complexity ?? "normal"} auto={task.complexity_auto} />
                      </TableCell>
                      <TableCell>
                        <ModelCell task={task} routing={routingQ.data} />
                      </TableCell>
                      <TableCell className="font-mono text-xs whitespace-normal [overflow-wrap:anywhere]">
                        {task.depends_on.length > 0 ? task.depends_on.join(", ") : "—"}
                      </TableCell>
                      <TableCell className="max-w-64 whitespace-normal">
                        <ScopeCell scope={task.scope} />
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={task.status} />
                      </TableCell>
                      <TableCell>
                        {task.status === "draft" ? (
                          <Link to={`${taskUrl(pid, task.id)}/edit`} className="text-sm underline-offset-4 hover:underline">
                            {t("Править")}
                          </Link>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card data-part="issues">
        <CardHeader>
          <CardTitle>{t("Проверки плана")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {detail.issues.length === 0 ? <p className="m-0 text-muted-foreground">{t("замечаний нет")}</p> : null}
          <IssueGroup title={t("Ошибки")} issues={errors} part="issues-error" />
          <IssueGroup title={t("Предупреждения")} issues={warnings} part="issues-warning" />
        </CardContent>
      </Card>

      <ConfirmDialog
        open={dialog === "approve"}
        title={t("Утвердить весь план?")}
        text={t("Доступно исполнителям станет задач: {ok}. Останется черновиками из-за ошибок: {blocked}.", { ok, blocked })}
        confirmLabel={t("Утвердить всё")}
        busy={approve.isPending}
        error={approve.error}
        onConfirm={() => approve.mutate()}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "discard"}
        title={t("Отклонить план?")}
        text={t("Черновики задач этого плана будут удалены.")}
        confirmLabel={t("Отклонить план")}
        danger
        busy={discard.isPending}
        error={discard.error}
        onConfirm={() => discard.mutate()}
        onClose={close}
      />
    </div>
  );
}
