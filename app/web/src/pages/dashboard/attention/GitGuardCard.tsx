import { useState } from "react";
import { Link } from "react-router";
import type { AttentionItem } from "@sheberhana/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PersonBadge } from "@/components/app";
import { t } from "@/i18n";
import { ago } from "../../../format.ts";
import { GitGuardPanel } from "../../projects/GitGuardPanel.tsx";
import { ATTENTION_KIND_LABEL, projectUrl } from "../labels.tsx";

/**
 * «Принять»: сторож git проекта ждёт подтверждения (после смены пути). Просмотр набора и кнопка «Подтвердить
 * настройку git» — это сама GitGuardPanel: второго механизма принятия нет. Она же после успеха обновляет кэш сторожа
 * и «Ждёт меня», пункт уходит из списка по новому ответу сервиса; при ошибке остаётся, кнопка доступна для повтора.
 */
export function GitGuardCard({ item }: { item: AttentionItem }) {
  const [open, setOpen] = useState(false);
  const pid = item.project_id;
  return (
    <li data-kind={item.kind} className="flex w-full min-w-0 flex-col gap-2 border-b border-border px-3 py-3 last:border-b-0">
      <div className="flex w-full min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="secondary">{t(ATTENTION_KIND_LABEL.git_guard)}</Badge>
        <Link to={projectUrl(pid)} className="shrink-0 text-muted-foreground">
          {item.project_name}
        </Link>
        <span className="ml-auto flex max-w-full flex-wrap items-center gap-2">
          {item.who ? <PersonBadge name={item.who} /> : null}
          <span className="whitespace-nowrap">{ago(item.time)}</span>
        </span>
      </div>
      <p className="m-0 break-words text-ui text-foreground">{t("Путь проекта изменён — настройка git новой папки ждёт подтверждения")}</p>
      <div>
        <Button
          size="sm"
          variant="outline"
          className="h-auto min-h-11 sm:h-8 sm:min-h-8"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? t("Скрыть набор") : t("Посмотреть набор")}
        </Button>
      </div>
      {open ? (
        <div data-git-guard-panel className="rounded-md border border-border p-3">
          <GitGuardPanel pid={pid} />
        </div>
      ) : null}
    </li>
  );
}
