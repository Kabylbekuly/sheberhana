import {
  BrainIcon,
  CircleHelpIcon,
  FileTextIcon,
  PencilIcon,
  TerminalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import type { ChatTurnState, RunStep } from "@sheberhana/shared";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Spinner } from "@/components/ui/spinner";

/** Сколько последних шагов хода показывается одновременно. */
export const TURN_STEPS_MAX = 6;

const STEP_ICON: Record<RunStep["kind"], LucideIcon> = {
  read: FileTextIcon,
  edit: PencilIcon,
  run: TerminalIcon,
  think: BrainIcon,
  ask: CircleHelpIcon,
  other: WrenchIcon,
};

export interface TurnProgressProps {
  /** Состояние хода модели (`state`, `queued`). При `idle` и `queued === 0` компонент ничего не рисует. */
  turn: Pick<ChatTurnState, "state" | "queued"> | null | undefined;
  /** Шаги текущего хода (показываются последние до `maxSteps`, по умолчанию 6). */
  steps?: readonly RunStep[];
  /** Живой кусок текста, который модель уже успела написать. */
  text?: string;
  /** Подпись отвечающего (например «lead · opus» или «Архитектор · GPT»). */
  authorLabel?: string;
  /** Предел видимых последних шагов (по умолчанию 6). */
  maxSteps?: number;
  className?: string;
}

/**
 * Живой ход модели в чате: последние шаги (`RunStep[]`, до 6), кусок текста модели,
 * «думает…» пока шагов и текста нет, и счётчик «в очереди: N» при `queued > 0`.
 */
export function TurnProgress({
  turn,
  steps = [],
  text,
  authorLabel,
  maxSteps = TURN_STEPS_MAX,
  className,
}: TurnProgressProps) {
  const running = turn?.state === "running";
  const queued = turn ? Math.max(0, turn.queued) : 0;

  if (!running && queued === 0) return null;

  const limit = Math.max(0, maxSteps);
  const visibleSteps = running && limit > 0 ? steps.slice(-limit) : [];
  const trimmedText = running && text ? text.trim() : "";
  const thinking = running && visibleSteps.length === 0 && trimmedText.length === 0;

  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="turn-progress"
      data-state={running ? "running" : "idle"}
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/45 px-3 py-2.5 text-xs",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {running ? <Spinner aria-hidden="true" role="presentation" className="size-3.5 shrink-0 text-primary" /> : null}
        {authorLabel ? <span className="font-medium text-foreground">{authorLabel}</span> : null}
        {thinking ? (
          <span data-part="thinking" className="text-muted-foreground">
            {t("думает…")}
          </span>
        ) : null}
        {queued > 0 ? (
          <span
            data-part="queued"
            className="ml-auto rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums"
          >
            {t("в очереди: {n}", { n: queued })}
          </span>
        ) : null}
      </div>

      {visibleSteps.length > 0 ? (
        <ul data-part="turn-steps" className="m-0 flex list-none flex-col gap-1 p-0">
          {visibleSteps.map((step, i) => {
            const Icon = STEP_ICON[step.kind];
            const isLast = i === visibleSteps.length - 1;
            const isAsk = step.kind === "ask";
            return (
              <li
                key={`${step.at}|${step.kind}|${i}`}
                data-run-step={step.kind}
                title={step.text}
                className={cn(
                  "flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden text-xs",
                  isAsk ? "font-medium text-primary" : isLast ? "text-foreground" : "text-muted-foreground",
                )}
              >
                <Icon aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
                <span className="min-w-0 truncate">{step.text}</span>
              </li>
            );
          })}
        </ul>
      ) : null}

      {trimmedText ? (
        <div
          data-part="turn-text"
          className="min-w-0 border-t border-border/60 pt-2 text-ui whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]"
        >
          {text}
        </div>
      ) : null}
    </div>
  );
}
