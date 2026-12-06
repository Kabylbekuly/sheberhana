import { BookOpenIcon } from "lucide-react";
import { t } from "@/i18n";
import { under, type PageRoute } from "../../layout/page-route.ts";
import { KbEditPage } from "./edit/KbEditPage.tsx";
import { KbHistoryPage } from "./history/KbHistoryPage.tsx";
import { KbQuestionsPage } from "./questions/KbQuestionsPage.tsx";
import { KbPage } from "./view/KbPage.tsx";
import { KbTrashPage } from "./view/KbTrashPage.tsx";

export const routes: PageRoute[] = [
  {
    path: "p/:pid/kb",
    element: <KbPage />,
    nav: {
      group: "main",
      label: t("База знаний"),
      icon: BookOpenIcon,
      order: 50,
      // граф — отдельный пункт меню, хотя адрес `/p/:pid/kb/graph` остался прежним
      active: (p, pid) => pid !== null && under(`/p/${pid}/kb`)(p) && !under(`/p/${pid}/kb/graph`)(p),
    },
  },
  { path: "p/:pid/kb/trash", element: <KbTrashPage /> },
  { path: "p/:pid/kb/questions", element: <KbQuestionsPage /> },
  { path: "p/:pid/kb/new", element: <KbEditPage /> },
  { path: "p/:pid/kb/:page", element: <KbPage /> },
  { path: "p/:pid/kb/:page/edit", element: <KbEditPage /> },
  { path: "p/:pid/kb/:page/history", element: <KbHistoryPage /> },
];
