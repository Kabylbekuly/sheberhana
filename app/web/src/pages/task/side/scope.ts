import { isFreeScope } from "@sheberhana/shared";

/**
 * Файл вне scope задачи: не попадает ни под один путь scope. Часть пути до `*` — префикс, как у сервиса
 * (core/rules.ts); путь папки без `/` в конце тоже покрывает её файлы. Свободный scope — всё внутри.
 */
export function outOfScope(path: string, scope: string[]): boolean {
  if (isFreeScope(scope)) return false;
  return !scope.some((raw) => {
    const prefix = (raw.trim().split("*")[0] ?? "").replace(/^\.\//, "");
    if (prefix === "" || prefix === "-") return false;
    return path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : prefix + "/") || (raw.includes("*") && path.startsWith(prefix));
  });
}
