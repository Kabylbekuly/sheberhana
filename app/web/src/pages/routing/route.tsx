import type { PageRoute } from "../../layout/page-route.ts";
import { RoutingPage } from "./RoutingPage.tsx";

export const route: PageRoute = { path: "routing", element: <RoutingPage />, shell: "settings" };
