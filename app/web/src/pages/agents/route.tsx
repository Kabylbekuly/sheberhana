import { PlayIcon } from "lucide-react";
import type { PageRoute } from "../../layout/page-route.ts";
import { AgentsPage } from "./AgentsPage.tsx";

export const route: PageRoute = {
  path: "p/:pid/agents",
  element: <AgentsPage />,
  // «Исполнители» — вкладка «Проекта»: в меню их нет, в палитре есть
  nav: { group: "palette", label: "Исполнители", icon: PlayIcon, order: 40 },
};
