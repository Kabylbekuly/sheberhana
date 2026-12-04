import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { NOTIFICATION_KIND_LABEL } from "@sheberhana/shared";
import type { Notification as QNotification, NotificationSettings } from "@sheberhana/shared";
import { getNotificationSettings, markRead, qk } from "../../api.ts";
import { subscribeEvents } from "../../events.ts";
import { t } from "@/i18n";

/** Состояние разрешения браузера; `unsupported` — в браузере нет `Notification`. */
export type BrowserPermission = NotificationPermission | "unsupported";

function api(): typeof Notification | undefined {
  return typeof globalThis.Notification === "function" ? globalThis.Notification : undefined;
}

export function browserPermission(): BrowserPermission {
  return api()?.permission ?? "unsupported";
}

export const PERMISSION_LABEL: Record<BrowserPermission, string> = {
  granted: t("разрешены"),
  denied: t("запрещены в браузере"),
  default: t("ещё не разрешены"),
  unsupported: t("браузер их не поддерживает"),
};

/** Состояние разрешения и запрос (только по нажатию пользователя). */
export function useBrowserPermission(): { permission: BrowserPermission; request: () => Promise<BrowserPermission> } {
  const [permission, setPermission] = useState<BrowserPermission>(browserPermission);
  return {
    permission,
    request: async () => {
      const N = api();
      if (!N) return "unsupported";
      const next = await N.requestPermission();
      setPermission(next);
      return next;
    },
  };
}

/**
 * Показать уведомление браузера. Клик — фокус на вкладку и переход по `url`.
 * Без разрешения или без поддержки — ничего не показывает и возвращает `null`.
 */
export function showBrowserNotification(
  n: Pick<QNotification, "kind" | "title" | "text" | "url"> & { id?: number },
  onClick: (url: string) => void,
): Notification | null {
  const N = api();
  if (!N || N.permission !== "granted") return null;
  const note = new N(n.title, {
    body: [t(NOTIFICATION_KIND_LABEL[n.kind]), n.text].filter(Boolean).join(" · "),
    ...(n.id !== undefined ? { tag: `sheberhana-${n.id}` } : {}),
  });
  note.onclick = () => {
    window.focus();
    onClick(n.url);
    note.close();
  };
  return note;
}

/**
 * Нужно ли уведомление браузера: вкладка скрыта и канал `browser` включён. Если сервис прислал
 * `channels` (правила и тихие часы уже учтены), решает он; иначе — правило вида из настроек.
 */
export function wantsBrowser(n: QNotification, settings: NotificationSettings | undefined, hidden: boolean): boolean {
  if (!hidden) return false;
  if (n.channels) return n.channels.includes("browser");
  return settings?.rules[n.kind]?.browser ?? false;
}

/** Слушать событие `notification` и при скрытой вкладке показывать уведомление браузера. Ставится в каркасе. */
export function useBrowserNotifications(): void {
  const navigate = useNavigate();
  const client = useQueryClient();
  const settings = useQuery({ queryKey: qk.notificationSettings(), queryFn: getNotificationSettings, enabled: api() !== undefined });
  const ref = useRef({ navigate, settings: settings.data });
  ref.current = { navigate, settings: settings.data };

  useEffect(() => {
    // браузер без уведомлений — слушать незачем
    if (!api()) return;
    return subscribeEvents((e) => {
        if (e.type !== "notification") return;
        const n = e.notification;
        if (!wantsBrowser(n, ref.current.settings, document.hidden)) return;
        showBrowserNotification(n, (url) => {
          if (!n.read) {
            void markRead(n.id)
              .then(() => client.invalidateQueries({ queryKey: ["notifications"] }))
              .catch(() => {});
          }
          openUrl(url, ref.current.navigate);
        });
    });
  }, [client]);
}

/** Адрес уведомления: свой — переходом внутри сайта, чужой — обычной ссылкой. */
export function openUrl(url: string, navigate: (to: string) => void): void {
  if (url.startsWith("/")) navigate(url);
  else if (url) window.location.assign(url);
}
