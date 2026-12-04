import { Link } from "react-router";
import { t } from "@/i18n";

const ITEM =
  "inline-flex h-[calc(100%-1px)] items-center rounded-md border border-transparent px-2 text-xs font-medium whitespace-nowrap text-foreground! no-underline hover:bg-background/60 aria-[current=page]:bg-background aria-[current=page]:shadow-sm dark:text-muted-foreground! dark:aria-[current=page]:border-input dark:aria-[current=page]:bg-input/30 dark:aria-[current=page]:text-foreground!";

/**
 * Переключатель «Доски»: «Этот проект» — доска проекта `/p/:pid`, «Все проекты» — `/board`.
 * `pid` — текущий проект (на общей доске — последний открытый); без проекта «Этот проект» недоступен.
 */
export function BoardScope({ scope, pid }: { scope: "project" | "all"; pid: number | null }) {
  return (
    <div
      role="group"
      aria-label={t("Какие задачи на доске")}
      data-slot="board-scope"
      className="inline-flex h-7 items-center rounded-lg bg-muted p-[3px] text-muted-foreground"
    >
      {pid === null ? (
        <span aria-disabled="true" title={t("Сначала выберите проект")} className={`${ITEM} cursor-not-allowed opacity-50`}>
          {t("Этот проект")}
        </span>
      ) : (
        <Link to={`/p/${pid}`} aria-current={scope === "project" ? "page" : undefined} className={ITEM}>
          {t("Этот проект")}
        </Link>
      )}
      <Link to="/board" aria-current={scope === "all" ? "page" : undefined} className={ITEM}>
        {t("Все проекты")}
      </Link>
    </div>
  );
}
