import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import type { CheckResult, MergeResult, Task, TaskDetail } from "@sheberhana/shared";
import { isHumanTask } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CloseRefusal } from "./Subtasks.tsx";
import { CheckboxField, ConfirmDialog, InlineError, PromptDialog, notifyOk } from "@/components/app";
import {
  ME,
  approveTask,
  checkTask,
  doneTask,
  holdTask,
  qk,
  rejectTask,
  releaseTask,
  resumeTask,
  startTask,
  takeTask,
} from "../../api.ts";
import { StartError } from "./start.tsx";
import { MergeDialog, mergeAndRate } from "./TaskRating.tsx";
import { useHumanTaskActions } from "./human/HumanActions.tsx";

type DialogKind = "hold" | "take" | "done" | "release" | "approve" | "reject" | "resume" | "merge" | null;

function isTask(x: unknown): x is Task {
  return typeof x === "object" && x !== null && "id" in x && "status" in x && "branch" in x;
}

const CHECK_TITLE = (r: CheckResult) => (r.skipped ? "Проверка пропущена" : r.ok ? "Проверка прошла" : "Проверка не прошла");

const busyText = (label: string, busy: boolean) => (busy ? `${label} …` : label);

/** Заблокированная кнопка с подсказкой: tooltip на обёртке (у disabled-кнопки нет событий указателя). */
function WithHint({ hint, children }: { hint: string | undefined; children: ReactNode }) {
  if (!hint) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="inline-flex rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  );
}

/** Части блока действий: страница сама решает, где что стоит. */
export interface TaskActionParts {
  /** Главное действие по статусу — в шапку страницы; `null`, если его нет. */
  main: ReactNode;
  /** Остальные действия статуса («На паузу», «Вернуть в новые» …); `null`, если их нет. */
  more: ReactNode;
  /** Итог последнего действия: ошибка, сообщение слияния, пояснение про проверяющего; `null`, если пусто. */
  feedback: ReactNode;
  /** Окна подтверждения — в любом месте страницы. */
  dialogs: ReactNode;
}

const GROUP = "flex flex-wrap items-center gap-2";

/**
 * Действия, уместные человеку в текущем статусе задачи. Всё, что меняет статус, — через окно.
 * Задача для человека — свои действия (`human/HumanActions.tsx`).
 * `onReturn` — открыть приёмку (вкладка «Изменения»): замечания к строкам и «Вернуть с замечанием» живут там.
 */
export function useTaskActions({ pid, task, onReturn }: { pid: number; task: Task; onReturn?: () => void }): TaskActionParts {
  // оба набора — всегда (порядок хуков не меняется, когда назначение делает задачу задачей для человека)
  const ai = useAiTaskActions({ pid, task, ...(onReturn ? { onReturn } : {}) });
  const human = useHumanTaskActions({ pid, task });
  return isHumanTask(task) ? human : ai;
}

