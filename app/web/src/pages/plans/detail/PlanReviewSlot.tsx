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
        <span className="block text-xs text-muted-foreground">задана в задаче</span>
      </span>
    );
  }
  if (!routing) return <span className="text-muted-foreground">—</span>;
  const level = task.complexity && COMPLEXITY_ORDER.includes(task.complexity) ? task.complexity : "normal";
  const eff = routing.effective.rules[level];
  if (!eff.rule) return <span className="text-muted-foreground">по умолчанию</span>;
  return (
    <span>
      <span className="font-mono text-xs">{eff.rule.model}</span>
      <span className="block text-xs text-muted-foreground">по правилу</span>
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
      {rest > 0 ? <span className="text-muted-foreground"> и ещё {rest}</span> : null}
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
      <AlertTitle>Опубликовано {result.published.length}</AlertTitle>
      <AlertDescription>
        {result.left.length > 0 ? (
          <div className="flex flex-col gap-1">
            <p className="m-0">Остались черновиками: {result.left.length}</p>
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
            <Link to={`/p/${pid}`}>Открыть доску</Link>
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
      notifyOk(`Опубликовано задач: ${r.published.length}`);
      void qc.invalidateQueries({ queryKey: qk.plan(pid, detail.id) });
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
    },
  });
  const discard = useMutation({
    mutationFn: () => discardPlan(pid, detail.id),
    onSuccess: () => {
      setDialog(null);
      notifyOk("План отклонён");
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

  const drafts = detail.tasks.filter((t) => t.status === "draft");
  const blocked = drafts.filter((t) => errorsBy.has(t.id)).length;
  const ok = drafts.length - blocked;

  const status = detail.status;
  const ready = status === "ready";
  const board = `/p/${pid}`;

  return (
    <div className="flex flex-col gap-4" data-part="review">
      {result ? <ApproveResult pid={pid} result={result} approved={status === "approved"} /> : null}

      <Card data-part="tasks" id="plan-tasks" className="scroll-mt-4">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle>Предложенные задачи</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {status === "approved" ? (
              <Button asChild variant="outline">
                <Link to={board}>Открыть доску</Link>
              </Button>
            ) : null}
            {ready ? (
              <>
                <Button variant="outline" onClick={() => setDialog("discard")}>
                  Отклонить план
                </Button>
                <Button onClick={() => setDialog("approve")}>Утвердить всё</Button>
              </>
            ) : null}
          </div>
        </CardHeader>
        <CardContent>
          {detail.tasks.length === 0 ? (
            <p className="m-0 text-muted-foreground">В плане нет задач</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>Заголовок</TableHead>
                  <TableHead>Приоритет</TableHead>
                  <TableHead>Сложность</TableHead>
                  <TableHead>Модель</TableHead>
                  <TableHead>Зависит от</TableHead>
                  <TableHead>Scope</TableHead>
                  <TableHead>Состояние</TableHead>
                  <TableHead>Действие</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.tasks.map((t) => {
                  const errs = errorsBy.get(t.id);
                  return (
                    <TableRow key={t.id} data-task={t.id} data-error={errs ? "true" : undefined}>
                      <TableCell>
                        <Link to={taskUrl(pid, t.id)} className="hover:underline">
                          <TaskId id={t.id} />
                        </Link>
                      </TableCell>
                      <TableCell className="max-w-64 whitespace-normal [overflow-wrap:anywhere]">
                        {t.title}
                        {errs ? (
                          <Badge variant="destructive" className="mt-1 flex w-fit" title={errs.join("\n")}>
                            ошибка проверки
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell>{t.priority}</TableCell>
                      <TableCell>
                        <ComplexityBadge level={t.complexity ?? "normal"} auto={t.complexity_auto} />
                      </TableCell>
                      <TableCell>
                        <ModelCell task={t} routing={routingQ.data} />
                      </TableCell>
                      <TableCell className="font-mono text-xs whitespace-normal [overflow-wrap:anywhere]">
                        {t.depends_on.length > 0 ? t.depends_on.join(", ") : "—"}
                      </TableCell>
                      <TableCell className="max-w-64 whitespace-normal">
                        <ScopeCell scope={t.scope} />
                      </TableCell>
                      <TableCell>
                        <StatusBadge status={t.status} />
                      </TableCell>
                      <TableCell>
                        {t.status === "draft" ? (
                          <Link to={`${taskUrl(pid, t.id)}/edit`} className="text-sm underline-offset-4 hover:underline">
                            Править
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
          <CardTitle>Проверки плана</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {detail.issues.length === 0 ? <p className="m-0 text-muted-foreground">замечаний нет</p> : null}
          <IssueGroup title="Ошибки" issues={errors} part="issues-error" />
          <IssueGroup title="Предупреждения" issues={warnings} part="issues-warning" />
        </CardContent>
      </Card>

      <ConfirmDialog
        open={dialog === "approve"}
        title="Утвердить весь план?"
        text={`Доступно исполнителям станет задач: ${ok}. Останется черновиками из-за ошибок: ${blocked}.`}
        confirmLabel="Утвердить всё"
        busy={approve.isPending}
        error={approve.error}
        onConfirm={() => approve.mutate()}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "discard"}
        title="Отклонить план?"
        text="Черновики задач этого плана будут удалены."
        confirmLabel="Отклонить план"
        danger
        busy={discard.isPending}
        error={discard.error}
        onConfirm={() => discard.mutate()}
        onClose={close}
      />
    </div>
  );
}
