import { ToProject } from "../legacy-redirects.tsx";
import type { PageRoute } from "../../layout/page-route.ts";

// «О проекте» ушёл из меню (SPR-85): адрес ведёт на доску проекта. Код ProjectOverviewPage сохранён, но не подключён.
export const route: PageRoute = {
  path: "p/:pid/overview",
  element: <ToProject />,
};
