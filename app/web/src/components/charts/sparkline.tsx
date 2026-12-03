import { cn } from "@/lib/utils";

export type SparklineProps = {
  values: number[];
  /** Короткое описание для читалок экрана. */
  label?: string;
  className?: string;
};

const W = 100;
const H = 24;
const PAD = 2;

export function Sparkline({ values, label, className }: SparklineProps) {
  const finite = values.filter(Number.isFinite);
  const min = Math.min(...finite);
  const max = Math.max(...finite);
  const span = max - min;
  const points = finite.map((v, i) => {
    const x = finite.length === 1 ? W / 2 : (i / (finite.length - 1)) * W;
    const y = span === 0 ? H / 2 : H - PAD - ((v - min) / span) * (H - PAD * 2);
    return `${x.toFixed(2)},${y.toFixed(2)}`;
  });

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      width="100%"
      height="100%"
      className={cn("block h-full w-full max-w-full overflow-visible", className)}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {points.length === 0 ? (
        <line x1={0} x2={W} y1={H / 2} y2={H / 2} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      ) : points.length === 1 ? (
        <circle cx={W / 2} cy={H / 2} r={1.5} className="fill-primary" />
      ) : (
        <polyline
          data-testid="spark-line"
          points={points.join(" ")}
          fill="none"
          className="stroke-primary"
          strokeWidth={1.5}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  );
}
