import type { PageRoute } from "../../layout/page-route.ts";
import { PlanPage } from "./detail/PlanPage.tsx";

// список планов проекта — в общем разделе «Идеи» (старый адрес — в `pages/routes-legacy.tsx`)
export const route: PageRoute = { path: "p/:pid/plans/:id", element: <PlanPage /> };
