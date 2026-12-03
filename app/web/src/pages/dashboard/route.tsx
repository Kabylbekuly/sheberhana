import { InboxIcon } from "lucide-react";
import { navBadge, type PageRoute } from "../../layout/page-route.ts";
import { DashboardPage } from "./DashboardPage.tsx";

export const route: PageRoute = {
  path: "",
  element: <DashboardPage />,
  nav: {
    group: "main",
    label: "Ждёт меня",
    icon: InboxIcon,
    order: 10,
    badge: (stats) => navBadge(stats?.waiting ?? 0, "attention"),
  },
};
