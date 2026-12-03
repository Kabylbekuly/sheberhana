import type { PageRoute } from "../../layout/page-route.ts";
import { TaskPage } from "./TaskPage.tsx";

// боковая панель задачи поверх списка (`TaskPanel`) — в `routes.tsx`: она рисуется над любой страницей
export const route: PageRoute = { path: "p/:pid/tasks/:id", element: <TaskPage /> };
