import type { PushSubscriptionInput } from "@sheberhana/shared";
import { t } from "@/i18n";
import { getPushKey, subscribePush, unsubscribePush } from "../api.ts";

export const SW_URL = "/sw.js";

/** Перевести открытый ключ VAPID (base64url) в байты для `PushManager.subscribe`. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const b64 = (base64Url + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const buf = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Поддерживает ли текущий браузер service worker, Notification и Push API. */
export function isPushSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof globalThis.PushManager !== "undefined" &&
    typeof globalThis.Notification === "function"
  );
}

/** Зарегистрировать service worker для web push при запуске сайта; ошибки не мешают работе сайта. */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    return await navigator.serviceWorker.register(SW_URL);
  } catch {
    return null;
  }
}

async function existingRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return undefined;
  const sw = navigator.serviceWorker;
  if (typeof sw.getRegistration === "function") {
    return (await sw.getRegistration(SW_URL)) ?? (await sw.getRegistration());
  }
  return undefined;
}

/** Текущая подписка web push на этом устройстве; `null` — не подписано или не поддерживается. */
export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  const reg = await existingRegistration();
  if (!reg?.pushManager) return null;
  return reg.pushManager.getSubscription();
}

function toInput(sub: PushSubscription): PushSubscriptionInput {
  const raw = sub.toJSON();
  const endpoint = raw.endpoint ?? sub.endpoint;
  const p256dh = raw.keys?.p256dh;
  const auth = raw.keys?.auth;
  if (!endpoint || !p256dh || !auth) {
    throw new Error(t("Браузер вернул неполную подписку push (нет endpoint или ключей)"));
  }
  return {
    endpoint,
    expirationTime: raw.expirationTime ?? null,
    keys: { p256dh, auth },
  };
}

/** Включить push на этом устройстве: запросить разрешение, подписаться в браузере и сохранить подписку на сервисе. */
export async function enableDevicePush(): Promise<PushSubscription> {
  if (!isPushSupported()) throw new Error(t("Этот браузер не поддерживает web push"));

  const N = globalThis.Notification;
  if (N.permission === "denied") {
    throw new Error(t("Уведомления запрещены в настройках браузера"));
  }
  if (N.permission !== "granted") {
    const next = await N.requestPermission();
    if (next !== "granted") throw new Error(t("Разрешение на уведомления не выдано"));
  }

  const reg = (await existingRegistration()) ?? (await navigator.serviceWorker.register(SW_URL));
  if (!reg?.pushManager) throw new Error(t("PushManager недоступен в этом браузере"));

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const { public_key } = await getPushKey();
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(public_key),
    });
  }

  await subscribePush(toInput(sub));
  return sub;
}

/** Отключить push на этом устройстве: удалить подписку на сервисе и отписаться в браузере. */
export async function disableDevicePush(): Promise<void> {
  const sub = await getCurrentPushSubscription();
  if (!sub) return;
  await unsubscribePush(sub.endpoint);
  await sub.unsubscribe();
}
