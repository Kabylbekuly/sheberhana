import type { PageRoute } from "../../layout/page-route.ts";
import { IdeasToProject } from "../legacy-redirects.tsx";

// «Идеи» ушли из меню (SPR-65): адрес ведёт в чаты проекта. Код `IdeasPage` и `IdeaPage` — до отдельной задачи на удаление.
export const routes: PageRoute[] = [
  { path: "ideas", element: <IdeasToProject /> },
  { path: "ideas/:key", element: <IdeasToProject /> },
];
