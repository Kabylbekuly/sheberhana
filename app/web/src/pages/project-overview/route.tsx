import type { PageRoute } from "../../layout/page-route.ts";
import { ToProject } from "../legacy-redirects.tsx";

// «Проект» ушёл из меню и палитры (SPR-65): адрес ведёт на доску проекта. Код `ProjectOverviewPage` — до отдельной задачи на удаление.
export const route: PageRoute = { path: "p/:pid/overview", element: <ToProject /> };
