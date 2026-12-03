/**
 * Описание страницы сайта. Каждая страница кладёт его в `pages/<имя>/route.tsx`:
 *
 *   export const route: PageRoute = { path: "reports", element: <ReportsPage />, title: "Отчёты",
 *     nav: { group: "main", label: "Отчёты", icon: ChartBarIcon, order: 45 } };
 *
 * (несколько адресов — `export const routes: PageRoute[]`). Маршруты (`routes.tsx`), меню и палитра команд
 * (`layout/nav.ts`) и путь шапки (`layout/path.ts`) собираются из этих файлов сами — новая страница
 * добавляется одним новым файлом, общие файлы для неё не правят.
 */
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import type { DeclaredPath } from "./path.ts";

export interface NavBadge {
  count: number;
  /** «attention» — ждёт человека; «normal» — просто число. */
  tone: "normal" | "attention";
  /** Точка «работает» рядом с числом. */
  live?: boolean;
}

/** Числа для счётчиков меню — из панели (`getDashboard`). */
export interface NavStats {
  /** Сколько ждёт человека по всем проектам. */
  waiting: number;
  /** Сколько идей всех проектов ждут владельца (`ideas_waiting` панели). */
  ideas?: number;
  /** Задач в работе и на проверке в текущем проекте. */
  inFlight: number;
  /** Живых исполнителей текущего проекта. */
  agents: number;
}

/** Пункт меню страницы. */
export interface PageNav {
  /**
   * Где стоит пункт: `main` — главная часть меню, `footer` — внизу панели, `palette` — только в палитре
   * команд (после пунктов главной части).
   */
  group: "main" | "footer" | "palette";
  label: string;
  icon: LucideIcon;
  /** Место внутри группы: меньше — выше. Между соседями оставляют зазор (10, 20, 30…). */
  order: number;
  /**
   * Адрес пункта для выбранного проекта (`pid`; проекта нет — `null`). `null` в ответе — пункта нет.
   * По умолчанию — адрес страницы с проектом вместо `:pid`; без проекта такого пункта нет.
   */
  to?: (pid: number | null) => string | null;
  /** Активен ли пункт на адресе `pathname`. По умолчанию — на своём адресе и на адресах под ним. */
  active?: (pathname: string, pid: number | null) => boolean;
  /** Счётчик у пункта; ноль не показывают (`navBadge` вернёт `undefined`). */
  badge?: (stats: NavStats | undefined, pid: number | null) => NavBadge | undefined;
}

export interface PageRoute extends DeclaredPath {
  element: ReactNode;
  /** Обёртка страницы: `settings` — под вкладками «Настроек»; без поля — общая рамка сайта. */
  shell?: "settings";
  nav?: PageNav | PageNav[];
}

/** Адрес `to` и всё под ним. */
export const under = (to: string) => (p: string) => p === to || p.startsWith(to + "/");

/** Счётчик пункта меню; ноль — без счётчика. */
export const navBadge = (count: number, tone: NavBadge["tone"], live = false): NavBadge | undefined =>
  count > 0 ? { count, tone, ...(live ? { live } : {}) } : undefined;

/** Пункты меню страницы списком. */
export const navsOf = (page: PageRoute): PageNav[] => (page.nav === undefined ? [] : Array.isArray(page.nav) ? page.nav : [page.nav]);

/**
 * Собрать описания страниц из модулей `pages/<имя>/route.tsx` (результат `import.meta.glob`, ключ — путь файла)
 * и добавить `extra` (перенаправления старых адресов). Порядок — по имени файла. Файл без описания и
 * два описания одного адреса — ошибка: её видно сразу при запуске, а не по сломанной странице.
 */
export function collectPages(modules: Record<string, unknown>, extra: readonly PageRoute[] = []): PageRoute[] {
  const out: PageRoute[] = [];
  const owner = new Map<string, string>();
  const add = (file: string, page: PageRoute) => {
    const taken = owner.get(page.path);
    if (taken !== undefined) throw new Error(`Адрес «/${page.path}» описан дважды: ${taken} и ${file}`);
    owner.set(page.path, file);
    out.push(page);
  };
  for (const file of Object.keys(modules).sort()) {
    const mod = modules[file] as { route?: PageRoute; routes?: PageRoute[] } | undefined;
    const pages = [...(mod?.route ? [mod.route] : []), ...(mod?.routes ?? [])];
    if (pages.length === 0) throw new Error(`${file}: нет описания страницы — нужен экспорт route или routes`);
    for (const page of pages) add(file, page);
  }
  for (const page of extra) add("routes-legacy.tsx", page);
  return out;
}
