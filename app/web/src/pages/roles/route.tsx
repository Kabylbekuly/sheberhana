import type { PageRoute } from "../../layout/page-route.ts";
import { RolesPage } from "./RolesPage.tsx";

export const route: PageRoute = { path: "roles", element: <RolesPage />, shell: "settings" };
