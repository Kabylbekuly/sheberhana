import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Trash2Icon } from "lucide-react";
import { RETURN_TEXT_MAX, formatReturnMessage } from "@sheberhana/shared";
import type { ReturnComment } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, IconButton, TextAreaField, notifyError, notifyOk } from "@/components/app";
import { t } from "@/i18n";
import { merge, qk } from "../../../api.ts";
import { diffKey, returnTask } from "./api.ts";
import { isEmptyDraft, useReturnDrafts } from "./drafts.ts";
import type { CommentSpot } from "./drafts.ts";

/** Подпись места замечания: `путь:строка`, у удалённой строки — с пометкой. */
export function spotLabel(c: CommentSpot): string {
  return c.side === "old" ? t("{path}:{line} (удалённая строка)", { path: c.path, line: c.line }) : `${c.path}:${c.line}`;
}

/** Порядок как в сообщении возврата: по пути, затем по номеру строки. */
export function sortComments(comments: ReturnComment[]): ReturnComment[] {
  return [...comments].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
}

/**
 * Блок приёмки готовой, но не влитой задачи: неотправленные замечания, общее замечание, предпросмотр сообщения
 * и кнопки «Влить» / «Вернуть с замечанием».
 */
export function ReviewPanel({ pid, taskId, onJump }: { pid: number; taskId: string; onJump: (spot: CommentSpot) => void }) {
  const client = useQueryClient();
  const drafts = useReturnDrafts(pid, taskId);
  const { draft } = drafts;
  const [busy, setBusy] = useState<"return" | "merge" | null>(null);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [mergeError, setMergeError] = useState<unknown>(null);
  const empty = isEmptyDraft(draft);
  const comments = sortComments(draft.comments);

  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: qk.task(pid, taskId) }),
      client.invalidateQueries({ queryKey: qk.tasks(pid) }),
      client.invalidateQueries({ queryKey: ["dashboard"] }),
      client.invalidateQueries({ queryKey: diffKey(pid, taskId) }),
    ]);

  async function doReturn() {
    if (empty || busy) return;
    setBusy("return");
    try {
      await returnTask(pid, taskId, { text: draft.text.trim(), comments: draft.comments });
      drafts.clear();
      notifyOk(t("Возвращена исполнителю с замечаниями"), taskId);
      await refresh();
    } catch (e) {
      notifyError(e, t("Не удалось вернуть задачу"));
    } finally {
      setBusy(null);
    }
  }

  async function doMerge() {
    if (busy) return;
    setBusy("merge");
    setMergeError(null);
    try {
      const rs = await merge(pid, taskId);
      const r = rs.find((x) => x.id === taskId) ?? rs[0];
      if (!r) throw new Error(t("Сервис не вернул итог слияния"));
      if (r.result !== "merged") throw new Error(r.message);
      drafts.clear();
      notifyOk(t("Влита"), r.message);
      setConfirmMerge(false);
      await refresh();
    } catch (e) {
      setMergeError(e);
      notifyError(e, t("Не удалось влить"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-label={t("Приёмка")} data-review="" className="flex flex-col gap-3 rounded-md border bg-card p-3">
      <h3 className="m-0 text-ui font-semibold">{t("Приёмка")}</h3>
      <div className="flex flex-col gap-1.5">
        <div className="text-xs text-muted-foreground">{t("Неотправленные замечания: {n}", { n: comments.length })}</div>
        {comments.length ? (
          <ul aria-label={t("Неотправленные замечания")} className="m-0 list-none divide-y divide-border rounded-md border p-0">
            {comments.map((c) => (
              <li key={`${c.path}\n${c.side}:${c.line}`} className="flex min-w-0 items-start gap-2 px-2 py-1">
                <div className="min-w-0 flex-1 leading-relaxed">
                  <button
                    type="button"
                    title={t("Перейти к строке")}
                    className="m-0 cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left font-mono text-xs break-all text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
                    onClick={() => onJump(c)}
                  >
                    {spotLabel(c)}
                  </button>
                  <span className="text-muted-foreground"> — </span>
                  <span className="break-words whitespace-pre-wrap">{c.text}</span>
                </div>
                <IconButton
                  label={t("Удалить замечание к {spot}", { spot: spotLabel(c) })}
                  className="shrink-0"
                  disabled={busy !== null}
                  onClick={() => drafts.removeComment(c)}
                  icon={<Trash2Icon aria-hidden="true" />}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-xs text-muted-foreground">
            {t("Замечаний к строкам нет. Наведи на строку изменений и нажми «+», чтобы оставить замечание.")}
          </p>
        )}
      </div>
      <TextAreaField
        label={t("Общее замечание")}
        rows={2}
        maxLength={RETURN_TEXT_MAX}
        value={draft.text}
        disabled={busy !== null}
        onChange={(e) => drafts.setText(e.target.value)}
      />
      {empty ? null : (
        <div className="flex flex-col gap-1">
          <div className="text-xs text-muted-foreground">{t("Сообщение исполнителю")}</div>
          <pre
            data-review-preview=""
            className="m-0 max-h-48 overflow-auto rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-xs leading-[1.45] break-words whitespace-pre-wrap"
          >
            {formatReturnMessage({ text: draft.text, comments: draft.comments })}
          </pre>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy !== null}
          onClick={() => {
            setMergeError(null);
            setConfirmMerge(true);
          }}
        >
          {t("Влить")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={empty || busy !== null}
          aria-busy={busy === "return" || undefined}
          onClick={() => void doReturn()}
        >
          {busy === "return" ? t("Вернуть с замечанием …") : t("Вернуть с замечанием")}
        </Button>
      </div>
      <ConfirmDialog
        open={confirmMerge}
        title={t("Влить {id}?", { id: taskId })}
        text={
          empty
            ? t("Ветка задачи будет влита в основную.")
            : t("Ветка задачи будет влита в основную. Неотправленные замечания исполнителю не уйдут и будут удалены.")
        }
        confirmLabel={t("Влить")}
        busy={busy === "merge"}
        error={mergeError}
        onConfirm={() => void doMerge()}
        onClose={() => setConfirmMerge(false)}
      />
    </section>
  );
}
