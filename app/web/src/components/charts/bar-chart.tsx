import { useState } from "react";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";

export type BarChartDatum = { key: string; label: string; value: number; hint?: string };

export type BarChartProps = {
  data: BarChartDatum[];
  /** Полная высота графика в пикселях, вместе с подписями оси X. */
  height?: number;
  selectedKey?: string | null;
  onSelect?: (key: string) => void;
  /** Текст при пустых данных. */
  empty?: string;
  className?: string;
};

const SLOT = 20;
const BAR = 14;
const AXIS = 18;

export function BarChart({ data, height = 120, selectedKey, onSelect, empty = t("Нет данных"), className }: BarChartProps) {
  const [active, setActive] = useState<string | null>(null);
  const area = Math.max(height - AXIS, 8);
  const empties = data.length === 0 || data.every((d) => d.value <= 0);
  const max = Math.max(0, ...data.map((d) => d.value));
  const width = Math.max(data.length, 1) * SLOT;
  const step = Math.max(1, Math.ceil(data.length / 7));
  const shown = data.find((d) => d.key === active);

  return (
    <div className={cn("w-full min-w-0 max-w-full", className)}>
      <div className="h-4 truncate text-xs text-muted-foreground" aria-live="polite">
        {shown ? (shown.hint ?? `${shown.label}: ${shown.value}`) : empties ? empty : ""}
      </div>
      <svg
        viewBox={`0 0 ${width} ${area}`}
        preserveAspectRatio="none"
        width="100%"
        height={area}
        className="block max-w-full overflow-visible"
        role="group"
        aria-label={t("Столбцы по дням")}
      >
        <line x1={0} x2={width} y1={area - 0.5} y2={area - 0.5} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        {data.map((d, i) => {
          const h = max > 0 && d.value > 0 ? (d.value / max) * area : 0;
          const selected = d.key === selectedKey;
          return (
            <g key={d.key}>
              <rect
                x={i * SLOT}
                y={0}
                width={SLOT}
                height={area}
                className="fill-transparent outline-none focus-visible:fill-accent"
                role="button"
                tabIndex={0}
                aria-label={d.hint ?? `${d.label}: ${d.value}`}
                aria-pressed={selectedKey === undefined ? undefined : selected}
                style={{ cursor: onSelect ? "pointer" : "default" }}
                onClick={() => onSelect?.(d.key)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onSelect?.(d.key);
                  }
                }}
                onMouseEnter={() => setActive(d.key)}
                onMouseLeave={() => setActive((a) => (a === d.key ? null : a))}
                onFocus={() => setActive(d.key)}
                onBlur={() => setActive((a) => (a === d.key ? null : a))}
              />
              <rect
                data-testid="bar"
                data-selected={selected ? "true" : undefined}
                x={i * SLOT + (SLOT - BAR) / 2}
                y={area - h}
                width={BAR}
                height={h}
                rx={1}
                className={cn("pointer-events-none", selected ? "fill-primary" : "fill-muted-foreground/45")}
              />
            </g>
          );
        })}
      </svg>
      <div className="relative h-[18px] text-[11px] text-muted-foreground" aria-hidden="true">
        {data.map((d, i) =>
          i % step === 0 ? (
            <span
              key={d.key}
              className="absolute top-0.5 -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${((i + 0.5) / data.length) * 100}%` }}
            >
              {d.label}
            </span>
          ) : null,
        )}
      </div>
    </div>
  );
}
