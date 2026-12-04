import { t } from "@/i18n";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { InlineError, TextField } from "@/components/app";

export interface QuestionPart {
  n: number;
  text: string;
}

/** Нумерованные части вопроса («1) … 2) …»). Меньше двух частей — вопрос считается цельным (пустой список). */
export function splitNumbered(text: string): QuestionPart[] {
  const re = /(?:^|[\s:;])(\d{1,2})\)\s+/g;
  const marks: { n: number; start: number; end: number }[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const lead = m[0].length - m[0].trimStart().length;
    marks.push({ n: Number(m[1]), start: m.index + lead, end: m.index + m[0].length });
  }
  if (marks.length < 2) return [];
  return marks.map((mk, i) => ({
    n: mk.n,
    text: text.slice(mk.end, marks[i + 1]?.start ?? text.length).trim().replace(/[;,]$/, "").trim(),
  }));
}

/** Одна заметка из ответов: «1) ответ; 2) ответ», пустые поля пропускаются. Форма ответа — в панели задачи (`TaskReply`). */
export function joinAnswers(parts: QuestionPart[], answers: string[]): string {
  return parts
    .map((p, i) => ({ n: p.n, a: (answers[i] ?? "").trim() }))
    .filter((x) => x.a)
    .map((x) => `${x.n}) ${x.a}`)
    .join("; ");
}

const QUICK = [t("дубль"), t("уже сделано"), t("не нужна")];

export function ArchiveDialog({
  open,
  id,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  open: boolean;
  id: string;
  busy: boolean;
  error: unknown;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [empty, setEmpty] = useState(false);
  useEffect(() => {
    if (open) {
      setReason("");
      setEmpty(false);
    }
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const v = reason.trim();
    if (!v) {
      setEmpty(true);
      return;
    }
    onConfirm(v);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent aria-describedby={undefined} showCloseButton={!busy} onEscapeKeyDown={(e) => busy && e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t("Закрыть как ненужную: {id}", { id })}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("Быстрые причины")}>
            {QUICK.map((q) => (
              <Button key={q} type="button" size="sm" variant="outline" disabled={busy} onClick={() => setReason(q)}>
                {q}
              </Button>
            ))}
          </div>
          <TextField
            label={t("Причина")}
            required
            value={reason}
            error={empty && !reason.trim() ? t("Заполните поле") : undefined}
            onChange={(e) => setReason(e.target.value)}
          />
          <InlineError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" variant="destructive" disabled={busy} aria-busy={busy || undefined}>
              {busy ? t("Закрыть как ненужную …") : t("Закрыть как ненужную")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
