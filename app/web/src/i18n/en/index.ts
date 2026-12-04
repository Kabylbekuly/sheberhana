import type { Dict } from "../index.ts";

/**
 * Английский словарь: русская строка → перевод. Файлы — по разделам сайта (`board.ts`, `task.ts`…), каждый
 * `export default { … } satisfies Dict`, и подключаются сами: новый файл рядом попадает в словарь без правки
 * этого. Одна и та же русская строка в двух файлах должна переводиться одинаково (это проверяет i18n.test.tsx).
 */
const files = import.meta.glob<Dict>(["./*.ts", "!./index.ts"], { eager: true, import: "default" });

/** Части словаря по имени файла: `common`, `board`… */
export const PARTS: Readonly<Record<string, Dict>> = Object.fromEntries(
  Object.entries(files).map(([path, dict]) => [path.replace(/^\.\/|\.ts$/g, ""), dict]),
);

export const EN: Dict = Object.assign({}, ...Object.values(PARTS)) as Dict;
