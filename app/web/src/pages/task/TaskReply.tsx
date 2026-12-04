import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Task } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { InlineError, TextAreaField, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { noteTask, qk, resumeTask } from "../../api.ts";
import { joinAnswers, splitNumbered } from "../dashboard/attention/dialogs.tsx";

/**
 * Ответ на вопрос задачи на паузе: заметка от владельца и снятие с паузы одним действием.
 * Нумерованный вопрос («1) … 2) …») — по полю на пункт, ответы уходят одной заметкой «1) …; 2) …».
 * `initialOpen` — поле сразу развёрнуто и в фокусе (панель открыта кнопкой «Ответить»).
 */
export function TaskReply({ pid, task, initialOpen = false }: { pid: number; task: Task; initialOpen?: boolean }) {
  const client = useQueryClient();
  const id = task.id;
  const parts = splitNumbered(task.hold_reason ?? "");
  const count = Math.max(parts.length, 1);
  const [open, setOpen] = useState(initialOpen);
  const [answers, setAnswers] = useState<string[]>([]);
  const [empty, setEmpty] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** Заметка, которая уже записана: если с паузы снять не удалось, повтор не пишет её второй раз. */
  const noted = useRef<string | null>(null);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (open) form.current?.querySelector("textarea")?.focus();
  }, [open]);

  const filled = Array.from({ length: count }, (_, i) => answers[i] ?? "").filter((a) => a.trim()).length;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (filled === 0) {
      setEmpty(true);
      return;
    }
    if (parts.length > 0 && filled < parts.length && !confirming) {
      setConfirming(true);
      return;
    }
    const text = parts.length > 0 ? joinAnswers(parts, answers) : (answers[0] ?? "").trim();
    setBusy(true);
    setError(null);
    try {
      if (noted.current !== text) {
        await noteTask(pid, id, text);
        noted.current = text;
      }
      await resumeTask(pid, id);
      notifyOk(t("Ответ записан, задача снова в очереди"), id);
      await Promise.all([
        client.invalidateQueries({ queryKey: qk.task(pid, id) }),
        client.invalidateQueries({ queryKey: qk.tasks(pid) }),
        client.invalidateQueries({ queryKey: qk.dashboard() }),
      ]);
    } catch (err) {
      setError(err);
      // заметка могла записаться — журнал задачи покажет её сразу
      void client.invalidateQueries({ queryKey: qk.task(pid, id) });
    } finally {
      setBusy(false);
    }
  }

  function change(i: number, value: string) {
    setConfirming(false);
    setAnswers((a) => Array.from({ length: count }, (_, j) => (j === i ? value : a[j] ?? "")));
  }

  if (!open) {
    return (
      <Button variant="outline" size="sm" className="self-start" aria-expanded={false} onClick={() => setOpen(true)}>
        {t("Ответить")}
      </Button>
    );
  }

  const emptyError = empty && filled === 0;
  return (
    <form
      ref={form}
      data-part="reply"
      aria-label={t("Ответ на вопрос")}
      className="m-0 flex flex-col gap-3 rounded-md border border-border p-3"
      onSubmit={(e) => void submit(e)}
      noValidate
    >
      {parts.length > 0 ? (
        parts.map((p, i) => (
          <TextAreaField
            key={p.n}
            label={`${p.n}) ${p.text}`}
            rows={2}
            value={answers[i] ?? ""}
            disabled={busy}
            error={emptyError && i === 0 ? t("Ответьте хотя бы на один пункт") : undefined}
            onChange={(e) => change(i, e.target.value)}
          />
        ))
      ) : (
        <TextAreaField
          label={t("Ответ")}
          required
          rows={3}
          value={answers[0] ?? ""}
          disabled={busy}
          error={emptyError ? t("Заполните поле") : undefined}
          onChange={(e) => change(0, e.target.value)}
        />
      )}
      {confirming ? (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {t("Заполнено {filled} из {total}. Остальные пункты в заметку не попадут. Отправить как есть?", {
            filled,
            total: parts.length,
          })}
        </p>
      ) : null}
      <InlineError error={error} />
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setOpen(false)}>
          {t("Отмена")}
        </Button>
        <Button type="submit" size="sm" disabled={busy} aria-busy={busy || undefined}>
          {confirming ? t("Да, отправить и снять с паузы") : t("Ответить и снять с паузы")}
          {busy ? " …" : ""}
        </Button>
      </div>
    </form>
  );
}
