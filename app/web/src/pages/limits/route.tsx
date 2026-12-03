import type { PageRoute } from "../../layout/page-route.ts";
import { LimitsPage } from "./LimitsPage.tsx";

export const route: PageRoute = { path: "limits", element: <LimitsPage />, shell: "settings" };
