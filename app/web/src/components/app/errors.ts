import { t } from "@/i18n";

/** Текст ошибки для показа; `null` — показывать нечего. Копия `errorText` из старого `src/ui/ErrorMessage.tsx`. */
export function errorText(error: unknown): string | null {
  if (error === null || error === undefined || error === false || error === "") return null;
  if (error instanceof Error) return error.message || t("неизвестная ошибка");
  if (typeof error === "string") return error;
  if (typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error);
}
