import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { COMPLEXITY_LABEL, isFreeScope, type Complexity, type Priority, type TaskStatus } from "@sheberhana/shared";

import { Link } from "react-router";

import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { SelectOption } from "./fields.tsx";
import { STATUS_LABEL, areaHue } from "../../format.ts";

/** ID задачи: моноширинный, мелкий, приглушённый. */
export function TaskId({ id, className }: { id: string; className?: string }) {
  return <span className={cn("font-mono text-xs whitespace-nowrap text-muted-foreground", className)}>{id}</span>;
}

export type TaskRefProps = {
  id: string;
  /** Название задачи; нет — главной строкой идёт ID. */
  title?: string | null;
  /** Область — плашкой рядом с ID. */
  area?: string | null;
  /** Адрес задачи; есть — название ссылкой. */
  to?: string;
  /** Подпись перед названием, например «Планирование:». */
  prefix?: ReactNode;
  className?: string;
};

/**
 * Упоминание задачи: название (ссылка), под ним мелко ID и область.
 * Название обрезается в одну строку, полный текст — в `title`.
 */
export function TaskRef({ id, title, area, to, prefix, className }: TaskRefProps) {
  const name = title?.trim() ? title : null;
  const head = (
    <span data-slot="task-ref-title" title={name ?? id} className={cn("block min-w-0 truncate", !name && "font-mono text-xs")}>
      {prefix ? <span className="text-muted-foreground">{prefix} </span> : null}
      {name ?? id}
    </span>
  );
  return (
    <span data-slot="task-ref" data-task={id} className={cn("inline-flex min-w-0 max-w-full flex-col", className)}>
      {to ? (
        <Link to={to} className="min-w-0 underline-offset-4 hover:underline">
          {head}
        </Link>
      ) : (
        head
      )}
      {name || area ? (
        <span className="flex min-w-0 items-center gap-1.5">
          {name ? <TaskId id={id} className="truncate text-[11px]" /> : null}
          {area ? <AreaBadge area={area} className="h-4 px-1 text-[10px]" /> : null}
        </span>
      ) : null}
    </span>
  );
}

/** Статус: цветная точка `--color-status-*` и подпись из `STATUS_LABEL`. */
export function StatusBadge({ status, className }: { status: TaskStatus; className?: string }) {
  return (
    <span data-status={status} className={cn("inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-foreground", className)}>
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full"
        style={{ background: `var(--color-status-${status})` }}
      />
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

/** Приоритет: P0 — красная плашка; класс `p0`…`p3` остаётся на элементе. */
export function PriorityBadge({ priority, className }: { priority: Priority | string; className?: string }) {
  const p0 = priority === "P0";
  return (
    <Badge
      variant={p0 ? "destructive" : "outline"}
      className={cn("px-1.5 font-mono", priority.toLowerCase(), p0 ? "font-semibold" : "text-muted-foreground", className)}
    >
      {priority}
    </Badge>
  );
}

/** Область: цвет по `areaHue` в обеих темах (через `--h`). */
export function AreaBadge({ area, className }: { area: string; className?: string }) {
  return (
    <Badge
      variant="outline"
      data-area={area}
      style={{ "--h": areaHue(area) } as CSSProperties}
      className={cn(
        "border-transparent px-1.5 font-semibold",
        "bg-[hsl(var(--h)_55%_90%)] text-[hsl(var(--h)_45%_32%)]",
        "dark:bg-[hsl(var(--h)_30%_22%)] dark:text-[hsl(var(--h)_60%_80%)]",
        className,
      )}
    >
      {area}
    </Badge>
  );
}

const COMPLEXITY_TONE: Record<Complexity, string> = {
  easy: "text-success",
  normal: "text-muted-foreground",
  hard: "font-semibold text-foreground",
};

/** Сложность задачи; `auto` — уровень предложен автоматически (приставка «авто» и подсказка). */
export function ComplexityBadge({ level, auto, className }: { level: Complexity; auto?: boolean; className?: string }) {
  return (
    <Badge
      variant="outline"
      data-complexity={level}
      title={auto ? t("предложено автоматически") : undefined}
      className={cn("px-1.5", COMPLEXITY_TONE[level], className)}
    >
      {auto ? <span className="font-normal text-muted-foreground">{t("авто")}</span> : null}
      {t(COMPLEXITY_LABEL[level])}
    </Badge>
  );
}

/**
 * Незаполненная карточка: причина из `Task.incomplete` (или `cardIncomplete`) и берёт ли её исполнитель.
 * Сервис не отдаёт исполнителю только задачу с пустым scope; незаполненное тело — лишь предупреждение.
 * `null` — карточка заполнена (или сервис поля не прислал).
 */
export function incompleteInfo(scope: string[], reason: string | null | undefined): { reason: string; blocking: boolean } | null {
  if (!reason) return null;
  return { reason, blocking: isFreeScope(scope) };
}

/** Подсказка к метке «Не заполнена». */
export function incompleteText(info: { reason: string; blocking: boolean }): string {
  return info.blocking
    ? t("Исполнитель не возьмёт: {reason}", { reason: info.reason })
    : t("Карточка не заполнена: {reason} — исполнитель возьмёт, но может понять задачу не так", { reason: info.reason });
}

/** Метка «Не заполнена»; причина — в подсказке. Исполнитель не возьмёт — тон предупреждения, иначе приглушённый. */
export function IncompleteBadge({ info, className }: { info: { reason: string; blocking: boolean }; className?: string }) {
  return (
    <Badge
      variant="outline"
      data-incomplete={info.blocking ? "blocking" : "warn"}
      title={incompleteText(info)}
      className={cn("px-1.5 font-normal", info.blocking ? "border-warning/60 text-warning" : "text-muted-foreground", className)}
    >
      {t("Не заполнена")}
    </Badge>
  );
}

/** Уровни сложности для `SelectField`. */
export const COMPLEXITY_OPTIONS: SelectOption[] = [
  { value: "easy", label: t("Лёгкая") },
  { value: "normal", label: t("Обычная") },
  { value: "hard", label: t("Сложная") },
];

/** Исполнитель; `live` — сейчас работает (зелёная точка, `data-live="true"`). */
export function PersonBadge({ name, live, className }: { name: ReactNode; live?: boolean; className?: string }) {
  return (
    <Badge
      variant="outline"
      data-live={live ? "true" : undefined}
      className={cn("px-1.5 font-normal", live ? "border-success/60 text-success" : "text-muted-foreground", className)}
    >
      {live ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" /> : null}
      {name}
    </Badge>
  );
}

export type IconButtonProps = Omit<ComponentProps<typeof Button>, "children" | "aria-label"> & {
  /** Подпись: и `aria-label`, и всплывающая подсказка. */
  label: string;
  icon: ReactNode;
};

/** Кнопка-иконка без видимого текста: `aria-label` + tooltip. */
export function IconButton({ label, icon, variant = "ghost", size = "icon-sm", ...rest }: IconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button {...rest} variant={variant} size={size} aria-label={label}>
          {icon}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
