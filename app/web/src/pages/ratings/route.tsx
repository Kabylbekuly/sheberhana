import { t } from "@/i18n";
import { StarIcon } from "lucide-react";
import type { PageRoute } from "../../layout/page-route.ts";
import { ExamPage } from "./ExamPage.tsx";
import { RatingsPage } from "./RatingsPage.tsx";

export const routes: PageRoute[] = [
  { path: "ratings", element: <RatingsPage />, nav: { group: "palette", label: t("Рейтинг"), icon: StarIcon, order: 90 } },
  // экзамен модели — страница под «Рейтингом», без своего пункта меню
  {
    path: "ratings/exams/:id",
    element: <ExamPage />,
    title: (c) => c.names.object ?? t("Экзамен №{id}", { id: c.params.id ?? "" }),
    crumbs: () => [{ label: t("Рейтинг"), to: "/ratings" }],
  },
];
