import { useRef, useState, type FormEvent } from "react";
import { AUTOPLAY_EVENING } from "@sheberhana/shared";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { t } from "@/i18n";

export type LocalUntil = { ok: true; iso: string } | { ok: false; error: string };

/** Местный ввод `datetime-local` («2026-12-10T22:00») → абсолютный ISO UTC; пустое и прошедшее — ошибка (не «завтра»). */
export function localInputToIso(value: string, now: number = Date.now()): LocalUntil {
  if (!value.trim()) return { ok: false, error: t("Укажите дату и время") };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { ok: false, error: t("Некорректные дата и время") };
  if (d.getTime() <= now) return { ok: false, error: t("Это время уже прошло: выберите будущее") };
  return { ok: true, iso: d.toISOString() };
}

/** Срок из ответа сервера (ISO UTC) — в местном времени браузера. */
export function formatUntil(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

const zoneName = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** until: undefined — бессрочно, "evening" — до вечера, иначе ISO со смещением. Отказ (throw) оставляет форму открытой. */
export type AutoplayUntilSubmit = (until: string | undefined) => Promise<void>;

function Form({ onSubmit, onClose }: { onSubmit: AutoplayUntilSubmit; onClose: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  async function send(until: string | undefined) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(until);
      onClose();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t("Не удалось изменить автоплей"));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (lock.current) return;
    const r = localInputToIso(value);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    void send(r.iso);
  }

  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="autoplay-until">{t("Выключить автоплей в")}</Label>
        <Input
          id="autoplay-until"
          type="datetime-local"
          value={value}
          disabled={busy}
          aria-invalid={error ? true : undefined}
          aria-describedby="autoplay-until-zone"
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
        <span id="autoplay-until-zone" className="text-xs text-muted-foreground">
          {t("Местное время браузера ({zone}); дата нужна, чтобы не путать время после полуночи", { zone: zoneName() })}
        </span>
      </div>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter className="gap-2 sm:flex-wrap">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void send(AUTOPLAY_EVENING)}>
          {t("До вечера")}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void send(undefined)}>
          {t("Без срока")}
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? <Spinner className="size-4" /> : null}
          {t("Включить до этого времени")}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Компактная форма «до какого времени включить автоплей»; ввод сбрасывается при каждом открытии. */
export function AutoplayUntilDialog({ open, title, onOpenChange, onSubmit }: { open: boolean; title: string; onOpenChange: (open: boolean) => void; onSubmit: AutoplayUntilSubmit }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{t("Выберите, когда автоплей выключится сам, или включите его без срока")}</DialogDescription>
        </DialogHeader>
        <Form onSubmit={onSubmit} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
