import type { PageRoute } from "../../layout/page-route.ts";
import { TaskFormPage } from "./TaskFormPage.tsx";

export const routes: PageRoute[] = [
  { path: "p/:pid/tasks/new", element: <TaskFormPage /> },
  { path: "p/:pid/tasks/:id/edit", element: <TaskFormPage /> },
];
