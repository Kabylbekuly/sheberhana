import type { PageRoute } from "../../layout/page-route.ts";
import { ToDocs } from "../legacy-redirects.tsx";

// «Граф» ушёл из меню (SPR-65): адрес ведёт в «Документы». Код `KbGraphPage` — до отдельной задачи на удаление.
export const route: PageRoute = { path: "p/:pid/kb/graph", element: <ToDocs />, title: "Граф проекта" };
