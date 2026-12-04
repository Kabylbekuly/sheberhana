import { t } from "@/i18n";
import { cn } from "@/lib/utils";

export type MeterProps = {
  value: number;
  /** Лимит. Без него показывается только число, без шкалы. */
  max?: number;
  /** Готовая подпись значения («12,4 $»). */
  valueLabel?: string;
  /** Готовая подпись лимита. */
  maxLabel?: string;
  label?: string;
  className?: string;
};

export function Meter({ value, max, valueLabel, maxLabel, label, className }: MeterProps) {
  const vText = valueLabel ?? String(value);
  if (max === undefined || max <= 0) {
    return (
      <div className={cn("text-xs", className)}>
        {label ? <span className="mr-1.5 text-muted-foreground">{label}</span> : null}
        <span className="font-mono text-foreground">{vText}</span>
      </div>
    );
  }
  const ratio = value / max;
  const state = ratio >= 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";
  const pct = Math.min(Math.max(ratio, 0), 1) * 100;
  const stateText = state === "over" ? t("лимит превышен") : state === "warn" ? t("близко к лимиту") : "";
  const fill = state === "over" ? "fill-destructive" : state === "warn" ? "fill-warning" : "fill-primary";
  const text = state === "over" ? "text-destructive" : state === "warn" ? "text-warning" : "text-foreground";

  return (
    <div className={cn("w-full min-w-0 max-w-full", className)} data-state={state}>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className={cn("shrink-0 font-mono", text)}>
          {t("{value} из {max}", { value: vText, max: maxLabel ?? String(max) })}
          {stateText ? <span className="ml-1.5 font-sans">· {stateText}</span> : null}
        </span>
      </div>
      <svg
        viewBox="0 0 100 6"
        preserveAspectRatio="none"
        width="100%"
        height={6}
        className="block max-w-full overflow-hidden rounded-sm"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={value}
        aria-valuetext={`${t("{value} из {max}", { value: vText, max: maxLabel ?? max })}${stateText ? `, ${stateText}` : ""}`}
        aria-label={label ?? t("Расход")}
      >
        <rect x={0} y={0} width={100} height={6} className="fill-muted" />
        <rect data-testid="meter-fill" x={0} y={0} width={pct} height={6} className={fill} />
      </svg>
    </div>
  );
}
