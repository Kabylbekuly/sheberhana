import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { DecisionNewPage } from "./DecisionNewPage.tsx";
import { DecisionPage } from "./DecisionPage.tsx";
import { DecisionsPage } from "./DecisionsPage.tsx";

// Журнал решений живёт внутри базы знаний: в главном меню пункта нет.
const kb = (pid: number | null | undefined) => `/p/${pid}/kb`;

export const routes: PageRoute[] = [
  {
    path: "p/:pid/kb/decisions",
    element: <DecisionsPage />,
    title: () => t("Решения проекта"),
    crumbs: (c) => [{ label: t("База знаний"), to: kb(c.pid) }],
  },
  {
    path: "p/:pid/kb/decisions/new",
    element: <DecisionNewPage />,
    title: () => t("Новое решение"),
    crumbs: (c) => [
      { label: t("База знаний"), to: kb(c.pid) },
      { label: t("Решения проекта"), to: `${kb(c.pid)}/decisions` },
    ],
  },
  {
    path: "p/:pid/kb/decisions/:num",
    element: <DecisionPage />,
    title: (c) => `ADR-${c.params.num}`,
    crumbs: (c) => [
      { label: t("База знаний"), to: kb(c.pid) },
      { label: t("Решения проекта"), to: `${kb(c.pid)}/decisions` },
    ],
  },
];
