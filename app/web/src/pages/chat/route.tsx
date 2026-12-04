import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { ToProject } from "../legacy-redirects.tsx";
import { chatPageUrl } from "./labels.ts";

// Комната «Чат» ушла из меню (SPR-65): адреса ведут в чаты проекта. Код `ChatPage` и `ReportPage` — до отдельной задачи на удаление.
// Название и путь шапки оставлены прежними — их читает путь страницы (`layout/path.ts`).
export const routes: PageRoute[] = [
  { path: "p/:pid/chat", element: <ToProject />, title: t("Чат") },
  {
    path: "p/:pid/chat/report",
    element: <ToProject />,
    title: t("Отчёт"),
    crumbs: (c) => [{ label: t("Чат"), to: chatPageUrl(c.pid!) }],
  },
  {
    path: "p/:pid/room/:num",
    element: <ToProject />,
    title: (c) => c.names.object ?? t("Тема №{num}", { num: c.params.num ?? "" }),
    crumbs: (c) => [{ label: t("Чат"), to: chatPageUrl(c.pid!) }],
  },
];
