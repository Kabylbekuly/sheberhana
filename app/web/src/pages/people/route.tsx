import { t } from "@/i18n";
import type { PageRoute } from "../../layout/page-route.ts";
import { PeoplePage } from "./PeoplePage.tsx";
import { PersonPage } from "./PersonPage.tsx";
import { PEOPLE_URL } from "./labels.ts";

// «Люди» — вкладка «Настроек» только для владельца (`owner` в pages/settings/tabs.ts), а не пункт меню проекта:
// людьми управляет владелец сразу для всех проектов
export const routes: PageRoute[] = [
  { path: "people", element: <PeoplePage />, shell: "settings", title: t("Люди") },
  {
    path: "people/:id",
    element: <PersonPage />,
    shell: "settings",
    title: (c) => c.names.object ?? t("Человек №{id}", { id: c.params.id ?? "" }),
    crumbs: () => [{ label: t("Люди"), to: PEOPLE_URL }],
  },
];
