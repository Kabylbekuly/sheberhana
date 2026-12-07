import { useRef, useState, type KeyboardEvent } from "react";
import { StarIcon } from "lucide-react";
import { STARS_MEANING } from "@sheberhana/shared";
import { plural, t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";

/** Среднее звёзд одним числом: `4.3`; нет оценок — «—». */
export const starsText = (v: number | null): string => (v === null ? "—" : (Math.round(v * 10) / 10).toFixed(1));

/** Звёзды только для чтения: одна звезда, число и (по желанию) число оценок. Цвет — из темы. */
export function StarsValue({ value, count, label }: { value: number | null; count?: number; label: string }) {
  if (value === null) {
    return (
      <span className="text-sm text-muted-foreground" aria-label={t("{label}: нет оценок", { label })}>
        —
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 text-sm tabular-nums"
      aria-label={`${t("{label}: {stars} из 5", { label, stars: starsText(value) })}${count !== undefined ? t(", оценок {count}", { count }) : ""}`}
    >
      <StarIcon aria-hidden="true" className="size-4 fill-warning text-warning" />
      {starsText(value)}
      {count !== undefined ? <span className="text-xs text-muted-foreground">({count})</span> : null}
    </span>
  );
}

const word = (n: number) => `${n} ${plural(n, "звезда", "звезды", "звёзд")}`;

/**
 * Пять звёзд для оценки. Нажатие (и Enter на звезде) ставит оценку; стрелки переносят фокус и выделение
 * на соседнюю звезду, Enter подтверждает. `current` — уже поставленная оценка.
 */
export function StarPicker({
  current,
  onPick,
  disabled,
  label = t("Оценка", "stars"),
}: {
  current: number | null;
  onPick: (stars: number) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [focused, setFocused] = useState<number | null>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const shown = focused ?? current ?? 0;
  const tabStop = focused ?? current ?? 1;

  function move(to: number) {
    const n = Math.min(5, Math.max(1, to));
    setFocused(n);
    refs.current[n - 1]?.focus();
  }

  function onKey(e: KeyboardEvent<HTMLButtonElement>, n: number) {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      move(n + 1);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      move(n - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      move(1);
    } else if (e.key === "End") {
      e.preventDefault();
      move(5);
    }
  }

  return (
    <div role="radiogroup" aria-label={label} className="flex items-center gap-1">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          ref={(el) => {
            refs.current[n - 1] = el;
          }}
          type="button"
          role="radio"
          aria-checked={current === n}
          aria-label={word(n)}
          title={`${word(n)}: ${t(STARS_MEANING[n as 1 | 2 | 3 | 4 | 5])}`}
          tabIndex={tabStop === n ? 0 : -1}
          disabled={disabled}
          onClick={() => onPick(n)}
          onKeyDown={(e) => onKey(e, n)}
          onFocus={() => setFocused(n)}
          onBlur={() => setFocused(null)}
          onMouseEnter={() => setFocused(n)}
          onMouseLeave={() => setFocused(null)}
          className="inline-flex size-9 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent p-0 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <StarIcon aria-hidden="true" className={cn("size-6", n <= shown ? "fill-warning text-warning" : "text-muted-foreground")} />
        </button>
      ))}
    </div>
  );
}

/** «Звёзды + почему»: общие для окна «Влить» и блока оценки на влитой задаче. */
export function RatingFields({
  stars,
  onStars,
  why,
  onWhy,
  disabled,
  starsLabel = t("Оценка работы"),
}: {
  stars: number | null;
  onStars: (stars: number) => void;
  why: string;
  onWhy: (text: string) => void;
  disabled?: boolean;
  starsLabel?: string;
}) {
  return (
    <>
      <StarPicker current={stars} onPick={onStars} disabled={disabled} label={starsLabel} />
      <Input
        aria-label={t("Почему такая оценка")}
        placeholder={t("Почему? (необязательно)")}
        value={why}
        maxLength={4000}
        disabled={disabled}
        onChange={(e) => onWhy(e.target.value)}
      />
    </>
  );
}
