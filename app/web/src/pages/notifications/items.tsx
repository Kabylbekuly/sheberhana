import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { NOTIFICATION_KIND_LABEL } from "@sheberhana/shared";
import type { Notification, NotificationPage, NotificationUnreadCount } from "@sheberhana/shared";
import { cn } from "@/lib/utils";
import { notifyError } from "@/components/app";
import { t } from "@/i18n";
import { listProjects, markAllRead, markRead, qk } from "../../api.ts";
import { ago } from "../../format.ts";
import { openUrl } from "./browser.ts";

/** Имя проекта по id из общего списка проектов (тот же запрос, что у каркаса). */
export function useProjectName(): (id: number) => string {
  const projects = useQuery({ queryKey: qk.projects(), queryFn: () => listProjects() });
  return (id) => projects.data?.find((p) => p.id === id)?.name ?? t("Проект {id}", { id });
}

function markInPage(page: NotificationPage | undefined, id: number | null): NotificationPage | undefined {
  if (!page) return page;
  return { ...page, items: page.items.map((n) => (id === null || n.id === id ? { ...n, read: true } : n)) };
}

/**
 * Отметить прочитанным: сразу в кэше (колокольчик и счётчик), потом на сервере; после ответа ленты перечитываются.
 * `open` — отметить и перейти по адресу записи.
 */
export function useNotificationActions() {
  const client = useQueryClient();
  const navigate = useNavigate();

  const refresh = () => client.invalidateQueries({ queryKey: ["notifications"] });

  const one = useMutation({
    mutationFn: markRead,
    onMutate: (id: number) => {
      const wasUnread = client
        .getQueryData<NotificationPage>(qk.notificationsRecent())
        ?.items.some((n) => n.id === id && !n.read);
      client.setQueryData<NotificationPage>(qk.notificationsRecent(), (old) => markInPage(old, id));
      if (wasUnread) {
        client.setQueryData<NotificationUnreadCount>(qk.notificationsUnread(), (old) =>
          old ? { count: Math.max(0, old.count - 1) } : old,
        );
      }
    },
    onSettled: refresh,
  });

  const all = useMutation({
    mutationFn: () => markAllRead(),
    onMutate: () => {
      client.setQueryData<NotificationPage>(qk.notificationsRecent(), (old) => markInPage(old, null));
      client.setQueryData<NotificationUnreadCount>(qk.notificationsUnread(), (old) => (old ? { count: 0 } : old));
    },
    onError: (e) => notifyError(e, t("Не удалось отметить прочитанными")),
    onSettled: refresh,
  });

  return {
    open(n: Notification) {
      if (!n.read) one.mutate(n.id);
      openUrl(n.url, (to) => void navigate(to));
    },
    readAll: () => all.mutate(),
    readAllPending: all.isPending,
  };
}

/** Одна запись ленты: вид, проект, заголовок, текст, время; непрочитанная — с точкой и жирным заголовком. */
export function NotificationRow({
  n,
  projectName,
  onOpen,
  compact,
}: {
  n: Notification;
  projectName: string;
  onOpen: (n: Notification) => void;
  compact?: boolean;
}) {
  return (
    <a
      href={n.url}
      data-slot="notification"
      data-read={n.read ? "true" : "false"}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onOpen(n);
      }}
      className="flex gap-2 rounded-md px-2 py-1.5 text-foreground! no-underline hover:bg-accent"
    >
      <span
        aria-hidden="true"
        className={cn("mt-1.5 size-2 shrink-0 rounded-full", n.read ? "bg-transparent" : "bg-primary")}
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
          <span>{t(NOTIFICATION_KIND_LABEL[n.kind])}</span>
          <span>· {projectName}</span>
          <span className="ml-auto whitespace-nowrap" title={n.time}>
            {ago(n.time)}
          </span>
        </span>
        <span className={cn("break-words", !n.read && "font-semibold")}>
          {n.read ? null : <span className="sr-only">{t("Не прочитано: ")}</span>}
          {n.title}
        </span>
        {n.text ? (
          <span className={cn("text-xs break-words text-muted-foreground", compact && "line-clamp-2")}>{n.text}</span>
        ) : null}
      </span>
    </a>
  );
}
