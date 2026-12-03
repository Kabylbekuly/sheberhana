import type { PageRoute } from "../../layout/page-route.ts";
import { AgentFormPage } from "./AgentFormPage.tsx";
import { AgentListPage } from "./AgentListPage.tsx";

export const routes: PageRoute[] = [
  { path: "agents", element: <AgentListPage />, shell: "settings" },
  { path: "agents/new", element: <AgentFormPage />, shell: "settings" },
  { path: "agents/:id/edit", element: <AgentFormPage />, shell: "settings" },
];
