import type { PageRoute } from "../../layout/page-route.ts";
import { QuickTaskPage } from "./QuickTaskPage.tsx";

export const route: PageRoute = { path: "p/:pid/tasks/quick", element: <QuickTaskPage /> };
