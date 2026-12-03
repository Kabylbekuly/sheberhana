import { FolderKanbanIcon } from "lucide-react";
import type { PageRoute } from "../../layout/page-route.ts";
import { ProjectFormPage } from "./ProjectFormPage.tsx";
import { ProjectsPage } from "./ProjectsPage.tsx";

export const routes: PageRoute[] = [
  {
    path: "projects",
    element: <ProjectsPage />,
    // в меню — из переключателя проекта
    nav: { group: "palette", label: "Все проекты", icon: FolderKanbanIcon, order: 10 },
  },
  { path: "projects/new", element: <ProjectFormPage /> },
  { path: "projects/:pid/edit", element: <ProjectFormPage /> },
];
