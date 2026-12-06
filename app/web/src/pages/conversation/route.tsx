import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { ConversationPage } from "./ConversationPage.tsx";

// Чат проекта с основной моделью (SPR-58). Пункта меню нет: чаты в меню рисует дерево проекта.
// Адрес `p/:pid/chats/:id` занят чатами идей, поэтому здесь — `p/:pid/c/:id`.
export const route: PageRoute = {
  path: "p/:pid/c/:id",
  element: <ConversationPage />,
  title: (c) => c.names.object ?? t("Чат"),
};
