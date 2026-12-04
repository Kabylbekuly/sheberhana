import { Link } from "react-router";
import { CircleCheckIcon, CircleDashedIcon } from "lucide-react";
import type { ProjectReadiness, ReadinessKey } from "@sheberhana/shared";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

/** Куда вести по невыполненному пункту и как назвать действие. */
export function readinessFix(pid: number, key: ReadinessKey): { to: string; label: string } {
  switch (key) {
    case "description":
      return { to: `/projects/${pid}/edit?section=about`, label: t("Добавить описание") };
    case "goal":
      return { to: `/projects/${pid}/edit?section=about`, label: t("Задать цель") };
    case "check":
      return { to: `/projects/${pid}/edit?section=check`, label: t("Указать проверку") };
    case "rules":
      return { to: `/projects/${pid}/edit?section=rules`, label: t("Написать правила") };
    case "kb":
      return { to: `/p/${pid}/kb`, label: t("Заполнить базу знаний") };
    case "agents":
      return { to: "/agents", label: t("Добавить агентов") };
  }
}

export function readinessText(r: ProjectReadiness): string {
  return t("готово {done} из {total}", { done: r.done, total: r.total });
}

/** Готовность проекта: пункты с отметками и ссылкой на исправление у невыполненных. */
export function ReadinessBlock({ pid, readiness, compact }: { pid: number; readiness: ProjectReadiness; compact?: boolean }) {
  const open = readiness.items.filter((i) => !i.done);
  if (compact) {
    return (
      <div className="flex flex-col gap-1 text-xs" aria-label={t("Готовность проекта")} role="group">
        <span className={cn("font-medium", open.length ? "text-foreground" : "text-muted-foreground")}>{readinessText(readiness)}</span>
        {open.length ? (
          <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-0.5 p-0">
            {open.map((i) => (
              <li key={i.key} className="m-0 p-0">
                <Link
                  to={readinessFix(pid, i.key).to}
                  className="inline-flex min-h-7 items-center text-primary underline-offset-2 hover:underline"
                >
                  {readinessFix(pid, i.key).label}
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }
  return (
    <section aria-labelledby="readiness-title" className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
      <div className="flex items-baseline gap-2">
        <h3 id="readiness-title" className="m-0 text-ui font-semibold">
          {t("Готовность проекта")}
        </h3>
        <span className="text-xs text-muted-foreground">{readinessText(readiness)}</span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {readiness.items.map((i) => (
          <li key={i.key} className="m-0 flex items-center gap-2 p-0 text-ui">
            {i.done ? (
              <CircleCheckIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <CircleDashedIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className={cn(i.done && "text-muted-foreground")}>
              {i.label}
              <span className="sr-only">{i.done ? t(" — сделано") : t(" — не сделано")}</span>
            </span>
            {i.done ? null : (
              <Link to={readinessFix(pid, i.key).to} className="ml-auto inline-flex min-h-7 items-center text-xs text-primary underline-offset-2 hover:underline">
                {readinessFix(pid, i.key).label}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
