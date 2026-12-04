import { t } from "@/i18n";
import { cn } from "@/lib/utils";

export type ShareTone = "primary" | "success" | "warning" | "danger" | "info" | "review" | "muted";

export type SharePart = { key: string; label: string; value: number; tone: ShareTone };

export type ShareBarProps = {
  parts: SharePart[];
  /** Готовая подпись числа в легенде; по умолчанию само число. */
  formatValue?: (value: number) => string;
  className?: string;
};

const FILL: Record<ShareTone, string> = {
  primary: "fill-primary",
  success: "fill-success",
  warning: "fill-warning",
  danger: "fill-destructive",
  info: "fill-info",
  review: "fill-status-review",
  muted: "fill-muted-foreground",
};

const DOT: Record<ShareTone, string> = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  info: "bg-info",
  review: "bg-status-review",
  muted: "bg-muted-foreground",
};

export function ShareBar({ parts, formatValue = String, className }: ShareBarProps) {
  const visible = parts.filter((p) => p.value > 0);
  const total = visible.reduce((s, p) => s + p.value, 0);
  let offset = 0;
  const label = visible.map((p) => `${p.label} ${formatValue(p.value)} (${Math.round((p.value / total) * 100)}%)`).join(", ");

  return (
    <div className={cn("w-full min-w-0 max-w-full", className)}>
      <svg
        viewBox="0 0 100 8"
        preserveAspectRatio="none"
        width="100%"
        height={8}
        className="block max-w-full overflow-hidden rounded-sm"
        role="img"
        aria-label={visible.length ? label : t("Нет данных")}
      >
        <rect x={0} y={0} width={100} height={8} className="fill-muted" />
        {visible.map((p) => {
          const w = (p.value / total) * 100;
          const x = offset;
          offset += w;
          return <rect key={p.key} data-testid="share-part" data-key={p.key} x={x} y={0} width={w} height={8} className={FILL[p.tone]} />;
        })}
      </svg>
      <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
        {parts.map((p) => (
          <li key={p.key} className="flex items-center gap-1.5 whitespace-nowrap">
            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", DOT[p.tone])} />
            <span className="text-muted-foreground">{p.label}</span>
            <span className="font-mono text-foreground">{formatValue(p.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
