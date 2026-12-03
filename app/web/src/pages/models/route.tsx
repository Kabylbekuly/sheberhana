import type { PageRoute } from "../../layout/page-route.ts";
import { ModelsPage } from "./ModelsPage.tsx";

export const route: PageRoute = { path: "models", element: <ModelsPage />, shell: "settings" };
