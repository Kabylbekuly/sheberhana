import { NOTIFICATION_CHANNELS } from "@sheberhana/shared";
import type { Notification, NotificationChannel, NotificationChannels } from "@sheberhana/shared";

/**
 * Точка подключения внешнего канала доставки (например, Telegram — отдельной задачей).
 * Канал получает созданную запись уведомления и каналы, разрешённые правилом (уже с учётом тихих часов).
 */
export interface NotificationChannelSink {
  readonly name: NotificationChannel | string;
  send(notification: Notification, channels: NotificationChannels): void | Promise<void>;
}

/** Реестр подключаемых каналов доставки. Ошибка одного канала не мешает остальным. */
export interface ChannelRegistry {
  register(sink: NotificationChannelSink): () => void;
  list(): NotificationChannelSink[];
  dispatch(notification: Notification, channels: NotificationChannels): void;
}

/**
 * Разрешённые каналы для уведомления с учётом тихих часов.
 * В тихие часы замолкают все каналы кроме `app`.
 */
export function resolveChannels(
  rule: NotificationChannels,
  quiet: boolean,
): { channels: NotificationChannels; names: NotificationChannel[] } {
  const channels: NotificationChannels = quiet
    ? { app: rule.app, browser: false, telegram: false }
    : { app: rule.app, browser: rule.browser, telegram: rule.telegram };
  const names: NotificationChannel[] = [];
  for (const ch of NOTIFICATION_CHANNELS) {
    if (channels[ch]) names.push(ch);
  }
  return { channels, names };
}

export function createChannelRegistry(opts?: { onError?: (sink: NotificationChannelSink, err: unknown) => void }): ChannelRegistry {
  const sinks = new Set<NotificationChannelSink>();
  const onError = opts?.onError;

  return {
    register(sink: NotificationChannelSink): () => void {
      sinks.add(sink);
      return () => {
        sinks.delete(sink);
      };
    },
    list(): NotificationChannelSink[] {
      return [...sinks];
    },
    dispatch(notification: Notification, channels: NotificationChannels): void {
      for (const sink of [...sinks]) {
        try {
          const res = sink.send(notification, channels);
          if (res && typeof (res as Promise<void>).then === "function") {
            void (res as Promise<void>).catch((err) => onError?.(sink, err));
          }
        } catch (err) {
          onError?.(sink, err);
        }
      }
    },
  };
}
