import type { PageRoute } from "../../layout/page-route.ts";
import { AgentPage } from "./AgentPage.tsx";

export const route: PageRoute = { path: "agents/:id", element: <AgentPage />, shell: "settings" };
