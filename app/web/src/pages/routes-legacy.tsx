/**
 * Перенаправления старых адресов — все в одном месте. Этот файл трогают редко: новая страница описывает
 * себя в своём `pages/<имя>/route.tsx`, сюда попадает только адрес, который переехал.
 */
import type { PageRoute } from "../layout/page-route.ts";
import { ToProject } from "./legacy-redirects.tsx";
import { ProjectHistoryRedirect } from "./project-history/ProjectHistoryPage.tsx";

export const legacyRoutes: PageRoute[] = [
  // «История» — вкладка «О проекте»
  { path: "p/:pid/history", element: <ProjectHistoryRedirect /> },
  // «День» проекта — на доску проекта
  { path: "p/:pid/day", element: <ToProject /> },
  { path: "p/:pid/day/:date", element: <ToProject /> },
  // списки чатов, оркестров и планов проекта — чаты проекта (дерево на доске)
  { path: "p/:pid/plans", element: <ToProject /> },
  { path: "p/:pid/orchestras", element: <ToProject /> },
  { path: "p/:pid/chats", element: <ToProject /> },
];
