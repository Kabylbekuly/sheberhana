import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { ToDocs } from "../legacy-redirects.tsx";

// «Граф» ушёл из меню (SPR-65): адрес ведёт в «Документы». Страница удалена; граф живёт на страницах базы знаний и задачи.
export const route: PageRoute = { path: "p/:pid/kb/graph", element: <ToDocs />, title: t("Граф проекта") };
