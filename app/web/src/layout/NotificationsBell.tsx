import { useState } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { BellIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ErrorState, LoadingState } from "@/components/app";
import { t } from "@/i18n";
import { listNotifications, qk, unreadCount } from "../api.ts";
import { RECENT_LIMIT } from "../events.ts";
import { NotificationRow, useNotificationActions, useProjectName } from "../pages/notifications/items.tsx";

/**
 * Колокольчик уведомлений (в боковом меню, рядом с темой): есть непрочитанные — точка, число — в подсказке;
 * по клику — последние 20 уведомлений. Новое уведомление приходит событием сокета (`events.ts` кладёт его в кэш) — без перезагрузки.
 */
export function NotificationsBell({ className, align = "end" }: { className?: string; align?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  const count = useQuery({ queryKey: qk.notificationsUnread(), queryFn: () => unreadCount() });
  const recent = useQuery({
    queryKey: qk.notificationsRecent(),
    queryFn: () => listNotifications({ limit: RECENT_LIMIT }),
    enabled: open,
  });
  const projectName = useProjectName();
  const actions = useNotificationActions();
  const n = count.data?.count ?? 0;
  const label = count.data ? t("Уведомления: {n} непрочитанных", { n }) : t("Уведомления");
  const items = recent.data?.items ?? [];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="notifications-bell"
          data-tone={n > 0 ? "attention" : undefined}
          aria-label={label}
          title={label}
          className={className}
        >
          <BellIcon aria-hidden="true" />
          {n > 0 ? (
            <span
              data-slot="unread-dot"
              aria-hidden="true"
              className="absolute top-1 right-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
            />
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} className="flex w-96 max-w-[calc(100vw-1rem)] flex-col gap-2 p-2" aria-label={t("Уведомления")}>
        <div className="flex items-center justify-between gap-2 px-2 pt-1">
          <strong className="text-sm">{t("Уведомления")}</strong>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={n === 0 || actions.readAllPending}
            onClick={actions.readAll}
          >
            {t("Прочитать все")}
          </Button>
        </div>
        <div className="max-h-[60vh] overflow-auto">
          {recent.isError ? (
            <ErrorState error={recent.error} onRetry={() => void recent.refetch()} className="p-2" />
          ) : !recent.data ? (
            <LoadingState rows={3} className="px-2" />
          ) : items.length === 0 ? (
            <p className="m-0 px-2 py-6 text-center text-muted-foreground">{t("Уведомлений пока нет")}</p>
          ) : (
            <ul aria-label={t("Последние уведомления")} className="m-0 flex list-none flex-col p-0">
              {items.map((item) => (
                <li key={item.id}>
                  <NotificationRow
                    n={item}
                    compact
                    projectName={projectName(item.project_id)}
                    onOpen={(x) => {
                      setOpen(false);
                      actions.open(x);
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="flex justify-between gap-2 border-t border-border px-2 pt-2 text-xs">
          <Link to="/notifications/all" onClick={() => setOpen(false)}>
            {t("Все уведомления")}
          </Link>
          <Link to="/notifications" onClick={() => setOpen(false)}>
            {t("Настройки")}
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}
