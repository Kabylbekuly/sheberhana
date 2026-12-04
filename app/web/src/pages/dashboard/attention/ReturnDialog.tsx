import { t, tNodes } from "@/i18n";
import type { FormEvent } from "react";
import { Link } from "react-router";
import { formatReturnMessage } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineError, TextAreaField } from "@/components/app";
import { useReturnDrafts } from "../../task/diff/drafts.ts";
import { taskUrl } from "../labels.tsx";

/**
 * «Вернуть с замечанием» из «Ждёт меня»: общее замечание (хранится в том же черновике, что и замечания к строкам)
 * и счётчик замечаний к строкам с вкладки «Изменения». Сам запрос шлёт родитель.
 */
export function ReturnDialog({
  open,
  pid,
  id,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  pid: number;
  id: string;
  busy: boolean;
  error: unknown;
  onConfirm: (body: { text: string; comments: ReturnType<typeof useReturnDrafts>["draft"]["comments"] }) => void;
  onClose: () => void;
}) {
  const { draft, setText } = useReturnDrafts(pid, id);
  const empty = draft.text.trim() === "" && draft.comments.length === 0;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || empty) return;
    onConfirm({ text: draft.text, comments: draft.comments });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent aria-describedby={undefined} showCloseButton={!busy} onEscapeKeyDown={(e) => busy && e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t("Вернуть с замечанием: {id}", { id })}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex max-h-[70vh] flex-col gap-4 overflow-y-auto" onSubmit={submit} noValidate>
          <TextAreaField
            label={t("Общее замечание")}
            rows={4}
            value={draft.text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
          />
          <p className="m-0 text-sm">
            {tNodes("Замечаний к строкам: {n} {link}", {
              n: draft.comments.length,
              link: <Link key="diff" to={`${taskUrl(pid, id)}?tab=diff`} className="text-primary">
                {t("Открыть изменения")}
              </Link>,
            })}
          </p>
          {empty ? (
            <p role="status" className="m-0 text-sm text-muted-foreground">
              {t("Напишите общее замечание или оставьте замечание к строке на вкладке «Изменения».")}
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{t("Что получит исполнитель")}</span>
              <pre
                aria-label={t("Предпросмотр сообщения")}
                className="m-0 max-h-48 overflow-auto rounded-md border border-border bg-muted p-2 text-xs break-words whitespace-pre-wrap"
              >
                {formatReturnMessage({ text: draft.text, comments: draft.comments })}
              </pre>
            </div>
          )}
          <InlineError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" disabled={busy || empty} aria-busy={busy || undefined}>
              {busy ? t("Вернуть с замечанием …") : t("Вернуть с замечанием")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
