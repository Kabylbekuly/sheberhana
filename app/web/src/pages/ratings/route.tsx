import type { PageRoute } from "../../layout/page-route.ts";
import { ExamPage } from "./ExamPage.tsx";
import { RatingsPage } from "./RatingsPage.tsx";

export const routes: PageRoute[] = [
  { path: "ratings", element: <RatingsPage />, shell: "settings" },
  // экзамен модели — страница под «Рейтингом», без своего пункта меню
  {
    path: "ratings/exams/:id",
    element: <ExamPage />,
    shell: "settings",
    title: (c) => c.names.object ?? `Экзамен №${c.params.id}`,
    crumbs: () => [{ label: "Рейтинг", to: "/ratings" }],
  },
];
