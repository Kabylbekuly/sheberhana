import { HistoryIcon } from "lucide-react";
import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { RunSearchPage } from "./RunSearchPage.tsx";

export const routes: PageRoute[] = [
  {
    path: "p/:pid/search",
    element: <RunSearchPage />,
    nav: { group: "main", label: t("Поиск по запускам"), icon: HistoryIcon, order: 51 },
  },
];
