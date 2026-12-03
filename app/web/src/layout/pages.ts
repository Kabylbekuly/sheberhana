/**
 * Все страницы сайта: описания из `pages/<имя>/route.tsx` и перенаправления старых адресов
 * (`pages/routes-legacy.tsx`). Отсюда их берут маршруты (`routes.tsx`), меню и палитра (`nav.ts`);
 * путь шапки (`path.ts`) узнаёт о страницах, описавших его сами.
 */
import { legacyRoutes } from "../pages/routes-legacy.tsx";
import { collectPages } from "./page-route.ts";
import type { PageRoute } from "./page-route.ts";
import { registerPagePaths } from "./path.ts";

export const PAGES: PageRoute[] = collectPages(import.meta.glob("../pages/*/route.tsx", { eager: true }), legacyRoutes);

registerPagePaths(PAGES);
