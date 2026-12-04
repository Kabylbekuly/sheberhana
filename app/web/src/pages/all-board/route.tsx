import { KanbanIcon, SquareKanbanIcon } from "lucide-react";
import { navBadge, under, type PageRoute } from "../../layout/page-route.ts";
import { t } from "@/i18n";
import { AllProjectsBoardPage } from "./AllProjectsBoardPage.tsx";

/** Доска всех проектов — та же «Доска» в режиме «все проекты». */
const ALL_BOARD_URL = "/board";

export const route: PageRoute = {
  path: "board",
  element: <AllProjectsBoardPage />,
  nav: [
    {
      // «Доска» с выбранным проектом — доска проекта, без проекта — доска всех проектов
      group: "main",
      label: t("Доска"),
      icon: SquareKanbanIcon,
      order: 30,
      to: (pid) => (pid === null ? ALL_BOARD_URL : `/p/${pid}`),
      active: (p, pid) =>
        under(ALL_BOARD_URL)(p) || (pid !== null && (p === `/p/${pid}` || under(`/p/${pid}/tasks`)(p))),
      badge: (stats, pid) => navBadge(pid === null ? 0 : (stats?.inFlight ?? 0), "normal"),
    },
    {
      // в меню — из переключателя на доске; в палитре — только когда «Доска» ведёт в проект
      group: "palette",
      label: t("Общая доска"),
      icon: KanbanIcon,
      order: 20,
      to: (pid) => (pid === null ? null : ALL_BOARD_URL),
    },
  ],
};
