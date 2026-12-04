import { useQueryClient } from "@tanstack/react-query";
import type { TaskDetail } from "@sheberhana/shared";
import { InlineError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { useState } from "react";
import { qk, updateTask } from "../../api.ts";
import { LinkedMarkdown } from "../../markdown/LinkedMarkdown.tsx";
import { chooseVariant } from "../../markdown/variants.ts";
import { useTaskFiles } from "../../attachments/useTaskFiles.ts";
import { Attachments } from "../../attachments/Attachments.tsx";

/**
 * Описание задачи: текст с вложениями (`attachment:` → файл, видео — проигрыватель), варианты на выбор
 * с кнопкой «Выбрать» (правит текст задачи) и список вложений с загрузкой.
 */
export function TaskDescription({ pid, task }: { pid: number; task: TaskDetail }) {
  const qc = useQueryClient();
  const files = useTaskFiles(pid, task.id);
  const [error, setError] = useState<unknown>(null);

  async function choose(i: number) {
    setError(null);
    try {
      await updateTask(pid, task.id, { body: chooseVariant(task.body, i) });
      await qc.invalidateQueries({ queryKey: qk.task(pid, task.id) });
      notifyOk(t("Выбор варианта сохранён"));
    } catch (e) {
      setError(e);
    }
  }

  return (
    <>
      <article className="min-w-0 text-sm">
        {task.body.trim() ? (
          <LinkedMarkdown pid={pid} text={task.body} files={files.resolve} onChooseVariant={(i) => void choose(i)} />
        ) : (
          <p className="m-0 text-ui text-muted-foreground">{t("Описания нет.")}</p>
        )}
      </article>
      {error ? <InlineError error={error} /> : null}
      <Attachments files={files} className="mt-4" />
    </>
  );
}
