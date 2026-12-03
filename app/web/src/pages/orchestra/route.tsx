import type { PageRoute } from "../../layout/page-route.ts";
import { OrchestraPage } from "./detail/OrchestraPage.tsx";
import { OrchestraSummaryPage } from "./summary/OrchestraSummaryPage.tsx";

// список оркестров проекта — в общем разделе «Идеи» (старый адрес — в `pages/routes-legacy.tsx`)
export const routes: PageRoute[] = [
  { path: "p/:pid/orchestras/:id", element: <OrchestraPage /> },
  { path: "p/:pid/orchestras/:id/summary", element: <OrchestraSummaryPage /> },
];
