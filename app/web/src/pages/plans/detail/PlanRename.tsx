import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PencilIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IconButton, InlineError, TextField, notifyOk } from "@/components/app";
import { qk, renamePlan } from "../../../api.ts";
import { PLAN_TITLE_MAX } from "../labels.tsx";

/** Карандаш у заголовка плана: окно с названием, сохранение — PATCH плана. */
export function PlanRename({ pid, id, title }: { pid: number; id: number; title: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(title);
  const [fieldError, setFieldError] = useState<string | null>(null);

  const rename = useMutation({
    mutationFn: (next: string) => renamePlan(pid, id, next),
    onSuccess: () => {
      setOpen(false);
      notifyOk("План переименован");
      void qc.invalidateQueries({ queryKey: qk.plans(pid) });
    },
  });
  const busy = rename.isPending;

  // при каждом открытии — текущее название и чистые ошибки
  useEffect(() => {
    if (open) {
      setText(title);
      setFieldError(null);
      rename.reset();
    }
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const next = text.trim();
    if (!next) {
      setFieldError("Напишите название");
      return;
    }
    if (next.length > PLAN_TITLE_MAX) {
      setFieldError(`Не длиннее ${PLAN_TITLE_MAX} символов`);
      return;
    }
    if (next === title) {
      setOpen(false);
      return;
    }
    setFieldError(null);
    rename.mutate(next);
  }

  return (
    <>
      <IconButton label="Переименовать план" icon={<PencilIcon aria-hidden="true" />} onClick={() => setOpen(true)} />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !busy) setOpen(false);
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          showCloseButton={!busy}
          onEscapeKeyDown={(e) => {
            if (busy) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (busy) e.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>Название плана</DialogTitle>
          </DialogHeader>
          <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
            <TextField
              label="Название"
              required
              maxLength={PLAN_TITLE_MAX}
              hint={`Коротко, до ${PLAN_TITLE_MAX} символов: так план виден в списке`}
              error={fieldError}
              value={text}
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
            />
            <InlineError error={rename.error} />
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
                Отмена
              </Button>
              <Button type="submit" disabled={busy} aria-busy={busy || undefined}>
                {busy ? "Сохранить …" : "Сохранить"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
