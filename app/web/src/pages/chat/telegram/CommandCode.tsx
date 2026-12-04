import { t } from "@/i18n";
import { useEffect, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { notifyError, notifyOk } from "@/components/app";
import { parseTime } from "../../../format.ts";

/** Сколько секунд осталось до `expires` (`YYYY-MM-DD HH:MM:SS`, местное время); истёк — 0. */
export function secondsLeft(expires: string, now: Date = new Date()): number {
  const time = parseTime(expires).getTime();
  if (Number.isNaN(time)) return 0;
  return Math.max(0, Math.ceil((time - now.getTime()) / 1000));
}

/** «9:05» — минуты и секунды; час и больше — «23 ч 59 мин». */
export function leftText(sec: number): string {
  if (sec >= 3600) return t("{h} ч {m} мин", { h: Math.floor(sec / 3600), m: Math.floor((sec % 3600) / 60) });
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** Секунды до срока, раз в секунду. */
export function useSecondsLeft(expires: string): number {
  const [left, setLeft] = useState(() => secondsLeft(expires));
  useEffect(() => {
    setLeft(secondsLeft(expires));
    const id = setInterval(() => setLeft(secondsLeft(expires)), 1000);
    return () => clearInterval(id);
  }, [expires]);
  return left;
}

/**
 * Команда с кодом (`/link …`, `/join …`): моноширинно, с переносом на узком экране, кнопка «Скопировать»
 * и таймер до конца срока. Истёк — вместо таймера «код истёк».
 */
export function CommandCode({ command, expires, label }: { command: string; expires: string; label: string }) {
  const left = useSecondsLeft(expires);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!navigator.clipboard?.writeText) {
      notifyError(t("Буфер обмена недоступен — выделите команду и скопируйте вручную"));
      return;
    }
    void navigator.clipboard.writeText(command).then(
      () => {
        setCopied(true);
        notifyOk(t("Скопировано"));
      },
      () => notifyError(t("Не удалось скопировать — выделите команду и скопируйте вручную")),
    );
  };
  return (
    <div data-part="command-code" className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code aria-label={label} className="min-w-0 rounded bg-muted px-2 py-1 font-mono text-sm break-all">
          {command}
        </code>
        <Button size="sm" variant="outline" onClick={copy}>
          {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
          {t("Скопировать")}
        </Button>
      </div>
      <span data-part="code-timer" className="text-xs text-muted-foreground" aria-live="off">
        {left > 0 ? t("Код одноразовый, действует ещё {time}", { time: leftText(left) }) : t("Код истёк — получите новый")}
      </span>
    </div>
  );
}
