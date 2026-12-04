import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TextAreaField, TextField } from "./fields.tsx";
import { InlineError } from "./states.tsx";

/**
 * Запоминает, где был фокус до открытия окна, и возвращает его после закрытия.
 * Radix сам возвращает фокус только на свой Trigger, а окна здесь открываются из состояния страницы.
 */
function useReturnFocus(open: boolean) {
  const saved = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current && typeof document !== "undefined") {
    saved.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasOpen.current = open;
  return (e: Event) => {
    const el = saved.current;
    saved.current = null;
    if (el && el.isConnected) {
      e.preventDefault();
      el.focus();
    }
  };
}

function busyLabel(label: ReactNode, busy?: boolean): ReactNode {
  return busy ? (
    <>
      {label}
      {" …"}
    </>
  ) : (
    label
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  text: ReactNode;
  confirmLabel: ReactNode;
  danger?: boolean;
  busy?: boolean;
  error?: unknown;
  onConfirm: () => void;
  onClose: () => void;
  /** Дополнительные поля под текстом. */
  children?: ReactNode;
}

/**
 * Подтверждение действия (роль `alertdialog`). Кнопка подтверждения окно не закрывает —
 * закрывает страница по успеху (`open=false`), ошибка показывается в окне. При `busy` закрыть нельзя.
 */
export function ConfirmDialog({ open, title, text, confirmLabel, danger, busy, error, onConfirm, onClose, children }: ConfirmDialogProps) {
  const returnFocus = useReturnFocus(open);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <AlertDialogContent
        onEscapeKeyDown={(e) => {
          if (busy) e.preventDefault();
        }}
        onCloseAutoFocus={returnFocus}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{text}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <InlineError error={error} />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("Отмена")}</AlertDialogCancel>
          <AlertDialogAction
            className={cn(danger && buttonVariants({ variant: "destructive" }))}
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={(e) => {
              e.preventDefault();
              if (!busy) onConfirm();
            }}
          >
            {busyLabel(confirmLabel, busy)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export interface PromptDialogProps {
  open: boolean;
  title: ReactNode;
  label: ReactNode;
  required?: boolean;
  multiline?: boolean;
  confirmLabel: ReactNode;
  danger?: boolean;
  busy?: boolean;
  error?: unknown;
  onConfirm: (text: string) => void;
  onClose: () => void;
}

/** Окно ввода (роль `dialog`): одно поле, «Заполните поле» при `required`, Cmd/Ctrl+Enter в многострочном. */
export function PromptDialog({ open, title, label, required, multiline, confirmLabel, danger, busy, error, onConfirm, onClose }: PromptDialogProps) {
  const [text, setText] = useState("");
  const [empty, setEmpty] = useState(false);
  const returnFocus = useReturnFocus(open);

  useEffect(() => {
    if (open) {
      setText("");
      setEmpty(false);
    }
  }, [open]);

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    const value = text.trim();
    if (required && !value) {
      setEmpty(true);
      return;
    }
    onConfirm(value);
  }

  const fieldError = empty && !text.trim() ? t("Заполните поле") : undefined;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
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
        onCloseAutoFocus={returnFocus}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form className="m-0 flex flex-col gap-4" onSubmit={submit} noValidate>
          {multiline ? (
            <TextAreaField
              label={label}
              required={required}
              error={fieldError}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
          ) : (
            <TextField label={label} required={required} error={fieldError} value={text} onChange={(e) => setText(e.target.value)} />
          )}
          <InlineError error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("Отмена")}
            </Button>
            <Button type="submit" variant={danger ? "destructive" : "default"} disabled={busy} aria-busy={busy || undefined}>
              {busyLabel(confirmLabel, busy)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
