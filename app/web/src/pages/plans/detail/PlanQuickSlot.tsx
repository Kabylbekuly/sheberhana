import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PlanDetail } from "@sheberhana/shared";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ComplexityBadge, ConfirmDialog, TaskId, notifyOk } from "@/components/app";
import { approvePlan, discardPlan, qk } from "../../../api.ts";
import { Markdown } from "../../../markdown/Markdown.tsx";
import { plansListUrl as plansUrl } from "./listUrl.ts";

type PlanTaskWithBody = NonNullable<PlanDetail["quick"]>["subtasks"][number];

const taskUrl =(pid: number, id: string) => `/p/${pid}/tasks/${id}`;

function Subtask({ pid, t }: { pid: number; t: PlanTaskWithBody }) {
  return (
    <li data-subtask={t.id} className="flex flex-wrap items-center gap-2 rounded-md border p-2">
      <Link to={taskUrl(pid, t.id)} className="hover:underline">
        <TaskId id={t.id} />
      </Link>
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t.title}</span>
      <ComplexityBadge level={t.complexity ?? "normal"} auto={t.complexity_auto} />
    </li>
  );
}

/**
 * План вида `task`: «Вы написали» слева, «Техлид предлагает» справа (главная задача и подзадачи),
 * сверху — «Что изменено» из итога, ниже — вопросы техлида. Кнопки: одобрить, отклонить, править.
 * Нужен `detail.quick.main`; без него страница показывает обычный вид плана.
 */
export function PlanQuickSlot({ pid, detail }: { pid: number; detail: PlanDetail }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [dialog, setDialog] = useState(false);
  const quick = detail.quick;
  const main = quick?.main ?? null;

  const approve = useMutation({
    mutationFn: () => approvePlan(pid, detail.id),
    onSuccess: () => {
      notifyOk("Задача одобрена");
      void qc.invalidateQueries({ queryKey: qk.plan(pid, detail.id) });
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      void qc.invalidateQueries({ queryKey: qk.tasks(pid) });
      if (main) void navigate(taskUrl(pid, main.id));
    },
  });
  const discard = useMutation({
    mutationFn: () => discardPlan(pid, detail.id),
    onSuccess: () => {
      setDialog(false);
      notifyOk("Задача отклонена");
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
      void navigate(plansUrl(pid));
    },
  });

  if (!quick || !main) return null;
  const ready = detail.status === "ready";
  const approved = detail.status === "approved";

  return (
    <div className="flex flex-col gap-4" data-part="quick" id="plan-tasks">
      <Card data-part="summary">
        <CardHeader>
          <CardTitle>Что изменено</CardTitle>
        </CardHeader>
        <CardContent>
          {detail.summary.trim() ? (
            <Markdown text={detail.summary} />
          ) : (
            <p className="m-0 text-muted-foreground">техлид не оставил итога</p>
          )}
        </CardContent>
      </Card>

      {detail.questions.trim() ? (
        <Card data-part="questions" className="border-primary/40 bg-primary/5">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              Вопросы техлида <Badge variant="outline">нужен ответ</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Markdown text={detail.questions} />
          </CardContent>
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <Card data-part="quick-before" className="self-start">
          <CardHeader>
            <CardTitle>Вы написали</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{quick.text}</p>
          </CardContent>
        </Card>

        <div className="flex min-w-0 flex-col gap-4">
          <Card data-part="quick-after">
            <CardHeader>
              <CardTitle>Техлид предлагает</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <TaskId id={main.id} />
                <h3 className="m-0 min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{main.title}</h3>
                <ComplexityBadge level={main.complexity ?? "normal"} auto={main.complexity_auto} />
              </div>
              <Markdown text={main.body} />
              <p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]" data-part="scope">
                scope:{" "}
                {main.scope.length > 0 ? <span className="font-mono">{main.scope.join(", ")}</span> : "не указан"}
              </p>
            </CardContent>
          </Card>

          <Card data-part="subtasks">
            <CardHeader>
              <CardTitle>Подзадачи ({quick.subtasks.length})</CardTitle>
            </CardHeader>
            <CardContent>
              {quick.subtasks.length === 0 ? (
                <p className="m-0 text-muted-foreground">Подзадач нет</p>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
                  {quick.subtasks.map((t) => (
                    <Subtask key={t.id} pid={pid} t={t} />
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {approve.error ? (
        <Alert variant="destructive" data-part="approve-error">
          <AlertTitle>Не удалось одобрить</AlertTitle>
          <AlertDescription>{approve.error.message}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {ready ? (
          <>
            <Button disabled={approve.isPending} onClick={() => approve.mutate()}>
              Одобрить
            </Button>
            <Button variant="outline" onClick={() => setDialog(true)}>
              Отклонить
            </Button>
            <Button asChild variant="outline">
              <Link to={`${taskUrl(pid, main.id)}/edit`}>Править</Link>
            </Button>
          </>
        ) : null}
        {approved ? (
          <Button asChild>
            <Link to={taskUrl(pid, main.id)}>Открыть задачу</Link>
          </Button>
        ) : null}
      </div>

      <ConfirmDialog
        open={dialog}
        title="Отклонить задачу?"
        text="Черновики задачи и подзадач будут удалены."
        confirmLabel="Отклонить"
        danger
        busy={discard.isPending}
        error={discard.error}
        onConfirm={() => discard.mutate()}
        onClose={() => {
          setDialog(false);
          discard.reset();
        }}
      />
    </div>
  );
}
