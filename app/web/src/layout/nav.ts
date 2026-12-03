import type { LucideIcon } from "lucide-react";
import { SETTINGS_URL, visibleSettingsTabs } from "../pages/settings/tabs.ts";
import { navsOf, under } from "./page-route.ts";
import type { NavBadge, NavStats, PageNav, PageRoute } from "./page-route.ts";
import { PAGES } from "./pages.ts";

export type { NavBadge, NavStats } from "./page-route.ts";

export interface NavItem {
  label: string;
  to: string;
  icon: LucideIcon;
  /** Активен ли пункт на адресе `pathname`. */
  active: (pathname: string) => boolean;
  /** Счётчик у пункта; ноль не показывается (поля нет). */
  badge?: NavBadge;
}

/** Общий раздел «Идеи»: чаты, оркестры, планы и быстрые задачи всех проектов. */
export const IDEAS_URL = "/ideas";

/** Доска всех проектов — та же «Доска» в режиме «все проекты». */
export const ALL_BOARD_URL = "/board";

/** Наибольшее число пунктов главной группы (палитра команд и меню человека со своим входом; у владельца в меню — дерево проектов). */
export const MAIN_NAV_LIMIT = 9;

export interface NavGroup {
  /** Стабильный ключ группы. */
  id: string;
  /** Где стоит группа: в прокручиваемом меню или внизу панели. */
  place: "main" | "footer";
  items: NavItem[];
}

/** Адрес страницы с проектом вместо `:pid`; без проекта или с другими параметрами — `null`. */
function pageUrl(path: string, pid: number | null): string | null {
  const parts: string[] = [];
  for (const part of path.split("/").filter(Boolean)) {
    if (part === ":pid" && pid !== null) parts.push(String(pid));
    else if (part.startsWith(":") || part === "*") return null;
    else parts.push(part);
  }
  return "/" + parts.join("/");
}

/** Пункты одной группы из описаний страниц (`nav` в `pages/<имя>/route.tsx`), по `order`. */
function itemsOf(group: PageNav["group"], pid: number | null, stats: NavStats | undefined, pages: readonly PageRoute[]): NavItem[] {
  const found: { nav: PageNav; path: string }[] = [];
  for (const page of pages) {
    for (const nav of navsOf(page)) if (nav.group === group) found.push({ nav, path: page.path });
  }
  found.sort((a, b) => a.nav.order - b.nav.order);
  const items: NavItem[] = [];
  for (const { nav, path } of found) {
    const to = nav.to ? nav.to(pid) : pageUrl(path, pid);
    if (to === null) continue;
    const own = nav.active;
    const badge = nav.badge?.(stats, pid);
    items.push({
      label: nav.label,
      to,
      icon: nav.icon,
      active: own ? (p) => own(p, pid) : under(to),
      ...(badge ? { badge } : {}),
    });
  }
  return items;
}

/**
 * Группы пунктов: главная — «Ждёт меня · Доска · Документы · База знаний» (кроме первого — только с выбранным
 * проектом; «Сегодня», «Идеи», «Чат», «Граф», «Проект» ушли в SPR-65); `footer` — «Расход» и «Настройки». Меню владельца главную группу не показывает (там дерево проектов,
 * а внизу — `sidebarBottom`): она идёт в палитру команд (`navItems`) и в меню человека со своим входом (`personNavGroups`).
 * «Доска» без проекта — доска всех проектов. Счётчики — из `stats`.
 * Пункты описывают сами страницы (`nav` в `pages/<имя>/route.tsx`) — этот файл для нового пункта не правят.
 */
export function navGroups(pid: number | null, stats?: NavStats, pages: readonly PageRoute[] = PAGES): NavGroup[] {
  return [
    { id: "main", place: "main", items: itemsOf("main", pid, stats, pages) },
    { id: "footer", place: "footer", items: itemsOf("footer", pid, stats, pages) },
  ];
}

/** Адрес «Ждёт меня» — панель владельца. */
const WAITING_URL = "/";

/**
 * Низ меню владельца: «Ждёт меня» (со счётчиком), «Расход», «Настройки» — по порядку.
 * «Ждёт меня» берётся из главной группы (страница `pages/dashboard`), остальные — группа `footer`.
 */
export function sidebarBottom(pid: number | null, stats?: NavStats, pages: readonly PageRoute[] = PAGES): NavItem[] {
  const waiting = itemsOf("main", pid, stats, pages).filter((i) => i.to === WAITING_URL);
  return [...waiting, ...itemsOf("footer", pid, stats, pages)];
}

/**
 * Все пункты для палитры команд, в порядке меню (без счётчиков). Сверх меню — пункты группы `palette`:
 * «Все проекты» (в меню — из переключателя проекта), «Общая доска» (переключатель на доске), «История»
 * и «Исполнители» проекта (вкладки «Проекта») — и каждая вкладка «Настроек». Вкладки владельца («Люди») — только
 * при `owner`: человеку со своим входом их не показывают (пока не известно, кто открыл сайт, — тоже нет).
 */
export function navItems(pid: number | null, pages: readonly PageRoute[] = PAGES, owner = false): NavItem[] {
  const out: NavItem[] = [];
  for (const g of navGroups(pid, undefined, pages)) {
    for (const { badge: _, ...item } of g.items) {
      out.push(item);
      if (item.to === SETTINGS_URL) out.push(...visibleSettingsTabs(owner).map(({ label, to, icon, active }) => ({ label, to, icon, active })));
    }
    if (g.id === "main") out.push(...itemsOf("palette", pid, undefined, pages));
  }
  return out;
}
