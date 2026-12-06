import { LayoutDashboardIcon } from "lucide-react";
import type { PageRoute } from "../../layout/page-route.ts";
import { ProjectOverviewPage } from "./ProjectOverviewPage.tsx";
import { t } from "@/i18n";

// «О проекте» — главная страница проекта. В меню это пункт дерева проекта (components/project-tree), здесь — палитра ⌘K.
export const route: PageRoute = {
  path: "p/:pid/overview",
  element: <ProjectOverviewPage />,
  nav: {
    group: "palette",
    label: t("О проекте"),
    icon: LayoutDashboardIcon,
    order: 20,
    to: (pid) => (pid === null ? null : `/p/${pid}/overview`),
    active: () => false,
  },
};
