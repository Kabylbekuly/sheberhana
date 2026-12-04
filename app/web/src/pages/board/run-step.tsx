import { useEffect, useState } from "react";
import { BrainIcon, CircleHelpIcon, FileTextIcon, PencilIcon, TerminalIcon, WrenchIcon, type LucideIcon } from "lucide-react";
import type { RunStep, Task } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { parseTime } from "../../format.ts";

/** Шаг старше этого — «нет вывода N мин»: подсказка, что запуск мог зависнуть. */
export const STALE_MIN = 10;

const ICON: Record<RunStep["kind"], LucideIcon> = {
  read: FileTextIcon,
  edit: PencilIcon,
  run: TerminalIcon,
  ask: CircleHelpIcon,
  think: BrainIcon,
  other: WrenchIcon,
};

/** Последний шаг живого запуска задачи: приходит в списках и карточке (`last_step`) и по событию `run.step`. */
export function runStepOf(task: Task): RunStep | undefined {
  return (task as Task & { last_step?: RunStep }).last_step;
}

/** Сколько полных минут шаг без нового вывода; время не разобрано — 0. */
export function silentMin(step: RunStep, now: Date = new Date()): number {
  const at = parseTime(step.at).getTime();
  return Number.isNaN(at) ? 0 : Math.max(0, Math.floor((now.getTime() - at) / 60000));
}

/** Текущее время, обновляется раз в полминуты — чтобы «нет вывода» появлялось без событий. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Строка «значок + что делает агент». Длинный текст не обрезается — переносится по словам и ширину родителя не меняет;
 * он же в подсказке. Шаг `ask` выделен: агент ждёт владельца, а не завис.
 */
export function RunStepLine({ step, className }: { step: RunStep; className?: string }) {
  const now = useNow();
  const min = silentMin(step, now);
  const ask = step.kind === "ask";
  const stale = !ask && min >= STALE_MIN;
  const Icon = ICON[step.kind];
  const silent = t("нет вывода {min} мин", { min });
  return (
    <p
      data-run-step={step.kind}
      data-stale={stale ? "true" : undefined}
      title={stale ? `${step.text} · ${silent}` : step.text}
      className={cn(
        "m-0 flex max-w-full min-w-0 items-start gap-1 overflow-hidden text-[11px]",
        ask ? "font-medium text-primary" : "text-muted-foreground",
        stale && "opacity-60",
        className,
      )}
    >
      <Icon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{step.text}</span>
      {stale ? <span className="shrink-0 whitespace-nowrap tabular-nums">· {silent}</span> : null}
    </p>
  );
}
