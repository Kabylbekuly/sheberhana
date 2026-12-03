import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { Task, TaskDetail } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfirmDialog, InlineError, PromptDialog, SelectField, notifyOk } from "@/components/app";
import { assignTask, doneHumanTask, holdTask, qk, releaseHumanTask, resumeTask, takeHumanTask } from "../../../api.ts";
import type { TaskActionParts } from "../TaskActions.tsx";
import { NOBODY, assignable, personOptions, useAssignees } from "./people.ts";

// Действия с задачей для человека (SPR-46-WEB-HUMAN_ASSIGN): «Взять», «Готово…» с комментарием, «Вернуть»,
// «Назначить…». Ветки, проверки и слияния у такой задачи нет — «Готово» сразу закрывает её. Права проверяет
// сервис: закрыть — назначенный или владелец, назначать — владелец и лид комнаты; отказ показывается текстом.

type DialogKind = "done" | "release" | "assign" | "hold" | "resume" | null;

const GROUP = "flex flex-wrap items-center gap-2";
const busyText = (label: string, busy: boolean) => (busy ? `${label} …` : label);

/** Окно «Назначить»: список участников проекта; «не назначена» снимает назначение. */
function AssignDialog({
  pid,
  task,
  open,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  pid: number;
  task: Task;
  open: boolean;
  busy: boolean;
  error: unknown;
  onConfirm: (userId: number | null) => void;
  onClose: () => void;
}) {
  const people = useAssignees(pid, open);
  const [value, setValue] = useState(task.assignee_user_id === undefined ? NOBODY : String(task.assignee_user_id));
  const options = personOptions(assignable(people.data ?? []));
  if (value !== NOBODY && !options.some((o) => o.value === value)) options.push({ value, label: `человек №${value}` });
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Назначить человеку</DialogTitle>
        </DialogHeader>
        <SelectField
          label="Исполнитель"
          value={value}
          options={options}
          hint={people.isError ? "Список участников не загрузился — назначать людей может владелец" : "участники проекта"}
          onChange={(e) => setValue(e.target.value)}
        />
        <InlineError error={error} />
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Отмена
          </Button>
          <Button disabled={busy} aria-busy={busy || undefined} onClick={() => onConfirm(value === NOBODY ? null : Number(value))}>
            Назначить
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function useHumanTaskActions({ pid, task }: { pid: number; task: Task }): TaskActionParts {
  const client = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const id = task.id;

  async function act(name: string, fn: () => Promise<Task>, ok: string): Promise<void> {
    setBusy(name);
    setError(null);
    try {
      const res = await fn();
      client.setQueryData<TaskDetail>(qk.task(pid, id), (old) => (old ? { ...old, ...res } : old));
      setDialog(null);
      notifyOk(ok, id);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.task(pid, id) }),
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
        client.invalidateQueries({ queryKey: ["dashboard"] }),
      ]);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(null);
    }
  }
  function open(kind: DialogKind) {
    setError(null);
    setDialog(kind);
  }
  function close() {
    if (busy) return;
    setError(null);
    setDialog(null);
  }

  const assignBtn = (
    <Button key="assign" variant="outline" size="sm" onClick={() => open("assign")}>
      Назначить…
    </Button>
  );
  const holdBtn = (
    <Button key="hold" variant="outline" size="sm" onClick={() => open("hold")}>
      На паузу
    </Button>
  );

  let main: ReactNode[] = [];
  let more: ReactNode[] = [];
  switch (task.status) {
    case "draft":
      main = [
        <Button key="edit" asChild size="sm" className="text-primary-foreground! no-underline">
          <Link to={`/p/${pid}/tasks/${encodeURIComponent(id)}/edit`}>Изменить и отправить в работу</Link>
        </Button>,
      ];
      more = [assignBtn];
      break;
    case "new":
      main = [
        <Button
          key="take"
          size="sm"
          disabled={busy === "take"}
          aria-busy={busy === "take" || undefined}
          onClick={() => void act("take", () => takeHumanTask(pid, id), "Задача взята")}
        >
          {busyText("Взять", busy === "take")}
        </Button>,
      ];
      more = [assignBtn, holdBtn];
      break;
    case "work":
      main = [
        <Button key="done" size="sm" onClick={() => open("done")}>
          Готово…
        </Button>,
      ];
      more = [
        <Button key="release" variant="outline" size="sm" onClick={() => open("release")}>
          Вернуть
        </Button>,
        assignBtn,
      ];
      break;
    case "hold":
      main = [
        <Button key="resume" size="sm" onClick={() => open("resume")}>
          Снять с паузы
        </Button>,
      ];
      more = [assignBtn];
      break;
    case "review":
    case "done":
    case "old":
      break;
  }

  const looseError = dialog === null && error !== null;
  const feedback = looseError ? (
    <div data-task-actions="feedback" className="flex flex-col gap-2 text-ui">
      <InlineError error={error} />
    </div>
  ) : null;

  const dialogs = (
    <>
      <PromptDialog
        open={dialog === "done"}
        title="Готово"
        label="Что сделано"
        required
        multiline
        confirmLabel="Закрыть задачу"
        busy={busy === "done"}
        error={error}
        onConfirm={(text) => void act("done", () => doneHumanTask(pid, id, text), "Задача закрыта")}
        onClose={close}
      />
      <PromptDialog
        open={dialog === "release"}
        title="Вернуть в новые"
        label="Причина (необязательно)"
        confirmLabel="Вернуть"
        busy={busy === "release"}
        error={error}
        onConfirm={(text) => void act("release", () => releaseHumanTask(pid, id, text || undefined), "Возвращена в новые")}
        onClose={close}
      />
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
        open={dialog === "resume"}
        title="Снять с паузы"
        text={`Снять задачу ${id} с паузы?`}
        confirmLabel="Снять с паузы"
        busy={busy === "resume"}
        error={error}
        onConfirm={() => void act("resume", () => resumeTask(pid, id), "Снята с паузы")}
        onClose={close}
      />
      {dialog === "assign" ? (
        <AssignDialog
          pid={pid}
          task={task}
          open
          busy={busy === "assign"}
          error={error}
          onConfirm={(uid) => void act("assign", () => assignTask(pid, id, uid), uid === null ? "Назначение снято" : "Назначена")}
          onClose={close}
        />
      ) : null}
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