function useAiTaskActions({ pid, task, onReturn }: { pid: number; task: Task; onReturn?: () => void }): TaskActionParts {
  const client = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  // форма новой задачи («Создать и запустить») приводит сюда с причиной, почему исполнитель не запустился
  const location = useLocation();
  const carried = (location.state as { startError?: unknown } | null)?.startError;
  const cameWith = typeof carried === "string" && carried ? carried : null;
  const [error, setError] = useState<unknown>(cameWith);
  /** Действие, от которого осталась ошибка: у запуска она показывается своим текстом и со ссылкой. */
  const [failed, setFailed] = useState<string | null>(cameWith ? "start" : null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [force, setForce] = useState(false);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [merged, setMerged] = useState<MergeResult | null>(null);
  const id = task.id;

  /**
   * Выполнить запрос; при успехе — закрыть окно, показать уведомление `ok` и обновить кэш.
   * Ошибка остаётся в окне или под кнопками.
   */
  async function act<T>(name: string, fn: () => Promise<T>, ok?: string): Promise<T | undefined> {
    setBusy(name);
    setError(null);
    setFailed(null);
    try {
      const res = await fn();
      if (isTask(res)) {
        client.setQueryData<TaskDetail>(qk.task(pid, id), (old) => (old ? { ...old, ...res } : old));
      }
      setDialog(null);
      if (ok) notifyOk(ok, id);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.task(pid, id) }),
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
        client.invalidateQueries({ queryKey: ["dashboard"] }),
      ]);
      return res;
    } catch (err) {
      setError(err);
      setFailed(name);
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  function open(kind: DialogKind) {
    setError(null);
    setFailed(null);
    setForce(false);
    setDialog(kind);
  }
  function close() {
    if (busy) return;
    setError(null);
    setDialog(null);
  }

  const holdBtn = (
    <Button key="hold" variant="outline" size="sm" onClick={() => open("hold")}>
      На паузу
    </Button>
  );

  const foreignReviewer = task.status === "review" && task.reviewer && task.reviewer !== ME ? task.reviewer : null;
  const reviewHint = foreignReviewer ? `Проверяет ${foreignReviewer} — решение только за ним` : undefined;

  let main: ReactNode[] = [];
  let more: ReactNode[] = [];
  switch (task.status) {
    case "draft":
      main = [
        <Button key="edit" asChild size="sm" className="text-primary-foreground! no-underline">
          <Link to={`/p/${pid}/tasks/${encodeURIComponent(id)}/edit`}>Изменить и отправить в работу</Link>
        </Button>,
      ];
      more = [holdBtn];
      break;
    case "new":
      main = [
        <Button
          key="start"
          size="sm"
          disabled={busy === "start"}
          aria-busy={busy === "start" || undefined}
          onClick={async () => {
            const r = await act("start", () => startTask(pid, id));
            if (!r) return;
            notifyOk("Исполнитель запущен", `${r.runner} возьмёт ${id}`);
            await client.invalidateQueries({ queryKey: qk.runners(pid) });
          }}
        >
          {busyText("Запустить сейчас", busy === "start")}
        </Button>,
        <Button key="take" variant="outline" size="sm" onClick={() => open("take")}>
          Взять себе
        </Button>,
      ];
      more = [holdBtn];
      break;
    case "work":
      main = [
        <Button key="done" size="sm" onClick={() => open("done")}>
          Закрыть
        </Button>,
      ];
      more = [
        <Button
          key="check"
          variant="outline"
          size="sm"
          disabled={busy === "check"}
          aria-busy={busy === "check" || undefined}
          onClick={async () => {
            const r = await act("check", () => checkTask(pid, id));
            if (r) setCheck(r);
          }}
        >
          {busyText("Прогнать проверку", busy === "check")}
        </Button>,
        <Button key="release" variant="outline" size="sm" onClick={() => open("release")}>
          Вернуть в новые
        </Button>,
        holdBtn,
      ];
      break;
    case "review":
      main = [
        <WithHint key="approve" hint={reviewHint}>
          <Button size="sm" disabled={!!foreignReviewer} onClick={() => open("approve")}>
            Одобрить
          </Button>
        </WithHint>,
        <WithHint key="reject" hint={reviewHint}>
          <Button variant="destructive" size="sm" disabled={!!foreignReviewer} onClick={() => open("reject")}>
            Вернуть с замечаниями
          </Button>
        </WithHint>,
      ];
      more = [holdBtn];
      break;
    case "hold":
      main = [
        <Button key="resume" size="sm" onClick={() => open("resume")}>
          Снять с паузы
        </Button>,
      ];
      break;
    case "done":
      if (!task.merged) {
        main = [
          <Button key="merge" size="sm" onClick={() => open("merge")}>
            Влить
          </Button>,
        ];
        if (onReturn) {
          main.push(
            <Button key="return" variant="outline" size="sm" onClick={onReturn}>
              Вернуть с замечанием
            </Button>,
          );
        }
      }
      break;
    case "old":
      break;
  }

  // причина отказа в запуске относится только к задаче в «Новых»
  const startFailed = failed === "start";
  const looseError = dialog === null && error !== null && (!startFailed || task.status === "new");
  const feedback =
    reviewHint || looseError || merged ? (
      <div data-task-actions="feedback" className="flex flex-col gap-2 text-ui">
        {reviewHint ? <p className="m-0 text-xs text-muted-foreground">{reviewHint}</p> : null}
        {looseError ? startFailed ? <StartError pid={pid} id={id} error={error} /> : <InlineError error={error} /> : null}
        {merged ? (
          <p
            className={cn(
              `m-0 merge-${merged.result}`,
              merged.result === "merged" ? "text-success" : "text-destructive",
            )}
            role={merged.result === "merged" ? "status" : "alert"}
          >
            {merged.message}
          </p>
        ) : null}
      </div>
    ) : null;

  const dialogs = (
    <>
      <PromptDialog
        open={dialog === "hold"}
        title="На паузу"
        label="Причина"
        required
        confirmLabel="Поставить на паузу"
        busy={busy === "hold"}
        error={error}
        onConfirm={(text) => void act("hold", () => holdTask(pid, id, text), "На паузе")}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "take"}
        title="Взять себе"
        text={`Задача ${id} перейдёт к вам (${ME}): исполнители её не возьмут, пока вы не вернёте её в новые.`}
        confirmLabel="Взять"
        busy={busy === "take"}
        error={error}
        onConfirm={() => void act("take", () => takeTask(pid, id), "Задача взята")}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "done"}
        title="Закрыть задачу"
        text="Сервис проверит «Итог», критерии, чистоту рабочей копии и прогонит проверку задачи."
        confirmLabel="Закрыть"
        danger={force}
        busy={busy === "done"}
        error={error}
        onConfirm={() => void act("done", () => doneTask(pid, id, force ? true : undefined), "Задача закрыта")}
        onClose={close}
      >
        <CloseRefusal pid={pid} error={error} />
        <CheckboxField
          label="закрыть без проверки (FORCE)"
          checked={force}
          onCheckedChange={setForce}
          disabled={busy === "done"}
        />
      </ConfirmDialog>
      <PromptDialog
        open={dialog === "release"}
        title="Вернуть в новые"
        label="Причина (необязательно)"
        confirmLabel="Вернуть"
        busy={busy === "release"}
        error={error}
        onConfirm={(text) => void act("release", () => releaseTask(pid, id, text || undefined), "Возвращена в новые")}
        onClose={close}
      />
      <PromptDialog
        open={dialog === "approve"}
        title="Одобрить"
        label="Комментарий (необязательно)"
        multiline
        confirmLabel="Одобрить"
        busy={busy === "approve"}
        error={error}
        onConfirm={(text) => void act("approve", () => approveTask(pid, id, text || undefined), "Одобрено")}
        onClose={close}
      />
      <PromptDialog
        open={dialog === "reject"}
        title="Вернуть с замечаниями"
        label="Замечания"
        required
        multiline
        danger
        confirmLabel="Вернуть автору"
        busy={busy === "reject"}
        error={error}
        onConfirm={(text) => void act("reject", () => rejectTask(pid, id, text), "Возвращена автору")}
        onClose={close}
      />
      <ConfirmDialog
        open={dialog === "resume"}
        title="Снять с паузы"
        text={`Снять задачу ${id} с паузы?`}
        confirmLabel="Снять с паузы"
        busy={busy === "resume"}
        error={error}
        onConfirm={() => void act("resume", () => resumeTask(pid, id), "Снята с паузы")}
        onClose={close}
      />
      <MergeDialog
        open={dialog === "merge"}
        text={`Влить ветку ${task.branch} задачи ${id}?`}
        busy={busy === "merge"}
        error={error}
        onConfirm={async (rating) => {
          setMerged(null);
          const r = await act("merge", () => mergeAndRate(pid, id, rating));
          if (!r) return false;
          setMerged(r);
          if (r.result === "merged") await client.invalidateQueries({ queryKey: ["ratings"] });
          return r.result === "merged";
        }}
        onClose={close}
      />
      <Dialog
        open={check !== null}
        onOpenChange={(next) => {
          if (!next) setCheck(null);
        }}
      >
        <DialogContent aria-describedby={undefined} className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{check ? CHECK_TITLE(check) : ""}</DialogTitle>
          </DialogHeader>
          {check ? (
            <div className="flex min-w-0 flex-col gap-2">
              <Badge
                variant={check.skipped ? "secondary" : check.ok ? "outline" : "destructive"}
                className={cn("w-fit", !check.skipped && check.ok && "border-success/60 text-success")}
              >
                {check.skipped ? "пропущена" : check.ok ? "ok" : "не прошла"}
              </Badge>
              <pre className="m-0 max-h-80 overflow-auto rounded-md border border-border bg-muted p-2 font-mono text-xs whitespace-pre">
                {check.output || "(вывода нет)"}
              </pre>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setCheck(null)}>
              Закрыть окно
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  return {
    main: main.length ? (
      <div data-task-actions="main" role="group" aria-label="Главное действие" className={GROUP}>
        {main}
      </div>
    ) : null,
    more: more.length ? (
      <div data-task-actions="more" role="group" aria-label="Другие действия" className={GROUP}>
        {more}
      </div>
    ) : null,
    feedback,
    dialogs,
  };
}
