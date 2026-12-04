import { toast } from "sonner";

import { t } from "@/i18n";
import { errorText } from "./errors.ts";

/** Успех: «Сохранено». `<Toaster/>` монтирует каркас. */
export function notifyOk(text: string, description?: string) {
  return toast.success(text, description ? { description } : undefined);
}

/** Ошибка: текст — `errorText(error)`; с `title` — заголовок, а текст ошибки в описании. */
export function notifyError(error: unknown, title?: string) {
  const text = errorText(error) ?? t("неизвестная ошибка");
  return title ? toast.error(title, { description: text }) : toast.error(text);
}

/** Нейтральное сообщение. */
export function notifyInfo(text: string) {
  return toast.info(text);
}
