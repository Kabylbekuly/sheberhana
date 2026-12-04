import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RoomMemberView, RoomTopic } from "@sheberhana/shared";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineError, PromptDialog, TextAreaField, TextField, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { caseAction, type CaseAction, type CaseActionKind } from "../../api/rooms.ts";
import { useViewer } from "../../auth/viewer.ts";
import { CASE_ACTION_LABEL, roomTopicUrl } from "./labels.ts";
import { allowedCaseActions } from "./permissions.ts";
import { refreshRoom } from "./use-room.ts";

/** Номер темы из «12», «BUG-12», «T-12», «#12»; не число — `null`. */
export function topicNumOf(raw: string): number | null {
  const m = /^(?:#|(?:BUG|T)-)?(\d+)$/i.exec(raw.trim());
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Запуск действия обращения: после ответа перечитывает чат, при «Открыть заново» ведёт в новое обращение. */
export function useCaseAction(pid: number, topic: Pick<RoomTopic, "num">, onDone?: () => void) {
  const client = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (a: CaseAction) => caseAction(pid, topic.num, a),
    onSuccess: (r) => {
      refreshRoom(client, pid);
      if (r.task) notifyOk(t("Создан черновик задачи {id}", { id: r.task.id }));
      onDone?.();
      if (r.reopened) void navigate(roomTopicUrl(pid, r.reopened.num));
    },
  });
}

/** Окно «Создать задачу…»: название и описание. */
function TaskDialog({
  open,
  topic,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  topic: RoomTopic;
  busy: boolean;
  error: unknown;
  onConfirm: (title: string, body: string) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(topic.title);
  const [body, setBody] = useState("");
  const [empty, setEmpty] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!title.trim()) {
      setEmpty(true);
      return;
    }
    onConfirm(title.trim(), body.trim());
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t("Задача из {code}", { code: topic.code })}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          <TextField
            label={t("Название задачи")}
            required
            value={title}
            error={empty && !title.trim() ? t("Заполните поле") : undefined}
            onChange={(e) => setTitle(e.target.value)}
          />
          <TextAreaField
            label={t("Описание")}
            hint={t("Что сделать; переписка обращения приложится сама")}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <InlineError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
              {t("Создать задачу")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Окна действий с вводом: что спросить и какое действие собрать из ответа. */
const PROMPTS: Partial<Record<CaseActionKind, { title: string; label: string; confirm: string; multiline?: boolean }>> = {
  duplicate: { title: t("Дубликат"), label: t("Номер темы-оригинала (например, BUG-3)"), confirm: t("Закрыть как дубликат") },
  not_a_bug: { title: t("Не баг"), label: t("Почему это не ошибка"), confirm: t("Закрыть: не баг"), multiline: true },
  need_info: { title: t("Нужны уточнения"), label: t("Что уточнить у автора"), confirm: t("Спросить"), multiline: true },
  retest_fail: { title: t("Не работает"), label: t("Что не так при перепроверке"), confirm: t("Вернуть в работу"), multiline: true },
};

/**
 * Кнопки хода обращения по статусу темы и правам вошедшего: в карточке темы и под системным сообщением ленты.
 * Наблюдатель кнопок не видит; ✓/✗ перепроверки — только автору обращения, тестировщику комнаты и владельцу.
 * Действия с вводом открывают окно; «Создать задачу…» — форму названия и описания.
 */
export function CaseActions({
  pid,
  topic,
  members = [],
  className,
}: {
  pid: number;
  topic: RoomTopic;
  members?: readonly RoomMemberView[];
  className?: string;
}) {
  const viewer = useViewer();
  const [dialog, setDialog] = useState<CaseActionKind | null>(null);
  const [numError, setNumError] = useState<Error | null>(null);
  const close = () => {
    setDialog(null);
    setNumError(null);
  };
  const run = useCaseAction(pid, topic, close);
  const actions = allowedCaseActions(viewer, pid, topic, members);
  if (actions.length === 0) return null;

  const click = (a: CaseActionKind) => {
    run.reset();
    if (a === "take" || a === "retest_ok" || a === "reopen") run.mutate({ action: a });
    else setDialog(a);
  };
  const prompt = dialog ? PROMPTS[dialog] : undefined;
  const confirm = (text: string) => {
    if (dialog === "duplicate") {
      const of = topicNumOf(text);
      if (of === null) {
        setNumError(new Error(t("Укажите номер темы: 12 или BUG-12")));
        return;
      }
      run.mutate({ action: "duplicate", of });
    } else if (dialog === "not_a_bug") run.mutate({ action: "not_a_bug", reason: text });
    else if (dialog === "need_info") run.mutate({ action: "need_info", question: text });
    else if (dialog === "retest_fail") run.mutate({ action: "retest_fail", what: text });
  };

  return (
    <div role="group" aria-label={t("Действия {code}", { code: topic.code })} data-part="case-actions" className={cn("flex flex-wrap gap-1.5", className)}>
      {actions.map((a) => (
        <Button
          key={a}
          size="sm"
          variant={a === "take" || a === "retest_ok" ? "default" : "outline"}
          disabled={run.isPending}
          onClick={() => click(a)}
        >
          {CASE_ACTION_LABEL[a]}
        </Button>
      ))}
      {dialog === null ? <InlineError error={run.error} title={t("Действие не выполнено")} className="basis-full" /> : null}
      {prompt ? (
        <PromptDialog
          open
          title={`${prompt.title}: ${topic.code}`}
          label={prompt.label}
          required
          multiline={prompt.multiline}
          confirmLabel={prompt.confirm}
          busy={run.isPending}
          error={numError ?? run.error}
          onConfirm={confirm}
          onClose={close}
        />
      ) : null}
      {dialog === "task" ? (
        <TaskDialog
          open
          topic={topic}
          busy={run.isPending}
          error={run.error}
          onConfirm={(title, body) => run.mutate({ action: "task", title, ...(body ? { body } : {}) })}
          onClose={close}
        />
      ) : null}
    </div>
  );
}
